const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const CONFIG_DIR = path.resolve(process.env.CONFIG_DIR || '/config');
const DEFAULT_RECORDINGS_DIR = path.resolve(process.env.RECORDINGS_DIR || '/recordings');

const MAX_SEGMENT_MINUTES = 15;
const MIN_SEGMENT_MINUTES = 1;

function ensureDir(dirPath) {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true });
  }
}

function readJson(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const raw = fs.readFileSync(filePath, 'utf8');
    return JSON.parse(raw);
  } catch (err) {
    console.error(`[store] Failed reading ${filePath}:`, err.message);
    return fallback;
  }
}

function writeJsonAtomic(filePath, data) {
  ensureDir(path.dirname(filePath));
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmpPath, filePath);
}

function clampSegmentMinutes(val, fallback = 15) {
  const num = Number(val);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(MIN_SEGMENT_MINUTES, Math.min(MAX_SEGMENT_MINUTES, Math.round(num)));
}

function clampRetentionDays(val, fallback = 14) {
  const num = Number(val);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(1, Math.min(3650, Math.round(num)));
}

function sanitizeFolderName(name) {
  return String(name || 'camera')
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, '_')
    .replace(/\s+/g, '_')
    .replace(/\.+$/g, '')
    .slice(0, 64) || 'camera';
}

const PATHS = {
  settings: path.join(CONFIG_DIR, 'settings.json'),
  users: path.join(CONFIG_DIR, 'users.json'),
  cameras: path.join(CONFIG_DIR, 'cameras.json'),
  meta: path.join(CONFIG_DIR, 'recordings-meta.json'),
};

function initStore() {
  ensureDir(CONFIG_DIR);
  const settings = getSettings();
  try {
    ensureDir(settings.recordingsDir);
  } catch (err) {
    console.warn(`[store] Could not create recordings dir ${settings.recordingsDir}:`, err.message);
  }
}

function getSettings() {
  const existing = readJson(PATHS.settings, null);
  if (existing && existing.jwtSecret) {
    return {
      recordingsDir: existing.recordingsDir || DEFAULT_RECORDINGS_DIR,
      defaultSegmentMinutes: clampSegmentMinutes(existing.defaultSegmentMinutes, 15),
      retentionDays: clampRetentionDays(existing.retentionDays, 14),
      autoCleanupEnabled: existing.autoCleanupEnabled !== false,
      cleanupIntervalMinutes: Math.max(5, Math.min(1440, Number(existing.cleanupIntervalMinutes) || 60)),
      maxStorageGb: Math.max(0, Number(existing.maxStorageGb) || 0),
      defaultTransport: existing.defaultTransport === 'udp' ? 'udp' : 'tcp',
      appName: (!existing.appName || existing.appName === 'QVR Surveillance') ? 'LQUID8 Surveillance' : existing.appName,
      jwtSecret: existing.jwtSecret,
    };
  }
  const initial = {
    recordingsDir: DEFAULT_RECORDINGS_DIR,
    defaultSegmentMinutes: 15,
    retentionDays: 14,
    autoCleanupEnabled: true,
    cleanupIntervalMinutes: 60,
    maxStorageGb: 0,
    defaultTransport: 'tcp',
    appName: 'LQUID8 Surveillance',
    jwtSecret: crypto.randomBytes(48).toString('hex'),
  };
  writeJsonAtomic(PATHS.settings, initial);
  return initial;
}

function updateSettings(patch) {
  const current = getSettings();
  const next = {
    ...current,
    recordingsDir: patch.recordingsDir ? path.resolve(String(patch.recordingsDir).trim()) : current.recordingsDir,
    defaultSegmentMinutes: patch.defaultSegmentMinutes !== undefined
      ? clampSegmentMinutes(patch.defaultSegmentMinutes, current.defaultSegmentMinutes)
      : current.defaultSegmentMinutes,
    retentionDays: patch.retentionDays !== undefined
      ? clampRetentionDays(patch.retentionDays, current.retentionDays)
      : current.retentionDays,
    autoCleanupEnabled: patch.autoCleanupEnabled !== undefined
      ? Boolean(patch.autoCleanupEnabled)
      : current.autoCleanupEnabled,
    cleanupIntervalMinutes: patch.cleanupIntervalMinutes !== undefined
      ? Math.max(5, Math.min(1440, Number(patch.cleanupIntervalMinutes) || 60))
      : current.cleanupIntervalMinutes,
    maxStorageGb: patch.maxStorageGb !== undefined
      ? Math.max(0, Number(patch.maxStorageGb) || 0)
      : current.maxStorageGb,
    defaultTransport: patch.defaultTransport === 'udp' ? 'udp' : (patch.defaultTransport === 'tcp' ? 'tcp' : current.defaultTransport),
    appName: patch.appName ? String(patch.appName).trim().slice(0, 48) : current.appName,
    jwtSecret: current.jwtSecret,
  };
  ensureDir(next.recordingsDir);
  // Test write access
  const probeFile = path.join(next.recordingsDir, `.qvr-write-test-${Date.now()}`);
  fs.writeFileSync(probeFile, 'ok');
  fs.unlinkSync(probeFile);
  writeJsonAtomic(PATHS.settings, next);
  return next;
}

function getPublicSettings() {
  const { jwtSecret, ...pub } = getSettings();
  return pub;
}

function getUsers() {
  return readJson(PATHS.users, []);
}

function saveUsers(users) {
  writeJsonAtomic(PATHS.users, users);
}

function getCameras() {
  return readJson(PATHS.cameras, []);
}

function saveCameras(cameras) {
  writeJsonAtomic(PATHS.cameras, cameras);
}

function getCameraById(id) {
  return getCameras().find((c) => c.id === id) || null;
}

function getRecordingsMeta() {
  return readJson(PATHS.meta, { locked: {}, lastCleanup: null });
}

function saveRecordingsMeta(meta) {
  writeJsonAtomic(PATHS.meta, meta);
}

module.exports = {
  CONFIG_DIR,
  DEFAULT_RECORDINGS_DIR,
  MAX_SEGMENT_MINUTES,
  MIN_SEGMENT_MINUTES,
  ensureDir,
  clampSegmentMinutes,
  clampRetentionDays,
  sanitizeFolderName,
  initStore,
  getSettings,
  getPublicSettings,
  updateSettings,
  getUsers,
  saveUsers,
  getCameras,
  saveCameras,
  getCameraById,
  getRecordingsMeta,
  saveRecordingsMeta,
};
