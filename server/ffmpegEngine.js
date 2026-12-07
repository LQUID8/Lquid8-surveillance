const fs = require('fs');
const path = require('path');
const { spawn, execFile } = require('child_process');
const store = require('./store');

const STREAMS_DIR = path.resolve(process.env.STREAMS_DIR || '/tmp/qvr-streams');

// Active recording FFmpeg processes keyed by cameraId
const recorders = new Map();
// Active live HLS FFmpeg processes keyed by `${cameraId}:${quality}`
const liveStreams = new Map();

function ensureCleanDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function getInputArgs(url, transport = 'tcp') {
  const args = ['-hide_banner', '-loglevel', 'warning'];
  if (/^rtsps?:\/\//i.test(url)) {
    args.push('-rtsp_transport', transport === 'udp' ? 'udp' : 'tcp');
  }
  args.push('-fflags', '+genpts+discardcorrupt', '-use_wallclock_as_timestamps', '1', '-i', url);
  return args;
}

function probeStream(url, transport = 'tcp') {
  return new Promise((resolve) => {
    if (!url) {
      return resolve({ ok: false, error: 'Stream URL is empty.' });
    }
    const args = ['-v', 'quiet', '-print_format', 'json', '-show_streams', '-show_format'];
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
        resolve({
          ok: true,
          videoCodec: video?.codec_name || 'unknown',
          width: video?.width || 0,
          height: video?.height || 0,
          fps: video?.avg_frame_rate || video?.r_frame_rate || '',
          audioCodec: audio?.codec_name || null,
          format: info.format?.format_name || '',
        });
      } catch (parseErr) {
        resolve({ ok: false, error: 'Invalid probe response from stream.' });
      }
    });
  });
}

// ============================================================================
// Live View HLS Streaming Engine (Desktop & Mobile Safari/Chrome/Firefox)
// ============================================================================

function getLiveDir(cameraId, quality = 'main') {
  return path.join(STREAMS_DIR, cameraId, quality === 'sub' ? 'sub' : 'main');
}

function startLiveStream(camera, quality = 'main') {
  const q = quality === 'sub' && camera.subStreamUrl ? 'sub' : 'main';
  const key = `${camera.id}:${q}`;
  const existing = liveStreams.get(key);

  if (existing) {
    existing.lastAccess = Date.now();
    if (existing.proc && !existing.proc.killed) {
      return { key, dir: existing.dir, playlist: `/streams/${camera.id}/${q}/index.m3u8` };
    }
  }

  const sourceUrl = q === 'sub' ? camera.subStreamUrl : camera.streamUrl;
  const dir = getLiveDir(camera.id, q);
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {}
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
    const args = [...getInputArgs(sourceUrl, camera.transport || 'tcp')];
    if (forceTranscode || camera.protocol === 'http-mjpeg') {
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
      '-hls_list_size', '5',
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
      if (stderrBuf.includes('hevc') || stderrBuf.includes('mjpeg') || stderrBuf.includes('Invalid data')) {
        entry.lastError = stderrBuf.trim().split('\n').slice(-2).join(' ');
      }
    });

    proc.on('exit', (code) => {
      const current = liveStreams.get(key);
      if (!current || current.proc !== proc) return;
      current.proc = null;

      if (code !== 0 && stderrBuf) {
        console.error(`[live:${camera.name}:${q}] FFmpeg exited (${code}): ${stderrBuf.trim()}`);
      }

      // If copy mode failed quickly (e.g. HEVC/MJPEG camera), auto-retry with H.264 transcode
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

  // Probe codec first so H.265/HEVC or MJPEG cameras are automatically transcoded to H.264 for browser playback
  probeStream(sourceUrl, camera.transport || 'tcp').then((info) => {
    const current = liveStreams.get(key);
    if (!current || current !== entry) return;
    const needTranscode = !info.ok || (info.videoCodec && info.videoCodec.toLowerCase() !== 'h264');
    if (needTranscode) {
      entry.transcodeFallback = true;
      entry.status = 'transcoding';
    }
    spawnHls(needTranscode);
  });
  return { key, dir, playlist: `/streams/${camera.id}/${q}/index.m3u8` };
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
// Segmented Recording Engine (Strictly <= 15 Minutes Per Clip)
// ============================================================================

function getCameraRecordingsDir(camera) {
  const settings = store.getSettings();
  const folder = store.sanitizeFolderName(camera.saveSubdir || camera.name || camera.id);
  return path.join(settings.recordingsDir, folder);
}

function getTodayFolder(baseDir) {
  const now = new Date();
  const yyyy = now.getFullYear();
  const mm = String(now.getMonth() + 1).padStart(2, '0');
  const dd = String(now.getDate()).padStart(2, '0');
  const dir = path.join(baseDir, `${yyyy}-${mm}-${dd}`);
  ensureCleanDir(dir);
  return { dir, dateKey: `${yyyy}-${mm}-${dd}` };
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
  // Overnight window (e.g. 22:00 -> 06:00)
  return cur >= start || cur <= end;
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

  const state = {
    cameraId: camera.id,
    status: 'recording',
    manual,
    segmentMinutes,
    dateKey,
    startedAt: new Date().toISOString(),
    lastError: '',
    retryTimer: null,
    proc: null,
  };
  recorders.set(camera.id, state);

  const args = [
    ...getInputArgs(camera.streamUrl, camera.transport || settings.defaultTransport || 'tcp'),
  ];

  if (camera.protocol === 'http-mjpeg') {
    args.push('-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p');
  } else {
    args.push('-c:v', 'copy');
  }

  if (camera.audioEnabled !== false) {
    args.push('-c:a', 'aac', '-b:a', '96k');
  } else {
    args.push('-an');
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

  const proc = spawn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] });
  state.proc = proc;

  let stderrBuf = '';
  proc.stderr.on('data', (chunk) => {
    stderrBuf = (stderrBuf + chunk.toString()).slice(-1000);
  });

  proc.on('exit', (code) => {
    const current = recorders.get(camera.id);
    if (!current || current.proc !== proc) return;
    current.proc = null;

    if (current.stopping) {
      recorders.delete(camera.id);
      return;
    }

    current.status = 'reconnecting';
    current.lastError = stderrBuf.trim().split('\n').slice(-2).join(' ') || `FFmpeg exited (${code})`;

    // Auto-reconnect after 8 seconds if camera is still enabled for recording
    current.retryTimer = setTimeout(() => {
      const freshCam = store.getCameraById(camera.id);
      if (!freshCam) {
        recorders.delete(camera.id);
        return;
      }
      if ((freshCam.recordingEnabled && isWithinSchedule(freshCam)) || current.manual) {
        recorders.delete(camera.id);
        startRecording(freshCam, { manual: current.manual });
      } else {
        recorders.delete(camera.id);
      }
    }, 8000);
  });

  return state;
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
      // SIGINT allows FFmpeg to cleanly finalize the current MP4 segment header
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

function syncAllRecorders() {
  const cameras = store.getCameras();
  const validIds = new Set(cameras.map((c) => c.id));
  const todayKey = new Date().toISOString().slice(0, 10);

  // Stop recorders for deleted cameras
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
        // Rotate into new YYYY-MM-DD folder at midnight
        restartRecording(cam);
      }
    } else if (rec && !rec.manual) {
      stopRecording(cam.id);
    }
  }
}

// ============================================================================
// Snapshot Capture
// ============================================================================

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

function getCameraRuntimeStatus(cameraId) {
  const rec = recorders.get(cameraId);
  const mainLive = liveStreams.get(`${cameraId}:main`);
  const subLive = liveStreams.get(`${cameraId}:sub`);
  return {
    recording: Boolean(rec && rec.status === 'recording'),
    recordingState: rec ? rec.status : 'idle',
    recordingError: rec ? rec.lastError : '',
    segmentMinutes: rec ? rec.segmentMinutes : null,
    liveActive: Boolean((mainLive && mainLive.proc) || (subLive && subLive.proc)),
    liveError: mainLive?.lastError || subLive?.lastError || '',
  };
}

// Background maintenance: stop idle live streams & check recording schedules
let maintenanceTimer = null;
function startEngineLoop() {
  ensureCleanDir(STREAMS_DIR);
  syncAllRecorders();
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
    syncAllRecorders();
  }, 30_000);
}

function shutdownAll() {
  if (maintenanceTimer) clearInterval(maintenanceTimer);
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
  getCameraRuntimeStatus,
  getCameraRecordingsDir,
  startEngineLoop,
  shutdownAll,
};
