// Dashboard sign-in (Netlify Identity). The panel's data endpoints answer 401/403 without a session with the
// admin role (checked on the server, /api/auth/me), so nothing is loaded until ensureSignedIn() resolves.
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

// Netlify Identity (GoTrue) is called from the browser, same origin. The production site is behind
// Netlify's site protection: the browser has passed it, but a server function calling the site's own
// /.netlify/identity URL has not and receives 401. Server-side login/recovery therefore never reached
// Identity (and no reset email was sent). The session is the same nf_jwt / nf_refresh cookie pair the
// Netlify edge verifies; the panel APIs still check the admin role on the server.
const IDENTITY = "/.netlify/identity";

async function identity(path, { method = "POST", json, form, token } = {}) {
  const headers = { accept: "application/json" };
  let body;
  if (json) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(json);
  } else if (form) {
    headers["content-type"] = "application/x-www-form-urlencoded";
    body = new URLSearchParams(form).toString();
  }
  if (token) headers.authorization = `Bearer ${token}`;
  const r = await fetch(IDENTITY + path, { method, headers, body, credentials: "same-origin", cache: "no-store" });
  const isJson = (r.headers.get("content-type") ?? "").includes("json");
  const data = isJson ? await r.json().catch(() => ({})) : {};
  // A non-JSON answer comes from the site-protection gate (Netlify login expired), not from Identity.
  return { ok: r.ok && isJson, status: r.status, gate: !isJson, data };
}

const ERR = {
  gate: "Site erişim oturumu sona ermiş. Sayfayı yenileyip Netlify girişini tekrar yapın.",
  token: "Bağlantı geçersiz, kullanılmış veya süresi dolmuş. Yeni bir şifre sıfırlama bağlantısı isteyin.",
  rate: "Kısa süre içinde çok fazla deneme yapıldı. Önceki e-postayı kontrol edin veya 15 dakika sonra tekrar deneyin.",
  weak: "Şifre kabul edilmedi. En az 8 karakterli, daha güçlü bir şifre seçin.",
  generic: "Kimlik doğrulama şu anda yapılamıyor. Biraz sonra tekrar deneyin.",
};

function errorText(r, fallback = ERR.generic) {
  if (r.gate) return ERR.gate;
  if (r.status === 429) return ERR.rate;
  const m = String(r.data?.error_description ?? r.data?.msg ?? r.data?.error ?? "");
  if (/not confirmed/i.test(m)) return "E-posta adresi henüz onaylanmadı. Davet veya onay e-postasındaki bağlantıyı açın.";
  return fallback;
}

// Session cookies: same names and attributes as @netlify/identity in the browser.
const cookie = (name) => {
  const m = new RegExp(`(?:^|; )${name}=([^;]*)`).exec(document.cookie);
  return m ? decodeURIComponent(m[1]) : null;
};
function setSession(t) {
  document.cookie = `nf_jwt=${encodeURIComponent(t.access_token)}; path=/; secure; samesite=lax`;
  if (t.refresh_token) document.cookie = `nf_refresh=${encodeURIComponent(t.refresh_token)}; path=/; secure; samesite=lax`;
}
function clearSession() {
  for (const n of ["nf_jwt", "nf_refresh"]) document.cookie = `${n}=; path=/; secure; samesite=lax; expires=Thu, 01 Jan 1970 00:00:00 GMT`;
}
function jwtExp(jwt) {
  try {
    return JSON.parse(atob(jwt.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))).exp ?? 0;
  } catch {
    return 0;
  }
}

// Renews the access token well before it expires (the server cannot reach Identity behind site protection).
async function refreshIfNeeded(marginS = 600) {
  const jwt = cookie("nf_jwt");
  const refresh = cookie("nf_refresh");
  if (!jwt || !refresh || jwtExp(jwt) - Date.now() / 1000 > marginS) return;
  const r = await identity("/token", { form: { grant_type: "refresh_token", refresh_token: refresh } }).catch(() => null);
  if (r?.ok && r.data.access_token) setSession(r.data);
  else if (r && !r.gate && (r.status === 400 || r.status === 401)) clearSession();
}

// One renewal at a time: on iPhone Safari a resumed tab fires every panel timer at once.
let renewing = null;
function renewSession() {
  return (renewing ??= refreshIfNeeded()
    .catch(() => {})
    .finally(() => {
      renewing = null;
    }));
}

// ── Identity flows (exported for tests). Each resolves to { ok, error? } and stores the session on success.
export async function signIn(email, password) {
  const r = await identity("/token", { form: { grant_type: "password", username: String(email).trim(), password: String(password) } });
  if (r.ok && r.data.access_token) {
    setSession(r.data);
    return { ok: true };
  }
  const bad = !r.gate && (r.status === 400 || r.status === 401) && !/not confirmed/i.test(String(r.data?.error_description ?? ""));
  return { ok: false, error: bad ? "E-posta veya şifre hatalı." : errorText(r) };
}

export const RECOVERY_SENT =
  "Bu adrese kayıtlı bir hesap varsa sıfırlama bağlantısı gönderildi. Gelen kutusunu ve Gereksiz (Junk) klasörünü kontrol edin; gönderen no-reply@netlify.com olabilir.";

export async function requestRecovery(email) {
  const r = await identity("/recover", { json: { email: String(email).trim() } });
  // 404 (no such account) gets the same answer as success, so the form does not reveal which addresses exist.
  if (r.ok || (!r.gate && r.status === 404)) return { ok: true, message: RECOVERY_SENT };
  return { ok: false, error: errorText(r, "Sıfırlama bağlantısı gönderilemedi. Biraz sonra tekrar deneyin.") };
}

// state keeps the session from the one-time recovery link, so a rejected password can be retried.
export async function resetPassword(token, password, state = {}) {
  if (String(password).length < 8) return { ok: false, error: "Şifre en az 8 karakter olmalı." };
  if (!state.session) {
    const v = await identity("/verify", { json: { token, type: "recovery" } });
    if (!v.ok || !v.data.access_token) return { ok: false, error: v.gate || v.status === 429 ? errorText(v) : ERR.token };
    state.session = v.data;
  }
  const u = await identity("/user", { method: "PUT", json: { password: String(password) }, token: state.session.access_token });
  if (!u.ok) return { ok: false, error: u.status === 422 ? ERR.weak : errorText(u, "Yeni şifre kaydedilemedi. Tekrar deneyin.") };
  setSession(state.session);
  return { ok: true };
}

export async function acceptInvitation(token, password) {
  if (String(password).length < 8) return { ok: false, error: "Şifre en az 8 karakter olmalı." };
  const r = await identity("/verify", { json: { token, password: String(password), type: "signup" } });
  if (!r.ok || !r.data.access_token) return { ok: false, error: r.gate || r.status === 429 ? errorText(r) : r.status === 422 ? ERR.weak : ERR.token };
  setSession(r.data);
  return { ok: true };
}

async function post(path, body) {
  const r = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body ?? {}) });
  const data = await r.json().catch(() => ({}));
  return { ok: r.ok && data.ok !== false, status: r.status, data };
}

function root() {
  let el = $("auth");
  if (!el) {
    el = document.createElement("section");
    el.id = "auth";
    el.className = "auth";
    document.querySelector("header").after(el);
  }
  el.hidden = false;
  return el;
}

function view(title, html, note = "") {
  root().innerHTML = `<div class="auth-card"><h2>${esc(title)}</h2>${html}<p class="auth-msg" id="auth-msg" role="status">${note}</p></div>`;
}

const msg = (text, bad = false) => {
  const m = $("auth-msg");
  if (m) {
    m.textContent = text;
    m.className = `auth-msg ${bad ? "red" : "green"}`;
  }
};

function onSubmit(id, fn) {
  $(id).addEventListener("submit", async (e) => {
    e.preventDefault();
    const btn = e.target.querySelector("button[type=submit]");
    btn.disabled = true;
    try {
      await fn(new FormData(e.target));
    } catch {
      msg("Bağlantı hatası. Tekrar deneyin.", true);
    } finally {
      btn.disabled = false;
    }
  });
}

function showLogin(note = "") {
  view(
    "Yönetim paneli girişi",
    `<form id="f-login" class="auth-form">
      <label>E-posta<input name="email" type="email" autocomplete="username" required></label>
      <label>Şifre<input name="password" type="password" autocomplete="current-password" required></label>
      <button type="submit">Giriş yap</button>
    </form>
    <p class="note"><a href="#" id="to-recover">Şifremi unuttum</a> · <a href="#" id="to-signup">Hesap oluştur</a></p>
    <p class="note">Yönetim paneli yalnızca yetkili hesaplara açıktır; yeni üyeler FREE paketle başlar. Telegram bildirimleri bu girişten bağımsız çalışır.</p>`,
    note,
  );
  onSubmit("f-login", async (fd) => {
    const r = await signIn(fd.get("email"), fd.get("password"));
    if (!r.ok) return msg(r.error, true);
    location.reload();
  });
  $("to-recover").addEventListener("click", (e) => {
    e.preventDefault();
    showRecoverRequest();
  });
  $("to-signup").addEventListener("click", (e) => {
    e.preventDefault();
    showSignup();
  });
}

// Member registration (Netlify Identity /signup). The account starts on FREE; the confirmation email must be
// opened before the first sign-in. Plans (PRO / PREMIUM) are assigned on the server, never by the browser.
export async function signUp(email, password, name = "") {
  const r = await identity("/signup", { json: { email: String(email).trim(), password: String(password), data: name ? { full_name: String(name).slice(0, 80) } : {} } });
  if (r.ok) return { ok: true, message: "Kayıt alındı. E-posta adresine gelen onay bağlantısını açtıktan sonra giriş yapabilirsin." };
  if (r.gate) return { ok: false, error: ERR.gate };
  if (r.status === 429) return { ok: false, error: ERR.rate };
  const m = String(r.data?.msg ?? r.data?.error_description ?? "");
  if (/already/i.test(m)) return { ok: true, message: "Kayıt alındı. E-posta adresine gelen onay bağlantısını açtıktan sonra giriş yapabilirsin." };
  if (/password/i.test(m)) return { ok: false, error: ERR.weak };
  return { ok: false, error: ERR.generic };
}

function showSignup() {
  view(
    "Hesap oluştur",
    `<form id="f-signup" class="auth-form">
      <label>Ad (isteğe bağlı)<input name="name" type="text" autocomplete="name" maxlength="80"></label>
      <label>E-posta<input name="email" type="email" autocomplete="username" required></label>
      <label>Şifre (en az 8 karakter)<input name="password" type="password" autocomplete="new-password" minlength="8" required></label>
      <button type="submit">Kayıt ol</button>
    </form>
    <p class="note">Yeni hesaplar FREE paketle başlar. Ödeme altyapısı hazırlık aşamasındadır; hiçbir ücret alınmaz.</p>
    <p class="note"><a href="#" id="to-login">Girişe dön</a></p>`,
  );
  onSubmit("f-signup", async (fd) => {
    const r = await signUp(fd.get("email"), fd.get("password"), fd.get("name") ?? "");
    msg(r.ok ? r.message : r.error, !r.ok);
  });
  $("to-login").addEventListener("click", (e) => {
    e.preventDefault();
    showLogin();
  });
}

function showRecoverRequest() {
  view(
    "Şifre sıfırlama",
    `<form id="f-rr" class="auth-form">
      <label>E-posta<input name="email" type="email" autocomplete="username" required></label>
      <button type="submit">Sıfırlama bağlantısı gönder</button>
    </form>
    <p class="note"><a href="#" id="to-login">Girişe dön</a></p>`,
  );
  onSubmit("f-rr", async (fd) => {
    const r = await requestRecovery(fd.get("email"));
    msg(r.ok ? r.message : r.error, !r.ok);
  });
  $("to-login").addEventListener("click", (e) => {
    e.preventDefault();
    showLogin();
  });
}

function showSetPassword(kind, token) {
  const title = kind === "invite" ? "Davet — şifreni belirle" : "Yeni şifre belirle";
  view(
    title,
    `<form id="f-pw" class="auth-form">
      <label>Yeni şifre (en az 8 karakter)<input name="password" type="password" autocomplete="new-password" minlength="8" required></label>
      <label>Yeni şifre (tekrar)<input name="password2" type="password" autocomplete="new-password" minlength="8" required></label>
      <button type="submit">Kaydet ve giriş yap</button>
    </form>`,
  );
  const state = {};
  onSubmit("f-pw", async (fd) => {
    const password = String(fd.get("password"));
    if (password !== fd.get("password2")) return msg("Şifreler aynı değil.", true);
    const r = kind === "invite" ? await acceptInvitation(token, password) : await resetPassword(token, password, state);
    if (!r.ok) return msg(r.error, true);
    location.reload();
  });
}

// Signed in without panel access: the member's own account page (plan, features, AI usage, payment status).
function showForbidden(email) {
  view(
    "Hesabım",
    `<p><b>${esc(email ?? "")}</b> ile giriş yapıldı. Yönetim paneli yalnızca yetkili hesaplara açıktır.</p>
     <div id="acc-body" class="note">Hesap bilgisi yükleniyor...</div>
     <button id="auth-logout">Çıkış yap</button>`,
  );
  $("auth-logout").addEventListener("click", logout);
  loadAccount().catch(() => {
    if ($("acc-body")) $("acc-body").textContent = "Hesap bilgisi alınamadı.";
  });
}

async function loadAccount() {
  const r = await fetch("/api/account", { cache: "no-store" });
  const a = await r.json();
  if (!r.ok || !a.ok) throw new Error();
  const lang = document.documentElement.lang || "tr";
  const feats = a.features.map((f) => `<li class="${f.included ? "green" : "muted"}">${f.included ? "✓" : "—"} ${esc(f.label[lang] ?? f.label.tr)}</li>`).join("");
  $("acc-body").innerHTML = `<p>Paket: <b>${esc(a.plan)}</b> · Günlük AI kullanımı: <b>${a.usage.used} / ${a.usage.limit}</b></p>
    <ul class="reasons">${feats}</ul>
    <p>${esc(a.payments.message)}</p>
    <button type="button" id="acc-upgrade" disabled title="Ödeme altyapısı hazırlık aşamasında">PRO / PREMIUM'a geç (yakında)</button>
    <div id="acc-markets"></div>`;
  const m = await fetch("/api/markets", { cache: "no-store" }).then((x) => (x.ok ? x.json() : null)).catch(() => null);
  if (m?.markets && $("acc-markets")) {
    $("acc-markets").innerHTML = `<table class="compact"><tbody>${m.markets
      .map((x) => `<tr><td>${esc(x.label)}</td><td class="num">${x.price ? esc(String(x.price)) : "veri yok"}</td><td>${esc(x.stateLabel)}</td></tr>`)
      .join("")}</tbody></table>`;
  }
}

async function logout() {
  const jwt = cookie("nf_jwt");
  if (jwt) await identity("/logout", { token: jwt }).catch(() => {});
  await post("/api/auth/logout").catch(() => {});
  clearSession();
  location.reload();
}

function addLogoutButton(email) {
  const header = document.querySelector("header");
  if (!header || $("auth-user")) return;
  const box = document.createElement("div");
  box.id = "auth-user";
  box.className = "auth-user";
  box.innerHTML = `<small>${esc(email ?? "")}</small> <button type="button" id="btn-logout">Çıkış</button>`;
  header.appendChild(box);
  $("btn-logout").addEventListener("click", logout);
}

// A session that expires while the panel is open shows the sign-in again instead of failing silently.
function installFetchGuard() {
  const real = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input?.url ?? "";
    const u = new URL(url, location.href);
    // A tab resumed after a long pause still holds an expired access token: renew it before a panel API call
    // first, so the request does not go out with the stale cookie and get rejected as signed out.
    if (u.origin === location.origin && /^\/api\/(?!auth\/)/.test(u.pathname)) await renewSession();
    const res = await real(input, init);
    if ((res.status === 401 || res.status === 403) && u.origin === location.origin && /^\/api\/(?!auth\/)/.test(u.pathname)) {
      // Only the panel guard's answers carry an "auth" field (other 403s, e.g. a cooldown, are left alone).
      const body = await res.clone().json().catch(() => null);
      // "plan": signed in, the feature is just not in this member's plan — never a sign-out.
      if (body?.auth && body.auth !== "plan") {
        document.body.classList.remove("authed");
        if (!$("auth") || $("auth").hidden) showLogin(body.auth === "login" ? "Oturumun sona erdi. Tekrar giriş yap." : "Bu hesabın panele erişim yetkisi yok.");
      }
    }
    return res;
  };
}

// Handles invite / recovery / confirmation links (#invite_token=…), then requires a panel session.
export async function ensureSignedIn() {
  const hash = new URLSearchParams(location.hash.replace(/^#/, ""));
  const invite = hash.get("invite_token");
  const recovery = hash.get("recovery_token");
  const confirmation = hash.get("confirmation_token");
  if (invite || recovery || confirmation) history.replaceState(null, "", location.pathname + location.search);

  if (invite) showSetPassword("invite", invite);
  else if (recovery) showSetPassword("recover", recovery);
  else {
    if (confirmation) {
      const r = await identity("/verify", { json: { token: confirmation, type: "signup" } }).catch(() => ({ ok: false, gate: false, data: {} }));
      if (r.ok && r.data.access_token) {
        setSession(r.data);
        return location.reload();
      }
      showLogin(r.gate ? ERR.gate : "Onay bağlantısı geçersiz veya kullanılmış.");
    } else {
      await refreshIfNeeded();
      const r = await fetch("/api/auth/me", { cache: "no-store" }).catch(() => null);
      const me = r && r.ok ? await r.json().catch(() => null) : null;
      // Panel operators, and members whose plan has more than the market overview (PRO / PREMIUM), get the
      // dashboard; it shows only the sections of their plan (the server checks every call again). FREE members get
      // their account page.
      const member = !!me && (me.panelAccess || (me.features ?? []).some((f) => f !== "markets"));
      if (member) {
        installFetchGuard();
        setInterval(renewSession, 4 * 60_000);
        // iPhone Safari pauses timers in the background: renew as soon as the tab is visible again.
        document.addEventListener("visibilitychange", () => {
          if (document.visibilityState === "visible") renewSession();
        });
        document.body.classList.add("authed");
        addLogoutButton(me.panelAccess ? me.email : `${me.email ?? ""} · ${me.plan}`);
        return me;
      }
      if (me) showForbidden(me.email);
      else showLogin(r ? "" : "Sunucuya ulaşılamadı. Sayfayı yenileyin.");
    }
  }
  // Not signed in: the dashboard never starts. Successful sign-in reloads the page.
  return new Promise(() => {});
}
