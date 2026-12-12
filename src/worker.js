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

async function createBooking(request, env) {
  const b = await readJson(request);
  if (!b) return fail(400, 'Requête illisible.');
  const sessionId = int(b.session_id, 1, 1e9);
  const name = str(b.name, 80), email = str(b.email, 120).toLowerCase();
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

async function admin(request, env, path, method) {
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
      const r = await env.DB.prepare('UPDATE bookings SET status = ? WHERE id = ?').bind(b.status, id).run();
      return r.meta.changes ? json({ ok: true }) : fail(404, 'Inscription introuvable.');
    }
    if (method === 'DELETE') {
      await env.DB.prepare('DELETE FROM bookings WHERE id = ?').bind(id).run();
      return json({ ok: true });
    }
  }
  return fail(404, 'Route inconnue.');
}

export default {
  async fetch(request, env) {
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
      if (path === '/api/bookings' && method === 'POST') return await createBooking(request, env);
      if (path.startsWith('/api/admin/')) return await admin(request, env, path, method);
      return fail(404, 'Route inconnue.');
    } catch (err) {
      console.error(err);
      return fail(500, 'Erreur du serveur, réessaie dans un instant.');
    }
  },
};
