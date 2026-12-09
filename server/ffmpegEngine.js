const fs = require('fs');
const path = require('path');
const { spawn, execFile } = require('child_process');
const { v4: uuidv4 } = require('uuid');
const store = require('./store');
const notifications = require('./notifications');
const aiDetector = require('./aiDetector');

const STREAMS_DIR = path.resolve(process.env.STREAMS_DIR || '/tmp/lquid8-streams');

const recorders = new Map();
const liveStreams = new Map();
const cameraHealth = new Map();
const lastMotionAt = new Map();
let motionBusy = false;

function ensureCleanDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function getLocalDateKey(ts = Date.now()) {
  const d = new Date(ts);
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

function getInputArgs(url, transport = 'tcp') {
  const args = ['-hide_banner', '-loglevel', 'warning'];
  if (/^rtsps?:\/\//i.test(url)) {
    args.push('-rtsp_transport', transport === 'udp' ? 'udp' : 'tcp');
  }
  args.push('-fflags', '+genpts+discardcorrupt', '-use_wallclock_as_timestamps', '1', '-i', url);
  return args;
}

function buildPrivacyDrawboxes(masks) {
  if (!Array.isArray(masks) || masks.length === 0) return '';
  return masks
    .filter((m) => m && m.w > 0.01 && m.h > 0.01)
    .map((m) => {
      const x = Math.max(0, Math.min(1, Number(m.x) || 0)).toFixed(4);
      const y = Math.max(0, Math.min(1, Number(m.y) || 0)).toFixed(4);
      const w = Math.max(0.01, Math.min(1, Number(m.w) || 0.1)).toFixed(4);
      const h = Math.max(0.01, Math.min(1, Number(m.h) || 0.1)).toFixed(4);
      return `drawbox=x=iw*${x}:y=ih*${y}:w=iw*${w}:h=ih*${h}:color=black@1:t=fill`;
    })
    .join(',');
}

function buildMotionFilter(camera) {
  const sensitivity = Math.max(0.005, Math.min(0.2, Number(camera.motionSensitivity) || 0.022));
  const chain = ['fps=1'];
  const maskFilter = buildPrivacyDrawboxes(camera.privacyMasks);
  if (maskFilter) chain.push(maskFilter);

  const z = camera.motionZone;
  if (z && Number(z.w) > 0.05 && Number(z.h) > 0.05 && (Number(z.w) < 0.99 || Number(z.h) < 0.99)) {
    const x = Math.max(0, Math.min(0.95, Number(z.x) || 0)).toFixed(4);
    const y = Math.max(0, Math.min(0.95, Number(z.y) || 0)).toFixed(4);
    const w = Math.max(0.05, Math.min(1 - Number(x), Number(z.w))).toFixed(4);
    const h = Math.max(0.05, Math.min(1 - Number(y), Number(z.h))).toFixed(4);
    chain.push(`crop=iw*${w}:ih*${h}:iw*${x}:ih*${y}`);
  }

  chain.push('scale=320:-1');
  chain.push(`select='gt(scene,${sensitivity})'`);
  return chain.join(',');
}

function probeStream(url, transport = 'tcp') {
  return new Promise((resolve) => {
    if (!url) {
      return resolve({ ok: false, error: 'Stream URL is empty.' });
    }
    const args = ['-v', 'error', '-print_format', 'json', '-show_streams', '-show_format'];
    if (/^rtsps?:\/\//i.test(url)) {
      args.push('-rtsp_transport', transport === 'udp' ? 'udp' : 'tcp');
    }
    args.push(url);

    execFile('ffprobe', args, { timeout: 12000 }, (err, stdout, stderr) => {
      if (err) {
        return resolve({
          ok: false,
          error: stderr?.trim() || err.message || 'Unable to connect to camera stream.',
        });
      }
      try {
        const info = JSON.parse(stdout);
        const video = (info.streams || []).find((s) => s.codec_type === 'video');
        const audio = (info.streams || []).find((s) => s.codec_type === 'audio');
        let fps = '';
        if (video?.avg_frame_rate && video.avg_frame_rate.includes('/')) {
          const [n, d] = video.avg_frame_rate.split('/').map(Number);
          if (d > 0) fps = `${Math.round(n / d)} fps`;
        }
        resolve({
          ok: true,
          videoCodec: video?.codec_name || 'unknown',
          width: video?.width || 0,
          height: video?.height || 0,
          resolution: video?.width && video?.height ? `${video.width}×${video.height}` : '',
          fps,
          audioCodec: audio?.codec_name || null,
          format: info.format?.format_name || '',
        });
      } catch {
        resolve({ ok: false, error: 'Invalid probe response from stream.' });
      }
    });
  });
}

function getLiveDir(cameraId, quality = 'main') {
  return path.join(STREAMS_DIR, cameraId, quality === 'sub' ? 'sub' : 'main');
}

function getMotionDir(cameraId) {
  return path.join(STREAMS_DIR, cameraId, 'motion');
}

function getCameraRecordingsDir(camera) {
  const settings = store.getSettings();
  const folder = store.sanitizeFolderName(camera.saveSubdir || camera.name || camera.id);
  return path.join(settings.recordingsDir, folder);
}

function getTodayFolder(baseDir) {
  const dateKey = getLocalDateKey();
  const dir = path.join(baseDir, dateKey);
  ensureCleanDir(dir);
  return { dir, dateKey };
}

function isWithinSchedule(camera) {
  if (camera.recordingMode !== 'scheduled') return true;
  const sched = camera.schedule || {};
  const days = Array.isArray(sched.days) ? sched.days : [0, 1, 2, 3, 4, 5, 6];
  const now = new Date();
  if (!days.includes(now.getDay())) return false;

  const hh = String(now.getHours()).padStart(2, '0');
  const mm = String(now.getMinutes()).padStart(2, '0');
  const cur = `${hh}:${mm}`;
  const start = sched.startTime || '00:00';
  const end = sched.endTime || '23:59';
  if (start <= end) {
    return cur >= start && cur <= end;
  }
  return cur >= start || cur <= end;
}

function updateHealth(cameraId, patch) {
  const prev = cameraHealth.get(cameraId) || {
    online: false,
    videoCodec: '',
    resolution: '',
    fps: '',
    connectedAt: null,
    offlineSince: null,
    offlineAlertSent: false,
    reconnectCount: 0,
    lastError: '',
  };
  const next = { ...prev, ...patch };
  cameraHealth.set(cameraId, next);
  return next;
}

function startRecording(camera, { manual = false } = {}) {
  const existing = recorders.get(camera.id);
  if (existing && existing.proc && !existing.proc.killed) {
    return existing;
  }

  const settings = store.getSettings();
  const segmentMinutes = store.clampSegmentMinutes(
    camera.segmentMinutes !== undefined ? camera.segmentMinutes : settings.defaultSegmentMinutes,
    15
  );
  const segmentSeconds = segmentMinutes * 60;

  const baseDir = getCameraRecordingsDir(camera);
  const { dir: dayDir, dateKey } = getTodayFolder(baseDir);
  const outPattern = path.join(dayDir, '%Y-%m-%d_%H-%M-%S.mp4');

  const hlsDir = getLiveDir(camera.id, 'main');
  try { fs.rmSync(hlsDir, { recursive: true, force: true }); } catch {}
  ensureCleanDir(hlsDir);
  const playlistPath = path.join(hlsDir, 'index.m3u8');
  const hlsSegPattern = path.join(hlsDir, 'seg_%05d.ts');

  const motionDir = getMotionDir(camera.id);
  try { fs.rmSync(motionDir, { recursive: true, force: true }); } catch {}
  ensureCleanDir(motionDir);

  const state = {
    cameraId: camera.id,
    status: 'connecting',
    manual,
    segmentMinutes,
    dateKey,
    startedAt: new Date().toISOString(),
    startedMs: Date.now(),
    lastError: '',
    retryTimer: null,
    proc: null,
    stopping: false,
  };
  recorders.set(camera.id, state);

  probeStream(camera.streamUrl, camera.transport || settings.defaultTransport || 'tcp').then((probe) => {
    const current = recorders.get(camera.id);
    if (!current || current !== state || current.stopping) return;

    if (!probe.ok) {
      current.status = 'reconnecting';
      current.lastError = probe.error;
      const h = updateHealth(camera.id, {
        online: false,
        connectedAt: null,
        offlineSince: cameraHealth.get(camera.id)?.offlineSince || Date.now(),
        lastError: probe.error,
        reconnectCount: (cameraHealth.get(camera.id)?.reconnectCount || 0) + 1,
      });
      checkOfflineAlert(camera, h);
      current.retryTimer = setTimeout(() => {
        if (!current.stopping) {
          recorders.delete(camera.id);
          const fresh = store.getCameraById(camera.id);
          if (fresh && ((fresh.recordingEnabled && isWithinSchedule(fresh)) || current.manual)) {
            startRecording(fresh, { manual: current.manual });
          }
        }
      }, 8000);
      return;
    }

    updateHealth(camera.id, {
      online: true,
      videoCodec: probe.videoCodec,
      resolution: probe.resolution,
      fps: probe.fps,
      connectedAt: Date.now(),
      offlineSince: null,
      offlineAlertSent: false,
      lastError: '',
    });

    const isH264 = probe.videoCodec && probe.videoCodec.toLowerCase() === 'h264';
    const isMjpeg = camera.protocol === 'http-mjpeg';
    const maskFilter = buildPrivacyDrawboxes(camera.privacyMasks);

    const args = [
      ...getInputArgs(camera.streamUrl, camera.transport || settings.defaultTransport || 'tcp'),
    ];

    // Output 1: Segmented MP4 recording (<= 15 min)
    args.push('-map', '0:v:0');
    if (camera.audioEnabled !== false && probe.audioCodec) {
      args.push('-map', '0:a:0', '-c:a', 'aac', '-b:a', '96k', '-ar', '44100');
    } else {
      args.push('-an');
    }
    if (isMjpeg || maskFilter) {
      if (maskFilter) args.push('-vf', maskFilter);
      args.push('-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p');
    } else {
      args.push('-c:v', 'copy');
    }
    args.push(
      '-f', 'segment',
      '-segment_time', String(segmentSeconds),
      '-segment_format', 'mp4',
      '-segment_format_options', 'movflags=+faststart',
      '-reset_timestamps', '1',
      '-strftime', '1',
      outPattern
    );

    // Output 2: Instant Live View HLS (reuses same 1 camera connection)
    args.push('-map', '0:v:0');
    if (camera.audioEnabled !== false && probe.audioCodec) {
      args.push('-map', '0:a:0', '-c:a', 'aac', '-b:a', '96k', '-ar', '44100');
    } else {
      args.push('-an');
    }
    if (isH264 && !isMjpeg && !maskFilter) {
      args.push('-c:v', 'copy');
    } else {
      if (maskFilter) args.push('-vf', maskFilter);
      args.push(
        '-c:v', 'libx264',
        '-preset', 'ultrafast',
        '-tune', 'zerolatency',
        '-pix_fmt', 'yuv420p',
        '-g', '30',
        '-sc_threshold', '0'
      );
    }
    args.push(
      '-f', 'hls',
      '-hls_time', '1',
      '-hls_list_size', '4',
      '-hls_flags', 'delete_segments+append_list+independent_segments+omit_endlist',
      '-hls_segment_filename', hlsSegPattern,
      playlistPath
    );

    // Output 3: Lightweight Motion Detection (1 fps, supports motion zone crop + privacy masks)
    if (camera.motionEnabled !== false) {
      args.push(
        '-map', '0:v:0',
        '-an',
        '-vf', buildMotionFilter(camera),
        '-fps_mode', 'vfr',
        '-q:v', '5',
        path.join(motionDir, 'm_%06d.jpg')
      );
    }

    current.status = 'recording';
    current.startedMs = Date.now();
    const proc = spawn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] });
    current.proc = proc;

    let stderrBuf = '';
    proc.stderr.on('data', (chunk) => {
      stderrBuf = (stderrBuf + chunk.toString()).slice(-1000);
    });

    proc.on('exit', (code) => {
      const cur = recorders.get(camera.id);
      if (!cur || cur.proc !== proc) return;
      cur.proc = null;

      if (cur.stopping) {
        recorders.delete(camera.id);
        return;
      }

      cur.status = 'reconnecting';
      cur.lastError = stderrBuf.trim().split('\n').slice(-2).join(' ') || `FFmpeg exited (${code})`;
      console.error(`[pipeline:${camera.name}] Exited (${code}): ${cur.lastError}`);

      const h = updateHealth(camera.id, {
        online: false,
        connectedAt: null,
        offlineSince: cameraHealth.get(camera.id)?.offlineSince || Date.now(),
        lastError: cur.lastError,
        reconnectCount: (cameraHealth.get(camera.id)?.reconnectCount || 0) + 1,
      });
      checkOfflineAlert(camera, h);

      cur.retryTimer = setTimeout(() => {
        const freshCam = store.getCameraById(camera.id);
        if (!freshCam) {
          recorders.delete(camera.id);
          return;
        }
        if ((freshCam.recordingEnabled && isWithinSchedule(freshCam)) || cur.manual) {
          recorders.delete(camera.id);
          startRecording(freshCam, { manual: cur.manual });
        } else {
          recorders.delete(camera.id);
        }
      }, 8000);
    });
  });

  return state;
}

function checkOfflineAlert(camera, health) {
  if (!health || health.offlineAlertSent || !health.offlineSince) return;
  if (Date.now() - health.offlineSince >= 45000) {
    health.offlineAlertSent = true;
    store.addEvent({
      id: uuidv4(),
      cameraId: camera.id,
      cameraName: camera.name,
      type: 'offline',
      timestamp: Date.now(),
      date: getLocalDateKey(),
      message: health.lastError || 'Camera stream disconnected',
      labels: [],
      snapshotRelPath: null,
    });
    notifications.dispatchAlert({
      key: `offline:${camera.id}`,
      type: 'offline',
      title: `Camera Offline: ${camera.name}`,
      message: `${camera.name} (${camera.ip || 'stream'}) has been unreachable for 45+ seconds.\nError: ${health.lastError || 'Connection lost'}`,
    });
  }
}

function stopRecording(cameraId) {
  const state = recorders.get(cameraId);
  if (!state) return;
  state.stopping = true;
  if (state.retryTimer) {
    clearTimeout(state.retryTimer);
    state.retryTimer = null;
  }
  if (state.proc) {
    try {
      state.proc.kill('SIGINT');
      const p = state.proc;
      setTimeout(() => {
        try { if (!p.killed) p.kill('SIGKILL'); } catch {}
      }, 4000);
    } catch {}
  } else {
    recorders.delete(cameraId);
  }
}

function restartRecording(camera) {
  const wasManual = recorders.get(camera.id)?.manual || false;
  stopRecording(camera.id);
  setTimeout(() => {
    if ((camera.recordingEnabled && isWithinSchedule(camera)) || wasManual) {
      startRecording(camera, { manual: wasManual });
    }
  }, 600);
}

function startLiveStream(camera, quality = 'main') {
  const q = quality === 'sub' && camera.subStreamUrl ? 'sub' : 'main';
  const playlist = `/streams/${camera.id}/${q}/index.m3u8`;

  const activeRec = recorders.get(camera.id);
  if (q === 'main' && activeRec && !activeRec.stopping) {
    return { key: `${camera.id}:main`, dir: getLiveDir(camera.id, 'main'), playlist, shared: true };
  }

  const key = `${camera.id}:${q}`;
  const existing = liveStreams.get(key);
  if (existing) {
    existing.lastAccess = Date.now();
    if (existing.proc && !existing.proc.killed) {
      return { key, dir: existing.dir, playlist };
    }
  }

  const sourceUrl = q === 'sub' ? camera.subStreamUrl : camera.streamUrl;
  const dir = getLiveDir(camera.id, q);
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  ensureCleanDir(dir);

  const playlistPath = path.join(dir, 'index.m3u8');
  const segmentPattern = path.join(dir, 'seg_%05d.ts');

  const entry = {
    key,
    cameraId: camera.id,
    quality: q,
    dir,
    status: 'starting',
    lastError: '',
    lastAccess: Date.now(),
    proc: null,
    transcodeFallback: false,
  };
  liveStreams.set(key, entry);

  const spawnHls = (forceTranscode) => {
    const maskFilter = buildPrivacyDrawboxes(camera.privacyMasks);
    const args = [...getInputArgs(sourceUrl, camera.transport || 'tcp')];
    if (forceTranscode || camera.protocol === 'http-mjpeg' || maskFilter) {
      if (maskFilter) args.push('-vf', maskFilter);
      args.push(
        '-c:v', 'libx264',
        '-preset', 'ultrafast',
        '-tune', 'zerolatency',
        '-pix_fmt', 'yuv420p',
        '-g', '30',
        '-sc_threshold', '0'
      );
    } else {
      args.push('-c:v', 'copy');
    }

    if (camera.audioEnabled !== false) {
      args.push('-c:a', 'aac', '-b:a', '96k', '-ar', '44100');
    } else {
      args.push('-an');
    }

    args.push(
      '-f', 'hls',
      '-hls_time', '1',
      '-hls_list_size', '4',
      '-hls_flags', 'delete_segments+append_list+independent_segments+omit_endlist',
      '-hls_segment_filename', segmentPattern,
      playlistPath
    );

    const proc = spawn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] });
    entry.proc = proc;
    entry.status = 'running';

    let stderrBuf = '';
    proc.stderr.on('data', (chunk) => {
      stderrBuf = (stderrBuf + chunk.toString()).slice(-1000);
    });

    proc.on('exit', (code) => {
      const current = liveStreams.get(key);
      if (!current || current.proc !== proc) return;
      current.proc = null;

      if (code !== 0 && stderrBuf) {
        console.error(`[live:${camera.name}:${q}] FFmpeg exited (${code}): ${stderrBuf.trim()}`);
      }
      if (code !== 0 && !current.transcodeFallback && Date.now() - current.lastAccess < 30000) {
        current.transcodeFallback = true;
        current.status = 'transcoding';
        spawnHls(true);
        return;
      }

      current.status = 'stopped';
      if (stderrBuf) {
        current.lastError = stderrBuf.trim().split('\n').slice(-2).join(' ');
      }
    });
  };

  probeStream(sourceUrl, camera.transport || 'tcp').then((info) => {
    const current = liveStreams.get(key);
    if (!current || current !== entry) return;
    if (info.ok && q === 'main') {
      updateHealth(camera.id, {
        online: true,
        videoCodec: info.videoCodec,
        resolution: info.resolution,
        fps: info.fps,
      });
    }
    const needTranscode = !info.ok || (info.videoCodec && info.videoCodec.toLowerCase() !== 'h264');
    if (needTranscode) {
      entry.transcodeFallback = true;
      entry.status = 'transcoding';
    }
    spawnHls(needTranscode);
  });

  return { key, dir, playlist };
}

function touchLiveStream(cameraId, quality = 'main') {
  const entry = liveStreams.get(`${cameraId}:${quality}`);
  if (entry) entry.lastAccess = Date.now();
}

function stopLiveStream(cameraId, quality = null) {
  for (const [key, entry] of liveStreams.entries()) {
    if (entry.cameraId === cameraId && (!quality || entry.quality === quality)) {
      if (entry.proc) {
        try { entry.proc.kill('SIGTERM'); } catch {}
      }
      liveStreams.delete(key);
      try { fs.rmSync(entry.dir, { recursive: true, force: true }); } catch {}
    }
  }
}

// ============================================================================
// Motion Event + AI Object Detection Pipeline
// ============================================================================

async function processMotionFrames() {
  if (motionBusy) return;
  motionBusy = true;
  try {
    const cameras = store.getCameras();
    const settings = store.getSettings();
    const now = Date.now();

    for (const cam of cameras) {
      const motionDir = getMotionDir(cam.id);
      if (!fs.existsSync(motionDir)) continue;

      let files = [];
      try {
        files = fs.readdirSync(motionDir).filter((f) => f.endsWith('.jpg')).sort();
      } catch {
        continue;
      }
      if (files.length === 0) continue;

      const lastTs = lastMotionAt.get(cam.id) || 0;
      const latestFile = files[files.length - 1];
      const latestPath = path.join(motionDir, latestFile);

      if (now - lastTs >= 15000) {
        lastMotionAt.set(cam.id, now);
        const eventsDir = path.join(getCameraRecordingsDir(cam), 'events');
        ensureCleanDir(eventsDir);
        const tsLabel = new Date(now).toISOString().replace(/[:.]/g, '-');
        const destFile = `motion_${tsLabel}.jpg`;
        const destPath = path.join(eventsDir, destFile);

        try {
          fs.copyFileSync(latestPath, destPath);
          const relPath = path.relative(settings.recordingsDir, destPath).replace(/\\/g, '/');

          // Run AI Object Detection if configured
          const aiRes = await aiDetector.detectObjects(destPath);
          const labels = aiRes.labels || [];
          const detections = aiRes.detections || [];

          store.addEvent({
            id: uuidv4(),
            cameraId: cam.id,
            cameraName: cam.name,
            type: 'motion',
            timestamp: now,
            date: getLocalDateKey(now),
            labels,
            detections,
            snapshotRelPath: relPath,
          });

          // If AI is enabled, only alert when a watched object label matched
          const shouldAlert = !aiRes.enabled || (aiRes.matchedAlertLabels && aiRes.matchedAlertLabels.length > 0);
          if (shouldAlert) {
            const labelSummary = aiRes.enabled && aiRes.matchedAlertLabels.length > 0
              ? ` (${aiRes.matchedAlertLabels.join(', ')})`
              : '';
            notifications.dispatchAlert({
              key: `motion:${cam.id}`,
              type: 'motion',
              title: `Motion${labelSummary}: ${cam.name}`,
              message: `Detected on ${cam.name} at ${new Date(now).toLocaleTimeString()}${labelSummary}`,
              imagePath: destPath,
            });
          }
        } catch (err) {
          console.error(`[motion:${cam.name}] Failed processing event:`, err.message);
        }
      }

      for (const f of files) {
        try { fs.unlinkSync(path.join(motionDir, f)); } catch {}
      }
    }
  } finally {
    motionBusy = false;
  }
}

// ============================================================================
// Stream Freeze Watchdog (Restarts silently frozen FFmpeg streams)
// ============================================================================

function runFreezeWatchdog() {
  const now = Date.now();
  for (const [camId, rec] of recorders.entries()) {
    if (rec.status !== 'recording' || !rec.proc || rec.stopping) continue;
    if (now - (rec.startedMs || now) < 50_000) continue;

    const playlistPath = path.join(getLiveDir(camId, 'main'), 'index.m3u8');
    try {
      if (fs.existsSync(playlistPath)) {
        const st = fs.statSync(playlistPath);
        if (now - st.mtimeMs > 45_000) {
          const cam = store.getCameraById(camId);
          if (cam) {
            console.warn(`[watchdog] Stream frozen on ${cam.name} (no new segments for 45s) — auto-restarting!`);
            updateHealth(camId, { lastError: 'Watchdog detected frozen stream — restarted' });
            restartRecording(cam);
          }
        }
      }
    } catch {}
  }
}

function syncAllRecorders() {
  const cameras = store.getCameras();
  const validIds = new Set(cameras.map((c) => c.id));
  const todayKey = getLocalDateKey();

  for (const camId of recorders.keys()) {
    if (!validIds.has(camId)) stopRecording(camId);
  }

  for (const cam of cameras) {
    const rec = recorders.get(cam.id);
    const shouldRun = (cam.recordingEnabled && cam.recordingMode !== 'manual' && isWithinSchedule(cam))
      || (rec && rec.manual);

    if (shouldRun) {
      if (!rec) {
        startRecording(cam);
      } else if (rec.dateKey && rec.dateKey !== todayKey && rec.proc) {
        restartRecording(cam);
      }
    } else if (rec && !rec.manual) {
      stopRecording(cam.id);
    }
  }
}

function captureSnapshot(camera) {
  return new Promise((resolve, reject) => {
    const baseDir = getCameraRecordingsDir(camera);
    const snapDir = path.join(baseDir, 'snapshots');
    ensureCleanDir(snapDir);
    const ts = new Date().toISOString().replace(/[:.]/g, '-');
    const filename = `snap_${ts}.jpg`;
    const filePath = path.join(snapDir, filename);

    const args = [
      ...getInputArgs(camera.streamUrl, camera.transport || 'tcp'),
      '-frames:v', '1',
      '-q:v', '2',
      '-y',
      filePath,
    ];

    execFile('ffmpeg', args, { timeout: 12000 }, (err) => {
      if (err || !fs.existsSync(filePath)) {
        return reject(new Error('Failed to capture snapshot from camera stream.'));
      }
      resolve({ filePath, filename });
    });
  });
}

function trimRecording(inputPath, startSec, durationSec) {
  return new Promise((resolve, reject) => {
    const s = Math.max(0, Number(startSec) || 0);
    const d = Math.max(2, Math.min(900, Number(durationSec) || 30));
    const tmpDir = path.join(STREAMS_DIR, 'exports');
    ensureCleanDir(tmpDir);
    const outName = `clip_${Date.now()}.mp4`;
    const outPath = path.join(tmpDir, outName);

    const args = [
      '-hide_banner',
      '-loglevel', 'error',
      '-ss', String(s),
      '-i', inputPath,
      '-t', String(d),
      '-c', 'copy',
      '-movflags', '+faststart',
      '-y',
      outPath,
    ];

    execFile('ffmpeg', args, { timeout: 30000 }, (err, _stdout, stderr) => {
      if (err || !fs.existsSync(outPath)) {
        return reject(new Error(stderr?.trim() || 'Failed to trim recording clip.'));
      }
      resolve({ outPath, outName });
    });
  });
}

function getCameraRuntimeStatus(cameraId) {
  const rec = recorders.get(cameraId);
  const mainLive = liveStreams.get(`${cameraId}:main`);
  const subLive = liveStreams.get(`${cameraId}:sub`);
  const health = cameraHealth.get(cameraId) || {};
  return {
    recording: Boolean(rec && rec.status === 'recording'),
    recordingState: rec ? rec.status : 'idle',
    recordingError: rec ? rec.lastError : '',
    segmentMinutes: rec ? rec.segmentMinutes : null,
    liveActive: Boolean((rec && rec.proc) || (mainLive && mainLive.proc) || (subLive && subLive.proc)),
    liveError: mainLive?.lastError || subLive?.lastError || '',
    online: Boolean(health.online),
    videoCodec: health.videoCodec || '',
    resolution: health.resolution || '',
    fps: health.fps || '',
    reconnectCount: health.reconnectCount || 0,
    uptimeSeconds: health.connectedAt ? Math.floor((Date.now() - health.connectedAt) / 1000) : 0,
  };
}

let maintenanceTimer = null;
let motionTimer = null;

function startEngineLoop() {
  ensureCleanDir(STREAMS_DIR);
  syncAllRecorders();
  motionTimer = setInterval(processMotionFrames, 2000);
  maintenanceTimer = setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of liveStreams.entries()) {
      if (now - entry.lastAccess > 90_000) {
        if (entry.proc) {
          try { entry.proc.kill('SIGTERM'); } catch {}
        }
        liveStreams.delete(key);
        try { fs.rmSync(entry.dir, { recursive: true, force: true }); } catch {}
      }
    }
    runFreezeWatchdog();
    syncAllRecorders();
  }, 30_000);
}

function shutdownAll() {
  if (maintenanceTimer) clearInterval(maintenanceTimer);
  if (motionTimer) clearInterval(motionTimer);
  for (const camId of Array.from(recorders.keys())) stopRecording(camId);
  for (const entry of Array.from(liveStreams.values())) {
    if (entry.proc) {
      try { entry.proc.kill('SIGTERM'); } catch {}
    }
  }
  liveStreams.clear();
}

module.exports = {
  STREAMS_DIR,
  probeStream,
  startLiveStream,
  touchLiveStream,
  stopLiveStream,
  startRecording,
  stopRecording,
  restartRecording,
  syncAllRecorders,
  captureSnapshot,
  trimRecording,
  getCameraRuntimeStatus,
  getCameraRecordingsDir,
  startEngineLoop,
  shutdownAll,
};
