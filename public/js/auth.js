// Dashboard sign-in (Netlify Identity through /api/auth/*). The panel's data endpoints answer 401/403
// without a session, so nothing is loaded until ensureSignedIn() resolves.
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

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
    <p class="note"><a href="#" id="to-recover">Şifremi unuttum</a></p>
    <p class="note">Panel yalnızca yetkili hesaplara açıktır. Telegram bildirimleri bu girişten bağımsız çalışır.</p>`,
    note,
  );
  onSubmit("f-login", async (fd) => {
    const r = await post("/api/auth/login", { email: fd.get("email"), password: fd.get("password") });
    if (!r.ok) return msg(r.data.error ?? "Giriş yapılamadı.", true);
    location.reload();
  });
  $("to-recover").addEventListener("click", (e) => {
    e.preventDefault();
    showRecoverRequest();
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
    const r = await post("/api/auth/recover-request", { email: fd.get("email") });
    msg(r.ok ? "Bu adrese kayıtlı bir hesap varsa sıfırlama bağlantısı gönderildi." : (r.data.error ?? "Gönderilemedi."), !r.ok);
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
  onSubmit("f-pw", async (fd) => {
    if (fd.get("password") !== fd.get("password2")) return msg("Şifreler aynı değil.", true);
    const r = await post(kind === "invite" ? "/api/auth/invite" : "/api/auth/recover", { token, password: fd.get("password") });
    if (!r.ok) return msg(r.data.error ?? "Kaydedilemedi.", true);
    location.reload();
  });
}

function showForbidden(email) {
  view(
    "Erişim yetkisi yok",
    `<p><b>${esc(email ?? "Bu hesap")}</b> ile giriş yapıldı, ancak bu hesabın yönetim paneline erişim yetkisi yok.</p>
     <p class="note">Yetki, Netlify Identity'de kullanıcıya <b>admin</b> rolü verilerek açılır.</p>
     <button id="auth-logout">Çıkış yap</button>`,
  );
  $("auth-logout").addEventListener("click", logout);
}

async function logout() {
  await post("/api/auth/logout").catch(() => {});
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
    const res = await real(input, init);
    const url = typeof input === "string" ? input : input?.url ?? "";
    const u = new URL(url, location.href);
    if ((res.status === 401 || res.status === 403) && u.origin === location.origin && /^\/api\/(?!auth\/)/.test(u.pathname)) {
      // Only the panel guard's answers carry an "auth" field (other 403s, e.g. a cooldown, are left alone).
      const body = await res.clone().json().catch(() => null);
      if (body?.auth) {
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
      const r = await post("/api/auth/confirm", { token: confirmation }).catch(() => ({ ok: false, data: {} }));
      showLogin(r.ok ? "E-posta adresin onaylandı. Şimdi giriş yapabilirsin." : (r.data?.error ?? "Onay bağlantısı geçersiz."));
    } else {
      const r = await fetch("/api/auth/me", { cache: "no-store" }).catch(() => null);
      const me = r && r.ok ? await r.json().catch(() => null) : null;
      if (me?.panelAccess) {
        installFetchGuard();
        document.body.classList.add("authed");
        addLogoutButton(me.email);
        return me;
      }
      if (me) showForbidden(me.email);
      else showLogin(r ? "" : "Sunucuya ulaşılamadı. Sayfayı yenileyin.");
    }
  }
  // Not signed in: the dashboard never starts. Successful sign-in reloads the page.
  return new Promise(() => {});
}
