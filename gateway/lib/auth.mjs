import crypto from 'node:crypto';

const SESSION_TTL_MS = 24 * 3600000;

export function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

export function verifyPassword(password, stored) {
  const [salt, hash] = String(stored).split(':');
  if (!salt || !hash) return false;
  const candidate = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(hash, 'hex');
  return candidate.length === expected.length && crypto.timingSafeEqual(candidate, expected);
}

export function createSession(store, uid, kind) {
  const token = crypto.randomBytes(32).toString('hex');
  store.putSession(token, { uid, kind, expiresAt: Date.now() + SESSION_TTL_MS });
  return token;
}

export function sessionCookieName(kind) {
  return kind === 'admin' ? 'cw_admin' : 'cw_session';
}

export function readCookie(req, name) {
  const header = req.headers.cookie;
  if (!header) return null;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return null;
}

export function setCookieHeader(name, token, maxAgeSeconds) {
  return `${name}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}`;
}

export function clearCookieHeader(name) {
  return `${name}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;
}

export function authenticate(store, req, kind) {
  const token = readCookie(req, sessionCookieName(kind));
  if (!token) return null;
  const session = store.getSession(token);
  if (!session || session.kind !== kind || session.expiresAt <= Date.now()) return null;
  const user = store.findUser(session.uid);
  if (!user || !user.enabled) return null;
  return { user, token };
}