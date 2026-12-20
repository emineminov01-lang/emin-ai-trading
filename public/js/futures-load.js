// Reading GET /api/futures in the dashboard: classify failures so the panel can explain what happened.
export const FUTURES_TIMEOUT_MS = 30_000;

export async function fetchFuturesView(fetchImpl = fetch, url = "/api/futures", { timeoutMs = FUTURES_TIMEOUT_MS } = {}) {
  let res;
  try {
    res = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) });
  } catch (e) {
    return { ok: false, kind: e?.name === "TimeoutError" ? "timeout" : "network" };
  }
  const isJson = /json/i.test(res.headers?.get?.("content-type") ?? "");
  if (!res.ok) {
    const body = isJson ? await res.json().catch(() => null) : null;
    const status = res.status;
    const detail = typeof body?.error === "string" ? body.error : null;
    if (status === 401) return { ok: false, kind: body?.auth ? "login" : "preview_session", status };
    if (status === 403) return { ok: false, kind: body?.auth === "plan" ? "plan" : "forbidden", status, detail };
    if (status === 429) {
      const retryAfter = Number(body?.retryAfter ?? res.headers?.get?.("retry-after"));
      return { ok: false, kind: "rate_limited", status, retryAfter: Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : null };
    }
    return { ok: false, kind: status >= 500 ? "server" : "http", status, detail };
  }
  let data;
  try { data = await res.json(); } catch { return { ok: false, kind: "json", status: res.status }; }
  if (!data || typeof data !== "object" || !data.stats || typeof data.stats !== "object") return { ok: false, kind: "json", status: res.status };
  return { ok: true, data };
}

const CLEARS_VIEW = new Set(["login", "plan", "forbidden"]);
export const keepsFuturesView = (kind) => !CLEARS_VIEW.has(kind);

export function futuresErrorText(err) {
  const s = err?.status ? ` (HTTP ${err.status})` : "";
  switch (err?.kind) {
    case "network": return "Vadeli sinyal servisine bağlanılamadı (ağ hatası).";
    case "timeout": return `Vadeli sinyal servisi ${Math.round(FUTURES_TIMEOUT_MS / 1000)} sn içinde yanıt vermedi.`;
    case "preview_session": return "Önizleme oturumunun süresi doldu (HTTP 401). Sayfayı yenileyip yeniden giriş yapın.";
    case "login": return "Oturumun sona erdi (HTTP 401). Tekrar giriş yap.";
    case "plan": return "Vadeli sinyaller paketinize dahil değil (HTTP 403).";
    case "forbidden": return "Bu hesabın vadeli sinyallere erişim yetkisi yok (HTTP 403).";
    case "rate_limited": return `Çok fazla istek (HTTP 429).${err.retryAfter ? ` ${err.retryAfter} sn sonra yeniden denenecek.` : " Kısa süre sonra yeniden denenecek."}`;
    case "server": return `Vadeli sinyal sunucusu hata verdi${s}.`;
    case "json": return `Vadeli sinyal yanıtı okunamadı${s}.`;
    case "render": return "Vadeli sinyal verisi alındı ancak görüntülenemedi.";
    default: return `Vadeli sinyal servisi beklenmeyen bir yanıt verdi${s}.`;
  }
}
export function futuresStatusText(err, lastOkAt = 0, date = (t) => new Date(t).toISOString()) {
  const tail = lastOkAt ? ` Gösterilen veriler ${date(lastOkAt)} tarihindeki son başarılı güncellemeye ait ve güncel olmayabilir.` : " Sinyal gösterilmiyor.";
  return futuresErrorText(err) + tail;
}
