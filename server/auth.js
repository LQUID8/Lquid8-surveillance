const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { v4: uuidv4 } = require('uuid');
const store = require('./store');

const COOKIE_NAME = 'lquid8_token';
const TOKEN_TTL = '7d';

// Brute-force login lockout: 5 failed attempts -> 15 min lockout
const MAX_FAILED_ATTEMPTS = 5;
const LOCKOUT_MS = 15 * 60 * 1000;
const loginAttempts = new Map(); // key -> { count, lockedUntil }

// ============================================================================
// Pure-Node RFC 6238 TOTP (Google Authenticator / Authy / 1Password)
// ============================================================================

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function generateTotpSecret(bytes = 20) {
  const buf = crypto.randomBytes(bytes);
  let bits = '';
  for (const b of buf) bits += b.toString(2).padStart(8, '0');
  let out = '';
  for (let i = 0; i < bits.length; i += 5) {
    const chunk = bits.slice(i, i + 5).padEnd(5, '0');
    out += BASE32_ALPHABET[parseInt(chunk, 2)];
  }
  return out;
}

function base32ToBuffer(base32) {
  const clean = String(base32 || '').toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = '';
  for (const ch of clean) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx >= 0) bits += idx.toString(2).padStart(5, '0');
  }
  const bytes = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) {
    bytes.push(parseInt(bits.slice(i, i + 8), 2));
  }
  return Buffer.from(bytes);
}

function computeTotpCode(secret, stepOffset = 0) {
  const key = base32ToBuffer(secret);
  const counter = Math.floor(Date.now() / 1000 / 30) + stepOffset;
  const msg = Buffer.alloc(8);
  msg.writeUInt32BE(Math.floor(counter / 0x100000000), 0);
  msg.writeUInt32BE(counter >>> 0, 4);
  const hmac = crypto.createHmac('sha1', key).update(msg).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const code = ((hmac[offset] & 0x7f) << 24)
    | ((hmac[offset + 1] & 0xff) << 16)
    | ((hmac[offset + 2] & 0xff) << 8)
    | (hmac[offset + 3] & 0xff);
  return String(code % 1000000).padStart(6, '0');
}

function verifyTotpCode(secret, inputCode) {
  const clean = String(inputCode || '').replace(/\s+/g, '');
  if (!/^\d{6}$/.test(clean)) return false;
  for (const offset of [-1, 0, 1]) {
    if (computeTotpCode(secret, offset) === clean) return true;
  }
  return false;
}

function buildOtpAuthUri(username, secret) {
  const issuer = encodeURIComponent('LQUID8 Surveillance');
  const label = encodeURIComponent(`LQUID8 Surveillance:${username}`);
  return `otpauth://totp/${label}?secret=${secret}&issuer=${issuer}&algorithm=SHA1&digits=6&period=30`;
}

// ============================================================================
// Brute-Force Lockout Helpers
// ============================================================================

function getClientIp(req) {
  return String(req?.headers?.['x-forwarded-for'] || req?.socket?.remoteAddress || 'unknown').split(',')[0].trim();
}

function checkLockout(key) {
  const rec = loginAttempts.get(key);
  if (!rec) return null;
  if (rec.lockedUntil && Date.now() < rec.lockedUntil) {
    const mins = Math.ceil((rec.lockedUntil - Date.now()) / 60000);
    return `Too many failed login attempts. Try again in ${mins} minute${mins === 1 ? '' : 's'}.`;
  }
  if (rec.lockedUntil && Date.now() >= rec.lockedUntil) {
    loginAttempts.delete(key);
  }
  return null;
}

function recordFailedAttempt(key) {
  const rec = loginAttempts.get(key) || { count: 0, lockedUntil: 0 };
  rec.count += 1;
  if (rec.count >= MAX_FAILED_ATTEMPTS) {
    rec.lockedUntil = Date.now() + LOCKOUT_MS;
  }
  loginAttempts.set(key, rec);
  return rec;
}

function clearAttempts(key) {
  loginAttempts.delete(key);
}

// ============================================================================
// Auth Functions
// ============================================================================

function needsSetup() {
  return store.getUsers().length === 0;
}

function signToken(user) {
  const { jwtSecret } = store.getSettings();
  return jwt.sign(
    { sub: user.id, username: user.username, role: user.role },
    jwtSecret,
    { expiresIn: TOKEN_TTL }
  );
}

function setAuthCookie(res, token) {
  res.cookie(COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: 'lax',
    maxAge: 7 * 24 * 60 * 60 * 1000,
    path: '/',
  });
}

function clearAuthCookie(res) {
  res.clearCookie(COOKIE_NAME, { path: '/' });
  res.clearCookie('qvr_token', { path: '/' });
}

async function setupInitialAdmin(username, password) {
  if (!needsSetup()) {
    throw new Error('Initial setup has already been completed.');
  }
  const cleanUser = String(username || '').trim();
  const cleanPass = String(password || '');
  if (cleanUser.length < 3 || cleanUser.length > 32) {
    throw new Error('Username must be between 3 and 32 characters.');
  }
  if (!/^[a-zA-Z0-9._-]+$/.test(cleanUser)) {
    throw new Error('Username may only contain letters, numbers, dots, hyphens, and underscores.');
  }
  if (cleanPass.length < 6) {
    throw new Error('Password must be at least 6 characters long.');
  }

  const passwordHash = await bcrypt.hash(cleanPass, 12);
  const admin = {
    id: uuidv4(),
    username: cleanUser,
    passwordHash,
    role: 'admin',
    totpEnabled: false,
    totpSecret: '',
    createdAt: new Date().toISOString(),
    lastLoginAt: new Date().toISOString(),
  };
  store.saveUsers([admin]);
  store.addAuditLog({ user: cleanUser, action: 'setup', detail: 'Initial administrator account created' });
  return { id: admin.id, username: admin.username, role: admin.role, totpEnabled: false };
}

async function authenticate(username, password, totpCode = '', ip = '') {
  const cleanUser = String(username || '').trim().toLowerCase();
  const lockKey = `${ip}:${cleanUser}`;
  const lockErr = checkLockout(lockKey);
  if (lockErr) {
    return { error: lockErr, locked: true };
  }

  const cleanPass = String(password || '');
  const users = store.getUsers();
  const user = users.find((u) => u.username.toLowerCase() === cleanUser);
  if (!user) {
    recordFailedAttempt(lockKey);
    store.addAuditLog({ user: cleanUser || 'unknown', action: 'login_failed', detail: 'Unknown username', ip });
    return { error: 'Invalid username or password.' };
  }

  const ok = await bcrypt.compare(cleanPass, user.passwordHash);
  if (!ok) {
    const rec = recordFailedAttempt(lockKey);
    const remaining = Math.max(0, MAX_FAILED_ATTEMPTS - rec.count);
    store.addAuditLog({ user: user.username, action: 'login_failed', detail: `Wrong password (${remaining} attempts left)`, ip });
    return {
      error: remaining > 0
        ? `Invalid username or password (${remaining} attempt${remaining === 1 ? '' : 's'} left before lockout).`
        : 'Too many failed login attempts. Account locked for 15 minutes.',
    };
  }

  if (user.totpEnabled && user.totpSecret) {
    if (!totpCode) {
      return { requires2fa: true };
    }
    if (!verifyTotpCode(user.totpSecret, totpCode)) {
      recordFailedAttempt(lockKey);
      store.addAuditLog({ user: user.username, action: 'login_failed', detail: 'Invalid 2FA code', ip });
      return { error: 'Invalid 6-digit 2FA authenticator code.', requires2fa: true };
    }
  }

  clearAttempts(lockKey);
  user.lastLoginAt = new Date().toISOString();
  store.saveUsers(users);
  store.addAuditLog({ user: user.username, action: 'login_success', detail: user.totpEnabled ? 'Signed in with 2FA' : 'Signed in', ip });
  return {
    user: {
      id: user.id,
      username: user.username,
      role: user.role,
      totpEnabled: Boolean(user.totpEnabled),
    },
  };
}

function beginTotpSetup(userId) {
  const users = store.getUsers();
  const user = users.find((u) => u.id === userId);
  if (!user) throw new Error('User not found.');
  const secret = generateTotpSecret();
  user.totpPendingSecret = secret;
  store.saveUsers(users);
  return {
    secret,
    uri: buildOtpAuthUri(user.username, secret),
  };
}

function confirmTotpSetup(userId, code) {
  const users = store.getUsers();
  const user = users.find((u) => u.id === userId);
  if (!user || !user.totpPendingSecret) throw new Error('No 2FA setup in progress.');
  if (!verifyTotpCode(user.totpPendingSecret, code)) {
    throw new Error('Invalid 6-digit code. Check your authenticator app and try again.');
  }
  user.totpSecret = user.totpPendingSecret;
  user.totpEnabled = true;
  delete user.totpPendingSecret;
  store.saveUsers(users);
  store.addAuditLog({ user: user.username, action: '2fa_enabled', detail: 'Enabled TOTP 2FA' });
  return { ok: true };
}

function disableTotp(userId, currentPassword) {
  const users = store.getUsers();
  const user = users.find((u) => u.id === userId);
  if (!user) throw new Error('User not found.');
  if (!bcrypt.compareSync(String(currentPassword || ''), user.passwordHash)) {
    throw new Error('Password is incorrect.');
  }
  user.totpEnabled = false;
  user.totpSecret = '';
  delete user.totpPendingSecret;
  store.saveUsers(users);
  store.addAuditLog({ user: user.username, action: '2fa_disabled', detail: 'Disabled TOTP 2FA' });
  return { ok: true };
}

async function createUser(username, password, role = 'viewer') {
  const cleanUser = String(username || '').trim();
  const cleanPass = String(password || '');
  if (cleanUser.length < 3 || cleanUser.length > 32) {
    throw new Error('Username must be between 3 and 32 characters.');
  }
  if (cleanPass.length < 6) {
    throw new Error('Password must be at least 6 characters long.');
  }
  const users = store.getUsers();
  if (users.some((u) => u.username.toLowerCase() === cleanUser.toLowerCase())) {
    throw new Error('Username already exists.');
  }
  const passwordHash = await bcrypt.hash(cleanPass, 12);
  const user = {
    id: uuidv4(),
    username: cleanUser,
    passwordHash,
    role: role === 'admin' ? 'admin' : 'viewer',
    totpEnabled: false,
    totpSecret: '',
    createdAt: new Date().toISOString(),
    lastLoginAt: null,
  };
  users.push(user);
  store.saveUsers(users);
  return { id: user.id, username: user.username, role: user.role, createdAt: user.createdAt };
}

async function changePassword(userId, currentPassword, newPassword) {
  const users = store.getUsers();
  const user = users.find((u) => u.id === userId);
  if (!user) throw new Error('User not found.');
  const ok = await bcrypt.compare(String(currentPassword || ''), user.passwordHash);
  if (!ok) throw new Error('Current password is incorrect.');
  if (String(newPassword || '').length < 6) {
    throw new Error('New password must be at least 6 characters long.');
  }
  user.passwordHash = await bcrypt.hash(String(newPassword), 12);
  store.saveUsers(users);
  store.addAuditLog({ user: user.username, action: 'password_changed', detail: 'Updated account password' });
}

function extractToken(req) {
  if (req.cookies && (req.cookies[COOKIE_NAME] || req.cookies.qvr_token)) {
    return req.cookies[COOKIE_NAME] || req.cookies.qvr_token;
  }
  const authHeader = req.headers.authorization || '';
  if (authHeader.startsWith('Bearer ')) {
    return authHeader.slice(7);
  }
  if (req.query && req.query.token) {
    return String(req.query.token);
  }
  return null;
}

function verifyRequest(req) {
  const token = extractToken(req);
  if (!token) return null;
  try {
    const { jwtSecret } = store.getSettings();
    const payload = jwt.verify(token, jwtSecret);
    const user = store.getUsers().find((u) => u.id === payload.sub);
    if (!user) return null;
    return {
      id: user.id,
      username: user.username,
      role: user.role,
      totpEnabled: Boolean(user.totpEnabled),
    };
  } catch {
    return null;
  }
}

function requireAuth(req, res, next) {
  if (needsSetup()) {
    return res.status(401).json({ error: 'First-time setup required.', needsSetup: true });
  }
  const user = verifyRequest(req);
  if (!user) {
    return res.status(401).json({ error: 'Authentication required.', needsSetup: false });
  }
  req.user = user;
  next();
}

function requireAdmin(req, res, next) {
  if (!req.user || req.user.role !== 'admin') {
    return res.status(403).json({ error: 'Administrator privileges required.' });
  }
  next();
}

module.exports = {
  COOKIE_NAME,
  getClientIp,
  needsSetup,
  signToken,
  setAuthCookie,
  clearAuthCookie,
  setupInitialAdmin,
  authenticate,
  beginTotpSetup,
  confirmTotpSetup,
  disableTotp,
  createUser,
  changePassword,
  verifyRequest,
  requireAuth,
  requireAdmin,
};
