const fs = require('fs');
const path = require('path');
const store = require('./store');

const VIDEO_EXTS = new Set(['.mp4', '.mkv', '.ts', '.mov']);

function getFolderSizeSync(dirPath) {
  let total = 0;
  if (!fs.existsSync(dirPath)) return 0;
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dirPath, entry.name);
    try {
      if (entry.isDirectory()) {
        total += getFolderSizeSync(full);
      } else if (entry.isFile()) {
        total += fs.statSync(full).size;
      }
    } catch {}
  }
  return total;
}

function getDiskUsage(dirPath) {
  const target = path.resolve(dirPath || store.getSettings().recordingsDir);
  let totalBytes = 0;
  let freeBytes = 0;
  let usedBytes = 0;
  let recordingsBytes = 0;

  try {
    if (fs.existsSync(target) && typeof fs.statfsSync === 'function') {
      const st = fs.statfsSync(target);
      totalBytes = st.blocks * st.bsize;
      freeBytes = st.bavail * st.bsize;
      usedBytes = totalBytes - freeBytes;
    }
  } catch {}

  try {
    recordingsBytes = getFolderSizeSync(target);
  } catch {}

  return {
    path: target,
    exists: fs.existsSync(target),
    totalBytes,
    freeBytes,
    usedBytes,
    recordingsBytes,
  };
}

function listDirectory(dirPath) {
  const target = path.resolve(dirPath || '/');
  if (!fs.existsSync(target)) {
    throw new Error(`Directory does not exist: ${target}`);
  }
  const stat = fs.statSync(target);
  if (!stat.isDirectory()) {
    throw new Error(`Path is not a directory: ${target}`);
  }
  const entries = fs.readdirSync(target, { withFileTypes: true });
  const folders = [];
  for (const entry of entries) {
    if (entry.isDirectory() && !entry.name.startsWith('.')) {
      folders.push({
        name: entry.name,
        path: path.join(target, entry.name),
      });
    }
  }
  folders.sort((a, b) => a.name.localeCompare(b.name));
  const parent = path.dirname(target);
  return {
    current: target,
    parent: parent !== target ? parent : null,
    folders,
  };
}

function createSubdirectory(parentPath, folderName) {
  const cleanName = store.sanitizeFolderName(folderName);
  const fullPath = path.join(path.resolve(parentPath), cleanName);
  fs.mkdirSync(fullPath, { recursive: true });
  return fullPath;
}

function scanAllRecordings() {
  const settings = store.getSettings();
  const rootDir = settings.recordingsDir;
  const cameras = store.getCameras();
  const meta = store.getRecordingsMeta();
  const lockedMap = meta.locked || {};

  // Map sanitized folder name -> camera object
  const folderToCam = new Map();
  for (const cam of cameras) {
    const folder = store.sanitizeFolderName(cam.saveSubdir || cam.name || cam.id);
    folderToCam.set(folder, cam);
  }

  const clips = [];
  if (!fs.existsSync(rootDir)) return clips;

  const camDirs = fs.readdirSync(rootDir, { withFileTypes: true }).filter((d) => d.isDirectory());
  for (const camDir of camDirs) {
    const camFolder = camDir.name;
    const camPath = path.join(rootDir, camFolder);
    const cam = folderToCam.get(camFolder);

    let subEntries = [];
    try {
      subEntries = fs.readdirSync(camPath, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const sub of subEntries) {
      if (sub.name === 'snapshots') continue;
      if (sub.isDirectory()) {
        const dateFolder = sub.name;
        const datePath = path.join(camPath, dateFolder);
        let files = [];
        try {
          files = fs.readdirSync(datePath, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const f of files) {
          if (!f.isFile()) continue;
          const ext = path.extname(f.name).toLowerCase();
          if (!VIDEO_EXTS.has(ext)) continue;

          const fullPath = path.join(datePath, f.name);
          const relPath = path.relative(rootDir, fullPath).replace(/\\/g, '/');
          let st;
          try {
            st = fs.statSync(fullPath);
          } catch {
            continue;
          }
          if (st.size < 1024) continue; // skip empty/initializing files

          // Parse timestamp from YYYY-MM-DD_HH-MM-SS.mp4 if available
          let startTime = st.birthtimeMs || st.mtimeMs;
          const m = f.name.match(/^(\d{4}-\d{2}-\d{2})_(\d{2})-(\d{2})-(\d{2})/);
          if (m) {
            const parsed = new Date(`${m[1]}T${m[2]}:${m[3]}:${m[4]}`);
            if (!Number.isNaN(parsed.getTime())) startTime = parsed.getTime();
          }

          clips.push({
            id: Buffer.from(relPath).toString('base64url'),
            relPath,
            filename: f.name,
            cameraId: cam ? cam.id : camFolder,
            cameraName: cam ? cam.name : camFolder,
            cameraFolder: camFolder,
            date: dateFolder,
            sizeBytes: st.size,
            startTime,
            endTime: st.mtimeMs,
            locked: Boolean(lockedMap[relPath]),
            retentionDays: cam?.retentionDays || settings.retentionDays,
          });
        }
      }
    }
  }

  clips.sort((a, b) => b.startTime - a.startTime);
  return clips;
}

function resolveRecordingPath(relPath) {
  const rootDir = path.resolve(store.getSettings().recordingsDir);
  const resolved = path.resolve(rootDir, relPath);
  if (!resolved.startsWith(rootDir + path.sep)) {
    throw new Error('Invalid recording path.');
  }
  return resolved;
}

function toggleLockRecording(relPath, locked) {
  const meta = store.getRecordingsMeta();
  meta.locked = meta.locked || {};
  if (locked) {
    meta.locked[relPath] = true;
  } else {
    delete meta.locked[relPath];
  }
  store.saveRecordingsMeta(meta);
  return Boolean(locked);
}

function deleteRecording(relPath) {
  const fullPath = resolveRecordingPath(relPath);
  if (fs.existsSync(fullPath)) {
    fs.unlinkSync(fullPath);
  }
  const meta = store.getRecordingsMeta();
  if (meta.locked && meta.locked[relPath]) {
    delete meta.locked[relPath];
    store.saveRecordingsMeta(meta);
  }
  // Remove parent date folder if empty
  try {
    const parent = path.dirname(fullPath);
    if (fs.readdirSync(parent).length === 0) fs.rmdirSync(parent);
  } catch {}
}

function runRetentionCleanup() {
  const settings = store.getSettings();
  const rootDir = settings.recordingsDir;
  const now = Date.now();
  const clips = scanAllRecordings();

  let deletedFiles = 0;
  let freedBytes = 0;
  const errors = [];

  // 1. Delete clips older than X days (per-camera or global retentionDays)
  const remaining = [];
  for (const clip of clips) {
    if (clip.locked) {
      remaining.push(clip);
      continue;
    }
    const maxAgeMs = (clip.retentionDays || settings.retentionDays) * 24 * 60 * 60 * 1000;
    if (now - clip.endTime > maxAgeMs) {
      try {
        deleteRecording(clip.relPath);
        deletedFiles++;
        freedBytes += clip.sizeBytes;
      } catch (err) {
        errors.push(`${clip.relPath}: ${err.message}`);
      }
    } else {
      remaining.push(clip);
    }
  }

  // 2. Optional max storage cap (delete oldest unlocked clips if over maxStorageGb)
  if (settings.maxStorageGb > 0) {
    const maxBytes = settings.maxStorageGb * 1024 * 1024 * 1024;
    let totalBytes = remaining.reduce((sum, c) => sum + c.sizeBytes, 0);
    // Sort oldest first
    const unlockedOldest = remaining
      .filter((c) => !c.locked)
      .sort((a, b) => a.endTime - b.endTime);

    for (const clip of unlockedOldest) {
      if (totalBytes <= maxBytes) break;
      try {
        deleteRecording(clip.relPath);
        deletedFiles++;
        freedBytes += clip.sizeBytes;
        totalBytes -= clip.sizeBytes;
      } catch (err) {
        errors.push(`${clip.relPath}: ${err.message}`);
      }
    }
  }

  // 3. Also clean up old snapshots older than global retentionDays
  if (fs.existsSync(rootDir)) {
    const snapCutoff = now - settings.retentionDays * 24 * 60 * 60 * 1000;
    try {
      for (const camDir of fs.readdirSync(rootDir, { withFileTypes: true })) {
        if (!camDir.isDirectory()) continue;
        const snapDir = path.join(rootDir, camDir.name, 'snapshots');
        if (!fs.existsSync(snapDir)) continue;
        for (const f of fs.readdirSync(snapDir)) {
          const fp = path.join(snapDir, f);
          try {
            const st = fs.statSync(fp);
            if (st.isFile() && st.mtimeMs < snapCutoff) {
              fs.unlinkSync(fp);
              deletedFiles++;
              freedBytes += st.size;
            }
          } catch {}
        }
      }
    } catch {}
  }

  const summary = {
    timestamp: new Date().toISOString(),
    deletedFiles,
    freedBytes,
    errors,
  };

  const meta = store.getRecordingsMeta();
  meta.lastCleanup = summary;
  store.saveRecordingsMeta(meta);

  if (deletedFiles > 0) {
    console.log(`[retention] Cleaned up ${deletedFiles} old files (${(freedBytes / 1048576).toFixed(1)} MB freed).`);
  }
  return summary;
}

let cleanupTimer = null;
function startRetentionScheduler() {
  stopRetentionScheduler();
  const settings = store.getSettings();
  if (settings.autoCleanupEnabled) {
    runRetentionCleanup();
    const intervalMs = Math.max(5, settings.cleanupIntervalMinutes || 60) * 60 * 1000;
    cleanupTimer = setInterval(() => {
      if (store.getSettings().autoCleanupEnabled) {
        runRetentionCleanup();
      }
    }, intervalMs);
  }
}

function stopRetentionScheduler() {
  if (cleanupTimer) {
    clearInterval(cleanupTimer);
    cleanupTimer = null;
  }
}

module.exports = {
  getDiskUsage,
  listDirectory,
  createSubdirectory,
  scanAllRecordings,
  resolveRecordingPath,
  toggleLockRecording,
  deleteRecording,
  runRetentionCleanup,
  startRetentionScheduler,
  stopRetentionScheduler,
};
