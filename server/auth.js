const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { v4: uuidv4 } = require('uuid');
const store = require('./store');

const COOKIE_NAME = 'qvr_token';
const TOKEN_TTL = '7d';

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
    createdAt: new Date().toISOString(),
    lastLoginAt: new Date().toISOString(),
  };
  store.saveUsers([admin]);
  return { id: admin.id, username: admin.username, role: admin.role };
}

async function authenticate(username, password) {
  const cleanUser = String(username || '').trim().toLowerCase();
  const cleanPass = String(password || '');
  const users = store.getUsers();
  const user = users.find((u) => u.username.toLowerCase() === cleanUser);
  if (!user) return null;

  const ok = await bcrypt.compare(cleanPass, user.passwordHash);
  if (!ok) return null;

  user.lastLoginAt = new Date().toISOString();
  store.saveUsers(users);
  return { id: user.id, username: user.username, role: user.role };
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
}

function extractToken(req) {
  if (req.cookies && req.cookies[COOKIE_NAME]) {
    return req.cookies[COOKIE_NAME];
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
    return { id: user.id, username: user.username, role: user.role };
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
  needsSetup,
  signToken,
  setAuthCookie,
  clearAuthCookie,
  setupInitialAdmin,
  authenticate,
  createUser,
  changePassword,
  verifyRequest,
  requireAuth,
  requireAdmin,
};
