// Les Ateliers de Nina : API (Cloudflare Worker + D1)
// Public : GET /api/sessions, POST /api/bookings
// Admin  : /api/admin/* (cookie signé, mot de passe dans le secret ADMIN_PASSWORD)

const ATELIERS = ['deo', 'levres', 'gloss', 'creme', 'boucles', 'bougie'];
const BOOKING_STATUS = ['pending', 'confirmed', 'paid', 'cancelled', 'waitlist'];
const SESSION_STATUS = ['open', 'cancelled'];
const COUNTED = "('pending','confirmed','paid')";
const COOKIE = 'nina_admin';
const WEEK = 7 * 24 * 3600;

const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers },
  });
const fail = (status, error) => json({ ok: false, error }, status);

const isDate = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
const isTime = (v) => typeof v === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(v);
const isEmail = (v) => typeof v === 'string' && v.length <= 120 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);
const str = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const int = (v, min, max) => { const n = Number(v); return Number.isInteger(n) && n >= min && n <= max ? n : null; };
const today = () => new Date().toISOString().slice(0, 10);

async function readJson(request) {
  try { return await request.json(); } catch { return null; }
}

/* ---------------- auth ---------------- */
async function hmac(secret, message) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
function sameString(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
function readCookie(request, name) {
  const raw = request.headers.get('cookie') || '';
  for (const part of raw.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return v.join('=');
  }
  return null;
}
async function isAdmin(request, env) {
  if (!env.ADMIN_PASSWORD) return false;
  const token = readCookie(request, COOKIE);
  if (!token) return false;
  const [exp, sig] = token.split('.');
  if (!exp || !sig || Number(exp) < Date.now() / 1000) return false;
  return sameString(sig, await hmac(env.ADMIN_PASSWORD, 'admin:' + exp));
}

/* ---------------- emails (Resend) ----------------
   Secret RESEND_API_KEY : clé API Resend.
   NOTIFY_EMAIL          : l'adresse de Nina, qui reçoit chaque nouvelle demande.
   MAIL_FROM             : expéditeur, ex. "Les Ateliers de Nina <bonjour@ateliersdenina.fr>".
                           Sans domaine vérifié chez Resend, seuls les emails à Nina partent. */
const NAMES = { deo:'Déodorant', levres:'Rouge à lèvres', gloss:'Gloss', creme:'Crème hydratante', boucles:'Gel pour boucles', bougie:'Bougies' };
const DAYS_FR = ['dimanche','lundi','mardi','mercredi','jeudi','vendredi','samedi'];
const MONTHS_FR = ['janvier','février','mars','avril','mai','juin','juillet','août','septembre','octobre','novembre','décembre'];
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c]));
function frDate(d) { const [y, m, dd] = d.split('-').map(Number); const t = new Date(Date.UTC(y, m - 1, dd)); return `${DAYS_FR[t.getUTCDay()]} ${dd} ${MONTHS_FR[m - 1]}`; }
const canMailClients = (env) => !!(env.RESEND_API_KEY && env.MAIL_FROM && !/resend\.dev/i.test(env.MAIL_FROM));
const fromAddr = (env) => env.MAIL_FROM || 'Les Ateliers de Nina <onboarding@resend.dev>';

function layout(title, body, footer) {
  return `<!doctype html><html lang="fr"><body style="margin:0;background:#F6F1F7;font-family:Poppins,Helvetica,Arial,sans-serif;color:#2E1A33">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#F6F1F7;padding:28px 12px"><tr><td align="center">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:540px;background:#ffffff;border-radius:24px;overflow:hidden">
    <tr><td style="background:#2E1A33;padding:22px 28px;color:#F6F1F7;font-size:17px;font-weight:700">Les Ateliers de Nina <span style="font-weight:400;opacity:.7;font-size:13px">· Cosmétiques faits maison, Paris</span></td></tr>
    <tr><td style="padding:28px">
      <h1 style="margin:0 0 14px;font-size:24px;line-height:1.2;letter-spacing:-.02em">${title}</h1>
      ${body}
    </td></tr>
    <tr><td style="padding:0 28px 26px;font-size:13px;color:#5E4A63">${footer || ''}</td></tr>
  </table></td></tr></table></body></html>`;
}
function recap(s, b) {
  const row = (k, v) => `<tr><td style="padding:6px 0;color:#5E4A63;font-size:14px;width:120px">${k}</td><td style="padding:6px 0;font-size:15px;font-weight:600">${v}</td></tr>`;
  return `<table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;background:#F6F1F7;border-radius:16px;padding:10px 18px;margin:18px 0">
    ${row('Atelier', esc(NAMES[s.atelier] || s.atelier))}
    ${row('Date', `${esc(frDate(s.date))}, ${esc(s.start_time)} – ${esc(s.end_time)}`)}
    ${row('Places', `${b.people}`)}
    ${row('Prix', `${s.price * b.people} €${b.people > 1 ? ` (${s.price} € × ${b.people})` : ''}`)}
  </table>`;
}

async function sendMail(env, msg) {
  if (!env.RESEND_API_KEY) return false;
  try {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, 'content-type': 'application/json' },
      body: JSON.stringify({ from: fromAddr(env), ...msg }),
    });
    if (!r.ok) console.error('Resend', r.status, await r.text());
    return r.ok;
  } catch (err) { console.error('Resend', err); return false; }
}

function mailNina(env, s, b, origin) {
  if (!env.NOTIFY_EMAIL) return null;
  const wait = b.status === 'waitlist';
  return sendMail(env, {
    to: [env.NOTIFY_EMAIL], reply_to: b.email,
    subject: `${wait ? 'Liste d’attente' : 'Nouvelle demande'} : ${b.name}, ${NAMES[s.atelier]} du ${frDate(s.date)}`,
    html: layout(wait ? 'Quelqu’un attend une place' : 'Nouvelle demande de réservation',
      `<p style="margin:0;font-size:15px;line-height:1.6"><b>${esc(b.name)}</b> (<a href="mailto:${esc(b.email)}" style="color:#7D5A86">${esc(b.email)}</a>) ${wait ? 'voudrait une place mais la session est complète.' : 'veut réserver.'}</p>
       ${recap(s, b)}
       ${b.skin ? `<p style="margin:0 0 8px;font-size:14px"><b>Peau / cheveux :</b> ${esc(b.skin)}</p>` : ''}
       ${b.message ? `<p style="margin:0 0 8px;font-size:14px;white-space:pre-wrap"><b>Message :</b> ${esc(b.message)}</p>` : ''}
       <p style="margin:22px 0 0"><a href="${origin}/admin/" style="display:inline-block;background:#2E1A33;color:#F6F1F7;text-decoration:none;font-weight:600;border-radius:999px;padding:12px 22px">Ouvrir l’admin</a></p>`,
      'Tu peux répondre directement à cet email pour écrire à la cliente.'),
  });
}

function mailClient(env, s, b, kind) {
  if (!canMailClients(env)) return null;
  const first = esc(b.name.split(' ')[0]);
  const T = {
    received: { subject: `Ta demande pour l’atelier ${NAMES[s.atelier]} est bien reçue`, title: `Merci ${first}, c’est noté !`,
      intro: 'Ta demande de réservation est bien arrivée. Nina la regarde et te confirme ta place par email très vite.' },
    waitlist: { subject: `Liste d’attente : atelier ${NAMES[s.atelier]}`, title: `Tu es sur la liste d’attente, ${first}`,
      intro: 'Cette session est complète pour le moment. Nina t’écrit dès qu’une place se libère.' },
    confirmed: { subject: `C’est confirmé : atelier ${NAMES[s.atelier]} le ${frDate(s.date)}`, title: `Ta place est confirmée, ${first} !`,
      intro: 'Nina a hâte de te voir à l’atelier. Tout le matériel et les ingrédients sont fournis, tu n’as rien à apporter.' },
  }[kind];
  return sendMail(env, {
    to: [b.email], reply_to: env.NOTIFY_EMAIL || undefined, subject: T.subject,
    html: layout(T.title, `<p style="margin:0;font-size:15px;line-height:1.6">${T.intro}</p>${recap(s, b)}`,
      'Une question ou un empêchement ? Réponds simplement à cet email.'),
  });
}

/* ---------------- Google sign-in ----------------
   GOOGLE_CLIENT_ID (variable) : l'identifiant client OAuth « Application Web » créé dans Google Cloud.
   Quand il est défini, une réservation exige un jeton Google valide : l'email vient de Google, pas d'un champ libre. */
let jwksCache = { at: 0, keys: [] };
const b64u = (str) => Uint8Array.from(atob(str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4)), (c) => c.charCodeAt(0));
async function googleKeys(force) {
  if (!force && jwksCache.keys.length && Date.now() - jwksCache.at < 3600e3) return jwksCache.keys;
  const r = await fetch('https://www.googleapis.com/oauth2/v3/certs', { cf: { cacheTtl: 3600 } });
  if (!r.ok) throw new Error('jwks ' + r.status);
  jwksCache = { at: Date.now(), keys: (await r.json()).keys || [] };
  return jwksCache.keys;
}
async function verifyGoogle(token, clientId, keysFn = googleKeys) {
  if (typeof token !== 'string' || token.split('.').length !== 3 || token.length > 4096) return null;
  const [h, p, sig] = token.split('.');
  let header, payload;
  try { header = JSON.parse(new TextDecoder().decode(b64u(h))); payload = JSON.parse(new TextDecoder().decode(b64u(p))); } catch { return null; }
  if (header.alg !== 'RS256' || !header.kid) return null;
  let jwk = (await keysFn(false)).find((k) => k.kid === header.kid);
  if (!jwk) jwk = (await keysFn(true)).find((k) => k.kid === header.kid);
  if (!jwk) return null;
  const key = await crypto.subtle.importKey('jwk', { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: 'RS256', ext: true },
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64u(sig), new TextEncoder().encode(h + '.' + p));
  const now = Date.now() / 1000;
  if (!ok) return null;
  if (!['accounts.google.com', 'https://accounts.google.com'].includes(payload.iss)) return null;
  if (payload.aud !== clientId) return null;
  if (!(payload.exp > now - 30) || (payload.iat && payload.iat > now + 300)) return null;
  if (payload.email_verified !== true || !payload.email) return null;
  return payload;
}

/* ---------------- queries ---------------- */
const SESSION_SELECT = `SELECT s.*, COALESCE(SUM(CASE WHEN b.status IN ${COUNTED} THEN b.people END), 0) AS booked,
  COALESCE(SUM(CASE WHEN b.status = 'waitlist' THEN b.people END), 0) AS waiting
  FROM sessions s LEFT JOIN bookings b ON b.session_id = s.id`;

async function publicSessions(env) {
  const { results } = await env.DB.prepare(
    `${SESSION_SELECT} WHERE s.status = 'open' AND s.date >= ? GROUP BY s.id ORDER BY s.date, s.start_time`
  ).bind(today()).all();
  return results.map((s) => ({
    id: s.id, atelier: s.atelier, date: s.date, start_time: s.start_time, end_time: s.end_time,
    capacity: s.capacity, price: s.price, label: s.label, booked: s.booked,
  }));
}

async function createBooking(request, env, ctx) {
  const b = await readJson(request);
  if (!b) return fail(400, 'Requête illisible.');
  const sessionId = int(b.session_id, 1, 1e9);
  let name = str(b.name, 80), email = str(b.email, 120).toLowerCase();
  if (env.GOOGLE_CLIENT_ID) {
    if (!b.credential) return fail(401, 'Connecte-toi avec Google pour réserver.');
    const g = await verifyGoogle(b.credential, env.GOOGLE_CLIENT_ID);
    if (!g) return fail(401, 'Ta connexion Google a expiré. Reconnecte-toi pour envoyer ta demande.');
    email = String(g.email).toLowerCase().slice(0, 120);
    name = name || str(g.given_name || g.name || '', 80);
  }
  const people = int(b.people ?? 1, 1, 4);
  if (!sessionId) return fail(400, 'Choisis un atelier et une date.');
  if (!name) return fail(400, 'Indique ton prénom.');
  if (!isEmail(email)) return fail(400, 'Indique un email valide.');
  if (!people) return fail(400, 'Tu peux réserver de 1 à 4 places.');
  const s = await env.DB.prepare(`${SESSION_SELECT} WHERE s.id = ? GROUP BY s.id`).bind(sessionId).first();
  if (!s || s.status !== 'open' || s.date < today()) return fail(404, "Cette date n'est plus disponible.");
  const status = s.booked + people > s.capacity ? 'waitlist' : 'pending';
  await env.DB.prepare('INSERT INTO bookings (session_id, name, email, people, skin, message, status) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .bind(sessionId, name, email, people, str(b.skin, 120) || null, str(b.message, 1000) || null, status).run();
  const booking = { name, email, people, status, skin: str(b.skin, 120), message: str(b.message, 1000) };
  const origin = new URL(request.url).origin;
  const jobs = [mailNina(env, s, booking, origin), mailClient(env, s, booking, status === 'waitlist' ? 'waitlist' : 'received')].filter(Boolean);
  if (jobs.length) ctx.waitUntil(Promise.all(jobs));
  return json({ ok: true, status });
}

/* ---------------- admin ---------------- */
function sessionFields(b, partial) {
  const out = {};
  const errors = [];
  const want = (k) => !partial || k in b;
  if (want('atelier')) ATELIERS.includes(b.atelier) ? (out.atelier = b.atelier) : errors.push('atelier');
  if (want('date')) isDate(b.date) ? (out.date = b.date) : errors.push('date');
  if (want('start_time')) isTime(b.start_time) ? (out.start_time = b.start_time) : errors.push('heure de début');
  if (want('end_time')) isTime(b.end_time) ? (out.end_time = b.end_time) : errors.push('heure de fin');
  if (want('capacity')) { const n = int(b.capacity, 1, 50); n ? (out.capacity = n) : errors.push('places'); }
  if (want('price')) { const n = int(b.price, 0, 10000); n !== null ? (out.price = n) : errors.push('prix'); }
  if ('label' in b) out.label = str(b.label, 60) || null;
  if ('status' in b) SESSION_STATUS.includes(b.status) ? (out.status = b.status) : errors.push('statut');
  if (out.start_time && out.end_time && out.end_time <= out.start_time) errors.push("l'heure de fin doit suivre l'heure de début");
  return { out, errors };
}

async function admin(request, env, path, method, ctx) {
  if (path === '/api/admin/login' && method === 'POST') {
    if (!env.ADMIN_PASSWORD) return fail(503, "Le mot de passe admin n'est pas encore configuré dans Cloudflare.");
    const b = await readJson(request);
    if (!b || !sameString(String(b.password || ''), env.ADMIN_PASSWORD)) {
      await new Promise((r) => setTimeout(r, 600));
      return fail(401, 'Mot de passe incorrect.');
    }
    const exp = Math.floor(Date.now() / 1000) + WEEK;
    const token = `${exp}.${await hmac(env.ADMIN_PASSWORD, 'admin:' + exp)}`;
    return json({ ok: true }, 200, { 'set-cookie': `${COOKIE}=${token}; Path=/api/admin; HttpOnly; Secure; SameSite=Strict; Max-Age=${WEEK}` });
  }
  if (path === '/api/admin/logout' && method === 'POST') {
    return json({ ok: true }, 200, { 'set-cookie': `${COOKIE}=; Path=/api/admin; HttpOnly; Secure; SameSite=Strict; Max-Age=0` });
  }
  if (!(await isAdmin(request, env))) return fail(401, 'Connexion requise.');

  if (path === '/api/admin/me') return json({ ok: true });

  if (path === '/api/admin/sessions' && method === 'GET') {
    const { results } = await env.DB.prepare(`${SESSION_SELECT} GROUP BY s.id ORDER BY s.date, s.start_time`).all();
    return json({ ok: true, sessions: results });
  }
  if (path === '/api/admin/sessions' && method === 'POST') {
    const b = await readJson(request);
    if (!b) return fail(400, 'Requête illisible.');
    const { out, errors } = sessionFields(b, false);
    if (errors.length) return fail(400, 'À corriger : ' + errors.join(', ') + '.');
    const r = await env.DB.prepare('INSERT INTO sessions (atelier, date, start_time, end_time, capacity, price, label) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id')
      .bind(out.atelier, out.date, out.start_time, out.end_time, out.capacity, out.price, out.label ?? null).first();
    return json({ ok: true, id: r.id });
  }
  let m = path.match(/^\/api\/admin\/sessions\/(\d+)$/);
  if (m) {
    const id = Number(m[1]);
    if (method === 'PUT') {
      const b = await readJson(request);
      if (!b) return fail(400, 'Requête illisible.');
      const { out, errors } = sessionFields(b, true);
      if (errors.length) return fail(400, 'À corriger : ' + errors.join(', ') + '.');
      const keys = Object.keys(out);
      if (!keys.length) return fail(400, 'Rien à modifier.');
      const r = await env.DB.prepare(`UPDATE sessions SET ${keys.map((k) => k + ' = ?').join(', ')} WHERE id = ?`).bind(...keys.map((k) => out[k]), id).run();
      return r.meta.changes ? json({ ok: true }) : fail(404, 'Session introuvable.');
    }
    if (method === 'DELETE') {
      const n = await env.DB.prepare('SELECT COUNT(*) AS n FROM bookings WHERE session_id = ?').bind(id).first();
      if (n.n > 0) return fail(409, 'Cette session a des inscriptions : annule-la plutôt que de la supprimer.');
      await env.DB.prepare('DELETE FROM sessions WHERE id = ?').bind(id).run();
      return json({ ok: true });
    }
  }
  if (path === '/api/admin/bookings' && method === 'GET') {
    const { results } = await env.DB.prepare(
      `SELECT b.*, s.atelier, s.date, s.start_time FROM bookings b LEFT JOIN sessions s ON s.id = b.session_id ORDER BY b.created_at DESC`
    ).all();
    return json({ ok: true, bookings: results });
  }
  m = path.match(/^\/api\/admin\/bookings\/(\d+)$/);
  if (m) {
    const id = Number(m[1]);
    if (method === 'PUT') {
      const b = await readJson(request);
      if (!b || !BOOKING_STATUS.includes(b.status)) return fail(400, 'Statut inconnu.');
      const before = await env.DB.prepare(
        'SELECT b.*, s.atelier, s.date, s.start_time, s.end_time, s.price FROM bookings b LEFT JOIN sessions s ON s.id = b.session_id WHERE b.id = ?'
      ).bind(id).first();
      if (!before) return fail(404, 'Inscription introuvable.');
      await env.DB.prepare('UPDATE bookings SET status = ? WHERE id = ?').bind(b.status, id).run();
      // Nina confirme une place : la cliente reçoit son email de confirmation (une seule fois)
      let emailed = false;
      if (b.status === 'confirmed' && before.status !== 'confirmed' && before.date && canMailClients(env)) {
        emailed = await mailClient(env, before, before, 'confirmed');
      }
      return json({ ok: true, emailed, canMail: canMailClients(env) });
    }
    if (method === 'DELETE') {
      await env.DB.prepare('DELETE FROM bookings WHERE id = ?').bind(id).run();
      return json({ ok: true });
    }
  }
  return fail(404, 'Route inconnue.');
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '');
    const method = request.method;
    if (!path.startsWith('/api/')) return env.ASSETS.fetch(request);
    if (!env.DB) return fail(503, "La base de données n'est pas reliée (binding DB).");
    if (method !== 'GET' && method !== 'HEAD') {
      const origin = request.headers.get('origin');
      if (origin && origin !== url.origin) return fail(403, 'Origine refusée.');
    }
    try {
      if (path === '/api/sessions' && method === 'GET') return json({ ok: true, sessions: await publicSessions(env) });
      if (path === '/api/config' && method === 'GET') return json({ ok: true, googleClientId: env.GOOGLE_CLIENT_ID || null });
      if (path === '/api/bookings' && method === 'POST') return await createBooking(request, env, ctx);
      if (path.startsWith('/api/admin/')) return await admin(request, env, path, method, ctx);
      return fail(404, 'Route inconnue.');
    } catch (err) {
      console.error(err);
      return fail(500, 'Erreur du serveur, réessaie dans un instant.');
    }
  },
};

