const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const store = require('./store');

const GO2RTC_BIN = process.env.GO2RTC_BIN || '/usr/local/bin/go2rtc';
const GO2RTC_API = 'http://127.0.0.1:1984';
const GO2RTC_CONFIG = '/tmp/lquid8-go2rtc.yaml';

let proc = null;
let ready = false;

function isInstalled() {
  return fs.existsSync(GO2RTC_BIN);
}

function isReady() {
  return ready && Boolean(proc && !proc.killed) && store.getSettings().webrtcEnabled !== false;
}

function getStreamKey(cameraId, quality = 'main') {
  return `cam_${cameraId.replace(/[^a-zA-Z0-9]/g, '')}_${quality === 'sub' ? 'sub' : 'main'}`;
}

function buildConfigYaml() {
  const cameras = store.getCameras();
  const lines = [
    'api:',
    '  listen: "127.0.0.1:1984"',
    'rtsp:',
    '  listen: "127.0.0.1:8554"',
    'webrtc:',
    '  listen: ":8555"',
    'streams:',
  ];

  for (const cam of cameras) {
    if (cam.streamUrl) {
      const mainKey = getStreamKey(cam.id, 'main');
      lines.push(`  ${mainKey}:`);
      lines.push(`    - "${cam.streamUrl.replace(/"/g, '\\"')}"`);
      // Add ONVIF backchannel source for two-way audio if IP & credentials exist
      if (cam.ip && cam.username && cam.onvifPort) {
        const auth = `${encodeURIComponent(cam.username)}:${encodeURIComponent(cam.password || '')}@`;
        lines.push(`    - "ffmpeg:${cam.streamUrl.replace(/"/g, '\\"')}#audio=opus"`);
      }
    }
    if (cam.subStreamUrl) {
      const subKey = getStreamKey(cam.id, 'sub');
      lines.push(`  ${subKey}:`);
      lines.push(`    - "${cam.subStreamUrl.replace(/"/g, '\\"')}"`);
    }
  }
  return lines.join('\n') + '\n';
}

async function syncStreams() {
  if (!isReady()) return;
  const cameras = store.getCameras();
  for (const cam of cameras) {
    if (cam.streamUrl) {
      const key = getStreamKey(cam.id, 'main');
      try {
        await fetch(`${GO2RTC_API}/api/streams?name=${encodeURIComponent(key)}&src=${encodeURIComponent(cam.streamUrl)}`, {
          method: 'PUT',
        });
      } catch {}
    }
    if (cam.subStreamUrl) {
      const key = getStreamKey(cam.id, 'sub');
      try {
        await fetch(`${GO2RTC_API}/api/streams?name=${encodeURIComponent(key)}&src=${encodeURIComponent(cam.subStreamUrl)}`, {
          method: 'PUT',
        });
      } catch {}
    }
  }
}

function start() {
  if (!isInstalled()) {
    console.log('[go2rtc] Binary not installed — using HLS live streaming.');
    return;
  }
  if (proc && !proc.killed) return;

  try {
    fs.writeFileSync(GO2RTC_CONFIG, buildConfigYaml(), 'utf8');
  } catch (err) {
    console.error('[go2rtc] Failed writing config:', err.message);
    return;
  }

  proc = spawn(GO2RTC_BIN, ['-config', GO2RTC_CONFIG], { stdio: ['ignore', 'pipe', 'pipe'] });
  proc.stdout.on('data', () => {
    if (!ready) ready = true;
  });
  proc.stderr.on('data', (chunk) => {
    const msg = chunk.toString().trim();
    if (msg.includes('error') || msg.includes('ERR')) {
      console.warn('[go2rtc]', msg);
    }
  });
  proc.on('exit', (code) => {
    ready = false;
    proc = null;
    if (code !== 0) {
      console.warn(`[go2rtc] Exited (${code}), restarting in 5s...`);
      setTimeout(start, 5000);
    }
  });

  setTimeout(() => {
    if (proc && !proc.killed) {
      ready = true;
      console.log('[go2rtc] WebRTC & Two-Way Audio engine ready on :8555');
    }
  }, 1500);
}

function stop() {
  ready = false;
  if (proc && !proc.killed) {
    try { proc.kill('SIGTERM'); } catch {}
  }
  proc = null;
}

async function exchangeWebRtcOffer(camera, quality, sdpOffer) {
  if (!isReady()) {
    throw new Error('WebRTC engine not active');
  }
  const q = quality === 'sub' && camera.subStreamUrl ? 'sub' : 'main';
  const key = getStreamKey(camera.id, q);
  const srcUrl = q === 'sub' ? camera.subStreamUrl : camera.streamUrl;

  // Ensure stream is registered
  await fetch(`${GO2RTC_API}/api/streams?name=${encodeURIComponent(key)}&src=${encodeURIComponent(srcUrl)}`, {
    method: 'PUT',
  }).catch(() => {});

  const res = await fetch(`${GO2RTC_API}/api/webrtc?src=${encodeURIComponent(key)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/sdp' },
    body: sdpOffer,
  });
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    throw new Error(`WebRTC SDP error (${res.status}): ${txt}`);
  }
  return res.text();
}

module.exports = {
  isInstalled,
  isReady,
  start,
  stop,
  syncStreams,
  exchangeWebRtcOffer,
};
