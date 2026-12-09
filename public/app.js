(() => {
  const state = {
    user: null,
    settings: null,
    disk: null,
    webrtcAvailable: false,
    profiles: [],
    cameras: [],
    clips: [],
    events: [],
    currentClipId: null,
    activeTab: 'live',
    liveLayout: 2,
    liveQuality: 'main',
    livePlayers: new Map(), // camId -> { destroy() }
    ctrlCameraId: null,
    ctrlQuality: 'main',
    ctrlPlayer: null,
    ctrlTalkStream: null,
    kioskActive: false,
    kioskTimer: null,
    kioskIdx: 0,
    multicamMode: false,
    zoneCamId: null,
    zoneMode: 'motion', // 'motion' | 'mask'
    zoneDraftMotion: null,
    zoneDraftMasks: [],
    dirCurrent: '/recordings',
    dirParent: null,
  };

  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => Array.from(document.querySelectorAll(sel));

  async function api(url, opts = {}) {
    const config = {
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
      ...opts,
    };
    if (config.body && typeof config.body !== 'string') {
      config.body = JSON.stringify(config.body);
    }
    const res = await fetch(url, config);
    const data = await res.json().catch(() => ({}));
    if (res.status === 401 && !url.startsWith('/api/auth/')) {
      showAuth(Boolean(data.needsSetup));
      throw new Error(data.error || 'Authentication required');
    }
    if (!res.ok) {
      throw new Error(data.error || `Request failed (${res.status})`);
    }
    return data;
  }

  function toast(msg, type = 'ok') {
    const el = document.createElement('div');
    el.className = `toast ${type}`;
    el.textContent = msg;
    $('#toast-container').appendChild(el);
    setTimeout(() => el.remove(), 3800);
  }

  function formatBytes(bytes) {
    if (!bytes || bytes <= 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
    return `${(bytes / Math.pow(1024, i)).toFixed(i >= 2 ? 1 : 0)} ${units[i]}`;
  }

  function formatTime(ms) {
    return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  }

  function escHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  // ==========================================================================
  // Auth, First-Time Setup & 2FA (TOTP)
  // ==========================================================================

  function showAuth(needsSetup) {
    destroyAllLivePlayers();
    exitKioskMode();
    $('#app-shell').classList.add('hidden');
    $('#auth-screen').classList.remove('hidden');
    $('#setup-form').classList.toggle('hidden', !needsSetup);
    $('#login-form').classList.toggle('hidden', needsSetup);
    $('#login-2fa-wrap').classList.add('hidden');
    $('#login-totp').value = '';
    $('#auth-subtitle').textContent = needsSetup
      ? 'First-Time Administrator Setup'
      : 'Sign in to access cameras & recordings';
  }

  async function boot() {
    try {
      const status = await api('/api/auth/status');
      state.webrtcAvailable = Boolean(status.webrtcAvailable);
      if (status.appName) {
        $('#auth-brand-title').textContent = status.appName;
        $('#topbar-app-name').textContent = status.appName;
        document.title = status.appName;
      }
      if (status.needsSetup) {
        showAuth(true);
        return;
      }
      if (!status.authenticated) {
        showAuth(false);
        return;
      }
      state.user = status.user;
      await launchApp();
    } catch (err) {
      toast(err.message, 'err');
    }
  }

  async function launchApp() {
    $('#auth-screen').classList.add('hidden');
    $('#app-shell').classList.remove('hidden');
    $('#topbar-user').textContent = `${state.user.username} (${state.user.role})`;
    $('#users-admin-section').classList.toggle('hidden', state.user.role !== 'admin');
    syncTotpUi();

    if (window.innerWidth <= 768) {
      state.liveLayout = 1;
      state.liveQuality = 'sub';
      $('#live-quality-global').value = 'sub';
    }

    await Promise.all([loadProfiles(), loadSettings(), loadCameras(), loadSubnets()]);
    if (state.user.role === 'admin') {
      loadUsers();
      loadAuditLogs();
    }
    switchTab('live');
  }

  $('#setup-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = $('#setup-error');
    errEl.classList.add('hidden');
    const username = $('#setup-username').value.trim();
    const password = $('#setup-password').value;
    const password2 = $('#setup-password2').value;
    if (password !== password2) {
      errEl.textContent = 'Passwords do not match.';
      errEl.classList.remove('hidden');
      return;
    }
    try {
      const res = await api('/api/auth/setup', { method: 'POST', body: { username, password } });
      state.user = res.user;
      toast('Admin account created! Welcome to LQUID8 Surveillance.');
      await launchApp();
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
    }
  });

  $('#login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = $('#login-error');
    errEl.classList.add('hidden');
    try {
      const res = await api('/api/auth/login', {
        method: 'POST',
        body: {
          username: $('#login-username').value.trim(),
          password: $('#login-password').value,
          totpCode: $('#login-totp').value.trim(),
        },
      });
      if (res.requires2fa) {
        $('#login-2fa-wrap').classList.remove('hidden');
        $('#login-totp').focus();
        toast('Enter your 6-digit 2FA authenticator code.');
        return;
      }
      state.user = res.user;
      await launchApp();
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
    }
  });

  $('#btn-logout').addEventListener('click', async () => {
    await api('/api/auth/logout', { method: 'POST' }).catch(() => {});
    state.user = null;
    showAuth(false);
  });

  function syncTotpUi() {
    const enabled = Boolean(state.user?.totpEnabled);
    const pill = $('#totp-status-pill');
    pill.textContent = enabled ? 'Enabled' : 'Disabled';
    pill.className = `pill ${enabled ? 'pill-ok' : ''}`;
    $('#totp-disabled-actions').classList.toggle('hidden', enabled);
    $('#totp-enabled-actions').classList.toggle('hidden', !enabled);
    if (enabled) $('#totp-setup-box').classList.add('hidden');
  }

  $('#btn-2fa-start').addEventListener('click', async () => {
    try {
      const res = await api('/api/auth/2fa/setup', { method: 'POST' });
      $('#totp-secret-code').textContent = res.secret;
      $('#totp-setup-box').classList.remove('hidden');
      $('#totp-verify-code').value = '';
      $('#totp-verify-code').focus();
    } catch (err) {
      toast(err.message, 'err');
    }
  });

  $('#btn-2fa-confirm').addEventListener('click', async () => {
    try {
      await api('/api/auth/2fa/verify', {
        method: 'POST',
        body: { code: $('#totp-verify-code').value.trim() },
      });
      state.user.totpEnabled = true;
      syncTotpUi();
      toast('2FA enabled! Your account is now protected.');
    } catch (err) {
      toast(err.message, 'err');
    }
  });

  $('#btn-2fa-disable').addEventListener('click', async () => {
    try {
      await api('/api/auth/2fa/disable', {
        method: 'POST',
        body: { password: $('#totp-disable-pw').value },
      });
      $('#totp-disable-pw').value = '';
      state.user.totpEnabled = false;
      syncTotpUi();
      toast('2FA disabled.');
    } catch (err) {
      toast(err.message, 'err');
    }
  });

  // ==========================================================================
  // Navigation, Clock & Background Polling
  // ==========================================================================

  function switchTab(tab) {
    state.activeTab = tab;
    $$('.tab-panel').forEach((p) => p.classList.toggle('active', p.id === `tab-${tab}`));
    $$('.nav-item, .mobile-nav-item').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));

    if (tab === 'live') {
      renderLiveGrid();
    } else {
      destroyAllLivePlayers();
    }
    if (tab === 'recordings') loadRecordings();
    if (tab === 'cameras') renderCamerasList();
    if (tab === 'settings') {
      loadSettings();
      if (state.user?.role === 'admin') loadAuditLogs();
    }
  }

  $$('.nav-item, .mobile-nav-item').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });
  $('#btn-quick-live').addEventListener('click', () => switchTab('live'));

  setInterval(() => {
    const el = $('#topbar-clock');
    if (el) el.textContent = new Date().toLocaleString([], { dateStyle: 'medium', timeStyle: 'medium' });
  }, 1000);

  setInterval(async () => {
    if (!state.user) return;
    try {
      const [camRes, diskRes] = await Promise.all([api('/api/cameras'), api('/api/storage/usage')]);
      state.cameras = camRes.cameras;
      state.disk = diskRes.disk;
      updateStatusBadges();
      updateDiskWidgets();
      if (state.activeTab === 'cameras') renderCamerasList();
      if (state.activeTab === 'live') updateLiveRecIndicators();
    } catch {}
  }, 10000);

  function updateStatusBadges() {
    const total = state.cameras.length;
    const recCount = state.cameras.filter((c) => c.runtime?.recording).length;
    $('#pill-cameras').textContent = `${total} Camera${total === 1 ? '' : 's'}`;
    $('#pill-recording').textContent = `${recCount} REC`;
  }

  function updateDiskWidgets() {
    const d = state.disk;
    if (!d) return;
    const pct = d.totalBytes > 0 ? Math.min(100, Math.round((d.usedBytes / d.totalBytes) * 100)) : 0;
    $('#sidebar-disk-text').textContent = d.totalBytes > 0 ? `${pct}% used` : formatBytes(d.recordingsBytes);
    $('#sidebar-disk-bar').style.width = `${pct}%`;

    $('#set-disk-path').textContent = d.path;
    $('#set-disk-summary').textContent = d.totalBytes > 0
      ? `${formatBytes(d.freeBytes)} free of ${formatBytes(d.totalBytes)}`
      : `${formatBytes(d.recordingsBytes)} used`;
    $('#set-disk-bar').style.width = `${pct}%`;
    $('#set-disk-rec-size').textContent = `Recordings folder size: ${formatBytes(d.recordingsBytes)}`;
  }

  // ==========================================================================
  // WebRTC (<0.3s + Two-Way Audio) & HLS Player Engine
  // ==========================================================================

  async function attachWebRtc(videoEl, cameraId, quality, { sendAudioStream = null, onReady, onFail } = {}) {
    let pc = null;
    try {
      pc = new RTCPeerConnection({ iceServers: [] });
      pc.addTransceiver('video', { direction: 'recvonly' });
      if (sendAudioStream) {
        for (const track of sendAudioStream.getAudioTracks()) {
          pc.addTrack(track, sendAudioStream);
        }
      } else {
        pc.addTransceiver('audio', { direction: 'recvonly' });
      }

      const remoteStream = new MediaStream();
      pc.ontrack = (ev) => {
        remoteStream.addTrack(ev.track);
        videoEl.srcObject = remoteStream;
        videoEl.play().catch(() => {});
        if (onReady) onReady();
      };

      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);

      await new Promise((resolve) => {
        if (pc.iceGatheringState === 'complete') return resolve();
        const t = setTimeout(resolve, 1500);
        pc.onicegatheringstatechange = () => {
          if (pc.iceGatheringState === 'complete') {
            clearTimeout(t);
            resolve();
          }
        };
      });

      const res = await fetch(`/api/cameras/${cameraId}/webrtc?quality=${quality}`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/sdp' },
        body: pc.localDescription.sdp,
      });
      if (!res.ok) throw new Error('WebRTC unavailable');
      const answerSdp = await res.text();
      await pc.setRemoteDescription({ type: 'answer', sdp: answerSdp });

      // Timeout fallback if no track arrives within 4s
      const trackTimer = setTimeout(() => {
        if (remoteStream.getTracks().length === 0) {
          try { pc.close(); } catch {}
          if (onFail) onFail();
        }
      }, 4000);

      pc.onconnectionstatechange = () => {
        if (pc.connectionState === 'connected') clearTimeout(trackTimer);
        if (pc.connectionState === 'failed') {
          clearTimeout(trackTimer);
          if (onFail) onFail();
        }
      };

      return {
        proto: 'WebRTC',
        destroy() {
          clearTimeout(trackTimer);
          try { pc.close(); } catch {}
          videoEl.srcObject = null;
        },
      };
    } catch {
      if (pc) try { pc.close(); } catch {}
      if (onFail) onFail();
      return null;
    }
  }

  function attachHls(videoEl, playlistUrl, onReady, onError) {
    let attempts = 0;
    let hls = null;
    let timer = null;

    const tryLoad = async () => {
      attempts++;
      try {
        const res = await fetch(playlistUrl, { credentials: 'same-origin' });
        if (!res.ok) throw new Error('waiting');
        const txt = await res.text();
        if (!txt.includes('#EXTINF')) throw new Error('buffering');

        if (window.Hls && window.Hls.isSupported()) {
          hls = new window.Hls({
            lowLatencyMode: true,
            liveSyncDurationCount: 1,
            liveMaxLatencyDurationCount: 3,
            maxLiveSyncPlaybackRate: 1.5,
          });
          hls.loadSource(playlistUrl);
          hls.attachMedia(videoEl);
          hls.on(window.Hls.Events.MANIFEST_PARSED, () => {
            videoEl.play().catch(() => {});
            if (onReady) onReady();
          });
          hls.on(window.Hls.Events.ERROR, (_e, data) => {
            if (data.fatal && onError) onError('Stream interrupted — click Reconnect');
          });
        } else if (videoEl.canPlayType('application/vnd.apple.mpegurl')) {
          videoEl.src = playlistUrl;
          videoEl.play().catch(() => {});
          if (onReady) onReady();
        } else if (onError) {
          onError('HLS playback not supported in this browser.');
        }
      } catch {
        if (attempts < 18) {
          timer = setTimeout(tryLoad, 700);
        } else if (onError) {
          onError('Timed out connecting to camera stream.');
        }
      }
    };

    tryLoad();
    return {
      proto: 'HLS',
      destroy() {
        if (timer) clearTimeout(timer);
        if (hls) hls.destroy();
        videoEl.pause();
        videoEl.removeAttribute('src');
        videoEl.load();
      },
    };
  }

  async function connectSmartPlayer(cam, videoEl, quality, { overlay, onProto, sendAudioStream = null } = {}) {
    let activePlayer = null;
    const startHlsFallback = async () => {
      try {
        const res = await api(`/api/cameras/${cam.id}/live/start`, {
          method: 'POST',
          body: { quality },
        });
        if (onProto) onProto('HLS');
        activePlayer = attachHls(
          videoEl,
          res.playlist,
          () => { if (overlay) overlay.classList.add('hidden'); },
          (errMsg) => {
            if (overlay) {
              overlay.textContent = errMsg;
              overlay.classList.remove('hidden');
            }
          }
        );
      } catch (err) {
        if (overlay) overlay.textContent = err.message;
      }
    };

    const useWebRtc = state.webrtcAvailable && (state.settings?.webrtcEnabled !== false);
    if (useWebRtc) {
      let fellBack = false;
      activePlayer = await attachWebRtc(videoEl, cam.id, quality, {
        sendAudioStream,
        onReady: () => {
          if (onProto) onProto('WebRTC');
          if (overlay) overlay.classList.add('hidden');
        },
        onFail: () => {
          if (fellBack) return;
          fellBack = true;
          startHlsFallback();
        },
      });
    } else {
      await startHlsFallback();
    }

    return {
      destroy() {
        if (activePlayer) activePlayer.destroy();
      },
    };
  }

  function destroyAllLivePlayers() {
    for (const player of state.livePlayers.values()) {
      player.destroy();
    }
    state.livePlayers.clear();
  }

  // ==========================================================================
  // Live View Grid, Drag-and-Drop Reorder & Kiosk Wall Mode
  // ==========================================================================

  function getOrderedCameras() {
    let order = [];
    try { order = JSON.parse(localStorage.getItem('lquid8_cam_order') || '[]'); } catch {}
    if (!Array.isArray(order) || order.length === 0) return [...state.cameras];
    const rank = new Map(order.map((id, i) => [id, i]));
    return [...state.cameras].sort((a, b) => (rank.get(a.id) ?? 999) - (rank.get(b.id) ?? 999));
  }

  function saveCameraOrder(ids) {
    localStorage.setItem('lquid8_cam_order', JSON.stringify(ids));
  }

  function formatHealthSummary(rt) {
    if (!rt) return 'Connecting';
    const parts = [];
    if (rt.resolution) parts.push(rt.resolution);
    if (rt.videoCodec) parts.push(rt.videoCodec.toUpperCase());
    if (rt.fps) parts.push(rt.fps);
    return parts.join(' • ') || (rt.online ? 'Online' : 'Offline');
  }

  let dragSrcId = null;

  function renderLiveGrid() {
    destroyAllLivePlayers();
    const grid = $('#live-grid');
    grid.className = `live-grid layout-${state.liveLayout}`;
    grid.innerHTML = '';

    const empty = $('#live-empty');
    if (state.cameras.length === 0) {
      empty.classList.remove('hidden');
      return;
    }
    empty.classList.add('hidden');

    const ordered = getOrderedCameras();
    for (const cam of ordered) {
      const isRec = Boolean(cam.runtime?.recording);
      const isOnline = Boolean(cam.runtime?.online);
      const tile = document.createElement('div');
      tile.className = 'cam-tile';
      tile.dataset.camId = cam.id;
      tile.draggable = true;
      tile.innerHTML = `
        <div class="cam-tile-head">
          <div class="cam-tile-title">
            <span class="rec-dot ${isRec ? 'active' : ''}" data-rec-dot="${cam.id}"></span>
            <strong>${escHtml(cam.name)}</strong>
            <span class="health-pill ${isOnline ? 'online' : 'offline'}" data-health-pill="${cam.id}">
              ${escHtml(formatHealthSummary(cam.runtime))}
            </span>
          </div>
          <div style="display:flex;gap:4px;">
            <span class="pill" data-proto="${cam.id}">...</span>
            <span class="pill" data-rec-label="${cam.id}">${isRec ? 'REC' : 'LIVE'}</span>
          </div>
        </div>
        <div class="cam-video-box">
          <video muted autoplay playsinline></video>
          <div class="cam-video-overlay">Connecting to stream...</div>
        </div>
        <div class="cam-tile-controls">
          <button class="btn btn-xs btn-primary" data-act="control">🎛️ Control / PTZ</button>
          <button class="btn btn-xs ${isRec ? 'btn-danger' : 'btn-secondary'}" data-act="rec">
            ${isRec ? '■ Stop REC' : '● REC'}
          </button>
          <button class="btn btn-xs btn-secondary" data-act="snap">📸 Snap</button>
          <button class="btn btn-xs btn-secondary" data-act="mute">🔇</button>
          <button class="btn btn-xs btn-secondary" data-act="fs">⛶</button>
        </div>
      `;

      // Drag-and-drop reorder
      tile.addEventListener('dragstart', () => { dragSrcId = cam.id; });
      tile.addEventListener('dragover', (e) => { e.preventDefault(); tile.classList.add('drag-over'); });
      tile.addEventListener('dragleave', () => tile.classList.remove('drag-over'));
      tile.addEventListener('drop', (e) => {
        e.preventDefault();
        tile.classList.remove('drag-over');
        if (!dragSrcId || dragSrcId === cam.id) return;
        const ids = getOrderedCameras().map((c) => c.id);
        const fromIdx = ids.indexOf(dragSrcId);
        const toIdx = ids.indexOf(cam.id);
        if (fromIdx >= 0 && toIdx >= 0) {
          ids.splice(fromIdx, 1);
          ids.splice(toIdx, 0, dragSrcId);
          saveCameraOrder(ids);
          renderLiveGrid();
        }
      });

      const video = tile.querySelector('video');
      const overlay = tile.querySelector('.cam-video-overlay');
      const protoEl = tile.querySelector(`[data-proto="${cam.id}"]`);

      tile.querySelector('[data-act="control"]').addEventListener('click', () => openControlModal(cam.id));
      tile.querySelector('[data-act="rec"]').addEventListener('click', () => toggleCameraRecord(cam.id));
      tile.querySelector('[data-act="snap"]').addEventListener('click', () => takeSnapshot(cam.id, cam.name));
      tile.querySelector('[data-act="mute"]').addEventListener('click', (e) => {
        video.muted = !video.muted;
        e.currentTarget.textContent = video.muted ? '🔇' : '🔊';
      });
      tile.querySelector('[data-act="fs"]').addEventListener('click', () => {
        if (video.requestFullscreen) video.requestFullscreen();
        else if (video.webkitEnterFullscreen) video.webkitEnterFullscreen();
      });

      grid.appendChild(tile);
      connectSmartPlayer(cam, video, state.liveQuality, {
        overlay,
        onProto: (p) => { if (protoEl) protoEl.textContent = p; },
      }).then((player) => {
        state.livePlayers.set(cam.id, player);
      });
    }
  }

  function updateLiveRecIndicators() {
    for (const cam of state.cameras) {
      const isRec = Boolean(cam.runtime?.recording);
      const isOnline = Boolean(cam.runtime?.online);
      const dot = document.querySelector(`[data-rec-dot="${cam.id}"]`);
      const lbl = document.querySelector(`[data-rec-label="${cam.id}"]`);
      const hp = document.querySelector(`[data-health-pill="${cam.id}"]`);
      const tile = document.querySelector(`.cam-tile[data-cam-id="${cam.id}"]`);
      if (dot) dot.classList.toggle('active', isRec);
      if (lbl) lbl.textContent = isRec ? 'REC' : 'LIVE';
      if (hp) {
        hp.className = `health-pill ${isOnline ? 'online' : 'offline'}`;
        hp.textContent = formatHealthSummary(cam.runtime);
      }
      if (tile) {
        const btn = tile.querySelector('[data-act="rec"]');
        if (btn) {
          btn.className = `btn btn-xs ${isRec ? 'btn-danger' : 'btn-secondary'}`;
          btn.textContent = isRec ? '■ Stop REC' : '● REC';
        }
      }
    }
  }

  // Wall-Monitor Kiosk Mode
  function enterKioskMode() {
    state.kioskActive = true;
    document.body.classList.add('kiosk-mode');
    $('#kiosk-bar').classList.remove('hidden');
    if (document.documentElement.requestFullscreen) {
      document.documentElement.requestFullscreen().catch(() => {});
    }
  }

  function exitKioskMode() {
    state.kioskActive = false;
    document.body.classList.remove('kiosk-mode');
    $('#kiosk-bar').classList.add('hidden');
    $('#kiosk-cycle').checked = false;
    if (state.kioskTimer) {
      clearInterval(state.kioskTimer);
      state.kioskTimer = null;
    }
    if (document.fullscreenElement && document.exitFullscreen) {
      document.exitFullscreen().catch(() => {});
    }
    $$('.cam-tile').forEach((t) => t.classList.remove('hidden'));
  }

  $('#btn-kiosk-mode').addEventListener('click', enterKioskMode);
  $('#btn-exit-kiosk').addEventListener('click', exitKioskMode);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && state.kioskActive) exitKioskMode();
  });

  $('#kiosk-cycle').addEventListener('change', (e) => {
    if (state.kioskTimer) clearInterval(state.kioskTimer);
    if (!e.target.checked) {
      $$('.cam-tile').forEach((t) => t.classList.remove('hidden'));
      $('#live-grid').className = `live-grid layout-${state.liveLayout}`;
      return;
    }
    const cycle = () => {
      const tiles = $$('.cam-tile');
      if (tiles.length === 0) return;
      $('#live-grid').className = 'live-grid layout-1';
      tiles.forEach((t, i) => t.classList.toggle('hidden', i !== (state.kioskIdx % tiles.length)));
      state.kioskIdx++;
    };
    cycle();
    state.kioskTimer = setInterval(cycle, 15000);
  });

  $$('.layout-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.liveLayout = Number(btn.dataset.layout);
      $$('.layout-btn').forEach((b) => b.classList.toggle('active', b === btn));
      $('#live-grid').className = `live-grid layout-${state.liveLayout}`;
    });
  });

  $('#live-quality-global').addEventListener('change', (e) => {
    state.liveQuality = e.target.value;
    if (state.activeTab === 'live') renderLiveGrid();
  });

  $('#btn-live-refresh').addEventListener('click', () => renderLiveGrid());

  async function toggleCameraRecord(camId) {
    const cam = state.cameras.find((c) => c.id === camId);
    if (!cam) return;
    const isRec = Boolean(cam.runtime?.recording);
    try {
      const res = await api(`/api/cameras/${camId}/record/${isRec ? 'stop' : 'start'}`, { method: 'POST' });
      cam.runtime = res.runtime;
      updateStatusBadges();
      updateLiveRecIndicators();
      if (state.ctrlCameraId === camId) syncControlModalHeader(cam);
      toast(`${cam.name}: ${isRec ? 'Recording stopped' : 'Recording started'}`);
    } catch (err) {
      toast(err.message, 'err');
    }
  }

  async function takeSnapshot(camId, camName) {
    try {
      toast(`Capturing snapshot from ${camName}...`);
      const res = await fetch(`/api/cameras/${camId}/snapshot`, {
        method: 'POST',
        credentials: 'same-origin',
      });
      if (!res.ok) throw new Error('Snapshot failed');
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${camName.replace(/\s+/g, '_')}_${Date.now()}.jpg`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      toast('Snapshot saved & downloaded!');
    } catch (err) {
      toast(err.message, 'err');
    }
  }

  // ==========================================================================
  // Full Control, Two-Way Talk & ONVIF PTZ + Presets Modal
  // ==========================================================================

  async function openControlModal(camId) {
    const cam = state.cameras.find((c) => c.id === camId);
    if (!cam) return;
    state.ctrlCameraId = camId;
    state.ctrlQuality = 'main';
    $('#ctrl-cam-name').textContent = cam.name;
    $('#ctrl-digital-zoom').value = '1';
    $('#ctrl-zoom-label').textContent = '1.0×';
    $('#ctrl-video').style.transform = 'scale(1)';
    $('#ctrl-btn-talk').textContent = '🎤 Two-Way Talk';
    $('#ctrl-btn-talk').className = 'btn btn-primary btn-sm';
    syncControlModalHeader(cam);
    $('#control-modal').classList.remove('hidden');
    loadControlStream();
    loadPtzPresets();
  }

  function syncControlModalHeader(cam) {
    const isRec = Boolean(cam.runtime?.recording);
    const badge = $('#ctrl-rec-badge');
    badge.textContent = isRec ? `REC (${cam.segmentMinutes}m)` : 'IDLE';
    badge.className = `pill ${isRec ? 'pill-rec' : ''}`;
    const hBadge = $('#ctrl-health-badge');
    hBadge.textContent = formatHealthSummary(cam.runtime);
    hBadge.className = `pill ${cam.runtime?.online ? 'pill-ok' : ''}`;
    const btn = $('#ctrl-btn-rec');
    btn.textContent = isRec ? '■ Stop REC' : '● Start REC';
    btn.className = `btn btn-sm ${isRec ? 'btn-danger' : 'btn-accent'}`;
  }

  async function loadControlStream(sendAudioStream = null) {
    if (state.ctrlPlayer) {
      state.ctrlPlayer.destroy();
      state.ctrlPlayer = null;
    }
    const cam = state.cameras.find((c) => c.id === state.ctrlCameraId);
    if (!cam) return;
    state.ctrlPlayer = await connectSmartPlayer(cam, $('#ctrl-video'), state.ctrlQuality, {
      sendAudioStream,
      onProto: (p) => { $('#ctrl-proto-badge').textContent = p; },
    });
  }

  $('#ctrl-btn-talk').addEventListener('click', async () => {
    const btn = $('#ctrl-btn-talk');
    if (state.ctrlTalkStream) {
      state.ctrlTalkStream.getTracks().forEach((t) => t.stop());
      state.ctrlTalkStream = null;
      btn.textContent = '🎤 Two-Way Talk';
      btn.className = 'btn btn-primary btn-sm';
      loadControlStream();
      toast('Two-Way Talk ended');
      return;
    }
    if (!state.webrtcAvailable) {
      return toast('Two-Way Talk requires WebRTC (go2rtc) enabled.', 'err');
    }
    try {
      const mic = await navigator.mediaDevices.getUserMedia({ audio: true });
      state.ctrlTalkStream = mic;
      btn.textContent = '🔴 Stop Talking';
      btn.className = 'btn btn-danger btn-sm';
      $('#ctrl-video').muted = false;
      await loadControlStream(mic);
      toast('Microphone live — speaking through camera');
    } catch (err) {
      toast(`Mic access denied (HTTPS or localhost required by browser): ${err.message}`, 'err');
    }
  });

  async function loadPtzPresets() {
    const list = $('#ctrl-presets-list');
    list.innerHTML = `<span class="muted small-text">Loading presets...</span>`;
    try {
      const res = await api(`/api/cameras/${state.ctrlCameraId}/ptz/presets`);
      const presets = res.presets || [];
      if (presets.length === 0) {
        list.innerHTML = `<span class="muted small-text">No presets saved yet.</span>`;
        return;
      }
      list.innerHTML = '';
      for (const p of presets) {
        const chip = document.createElement('div');
        chip.className = 'preset-chip';
        chip.innerHTML = `
          <button type="button" class="preset-go">${escHtml(p.name)}</button>
          <button type="button" class="preset-del" title="Delete preset">✕</button>
        `;
        chip.querySelector('.preset-go').addEventListener('click', async () => {
          try {
            await api(`/api/cameras/${state.ctrlCameraId}/ptz/preset`, {
              method: 'POST',
              body: { presetToken: p.token },
            });
            toast(`Moving to "${p.name}"`);
          } catch (err) {
            toast(err.message, 'err');
          }
        });
        chip.querySelector('.preset-del').addEventListener('click', async () => {
          try {
            await api(`/api/cameras/${state.ctrlCameraId}/ptz/presets/${encodeURIComponent(p.token)}`, {
              method: 'DELETE',
            });
            toast(`Deleted preset "${p.name}"`);
            loadPtzPresets();
          } catch (err) {
            toast(err.message, 'err');
          }
        });
        list.appendChild(chip);
      }
    } catch {
      list.innerHTML = `<span class="muted small-text">PTZ presets unavailable (check ONVIF port).</span>`;
    }
  }

  $('#ctrl-presets-refresh').addEventListener('click', loadPtzPresets);
  $('#ctrl-preset-save').addEventListener('click', async () => {
    const name = $('#ctrl-preset-name').value.trim();
    if (!name) return toast('Enter a preset name first', 'err');
    try {
      await api(`/api/cameras/${state.ctrlCameraId}/ptz/presets`, {
        method: 'POST',
        body: { name },
      });
      $('#ctrl-preset-name').value = '';
      toast(`Saved preset "${name}"`);
      loadPtzPresets();
    } catch (err) {
      toast(err.message, 'err');
    }
  });

  function closeControlModal() {
    if (state.ctrlTalkStream) {
      state.ctrlTalkStream.getTracks().forEach((t) => t.stop());
      state.ctrlTalkStream = null;
    }
    if (state.ctrlPlayer) {
      state.ctrlPlayer.destroy();
      state.ctrlPlayer = null;
    }
    state.ctrlCameraId = null;
    $('#control-modal').classList.add('hidden');
  }

  $('#ctrl-btn-rec').addEventListener('click', () => toggleCameraRecord(state.ctrlCameraId));
  $('#ctrl-btn-snap').addEventListener('click', () => {
    const cam = state.cameras.find((c) => c.id === state.ctrlCameraId);
    if (cam) takeSnapshot(cam.id, cam.name);
  });
  $('#ctrl-btn-audio').addEventListener('click', (e) => {
    const v = $('#ctrl-video');
    v.muted = !v.muted;
    e.currentTarget.textContent = v.muted ? '🔇 Unmute' : '🔊 Mute';
  });
  $('#ctrl-btn-quality').addEventListener('click', () => {
    state.ctrlQuality = state.ctrlQuality === 'main' ? 'sub' : 'main';
    toast(`Switched to ${state.ctrlQuality === 'main' ? 'HD Main' : 'Mobile Sub'} stream`);
    loadControlStream();
  });
  $('#ctrl-btn-edit').addEventListener('click', () => {
    const id = state.ctrlCameraId;
    closeControlModal();
    openCameraModal(id);
  });

  $('#ctrl-digital-zoom').addEventListener('input', (e) => {
    const z = Number(e.target.value);
    $('#ctrl-zoom-label').textContent = `${z.toFixed(2)}×`;
    $('#ctrl-video').style.transform = `scale(${z})`;
  });

  async function sendPtz(action) {
    if (!state.ctrlCameraId) return;
    try {
      await api(`/api/cameras/${state.ctrlCameraId}/ptz`, {
        method: 'POST',
        body: { action, speed: 0.5 },
      });
    } catch (err) {
      toast(err.message, 'err');
    }
  }

  $$('.ptz-btn').forEach((btn) => {
    const action = btn.dataset.ptz;
    const startMove = (e) => { e.preventDefault(); sendPtz(action); };
    const stopMove = () => { if (action !== 'home') sendPtz('stop'); };
    btn.addEventListener('mousedown', startMove);
    btn.addEventListener('mouseup', stopMove);
    btn.addEventListener('touchstart', startMove, { passive: false });
    btn.addEventListener('touchend', stopMove);
  });
  $('#ctrl-ptz-stop').addEventListener('click', () => sendPtz('stop'));

  // ==========================================================================
  // Recordings, AI Events, Clip Trimmer & Synchronized Multi-Cam Playback
  // ==========================================================================

  async function loadRecordings() {
    const camFilter = $('#rec-filter-cam').value || 'all';
    const dateFilter = $('#rec-filter-date').value || 'all';
    const labelFilter = $('#rec-filter-label').value || 'all';

    const prevCam = $('#rec-filter-cam').value;
    $('#rec-filter-cam').innerHTML =
      `<option value="all">All Cameras</option>` +
      state.cameras.map((c) => `<option value="${c.id}">${escHtml(c.name)}</option>`).join('');
    if (prevCam) $('#rec-filter-cam').value = prevCam;

    try {
      const qs = new URLSearchParams({ cameraId: camFilter, date: dateFilter, label: labelFilter });
      const [recRes, evtRes] = await Promise.all([
        api(`/api/recordings?${qs}`),
        api(`/api/events?${qs}`),
      ]);
      state.clips = recRes.clips || [];
      state.events = evtRes.events || [];

      const prevDate = $('#rec-filter-date').value;
      $('#rec-filter-date').innerHTML =
        `<option value="all">All Dates</option>` +
        (recRes.availableDates || []).map((d) => `<option value="${d}">${d}</option>`).join('');
      if (prevDate && (recRes.availableDates || []).includes(prevDate)) {
        $('#rec-filter-date').value = prevDate;
      }

      renderClipsAndTimeline();
      if (state.multicamMode) renderMultiCamSync();
    } catch (err) {
      toast(err.message, 'err');
    }
  }

  function jumpToTimestamp(cameraId, ts) {
    const matching = state.clips.find(
      (c) => c.cameraId === cameraId && ts >= c.startTime - 2000 && ts <= c.endTime + 5000
    );
    if (matching) {
      const offsetSec = Math.max(0, (ts - matching.startTime) / 1000 - 3);
      playClip(matching, offsetSec);
    } else {
      toast('No matching recording clip found for that event timestamp.', 'err');
    }
  }

  function renderClipsAndTimeline() {
    $('#clips-count').textContent = `${state.clips.length} clip${state.clips.length === 1 ? '' : 's'}`;
    const list = $('#clips-list');
    const bar = $('#timeline-bar');
    const strip = $('#events-strip');
    bar.innerHTML = '';
    strip.innerHTML = '';

    const nowLocal = new Date();
    const todayLocal = `${nowLocal.getFullYear()}-${String(nowLocal.getMonth() + 1).padStart(2, '0')}-${String(nowLocal.getDate()).padStart(2, '0')}`;
    const timelineDate = $('#rec-filter-date').value !== 'all'
      ? $('#rec-filter-date').value
      : (state.clips[0]?.date || state.events[0]?.date || todayLocal);
    $('#timeline-date-label').textContent = timelineDate;

    const dayClips = state.clips.filter((c) => c.date === timelineDate);
    for (const clip of dayClips) {
      const dt = new Date(clip.startTime);
      const startMin = dt.getHours() * 60 + dt.getMinutes() + dt.getSeconds() / 60;
      const durMin = Math.max(1, Math.min(15, (clip.endTime - clip.startTime) / 60000 || 5));
      const leftPct = (startMin / 1440) * 100;
      const widthPct = Math.max(0.5, (durMin / 1440) * 100);

      const seg = document.createElement('div');
      seg.className = `timeline-seg ${clip.locked ? 'locked' : ''}`;
      seg.style.left = `${leftPct}%`;
      seg.style.width = `${widthPct}%`;
      seg.title = `${clip.cameraName} — ${formatTime(clip.startTime)} (${formatBytes(clip.sizeBytes)})`;
      seg.addEventListener('click', () => playClip(clip));
      bar.appendChild(seg);
    }

    const dayEvents = state.events.filter((e) => e.date === timelineDate && e.type === 'motion');
    for (const evt of dayEvents) {
      const dt = new Date(evt.timestamp);
      const min = dt.getHours() * 60 + dt.getMinutes() + dt.getSeconds() / 60;
      const leftPct = (min / 1440) * 100;
      const dot = document.createElement('div');
      dot.className = 'timeline-event-dot';
      dot.style.left = `${leftPct}%`;
      const lbls = (evt.labels || []).length ? ` [${evt.labels.join(', ')}]` : '';
      dot.title = `Motion${lbls}: ${evt.cameraName} at ${formatTime(evt.timestamp)}`;
      dot.addEventListener('click', () => jumpToTimestamp(evt.cameraId, evt.timestamp));
      bar.appendChild(dot);
    }

    const motionEvents = state.events.filter((e) => e.type === 'motion');
    $('#events-count').textContent = `${motionEvents.length} event${motionEvents.length === 1 ? '' : 's'}`;
    if (motionEvents.length === 0) {
      strip.innerHTML = `<span class="muted small-text">No motion/AI events recorded yet.</span>`;
    } else {
      for (const evt of motionEvents.slice(0, 30)) {
        const card = document.createElement('div');
        card.className = 'event-thumb-card';
        const imgUrl = evt.snapshotRelPath ? `/api/events/snapshot?path=${encodeURIComponent(evt.snapshotRelPath)}` : '';
        const tagsHtml = (evt.labels || []).slice(0, 2).map((l) => `<span class="ai-tag">${escHtml(l)}</span>`).join('');
        card.innerHTML = `
          ${imgUrl ? `<img src="${imgUrl}" loading="lazy" alt="Motion" />` : ''}
          <div class="event-thumb-meta">
            <div><strong>${escHtml(evt.cameraName)}</strong></div>
            <div class="muted">${formatTime(evt.timestamp)}</div>
            ${tagsHtml ? `<div style="margin-top:3px;">${tagsHtml}</div>` : ''}
          </div>
        `;
        card.addEventListener('click', () => jumpToTimestamp(evt.cameraId, evt.timestamp));
        strip.appendChild(card);
      }
    }

    if (state.clips.length === 0) {
      list.innerHTML = `<div class="muted" style="padding:20px;text-align:center;">No recordings found for the selected filter.</div>`;
      return;
    }

    list.innerHTML = '';
    for (const clip of state.clips) {
      const row = document.createElement('div');
      row.className = 'clip-row';
      row.dataset.clipId = clip.id;
      row.innerHTML = `
        <div class="clip-info">
          <div class="clip-title">${clip.locked ? '🔒 ' : ''}${escHtml(clip.cameraName)} — ${formatTime(clip.startTime)}</div>
          <div class="clip-sub">${clip.date} • ${formatBytes(clip.sizeBytes)} • ${escHtml(clip.filename)}</div>
        </div>
        <div class="clip-actions">
          <button class="btn btn-xs btn-secondary" data-act="lock" title="Protect from auto-delete">${clip.locked ? '🔓' : '🔒'}</button>
          <a class="btn btn-xs btn-secondary" href="/api/recordings/download/${clip.id}" download title="Download MP4">⬇</a>
          ${state.user?.role === 'admin' ? `<button class="btn btn-xs btn-danger" data-act="del" title="Delete">🗑</button>` : ''}
        </div>
      `;

      row.addEventListener('click', (e) => {
        if (e.target.closest('.clip-actions')) return;
        playClip(clip);
      });
      row.querySelector('[data-act="lock"]').addEventListener('click', async () => {
        await api(`/api/recordings/${clip.id}/lock`, { method: 'POST', body: { locked: !clip.locked } });
        toast(clip.locked ? 'Recording unlocked' : 'Recording locked (protected from auto-cleanup)');
        loadRecordings();
      });
      const delBtn = row.querySelector('[data-act="del"]');
      if (delBtn) {
        delBtn.addEventListener('click', async () => {
          if (!confirm(`Delete ${clip.filename}?`)) return;
          await api(`/api/recordings/${clip.id}`, { method: 'DELETE' });
          toast('Recording deleted');
          loadRecordings();
        });
      }
      list.appendChild(row);
    }
  }

  function playClip(clip, seekSec = 0) {
    state.currentClipId = clip.id;
    const video = $('#playback-video');
    $('#playback-placeholder').classList.add('hidden');
    video.src = `/api/recordings/stream/${clip.id}`;
    video.onloadedmetadata = () => {
      if (seekSec > 0 && seekSec < video.duration) {
        video.currentTime = seekSec;
      }
    };
    video.play().catch(() => {});
    $('#playback-meta').textContent = `${clip.cameraName} • ${clip.date} ${formatTime(clip.startTime)} (${formatBytes(clip.sizeBytes)})`;
    $$('.clip-row').forEach((r) => r.classList.toggle('active', r.dataset.clipId === clip.id));
  }

  // Quick Clip Trimmer
  $('#btn-trim-set-start').addEventListener('click', () => {
    $('#trim-start').value = Math.floor($('#playback-video').currentTime || 0);
  });
  $('#btn-trim-set-end').addEventListener('click', () => {
    $('#trim-end').value = Math.ceil($('#playback-video').currentTime || 30);
  });
  $('#btn-trim-export').addEventListener('click', () => {
    if (!state.currentClipId) return toast('Play a recording clip first.', 'err');
    const start = Math.max(0, Number($('#trim-start').value) || 0);
    const end = Math.max(start + 2, Number($('#trim-end').value) || start + 30);
    const dur = end - start;
    window.location.href = `/api/recordings/trim/${state.currentClipId}?start=${start}&duration=${dur}`;
    toast(`Exporting ${dur}s trimmed MP4 clip...`);
  });

  // Synchronized Multi-Cam Playback
  $('#btn-multicam-toggle').addEventListener('click', () => {
    state.multicamMode = !state.multicamMode;
    $('#multicam-panel').classList.toggle('hidden', !state.multicamMode);
    $('#single-playback-panel').classList.toggle('hidden', state.multicamMode);
    $('#btn-multicam-toggle').classList.toggle('btn-primary', state.multicamMode);
    if (state.multicamMode) renderMultiCamSync();
  });

  function renderMultiCamSync() {
    const grid = $('#multicam-grid');
    grid.innerHTML = '';
    const byCam = new Map();
    for (const c of state.clips) {
      if (!byCam.has(c.cameraId)) byCam.set(c.cameraId, c);
    }
    const picks = Array.from(byCam.values()).slice(0, 4);
    if (picks.length === 0) {
      grid.innerHTML = `<div class="muted" style="padding:20px;">No clips available for multi-cam sync.</div>`;
      return;
    }
    for (const clip of picks) {
      const tile = document.createElement('div');
      tile.className = 'cam-tile';
      tile.innerHTML = `
        <div class="cam-tile-head">
          <strong>${escHtml(clip.cameraName)}</strong>
          <span class="muted small-text">${formatTime(clip.startTime)}</span>
        </div>
        <div class="cam-video-box">
          <video class="mc-video" src="/api/recordings/stream/${clip.id}" muted playsinline controls></video>
        </div>
      `;
      grid.appendChild(tile);
    }
  }

  $('#mc-play-all').addEventListener('click', () => $$('.mc-video').forEach((v) => v.play().catch(() => {})));
  $('#mc-pause-all').addEventListener('click', () => $$('.mc-video').forEach((v) => v.pause()));
  $('#mc-scrubber').addEventListener('input', (e) => {
    const sec = Number(e.target.value) || 0;
    const mm = String(Math.floor(sec / 60)).padStart(2, '0');
    const ss = String(sec % 60).padStart(2, '0');
    $('#mc-time-label').textContent = `${mm}:${ss}`;
    $$('.mc-video').forEach((v) => {
      if (Number.isFinite(v.duration) && sec < v.duration) v.currentTime = sec;
    });
  });

  $$('.speed-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const spd = Number(btn.dataset.speed);
      $('#playback-video').playbackRate = spd;
      $$('.speed-btn').forEach((b) => b.classList.toggle('active', b === btn));
    });
  });

  $('#rec-filter-cam').addEventListener('change', loadRecordings);
  $('#rec-filter-date').addEventListener('change', loadRecordings);
  $('#rec-filter-label').addEventListener('change', loadRecordings);
  $('#btn-rec-refresh').addEventListener('click', loadRecordings);

  // ==========================================================================
  // Cameras Management & Visual Motion Zone / Privacy Mask Editor
  // ==========================================================================

  async function loadProfiles() {
    const res = await api('/api/profiles');
    state.profiles = res.profiles || [];
    $('#cam-brand').innerHTML = state.profiles
      .map((p) => `<option value="${p.id}">${escHtml(p.name)}</option>`)
      .join('');
  }

  async function loadCameras() {
    const res = await api('/api/cameras');
    state.cameras = res.cameras || [];
    updateStatusBadges();
    renderCamerasList();
  }

  function renderCamerasList() {
    const container = $('#cameras-list');
    if (state.cameras.length === 0) {
      container.innerHTML = `<div class="empty-state" style="grid-column:1/-1;">
        <h3>No Cameras Added</h3>
        <p class="muted">Use Network Scan to auto-discover cameras or add any RTSP/ONVIF/HTTP/RTMP camera manually.</p>
      </div>`;
      return;
    }

    container.innerHTML = '';
    for (const cam of state.cameras) {
      const isRec = Boolean(cam.runtime?.recording);
      const isOnline = Boolean(cam.runtime?.online);
      const hasZone = Boolean(cam.motionZone && cam.motionZone.w > 0.05);
      const maskCount = Array.isArray(cam.privacyMasks) ? cam.privacyMasks.length : 0;
      const card = document.createElement('div');
      card.className = 'cam-card';
      card.innerHTML = `
        <div class="cam-card-top">
          <div>
            <strong>${escHtml(cam.name)}</strong>
            <div class="muted small-text">${escHtml(cam.brand.toUpperCase())} • ${escHtml(cam.ip || 'Custom URL')}</div>
          </div>
          <div style="display:flex;gap:4px;">
            <span class="health-pill ${isOnline ? 'online' : 'offline'}">${isOnline ? 'Online' : 'Offline'}</span>
            <span class="pill ${isRec ? 'pill-rec' : ''}">${isRec ? '● REC' : (cam.runtime?.recordingState || 'IDLE').toUpperCase()}</span>
          </div>
        </div>
        <div class="cam-card-meta">
          <span>Stream: <strong>${escHtml(formatHealthSummary(cam.runtime))}</strong></span>
          <span>Segment: <strong>${cam.segmentMinutes} min</strong> • Motion: <strong>${cam.motionEnabled !== false ? (hasZone ? 'Custom Zone' : 'Full Frame') : 'Off'}</strong></span>
          <span>Privacy Masks: <strong>${maskCount}</strong> • Retention: <strong>${cam.retentionDays ? `${cam.retentionDays}d` : `Global (${state.settings?.retentionDays || 14}d)`}</strong></span>
          ${cam.runtime?.recordingError ? `<span style="color:#fca5a5;">Error: ${escHtml(cam.runtime.recordingError)}</span>` : ''}
        </div>
        <div class="cam-card-actions">
          <button class="btn btn-xs btn-primary" data-act="live">📹 Live / PTZ</button>
          <button class="btn btn-xs ${isRec ? 'btn-danger' : 'btn-accent'}" data-act="rec">${isRec ? '■ Stop REC' : '● Start REC'}</button>
          ${state.user?.role === 'admin' ? `
            <button class="btn btn-xs btn-secondary" data-act="zones">🎯 Zones</button>
            <button class="btn btn-xs btn-secondary" data-act="edit">✏️ Edit</button>
            <button class="btn btn-xs btn-ghost" data-act="del">🗑</button>
          ` : ''}
        </div>
      `;

      card.querySelector('[data-act="live"]').addEventListener('click', () => openControlModal(cam.id));
      card.querySelector('[data-act="rec"]').addEventListener('click', () => toggleCameraRecord(cam.id));
      const zoneBtn = card.querySelector('[data-act="zones"]');
      if (zoneBtn) zoneBtn.addEventListener('click', () => openZoneModal(cam.id));
      const editBtn = card.querySelector('[data-act="edit"]');
      if (editBtn) editBtn.addEventListener('click', () => openCameraModal(cam.id));
      const delBtn = card.querySelector('[data-act="del"]');
      if (delBtn) {
        delBtn.addEventListener('click', async () => {
          if (!confirm(`Remove camera "${cam.name}"? Existing recordings on disk will remain.`)) return;
          await api(`/api/cameras/${cam.id}`, { method: 'DELETE' });
          toast('Camera removed');
          await loadCameras();
        });
      }
      container.appendChild(card);
    }
  }

  // Visual Motion Zone & Privacy Mask Canvas Editor
  function openZoneModal(camId) {
    const cam = state.cameras.find((c) => c.id === camId);
    if (!cam) return;
    state.zoneCamId = camId;
    state.zoneMode = 'motion';
    state.zoneDraftMotion = cam.motionZone ? { ...cam.motionZone } : null;
    state.zoneDraftMasks = Array.isArray(cam.privacyMasks) ? cam.privacyMasks.map((m) => ({ ...m })) : [];

    const img = $('#zone-snap-img');
    img.src = `/api/cameras/${cam.id}/snapshot?t=${Date.now()}`;
    img.onload = () => drawZoneCanvas();
    $('#zone-mode-motion').className = 'btn btn-sm btn-accent';
    $('#zone-mode-mask').className = 'btn btn-sm btn-secondary';
    $('#zone-modal').classList.remove('hidden');
    setTimeout(drawZoneCanvas, 200);
  }

  function closeZoneModal() {
    state.zoneCamId = null;
    $('#zone-modal').classList.add('hidden');
  }

  function drawZoneCanvas(previewBox = null) {
    const canvas = $('#zone-canvas');
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    canvas.width = rect.width;
    canvas.height = rect.height;
    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, canvas.width, canvas.height);

    // Draw Privacy Masks (solid black)
    for (const m of state.zoneDraftMasks) {
      ctx.fillStyle = 'rgba(0, 0, 0, 0.85)';
      ctx.fillRect(m.x * canvas.width, m.y * canvas.height, m.w * canvas.width, m.h * canvas.height);
      ctx.strokeStyle = '#ef4444';
      ctx.lineWidth = 2;
      ctx.strokeRect(m.x * canvas.width, m.y * canvas.height, m.w * canvas.width, m.h * canvas.height);
    }

    // Draw Motion Zone (green highlight)
    if (state.zoneDraftMotion) {
      const z = state.zoneDraftMotion;
      ctx.fillStyle = 'rgba(34, 197, 94, 0.22)';
      ctx.fillRect(z.x * canvas.width, z.y * canvas.height, z.w * canvas.width, z.h * canvas.height);
      ctx.strokeStyle = '#22c55e';
      ctx.lineWidth = 2.5;
      ctx.strokeRect(z.x * canvas.width, z.y * canvas.height, z.w * canvas.width, z.h * canvas.height);
    }

    if (previewBox) {
      ctx.strokeStyle = state.zoneMode === 'motion' ? '#4ade80' : '#f87171';
      ctx.setLineDash([5, 5]);
      ctx.lineWidth = 2;
      ctx.strokeRect(previewBox.x * canvas.width, previewBox.y * canvas.height, previewBox.w * canvas.width, previewBox.h * canvas.height);
    }
  }

  let zoneDragging = null;
  const zoneCanvas = $('#zone-canvas');
  const getNormPt = (e) => {
    const r = zoneCanvas.getBoundingClientRect();
    const clientX = e.touches ? e.touches[0].clientX : e.clientX;
    const clientY = e.touches ? e.touches[0].clientY : e.clientY;
    return {
      x: Math.max(0, Math.min(1, (clientX - r.left) / r.width)),
      y: Math.max(0, Math.min(1, (clientY - r.top) / r.height)),
    };
  };

  zoneCanvas.addEventListener('mousedown', (e) => { zoneDragging = getNormPt(e); });
  zoneCanvas.addEventListener('mousemove', (e) => {
    if (!zoneDragging) return;
    const p = getNormPt(e);
    drawZoneCanvas({
      x: Math.min(zoneDragging.x, p.x),
      y: Math.min(zoneDragging.y, p.y),
      w: Math.abs(p.x - zoneDragging.x),
      h: Math.abs(p.y - zoneDragging.y),
    });
  });
  zoneCanvas.addEventListener('mouseup', (e) => {
    if (!zoneDragging) return;
    const p = getNormPt(e);
    const box = {
      x: Math.min(zoneDragging.x, p.x),
      y: Math.min(zoneDragging.y, p.y),
      w: Math.abs(p.x - zoneDragging.x),
      h: Math.abs(p.y - zoneDragging.y),
    };
    zoneDragging = null;
    if (box.w > 0.02 && box.h > 0.02) {
      if (state.zoneMode === 'motion') state.zoneDraftMotion = box;
      else state.zoneDraftMasks.push(box);
    }
    drawZoneCanvas();
  });

  $('#zone-mode-motion').addEventListener('click', () => {
    state.zoneMode = 'motion';
    $('#zone-mode-motion').className = 'btn btn-sm btn-accent';
    $('#zone-mode-mask').className = 'btn btn-sm btn-secondary';
  });
  $('#zone-mode-mask').addEventListener('click', () => {
    state.zoneMode = 'mask';
    $('#zone-mode-mask').className = 'btn btn-sm btn-danger';
    $('#zone-mode-motion').className = 'btn btn-sm btn-secondary';
  });
  $('#zone-clear-motion').addEventListener('click', () => { state.zoneDraftMotion = null; drawZoneCanvas(); });
  $('#zone-clear-masks').addEventListener('click', () => { state.zoneDraftMasks = []; drawZoneCanvas(); });
  $('#btn-save-zones').addEventListener('click', async () => {
    try {
      await api(`/api/cameras/${state.zoneCamId}`, {
        method: 'PUT',
        body: {
          motionZone: state.zoneDraftMotion,
          privacyMasks: state.zoneDraftMasks,
        },
      });
      toast('Motion zone & privacy masks saved! Stream restarting...');
      closeZoneModal();
      loadCameras();
    } catch (err) {
      toast(err.message, 'err');
    }
  });

  function updateBrandNotes() {
    const p = state.profiles.find((x) => x.id === $('#cam-brand').value);
    $('#cam-brand-notes').textContent = p ? p.notes : '';
    if (p && !$('#cam-id').value) {
      if (p.defaultPort) $('#cam-port').value = p.defaultPort;
      if (p.defaultOnvifPort) $('#cam-onvif-port').value = p.defaultOnvifPort;
    }
  }

  $('#cam-brand').addEventListener('change', updateBrandNotes);
  $('#cam-rec-mode').addEventListener('change', (e) => {
    $('#cam-schedule-box').classList.toggle('hidden', e.target.value !== 'scheduled');
  });
  $('#btn-open-zones').addEventListener('click', () => {
    const id = $('#cam-id').value;
    if (id) {
      closeCameraModal();
      openZoneModal(id);
    }
  });

  function openCameraModal(camId = null, prefill = null) {
    $('#camera-form').reset();
    $('#cam-probe-result').classList.add('hidden');
    $('#cam-id').value = '';
    $('#cam-onvif-xaddr').value = '';
    $('#cam-onvif-ptz-url').value = '';
    $('#cam-onvif-profile-token').value = '';
    $('#btn-open-zones').classList.toggle('hidden', !camId);

    const defSeg = state.settings?.defaultSegmentMinutes || 15;
    $('#cam-seg-minutes').value = String(defSeg);

    if (camId) {
      const cam = state.cameras.find((c) => c.id === camId);
      if (!cam) return;
      $('#cam-modal-title').textContent = `Edit Camera — ${cam.name}`;
      $('#cam-id').value = cam.id;
      $('#cam-name').value = cam.name;
      $('#cam-brand').value = cam.brand || 'onvif';
      $('#cam-ip').value = cam.ip || '';
      $('#cam-port').value = cam.port || 554;
      $('#cam-onvif-port').value = cam.onvifPort || 80;
      $('#cam-onvif-xaddr').value = cam.onvifXAddr || '';
      $('#cam-onvif-ptz-url').value = cam.onvifPtzUrl || '';
      $('#cam-onvif-profile-token').value = cam.onvifProfileToken || '';
      $('#cam-username').value = cam.username || '';
      $('#cam-password').value = cam.password || '';
      $('#cam-channel').value = cam.channel || 1;
      $('#cam-stream-url').value = cam.streamUrl || '';
      $('#cam-sub-url').value = cam.subStreamUrl || '';
      $('#cam-transport').value = cam.transport || 'tcp';
      $('#cam-rec-mode').value = cam.recordingMode || 'continuous';
      $('#cam-seg-minutes').value = String(cam.segmentMinutes || defSeg);
      $('#cam-retention-days').value = cam.retentionDays || '';
      $('#cam-save-subdir').value = cam.saveSubdir || '';
      $('#cam-rec-enabled').checked = cam.recordingEnabled !== false;
      $('#cam-motion-enabled').checked = cam.motionEnabled !== false;
      $('#cam-motion-sens').value = String(cam.motionSensitivity || 0.022);
      $('#cam-ptz-enabled').checked = Boolean(cam.ptzEnabled);
      $('#cam-audio-enabled').checked = cam.audioEnabled !== false;
      if (cam.schedule) {
        $('#cam-sched-start').value = cam.schedule.startTime || '00:00';
        $('#cam-sched-end').value = cam.schedule.endTime || '23:59';
      }
    } else {
      $('#cam-modal-title').textContent = 'Add Camera & Setup Recording';
      if (prefill) {
        $('#cam-name').value = prefill.name || `Camera ${prefill.ip || ''}`.trim();
        $('#cam-brand').value = prefill.brand || 'onvif';
        $('#cam-ip').value = prefill.ip || '';
        $('#cam-onvif-port').value = prefill.onvifPort || 80;
        $('#cam-onvif-xaddr').value = prefill.xaddr || '';
        $('#cam-ptz-enabled').checked = Boolean(prefill.onvif);
      }
    }

    $('#cam-schedule-box').classList.toggle('hidden', $('#cam-rec-mode').value !== 'scheduled');
    updateBrandNotes();
    $('#camera-modal').classList.remove('hidden');
  }

  function closeCameraModal() {
    $('#camera-modal').classList.add('hidden');
  }

  $('#btn-generate-urls').addEventListener('click', async () => {
    try {
      const res = await api('/api/profiles/build-url', {
        method: 'POST',
        body: {
          brand: $('#cam-brand').value,
          ip: $('#cam-ip').value.trim(),
          port: $('#cam-port').value,
          username: $('#cam-username').value,
          password: $('#cam-password').value,
          channel: $('#cam-channel').value,
        },
      });
      if (res.mainUrl) $('#cam-stream-url').value = res.mainUrl;
      if (res.subUrl) $('#cam-sub-url').value = res.subUrl;
      toast('Stream URLs generated from brand profile');
    } catch (err) {
      toast(err.message, 'err');
    }
  });

  $('#btn-onvif-probe').addEventListener('click', async () => {
    const out = $('#cam-probe-result');
    out.className = 'probe-result';
    out.textContent = 'Probing camera via ONVIF...';
    out.classList.remove('hidden');
    try {
      const res = await api('/api/discovery/onvif-probe', {
        method: 'POST',
        body: {
          ip: $('#cam-ip').value.trim(),
          onvifPort: Number($('#cam-onvif-port').value) || 80,
          xaddr: $('#cam-onvif-xaddr').value.trim(),
          username: $('#cam-username').value,
          password: $('#cam-password').value,
        },
      });
      const info = res.info;
      if (info.mainStreamUrl) $('#cam-stream-url').value = info.mainStreamUrl;
      if (info.subStreamUrl) $('#cam-sub-url').value = info.subStreamUrl;
      if (info.deviceUrl) $('#cam-onvif-xaddr').value = info.deviceUrl;
      if (info.ptzUrl) $('#cam-onvif-ptz-url').value = info.ptzUrl;
      if (info.profileToken) $('#cam-onvif-profile-token').value = info.profileToken;
      if (info.ptzSupported) $('#cam-ptz-enabled').checked = true;
      out.className = 'probe-result ok';
      out.textContent = `ONVIF Connected: ${info.manufacturer || 'Camera'} ${info.model || ''} ${info.ptzSupported ? '(PTZ Supported)' : ''}`;
    } catch (err) {
      out.className = 'probe-result err';
      out.textContent = `ONVIF Probe failed: ${err.message}`;
    }
  });

  $('#btn-test-stream').addEventListener('click', async () => {
    const out = $('#cam-probe-result');
    out.className = 'probe-result';
    out.textContent = 'Testing stream with FFprobe...';
    out.classList.remove('hidden');
    try {
      const res = await api('/api/cameras/probe', {
        method: 'POST',
        body: {
          streamUrl: $('#cam-stream-url').value.trim(),
          transport: $('#cam-transport').value,
        },
      });
      if (res.ok) {
        out.className = 'probe-result ok';
        out.textContent = `Connected! Video: ${res.videoCodec} (${res.width}×${res.height}) • Audio: ${res.audioCodec || 'none'}`;
      } else {
        out.className = 'probe-result err';
        out.textContent = `Stream test failed: ${res.error}`;
      }
    } catch (err) {
      out.className = 'probe-result err';
      out.textContent = err.message;
    }
  });

  $('#camera-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const id = $('#cam-id').value;
    const brandProfile = state.profiles.find((p) => p.id === $('#cam-brand').value);
    const payload = {
      name: $('#cam-name').value.trim(),
      brand: $('#cam-brand').value,
      protocol: brandProfile?.protocol || 'rtsp',
      ip: $('#cam-ip').value.trim(),
      port: Number($('#cam-port').value) || 554,
      onvifPort: Number($('#cam-onvif-port').value) || 80,
      onvifXAddr: $('#cam-onvif-xaddr').value.trim(),
      onvifPtzUrl: $('#cam-onvif-ptz-url').value.trim(),
      onvifProfileToken: $('#cam-onvif-profile-token').value.trim(),
      username: $('#cam-username').value,
      password: $('#cam-password').value,
      channel: Number($('#cam-channel').value) || 1,
      streamUrl: $('#cam-stream-url').value.trim(),
      subStreamUrl: $('#cam-sub-url').value.trim(),
      transport: $('#cam-transport').value,
      recordingEnabled: $('#cam-rec-enabled').checked,
      motionEnabled: $('#cam-motion-enabled').checked,
      motionSensitivity: Number($('#cam-motion-sens').value) || 0.022,
      recordingMode: $('#cam-rec-mode').value,
      segmentMinutes: Number($('#cam-seg-minutes').value),
      retentionDays: $('#cam-retention-days').value ? Number($('#cam-retention-days').value) : null,
      saveSubdir: $('#cam-save-subdir').value.trim(),
      ptzEnabled: $('#cam-ptz-enabled').checked,
      audioEnabled: $('#cam-audio-enabled').checked,
      schedule: {
        days: [0, 1, 2, 3, 4, 5, 6],
        startTime: $('#cam-sched-start').value || '00:00',
        endTime: $('#cam-sched-end').value || '23:59',
      },
    };

    try {
      if (id) {
        await api(`/api/cameras/${id}`, { method: 'PUT', body: payload });
        toast('Camera updated');
      } else {
        await api('/api/cameras', { method: 'POST', body: payload });
        toast('Camera added & recording configured!');
      }
      closeCameraModal();
      await loadCameras();
      if (state.activeTab === 'live') renderLiveGrid();
    } catch (err) {
      toast(err.message, 'err');
    }
  });

  // ==========================================================================
  // Network Camera Auto-Discovery
  // ==========================================================================

  async function loadSubnets() {
    try {
      const res = await api('/api/discovery/subnets');
      const subs = res.subnets || [];
      if (subs.length > 0) {
        $('#scan-subnet').placeholder = `Auto-detected: ${subs[0].cidr}`;
        $('#scan-subnets-hint').textContent = `Detected local interfaces: ${subs.map((s) => `${s.interface} (${s.cidr})`).join(', ')}`;
      }
    } catch {}
  }

  $('#btn-start-scan').addEventListener('click', async () => {
    const btn = $('#btn-start-scan');
    const status = $('#scan-status');
    const results = $('#scan-results');
    btn.disabled = true;
    status.textContent = 'Scanning network via ONVIF WS-Discovery & camera port scan (takes ~4–8 seconds)...';
    status.classList.remove('hidden');
    results.innerHTML = '';

    try {
      const res = await api('/api/discovery/scan', {
        method: 'POST',
        body: {
          subnet: $('#scan-subnet').value.trim(),
          includeSubnetScan: $('#scan-include-subnet').checked,
        },
      });
      const devices = res.devices || [];
      status.textContent = `Scan complete — found ${devices.length} potential camera${devices.length === 1 ? '' : 's'} on the network.`;

      if (devices.length === 0) {
        results.innerHTML = `<div class="empty-state" style="grid-column:1/-1;">
          <h3>No Cameras Discovered</h3>
          <p class="muted">Ensure Docker is running with <code>network_mode: host</code> for ONVIF multicast, or enter your LAN subnet (e.g. <code>192.168.1.0/24</code>) above.</p>
        </div>`;
        return;
      }

      for (const dev of devices) {
        const card = document.createElement('div');
        card.className = 'cam-card';
        card.innerHTML = `
          <div class="cam-card-top">
            <div>
              <strong>${escHtml(dev.name)}</strong>
              <div class="muted small-text">${escHtml(dev.ip)} • Brand hint: ${escHtml(dev.brand)}</div>
            </div>
            <span class="pill ${dev.alreadyAdded ? 'pill-ok' : ''}">${dev.alreadyAdded ? 'Added' : (dev.onvif ? 'ONVIF' : 'RTSP')}</span>
          </div>
          <div class="cam-card-meta">
            <span>Open Ports: ${(dev.openPorts || []).join(', ') || 'none'}</span>
            <span>Discovery: ${escHtml(dev.source)}</span>
          </div>
          <div class="cam-card-actions">
            <button class="btn btn-xs btn-primary" data-act="add">+ Add &amp; Setup Recording</button>
          </div>
        `;
        card.querySelector('[data-act="add"]').addEventListener('click', () => openCameraModal(null, dev));
        results.appendChild(card);
      }
    } catch (err) {
      status.textContent = `Scan error: ${err.message}`;
    } finally {
      btn.disabled = false;
    }
  });

  // ==========================================================================
  // Settings, AI, Alerts, Directory Browser, Users & Audit Log
  // ==========================================================================

  async function loadSettings() {
    try {
      const res = await api('/api/settings');
      state.settings = res.settings;
      state.disk = res.disk;
      state.webrtcAvailable = Boolean(res.webrtcAvailable);

      $('#set-app-name').value = res.settings.appName || 'LQUID8 Surveillance';
      $('#set-recordings-dir').value = res.settings.recordingsDir;
      $('#set-segment-minutes').value = String(res.settings.defaultSegmentMinutes);
      $('#set-retention-days').value = String(res.settings.retentionDays);
      $('#set-max-storage').value = String(res.settings.maxStorageGb || 0);
      $('#set-transport').value = res.settings.defaultTransport || 'tcp';
      $('#set-auto-cleanup').checked = res.settings.autoCleanupEnabled !== false;
      $('#set-webrtc-enabled').checked = res.settings.webrtcEnabled !== false;

      const ai = res.settings.ai || {};
      $('#ai-enabled').checked = Boolean(ai.enabled);
      $('#ai-endpoint').value = ai.endpointUrl || '';
      $('#ai-labels').value = (ai.alertLabels || []).join(', ');
      $('#ai-confidence').value = String(ai.minConfidence || 0.45);

      const alerts = res.settings.alerts || {};
      $('#alert-motion-enabled').checked = Boolean(alerts.motionAlertsEnabled);
      $('#alert-offline-enabled').checked = alerts.offlineAlertsEnabled !== false;
      $('#alert-cooldown').value = String(alerts.cooldownSeconds || 60);
      $('#alert-discord').value = alerts.discordWebhook || '';
      $('#alert-tg-token').value = alerts.telegramBotToken || '';
      $('#alert-tg-chat').value = alerts.telegramChatId || '';
      $('#alert-ntfy').value = alerts.ntfyUrl || '';

      if (res.lastCleanup) {
        $('#cleanup-last-info').textContent =
          `Last cleanup: ${new Date(res.lastCleanup.timestamp).toLocaleString()} — removed ${res.lastCleanup.deletedFiles} files (${formatBytes(res.lastCleanup.freedBytes)} freed)`;
      } else {
        $('#cleanup-last-info').textContent = 'No cleanup runs recorded yet.';
      }
      updateDiskWidgets();
    } catch (err) {
      toast(err.message, 'err');
    }
  }

  $('#settings-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const labels = $('#ai-labels').value
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);
      const res = await api('/api/settings', {
        method: 'PUT',
        body: {
          appName: $('#set-app-name').value.trim() || 'LQUID8 Surveillance',
          recordingsDir: $('#set-recordings-dir').value.trim(),
          defaultSegmentMinutes: Number($('#set-segment-minutes').value),
          retentionDays: Number($('#set-retention-days').value),
          maxStorageGb: Number($('#set-max-storage').value) || 0,
          defaultTransport: $('#set-transport').value,
          autoCleanupEnabled: $('#set-auto-cleanup').checked,
          webrtcEnabled: $('#set-webrtc-enabled').checked,
          ai: {
            enabled: $('#ai-enabled').checked,
            endpointUrl: $('#ai-endpoint').value.trim(),
            minConfidence: Number($('#ai-confidence').value) || 0.45,
            alertLabels: labels,
          },
          alerts: {
            motionAlertsEnabled: $('#alert-motion-enabled').checked,
            offlineAlertsEnabled: $('#alert-offline-enabled').checked,
            cooldownSeconds: Number($('#alert-cooldown').value) || 60,
            discordWebhook: $('#alert-discord').value.trim(),
            telegramBotToken: $('#alert-tg-token').value.trim(),
            telegramChatId: $('#alert-tg-chat').value.trim(),
            ntfyUrl: $('#alert-ntfy').value.trim(),
          },
        },
      });
      state.settings = res.settings;
      state.disk = res.disk;
      state.webrtcAvailable = Boolean(res.webrtcAvailable);
      if (res.settings.appName) {
        $('#auth-brand-title').textContent = res.settings.appName;
        $('#topbar-app-name').textContent = res.settings.appName;
        document.title = res.settings.appName;
      }
      updateDiskWidgets();
      toast('Settings, AI & alert preferences saved!');
    } catch (err) {
      toast(err.message, 'err');
    }
  });

  $('#btn-test-ai').addEventListener('click', async () => {
    try {
      const res = await api('/api/ai/test', {
        method: 'POST',
        body: { endpointUrl: $('#ai-endpoint').value.trim() },
      });
      toast(`AI server reachable (${res.result.origin}, HTTP ${res.result.status})`);
    } catch (err) {
      toast(err.message, 'err');
    }
  });

  $('#btn-test-alert').addEventListener('click', async () => {
    try {
      const res = await api('/api/alerts/test', { method: 'POST' });
      const sent = res.result?.sent || [];
      if (sent.length === 0) {
        toast('Configure a Discord, Telegram, or ntfy URL and click Save Settings first.', 'err');
      } else {
        toast(`Test alert dispatched (${sent.map((s) => `${s.channel}:${s.ok ? 'ok' : s.error}`).join(', ')})`);
      }
    } catch (err) {
      toast(err.message, 'err');
    }
  });

  $('#btn-run-cleanup').addEventListener('click', async () => {
    try {
      const res = await api('/api/storage/cleanup', { method: 'POST' });
      state.disk = res.disk;
      updateDiskWidgets();
      toast(`Cleanup done: ${res.summary.deletedFiles} old files removed (${formatBytes(res.summary.freedBytes)} freed).`);
      loadSettings();
    } catch (err) {
      toast(err.message, 'err');
    }
  });

  async function loadAuditLogs() {
    try {
      const res = await api('/api/audit');
      const list = $('#audit-list');
      list.innerHTML = '';
      const logs = res.logs || [];
      if (logs.length === 0) {
        list.innerHTML = `<span class="muted small-text">No activity logged yet.</span>`;
        return;
      }
      for (const l of logs.slice(0, 60)) {
        const row = document.createElement('div');
        row.className = 'audit-row';
        row.innerHTML = `
          <div><strong>${escHtml(l.user)}</strong> • <code>${escHtml(l.action)}</code> ${escHtml(l.detail)}</div>
          <span class="muted">${new Date(l.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
        `;
        list.appendChild(row);
      }
    } catch {}
  }

  $('#btn-audit-refresh').addEventListener('click', loadAuditLogs);

  async function browseDir(targetPath) {
    try {
      const res = await api(`/api/storage/browse?path=${encodeURIComponent(targetPath)}`);
      state.dirCurrent = res.current;
      state.dirParent = res.parent;
      $('#dir-current-path').textContent = res.current;
      $('#dir-btn-up').disabled = !res.parent;

      const list = $('#dir-list');
      list.innerHTML = '';
      if (res.folders.length === 0) {
        list.innerHTML = `<div class="muted" style="padding:14px;text-align:center;">No subfolders</div>`;
      } else {
        for (const f of res.folders) {
          const item = document.createElement('div');
          item.className = 'dir-item';
          item.innerHTML = `<span>📁</span><span>${escHtml(f.name)}</span>`;
          item.addEventListener('click', () => browseDir(f.path));
          list.appendChild(item);
        }
      }
      $('#dir-modal').classList.remove('hidden');
    } catch (err) {
      toast(err.message, 'err');
    }
  }

  function closeDirModal() {
    $('#dir-modal').classList.add('hidden');
  }

  $('#btn-browse-dir').addEventListener('click', () => {
    browseDir($('#set-recordings-dir').value.trim() || '/recordings');
  });
  $('#dir-btn-up').addEventListener('click', () => {
    if (state.dirParent) browseDir(state.dirParent);
  });
  $('#dir-btn-mkdir').addEventListener('click', async () => {
    const name = $('#dir-new-name').value.trim();
    if (!name) return;
    try {
      await api('/api/storage/mkdir', {
        method: 'POST',
        body: { parentPath: state.dirCurrent, folderName: name },
      });
      $('#dir-new-name').value = '';
      browseDir(state.dirCurrent);
      toast('Folder created');
    } catch (err) {
      toast(err.message, 'err');
    }
  });
  $('#dir-btn-select').addEventListener('click', () => {
    $('#set-recordings-dir').value = state.dirCurrent;
    closeDirModal();
  });

  $('#password-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('/api/auth/password', {
        method: 'POST',
        body: {
          currentPassword: $('#pw-current').value,
          newPassword: $('#pw-new').value,
        },
      });
      $('#password-form').reset();
      toast('Password updated successfully');
    } catch (err) {
      toast(err.message, 'err');
    }
  });

  async function loadUsers() {
    try {
      const res = await api('/api/users');
      const list = $('#users-list');
      list.innerHTML = '';
      for (const u of res.users || []) {
        const row = document.createElement('div');
        row.className = 'user-row';
        row.innerHTML = `
          <div><strong>${escHtml(u.username)}</strong> <span class="pill">${u.role}</span> ${u.totpEnabled ? '<span class="pill pill-ok">2FA</span>' : ''}</div>
          ${u.id !== state.user.id ? `<button class="btn btn-xs btn-danger">Remove</button>` : `<span class="muted small-text">You</span>`}
        `;
        const btn = row.querySelector('button');
        if (btn) {
          btn.addEventListener('click', async () => {
            if (!confirm(`Delete user ${u.username}?`)) return;
            await api(`/api/users/${u.id}`, { method: 'DELETE' });
            toast('User deleted');
            loadUsers();
          });
        }
        list.appendChild(row);
      }
    } catch {}
  }

  $('#add-user-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('/api/users', {
        method: 'POST',
        body: {
          username: $('#new-user-name').value.trim(),
          password: $('#new-user-pass').value,
          role: $('#new-user-role').value,
        },
      });
      $('#add-user-form').reset();
      toast('User created');
      loadUsers();
    } catch (err) {
      toast(err.message, 'err');
    }
  });

  window.lquid8 = {
    switchTab,
    openCameraModal,
    closeCameraModal,
    openZoneModal,
    closeZoneModal,
    closeControlModal,
    closeDirModal,
  };

  boot();
})();
