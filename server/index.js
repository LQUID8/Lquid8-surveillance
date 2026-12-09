const fs = require('fs');
const path = require('path');
const express = require('express');
const cookieParser = require('cookie-parser');
const { v4: uuidv4 } = require('uuid');

const store = require('./store');
const auth = require('./auth');
const profiles = require('./cameraProfiles');
const discovery = require('./discovery');
const engine = require('./ffmpegEngine');
const retention = require('./retention');
const notifications = require('./notifications');
const aiDetector = require('./aiDetector');
const go2rtc = require('./go2rtcManager');

const PORT = Number(process.env.PORT) || 8080;

store.initStore();

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '2mb' }));
app.use(express.text({ type: ['application/sdp', 'text/plain'], limit: '1mb' }));
app.use(cookieParser());

app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    uptime: Math.floor(process.uptime()),
    needsSetup: auth.needsSetup(),
    webrtcAvailable: go2rtc.isReady(),
  });
});

// ============================================================================
// Authentication, 2FA (TOTP), Lockout & Audit Log Routes
// ============================================================================

app.get('/api/auth/status', (req, res) => {
  const needsSetup = auth.needsSetup();
  const user = needsSetup ? null : auth.verifyRequest(req);
  res.json({
    needsSetup,
    authenticated: Boolean(user),
    user,
    appName: store.getPublicSettings().appName,
    webrtcAvailable: go2rtc.isReady(),
  });
});

app.post('/api/auth/setup', async (req, res) => {
  try {
    const { username, password } = req.body || {};
    const admin = await auth.setupInitialAdmin(username, password);
    const token = auth.signToken(admin);
    auth.setAuthCookie(res, token);
    res.json({ ok: true, user: admin });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/auth/login', async (req, res) => {
  try {
    if (auth.needsSetup()) {
      return res.status(400).json({ error: 'First-time setup is required.', needsSetup: true });
    }
    const { username, password, totpCode } = req.body || {};
    const ip = auth.getClientIp(req);
    const result = await auth.authenticate(username, password, totpCode, ip);
    if (result.requires2fa && !result.error) {
      return res.status(200).json({ ok: false, requires2fa: true });
    }
    if (result.error) {
      return res.status(result.locked ? 429 : 401).json({
        error: result.error,
        requires2fa: Boolean(result.requires2fa),
      });
    }
    const token = auth.signToken(result.user);
    auth.setAuthCookie(res, token);
    res.json({ ok: true, user: result.user });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/auth/logout', (req, res) => {
  const user = auth.verifyRequest(req);
  if (user) {
    store.addAuditLog({ user: user.username, action: 'logout', detail: 'Signed out', ip: auth.getClientIp(req) });
  }
  auth.clearAuthCookie(res);
  res.json({ ok: true });
});

app.post('/api/auth/password', auth.requireAuth, async (req, res) => {
  try {
    const { currentPassword, newPassword } = req.body || {};
    await auth.changePassword(req.user.id, currentPassword, newPassword);
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/auth/2fa/setup', auth.requireAuth, (req, res) => {
  try {
    const data = auth.beginTotpSetup(req.user.id);
    res.json({ ok: true, ...data });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/auth/2fa/verify', auth.requireAuth, (req, res) => {
  try {
    auth.confirmTotpSetup(req.user.id, req.body?.code);
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/auth/2fa/disable', auth.requireAuth, (req, res) => {
  try {
    auth.disableTotp(req.user.id, req.body?.password);
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.get('/api/audit', auth.requireAuth, auth.requireAdmin, (_req, res) => {
  res.json({ logs: store.getAuditLogs().slice(0, 200) });
});

app.get('/api/users', auth.requireAuth, auth.requireAdmin, (_req, res) => {
  const users = store.getUsers().map(({ passwordHash, totpSecret, totpPendingSecret, ...u }) => u);
  res.json({ users });
});

app.post('/api/users', auth.requireAuth, auth.requireAdmin, async (req, res) => {
  try {
    const { username, password, role } = req.body || {};
    const created = await auth.createUser(username, password, role);
    store.addAuditLog({ user: req.user.username, action: 'user_created', detail: `Created user ${created.username} (${created.role})`, ip: auth.getClientIp(req) });
    res.json({ ok: true, user: created });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.delete('/api/users/:id', auth.requireAuth, auth.requireAdmin, (req, res) => {
  if (req.params.id === req.user.id) {
    return res.status(400).json({ error: 'You cannot delete your own account.' });
  }
  const users = store.getUsers();
  const target = users.find((u) => u.id === req.params.id);
  const next = users.filter((u) => u.id !== req.params.id);
  if (next.length === users.length) {
    return res.status(404).json({ error: 'User not found.' });
  }
  store.saveUsers(next);
  store.addAuditLog({ user: req.user.username, action: 'user_deleted', detail: `Deleted user ${target?.username || req.params.id}`, ip: auth.getClientIp(req) });
  res.json({ ok: true });
});

// ============================================================================
// Settings, Storage, Alerts & AI Object Detection Routes
// ============================================================================

app.get('/api/settings', auth.requireAuth, (_req, res) => {
  const settings = store.getPublicSettings();
  const disk = retention.getDiskUsage(settings.recordingsDir);
  const meta = store.getRecordingsMeta();
  res.json({
    settings,
    disk,
    lastCleanup: meta.lastCleanup || null,
    maxSegmentMinutes: store.MAX_SEGMENT_MINUTES,
    webrtcAvailable: go2rtc.isReady(),
  });
});

app.put('/api/settings', auth.requireAuth, auth.requireAdmin, (req, res) => {
  try {
    const prev = store.getSettings();
    const updated = store.updateSettings(req.body || {});
    retention.startRetentionScheduler();
    if (
      prev.recordingsDir !== updated.recordingsDir ||
      prev.defaultSegmentMinutes !== updated.defaultSegmentMinutes
    ) {
      for (const cam of store.getCameras()) {
        if (cam.recordingEnabled) engine.restartRecording(cam);
      }
    }
    store.addAuditLog({ user: req.user.username, action: 'settings_updated', detail: 'Updated system/storage/alert settings', ip: auth.getClientIp(req) });
    const { jwtSecret, ...pub } = updated;
    res.json({
      ok: true,
      settings: pub,
      disk: retention.getDiskUsage(pub.recordingsDir),
      webrtcAvailable: go2rtc.isReady(),
    });
  } catch (err) {
    res.status(400).json({ error: `Could not update settings: ${err.message}` });
  }
});

app.post('/api/alerts/test', auth.requireAuth, auth.requireAdmin, async (_req, res) => {
  try {
    const result = await notifications.dispatchAlert({
      key: 'test',
      type: 'test',
      title: 'LQUID8 Surveillance — Test Alert',
      message: `Test notification sent at ${new Date().toLocaleString()}`,
      bypassCooldown: true,
    });
    res.json({ ok: true, result });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/ai/test', auth.requireAuth, auth.requireAdmin, async (req, res) => {
  try {
    const url = req.body?.endpointUrl || store.getSettings().ai?.endpointUrl;
    const result = await aiDetector.testAiEndpoint(url);
    res.json({ ok: true, result });
  } catch (err) {
    res.status(400).json({ error: `AI server unreachable: ${err.message}` });
  }
});

app.get('/api/storage/usage', auth.requireAuth, (_req, res) => {
  const settings = store.getSettings();
  res.json({
    disk: retention.getDiskUsage(settings.recordingsDir),
    lastCleanup: store.getRecordingsMeta().lastCleanup || null,
  });
});

app.get('/api/storage/browse', auth.requireAuth, auth.requireAdmin, (req, res) => {
  try {
    const target = req.query.path ? String(req.query.path) : store.getSettings().recordingsDir;
    res.json(retention.listDirectory(target));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/storage/mkdir', auth.requireAuth, auth.requireAdmin, (req, res) => {
  try {
    const { parentPath, folderName } = req.body || {};
    if (!parentPath || !folderName) {
      return res.status(400).json({ error: 'parentPath and folderName are required.' });
    }
    const created = retention.createSubdirectory(parentPath, folderName);
    res.json({ ok: true, path: created });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/storage/cleanup', auth.requireAuth, auth.requireAdmin, (req, res) => {
  const summary = retention.runRetentionCleanup();
  store.addAuditLog({ user: req.user.username, action: 'manual_cleanup', detail: `Removed ${summary.deletedFiles} expired files`, ip: auth.getClientIp(req) });
  res.json({
    ok: true,
    summary,
    disk: retention.getDiskUsage(store.getSettings().recordingsDir),
  });
});

// ============================================================================
// Camera Brand Profiles & Network Discovery Routes
// ============================================================================

app.get('/api/profiles', auth.requireAuth, (_req, res) => {
  res.json({ profiles: profiles.CAMERA_PROFILES });
});

app.post('/api/profiles/build-url', auth.requireAuth, (req, res) => {
  const { brand, ip, port, username, password, channel } = req.body || {};
  res.json(profiles.buildStreamUrls(brand, { ip, port, username, password, channel }));
});

app.get('/api/discovery/subnets', auth.requireAuth, (_req, res) => {
  res.json({ subnets: discovery.getLocalSubnets() });
});

app.post('/api/discovery/scan', auth.requireAuth, async (req, res) => {
  try {
    const { subnet, includeSubnetScan = true } = req.body || {};
    const devices = await discovery.scanNetwork({ subnet, includeSubnetScan });
    const existingIps = new Set(store.getCameras().map((c) => c.ip));
    const enriched = devices.map((d) => ({
      ...d,
      alreadyAdded: existingIps.has(d.ip),
    }));
    res.json({ ok: true, devices: enriched });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/discovery/onvif-probe', auth.requireAuth, async (req, res) => {
  try {
    const { ip, onvifPort, xaddr, username, password } = req.body || {};
    const info = await discovery.probeOnvifDevice({ ip, onvifPort, xaddr, username, password });
    res.json({ ok: true, info });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// ============================================================================
// Cameras CRUD, WebRTC, Zones, Snapshots & PTZ + Presets
// ============================================================================

function sanitizeCameraForClient(cam) {
  return {
    ...cam,
    runtime: engine.getCameraRuntimeStatus(cam.id),
  };
}

app.get('/api/cameras', auth.requireAuth, (_req, res) => {
  const cameras = store.getCameras().map(sanitizeCameraForClient);
  res.json({ cameras });
});

app.post('/api/cameras/probe', auth.requireAuth, async (req, res) => {
  const { streamUrl, transport } = req.body || {};
  const result = await engine.probeStream(streamUrl, transport || 'tcp');
  res.json(result);
});

app.post('/api/cameras', auth.requireAuth, auth.requireAdmin, (req, res) => {
  try {
    const body = req.body || {};
    const name = String(body.name || '').trim();
    const streamUrl = String(body.streamUrl || '').trim();
    if (!name) return res.status(400).json({ error: 'Camera name is required.' });
    if (!streamUrl) return res.status(400).json({ error: 'Stream URL is required.' });

    const settings = store.getSettings();
    const cam = {
      id: uuidv4(),
      name,
      brand: body.brand || 'onvif',
      ip: String(body.ip || '').trim(),
      port: Number(body.port) || 554,
      onvifPort: Number(body.onvifPort) || 80,
      onvifXAddr: String(body.onvifXAddr || '').trim(),
      onvifPtzUrl: String(body.onvifPtzUrl || '').trim(),
      onvifProfileToken: String(body.onvifProfileToken || '').trim(),
      username: String(body.username || ''),
      password: String(body.password || ''),
      channel: Math.max(1, Number(body.channel) || 1),
      protocol: body.protocol || 'rtsp',
      transport: body.transport === 'udp' ? 'udp' : 'tcp',
      streamUrl,
      subStreamUrl: String(body.subStreamUrl || '').trim(),
      recordingEnabled: body.recordingEnabled !== false,
      recordingMode: ['continuous', 'manual', 'scheduled'].includes(body.recordingMode)
        ? body.recordingMode
        : 'continuous',
      segmentMinutes: store.clampSegmentMinutes(
        body.segmentMinutes !== undefined ? body.segmentMinutes : settings.defaultSegmentMinutes,
        settings.defaultSegmentMinutes
      ),
      retentionDays: body.retentionDays ? store.clampRetentionDays(body.retentionDays) : null,
      saveSubdir: body.saveSubdir ? store.sanitizeFolderName(body.saveSubdir) : store.sanitizeFolderName(name),
      schedule: body.schedule || { days: [0, 1, 2, 3, 4, 5, 6], startTime: '00:00', endTime: '23:59' },
      ptzEnabled: Boolean(body.ptzEnabled),
      audioEnabled: body.audioEnabled !== false,
      motionEnabled: body.motionEnabled !== false,
      motionSensitivity: Number(body.motionSensitivity) || 0.022,
      motionZone: body.motionZone || null,
      privacyMasks: Array.isArray(body.privacyMasks) ? body.privacyMasks : [],
      createdAt: new Date().toISOString(),
    };

    const cameras = store.getCameras();
    cameras.push(cam);
    store.saveCameras(cameras);
    engine.syncAllRecorders();
    go2rtc.syncStreams();
    store.addAuditLog({ user: req.user.username, action: 'camera_added', detail: `Added camera ${cam.name}`, ip: auth.getClientIp(req) });

    res.json({ ok: true, camera: sanitizeCameraForClient(cam) });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.put('/api/cameras/:id', auth.requireAuth, auth.requireAdmin, (req, res) => {
  const cameras = store.getCameras();
  const idx = cameras.findIndex((c) => c.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'Camera not found.' });

  const body = req.body || {};
  const prev = cameras[idx];
  const updated = {
    ...prev,
    name: body.name !== undefined ? String(body.name).trim() || prev.name : prev.name,
    brand: body.brand !== undefined ? body.brand : prev.brand,
    ip: body.ip !== undefined ? String(body.ip).trim() : prev.ip,
    port: body.port !== undefined ? Number(body.port) || 554 : prev.port,
    onvifPort: body.onvifPort !== undefined ? Number(body.onvifPort) || 80 : prev.onvifPort,
    onvifXAddr: body.onvifXAddr !== undefined ? String(body.onvifXAddr).trim() : prev.onvifXAddr,
    onvifPtzUrl: body.onvifPtzUrl !== undefined ? String(body.onvifPtzUrl).trim() : prev.onvifPtzUrl,
    onvifProfileToken: body.onvifProfileToken !== undefined ? String(body.onvifProfileToken).trim() : prev.onvifProfileToken,
    username: body.username !== undefined ? String(body.username) : prev.username,
    password: body.password !== undefined ? String(body.password) : prev.password,
    channel: body.channel !== undefined ? Math.max(1, Number(body.channel) || 1) : prev.channel,
    protocol: body.protocol !== undefined ? body.protocol : prev.protocol,
    transport: body.transport === 'udp' ? 'udp' : (body.transport === 'tcp' ? 'tcp' : prev.transport),
    streamUrl: body.streamUrl !== undefined ? String(body.streamUrl).trim() || prev.streamUrl : prev.streamUrl,
    subStreamUrl: body.subStreamUrl !== undefined ? String(body.subStreamUrl).trim() : prev.subStreamUrl,
    recordingEnabled: body.recordingEnabled !== undefined ? Boolean(body.recordingEnabled) : prev.recordingEnabled,
    recordingMode: ['continuous', 'manual', 'scheduled'].includes(body.recordingMode)
      ? body.recordingMode
      : prev.recordingMode,
    segmentMinutes: body.segmentMinutes !== undefined
      ? store.clampSegmentMinutes(body.segmentMinutes, prev.segmentMinutes)
      : prev.segmentMinutes,
    retentionDays: body.retentionDays !== undefined
      ? (body.retentionDays ? store.clampRetentionDays(body.retentionDays) : null)
      : prev.retentionDays,
    saveSubdir: body.saveSubdir !== undefined
      ? store.sanitizeFolderName(body.saveSubdir || prev.name)
      : prev.saveSubdir,
    schedule: body.schedule !== undefined ? body.schedule : prev.schedule,
    ptzEnabled: body.ptzEnabled !== undefined ? Boolean(body.ptzEnabled) : prev.ptzEnabled,
    audioEnabled: body.audioEnabled !== undefined ? Boolean(body.audioEnabled) : prev.audioEnabled,
    motionEnabled: body.motionEnabled !== undefined ? Boolean(body.motionEnabled) : (prev.motionEnabled !== false),
    motionSensitivity: body.motionSensitivity !== undefined ? (Number(body.motionSensitivity) || 0.022) : (prev.motionSensitivity || 0.022),
    motionZone: body.motionZone !== undefined ? body.motionZone : (prev.motionZone || null),
    privacyMasks: body.privacyMasks !== undefined ? (Array.isArray(body.privacyMasks) ? body.privacyMasks : []) : (prev.privacyMasks || []),
  };

  cameras[idx] = updated;
  store.saveCameras(cameras);

  engine.stopLiveStream(updated.id);
  engine.restartRecording(updated);
  go2rtc.syncStreams();
  store.addAuditLog({ user: req.user.username, action: 'camera_updated', detail: `Updated camera ${updated.name}`, ip: auth.getClientIp(req) });

  res.json({ ok: true, camera: sanitizeCameraForClient(updated) });
});

app.delete('/api/cameras/:id', auth.requireAuth, auth.requireAdmin, (req, res) => {
  const cameras = store.getCameras();
  const target = cameras.find((c) => c.id === req.params.id);
  const next = cameras.filter((c) => c.id !== req.params.id);
  if (next.length === cameras.length) {
    return res.status(404).json({ error: 'Camera not found.' });
  }
  engine.stopRecording(req.params.id);
  engine.stopLiveStream(req.params.id);
  store.saveCameras(next);
  store.addAuditLog({ user: req.user.username, action: 'camera_deleted', detail: `Deleted camera ${target?.name || req.params.id}`, ip: auth.getClientIp(req) });
  res.json({ ok: true });
});

app.post('/api/cameras/:id/record/start', auth.requireAuth, (req, res) => {
  const cam = store.getCameraById(req.params.id);
  if (!cam) return res.status(404).json({ error: 'Camera not found.' });
  engine.startRecording(cam, { manual: true });
  res.json({ ok: true, runtime: engine.getCameraRuntimeStatus(cam.id) });
});

app.post('/api/cameras/:id/record/stop', auth.requireAuth, (req, res) => {
  const cam = store.getCameraById(req.params.id);
  if (!cam) return res.status(404).json({ error: 'Camera not found.' });
  engine.stopRecording(cam.id);
  res.json({ ok: true, runtime: engine.getCameraRuntimeStatus(cam.id) });
});

app.post('/api/cameras/:id/live/start', auth.requireAuth, (req, res) => {
  const cam = store.getCameraById(req.params.id);
  if (!cam) return res.status(404).json({ error: 'Camera not found.' });
  const quality = req.body?.quality === 'sub' ? 'sub' : 'main';
  const stream = engine.startLiveStream(cam, quality);
  res.json({
    ok: true,
    playlist: stream.playlist,
    quality,
    shared: Boolean(stream.shared),
    webrtcAvailable: go2rtc.isReady(),
  });
});

app.post('/api/cameras/:id/live/stop', auth.requireAuth, (req, res) => {
  engine.stopLiveStream(req.params.id);
  res.json({ ok: true });
});

// Ultra-low-latency WebRTC SDP exchange (supports Two-Way Audio via go2rtc)
app.post('/api/cameras/:id/webrtc', auth.requireAuth, async (req, res) => {
  const cam = store.getCameraById(req.params.id);
  if (!cam) return res.status(404).json({ error: 'Camera not found.' });
  try {
    const quality = req.query.quality === 'sub' ? 'sub' : 'main';
    const sdpOffer = typeof req.body === 'string' ? req.body : (req.body?.sdp || '');
    const sdpAnswer = await go2rtc.exchangeWebRtcOffer(cam, quality, sdpOffer);
    res.setHeader('Content-Type', 'application/sdp');
    res.send(sdpAnswer);
  } catch (err) {
    res.status(503).json({ error: err.message });
  }
});

async function handleSnapshot(req, res) {
  const cam = store.getCameraById(req.params.id);
  if (!cam) return res.status(404).json({ error: 'Camera not found.' });
  try {
    const snap = await engine.captureSnapshot(cam);
    res.setHeader('Content-Type', 'image/jpeg');
    res.setHeader('Content-Disposition', `inline; filename="${snap.filename}"`);
    fs.createReadStream(snap.filePath).pipe(res);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}

app.get('/api/cameras/:id/snapshot', auth.requireAuth, handleSnapshot);
app.post('/api/cameras/:id/snapshot', auth.requireAuth, handleSnapshot);

app.post('/api/cameras/:id/ptz', auth.requireAuth, async (req, res) => {
  const cam = store.getCameraById(req.params.id);
  if (!cam) return res.status(404).json({ error: 'Camera not found.' });
  try {
    const { action, speed } = req.body || {};
    const result = await discovery.sendPtzCommand(cam, action, speed);
    if (action !== 'stop') {
      store.addAuditLog({ user: req.user.username, action: 'ptz_move', detail: `${cam.name}: ${action}`, ip: auth.getClientIp(req) });
    }
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: `PTZ command failed: ${err.message}` });
  }
});

app.get('/api/cameras/:id/ptz/presets', auth.requireAuth, async (req, res) => {
  const cam = store.getCameraById(req.params.id);
  if (!cam) return res.status(404).json({ error: 'Camera not found.' });
  try {
    const presets = await discovery.getPtzPresets(cam);
    res.json({ ok: true, presets });
  } catch (err) {
    res.status(400).json({ error: `Could not load presets: ${err.message}`, presets: [] });
  }
});

app.post('/api/cameras/:id/ptz/presets', auth.requireAuth, async (req, res) => {
  const cam = store.getCameraById(req.params.id);
  if (!cam) return res.status(404).json({ error: 'Camera not found.' });
  try {
    const result = await discovery.setPtzPreset(cam, req.body?.name);
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: `Could not save preset: ${err.message}` });
  }
});

app.post('/api/cameras/:id/ptz/preset', auth.requireAuth, async (req, res) => {
  const cam = store.getCameraById(req.params.id);
  if (!cam) return res.status(404).json({ error: 'Camera not found.' });
  try {
    const { presetToken } = req.body || {};
    const result = await discovery.gotoPtzPreset(cam, presetToken);
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: `PTZ preset failed: ${err.message}` });
  }
});

app.delete('/api/cameras/:id/ptz/presets/:token', auth.requireAuth, async (req, res) => {
  const cam = store.getCameraById(req.params.id);
  if (!cam) return res.status(404).json({ error: 'Camera not found.' });
  try {
    const result = await discovery.removePtzPreset(cam, req.params.token);
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: `Could not remove preset: ${err.message}` });
  }
});

// ============================================================================
// Motion, AI Object & Health Events API
// ============================================================================

app.get('/api/events', auth.requireAuth, (req, res) => {
  let events = store.getEvents();
  const { cameraId, date, label } = req.query;
  if (cameraId && cameraId !== 'all') {
    events = events.filter((e) => e.cameraId === cameraId);
  }
  if (date && date !== 'all') {
    events = events.filter((e) => e.date === date);
  }
  if (label && label !== 'all') {
    const target = String(label).toLowerCase();
    events = events.filter((e) => Array.isArray(e.labels) && e.labels.includes(target));
  }
  res.json({ events: events.slice(0, 300) });
});

app.get('/api/events/snapshot', auth.requireAuth, (req, res) => {
  try {
    const rel = String(req.query.path || '');
    if (!rel) return res.status(404).end();
    const full = retention.resolveRecordingPath(rel);
    if (!fs.existsSync(full)) return res.status(404).end();
    res.sendFile(full);
  } catch {
    res.status(400).end();
  }
});

// ============================================================================
// Recordings List, Playback (HTTP Range), Clip Trimmer, Lock & Delete
// ============================================================================

app.get('/api/recordings', auth.requireAuth, (req, res) => {
  let clips = retention.scanAllRecordings();
  const { cameraId, date } = req.query;
  if (cameraId && cameraId !== 'all') {
    clips = clips.filter((c) => c.cameraId === cameraId || c.cameraFolder === cameraId);
  }
  const availableDates = Array.from(new Set(clips.map((c) => c.date))).sort().reverse();
  if (date && date !== 'all') {
    clips = clips.filter((c) => c.date === date);
  }
  res.json({ clips, availableDates });
});

function decodeClipId(id) {
  const relPath = Buffer.from(String(id), 'base64url').toString('utf8');
  return { relPath, fullPath: retention.resolveRecordingPath(relPath) };
}

app.get('/api/recordings/stream/:id', auth.requireAuth, (req, res) => {
  try {
    const { fullPath } = decodeClipId(req.params.id);
    if (!fs.existsSync(fullPath)) return res.status(404).end();
    const stat = fs.statSync(fullPath);
    const fileSize = stat.size;
    const range = req.headers.range;

    if (range) {
      const [startStr, endStr] = range.replace(/bytes=/, '').split('-');
      const start = parseInt(startStr, 10);
      const end = endStr ? parseInt(endStr, 10) : fileSize - 1;
      const chunkSize = end - start + 1;
      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${end}/${fileSize}`,
        'Accept-Ranges': 'bytes',
        'Content-Length': chunkSize,
        'Content-Type': 'video/mp4',
      });
      fs.createReadStream(fullPath, { start, end }).pipe(res);
    } else {
      res.writeHead(200, {
        'Content-Length': fileSize,
        'Content-Type': 'video/mp4',
        'Accept-Ranges': 'bytes',
      });
      fs.createReadStream(fullPath).pipe(res);
    }
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.get('/api/recordings/download/:id', auth.requireAuth, (req, res) => {
  try {
    const { fullPath } = decodeClipId(req.params.id);
    if (!fs.existsSync(fullPath)) return res.status(404).json({ error: 'File not found.' });
    res.download(fullPath);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.get('/api/recordings/trim/:id', auth.requireAuth, async (req, res) => {
  try {
    const { relPath, fullPath } = decodeClipId(req.params.id);
    if (!fs.existsSync(fullPath)) return res.status(404).json({ error: 'Recording not found.' });
    const startSec = Number(req.query.start) || 0;
    const durationSec = Number(req.query.duration) || 30;
    const { outPath, outName } = await engine.trimRecording(fullPath, startSec, durationSec);
    store.addAuditLog({ user: req.user.username, action: 'clip_trimmed', detail: `${relPath} (${startSec}s +${durationSec}s)`, ip: auth.getClientIp(req) });
    res.download(outPath, outName, () => {
      try { fs.unlinkSync(outPath); } catch {}
    });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/recordings/:id/lock', auth.requireAuth, (req, res) => {
  try {
    const { relPath } = decodeClipId(req.params.id);
    const locked = retention.toggleLockRecording(relPath, Boolean(req.body?.locked));
    res.json({ ok: true, locked });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.delete('/api/recordings/:id', auth.requireAuth, auth.requireAdmin, (req, res) => {
  try {
    const { relPath } = decodeClipId(req.params.id);
    retention.deleteRecording(relPath);
    store.addAuditLog({ user: req.user.username, action: 'clip_deleted', detail: relPath, ip: auth.getClientIp(req) });
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// ============================================================================
// Live HLS Segment Serving & Static Frontend Assets
// ============================================================================

app.use('/streams/:cameraId/:quality', auth.requireAuth, (req, res, next) => {
  engine.touchLiveStream(req.params.cameraId, req.params.quality);
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  express.static(path.join(engine.STREAMS_DIR, req.params.cameraId, req.params.quality))(req, res, next);
});

app.get('/vendor/hls.min.js', (_req, res) => {
  const hlsPath = path.join(__dirname, '..', 'node_modules', 'hls.js', 'dist', 'hls.min.js');
  if (fs.existsSync(hlsPath)) {
    res.sendFile(hlsPath);
  } else {
    res.status(404).send('// hls.js not installed');
  }
});

app.use(express.static(path.join(__dirname, '..', 'public')));

app.get('*', (_req, res) => {
  res.sendFile(path.join(__dirname, '..', 'public', 'index.html'));
});

const server = app.listen(PORT, '0.0.0.0', () => {
  console.log(`[LQUID8 Surveillance] Listening on http://0.0.0.0:${PORT}`);
  go2rtc.start();
  engine.startEngineLoop();
  retention.startRetentionScheduler();
});

function gracefulShutdown() {
  console.log('[LQUID8 Surveillance] Shutting down cleanly...');
  retention.stopRetentionScheduler();
  engine.shutdownAll();
  go2rtc.stop();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000);
}

process.on('SIGINT', gracefulShutdown);
process.on('SIGTERM', gracefulShutdown);
