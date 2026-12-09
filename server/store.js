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
  events: path.join(CONFIG_DIR, 'events.json'),
  audit: path.join(CONFIG_DIR, 'audit.json'),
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

function defaultAlertsConfig() {
  return {
    motionAlertsEnabled: false,
    offlineAlertsEnabled: true,
    cooldownSeconds: 60,
    discordWebhook: '',
    telegramBotToken: '',
    telegramChatId: '',
    ntfyUrl: '',
  };
}

function defaultAiConfig() {
  return {
    enabled: false,
    endpointUrl: '',
    apiKey: '',
    minConfidence: 0.45,
    alertLabels: ['person', 'car', 'truck', 'motorcycle', 'dog', 'cat'],
  };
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
      alerts: { ...defaultAlertsConfig(), ...(existing.alerts || {}) },
      ai: { ...defaultAiConfig(), ...(existing.ai || {}) },
      webrtcEnabled: existing.webrtcEnabled !== false,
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
    alerts: defaultAlertsConfig(),
    ai: defaultAiConfig(),
    webrtcEnabled: true,
    jwtSecret: crypto.randomBytes(48).toString('hex'),
  };
  writeJsonAtomic(PATHS.settings, initial);
  return initial;
}

function updateSettings(patch) {
  const current = getSettings();
  const nextAlerts = patch.alerts
    ? {
        ...current.alerts,
        motionAlertsEnabled: patch.alerts.motionAlertsEnabled !== undefined
          ? Boolean(patch.alerts.motionAlertsEnabled)
          : current.alerts.motionAlertsEnabled,
        offlineAlertsEnabled: patch.alerts.offlineAlertsEnabled !== undefined
          ? Boolean(patch.alerts.offlineAlertsEnabled)
          : current.alerts.offlineAlertsEnabled,
        cooldownSeconds: patch.alerts.cooldownSeconds !== undefined
          ? Math.max(10, Math.min(3600, Number(patch.alerts.cooldownSeconds) || 60))
          : current.alerts.cooldownSeconds,
        discordWebhook: patch.alerts.discordWebhook !== undefined
          ? String(patch.alerts.discordWebhook).trim()
          : current.alerts.discordWebhook,
        telegramBotToken: patch.alerts.telegramBotToken !== undefined
          ? String(patch.alerts.telegramBotToken).trim()
          : current.alerts.telegramBotToken,
        telegramChatId: patch.alerts.telegramChatId !== undefined
          ? String(patch.alerts.telegramChatId).trim()
          : current.alerts.telegramChatId,
        ntfyUrl: patch.alerts.ntfyUrl !== undefined
          ? String(patch.alerts.ntfyUrl).trim()
          : current.alerts.ntfyUrl,
      }
    : current.alerts;

  const nextAi = patch.ai
    ? {
        ...current.ai,
        enabled: patch.ai.enabled !== undefined ? Boolean(patch.ai.enabled) : current.ai.enabled,
        endpointUrl: patch.ai.endpointUrl !== undefined ? String(patch.ai.endpointUrl).trim() : current.ai.endpointUrl,
        apiKey: patch.ai.apiKey !== undefined ? String(patch.ai.apiKey).trim() : current.ai.apiKey,
        minConfidence: patch.ai.minConfidence !== undefined
          ? Math.max(0.1, Math.min(0.95, Number(patch.ai.minConfidence) || 0.45))
          : current.ai.minConfidence,
        alertLabels: Array.isArray(patch.ai.alertLabels)
          ? patch.ai.alertLabels.map((l) => String(l).trim().toLowerCase()).filter(Boolean)
          : current.ai.alertLabels,
      }
    : current.ai;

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
    alerts: nextAlerts,
    ai: nextAi,
    webrtcEnabled: patch.webrtcEnabled !== undefined ? Boolean(patch.webrtcEnabled) : current.webrtcEnabled,
    jwtSecret: current.jwtSecret,
  };
  ensureDir(next.recordingsDir);
  const probeFile = path.join(next.recordingsDir, `.lquid8-write-test-${Date.now()}`);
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

function getEvents() {
  return readJson(PATHS.events, []);
}

function addEvent(event) {
  const events = getEvents();
  events.unshift(event);
  if (events.length > 2000) events.length = 2000;
  writeJsonAtomic(PATHS.events, events);
  return event;
}

function saveEvents(events) {
  writeJsonAtomic(PATHS.events, events);
}

function getAuditLogs() {
  return readJson(PATHS.audit, []);
}

function addAuditLog({ user = 'system', action, detail = '', ip = '' }) {
  const logs = getAuditLogs();
  logs.unshift({
    id: crypto.randomUUID ? crypto.randomUUID() : String(Date.now()),
    timestamp: new Date().toISOString(),
    user,
    action,
    detail,
    ip,
  });
  if (logs.length > 1000) logs.length = 1000;
  writeJsonAtomic(PATHS.audit, logs);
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
  getEvents,
  addEvent,
  saveEvents,
  getAuditLogs,
  addAuditLog,
};
