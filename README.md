# LQUID8 Surveillance (Docker / Portainer Edition)

A self-hosted, open-source Network Video Recorder (NVR / VMS) web application, packaged for easy deployment on **Docker** and **Portainer**.

## Features

- **First-Time Login Setup**: Automatically prompts you to create your Administrator username and password on first launch (bcrypt-hashed passwords, `HttpOnly` JWT session cookies, plus Admin/Viewer user management).
- **Dedicated Live View & Full Control Tab**: Monitor all connected cameras in 1×1, 2×2, 3×3, or 4×4 grids with one-click **ONVIF PTZ controls** (pan/tilt/zoom/home), **Start/Stop Recording**, **Instant Snapshot**, **HD Main / Mobile Sub stream switching**, **Audio mute/unmute**, **Digital Zoom (1×–4×)**, and **Fullscreen**.
- **Segmented Recording (≤ 15 Minutes Max)**: Choose recording clip lengths of **1, 2, 3, 5, 10, or 15 minutes** (strictly capped at 15 min) globally or per camera, in Continuous (24/7), Scheduled, or Manual modes.
- **24-Hour Timeline & Playback**: Visual 24-hour recording bar, HTML5 video scrubbing with 0.5×–8× playback speeds, MP4 download, and **Lock/Protect** to prevent important clips from being auto-deleted.
- **Automatic Network Camera Discovery**: Built-in **ONVIF WS-Discovery** (UDP multicast) + **Local Subnet Port Scanner** with one-click **Add & Setup Recording**.
- **Universal Camera Compatibility**: Supports **ONVIF Profile S/T**, **RTSP/RTSPS**, **RTMP**, **HTTP MJPEG**, and **HLS**, with pre-configured URL profiles for **25+ camera brands** (Hikvision, Dahua, Reolink, Amcrest, Lorex, TP-Link Tapo/VIGI, Axis, Uniview, UniFi Protect, Wyze, Eufy, Foscam, Ezviz, Swann, Hanwha/Wisenet, Bosch, Panasonic, Sony, Vivotek, Milesight, Sunba/XMeye, and more) plus FFprobe connection testing.
- **Custom Recordings Save Directory**: Mount any host/NAS folder in Portainer and browse/create subfolders directly inside **Settings & Storage** (plus optional per-camera subfolders).
- **Automatic Retention Cleanup**: Automatically removes old unlocked recordings after **X days** (global default + per-camera override) and optional max storage cap (GB).
- **Desktop & Mobile Responsive**: Full sidebar workspace on desktop and touch-friendly bottom navigation bar + mobile sub-stream defaults + PWA Home Screen support on iOS and Android.

---

## Installing on Portainer

### Method 1: Deploy from Git Repository (Recommended)
1. Push the `lquid8-surveillance` folder to your GitHub / GitLab / Gitea repository.
2. Open **Portainer** → **Stacks** → **+ Add stack**.
3. Give it a name (e.g. `lquid8-surveillance`) and choose **Repository**.
4. Enter your repository URL and set **Compose path** to `portainer-stack.yml`.
5. *(Optional)* To save recordings to a specific folder on your server/NAS, change the volume mount in `portainer-stack.yml`:
   ```yaml
   volumes:
     - lquid8_config:/config
     - /path/on/your/nas/Recordings:/recordings
   ```
6. Click **Deploy the stack**.
7. Open `http://<YOUR-SERVER-IP>:8080` in your browser and complete the **First-Time Setup**.

### Method 2: Build Locally & Deploy via Portainer Web Editor
1. Copy the `lquid8-surveillance` folder to your Docker host and build the image:
   ```bash
   cd lquid8-surveillance
   docker build -t lquid8-surveillance:latest .
   ```
2. Open **Portainer** → **Stacks** → **+ Add stack** → **Web editor**.
3. Paste the following stack YAML (adjust `/path/to/your/recordings` to your desired folder):
   ```yaml
   services:
     lquid8-surveillance:
       image: lquid8-surveillance:latest
       container_name: lquid8-surveillance
       restart: unless-stopped
       network_mode: host
       environment:
         - PORT=8080
         - TZ=Pacific/Auckland
         - CONFIG_DIR=/config
         - RECORDINGS_DIR=/recordings
       volumes:
         - lquid8_config:/config
         - /path/to/your/recordings:/recordings

   volumes:
     lquid8_config:
   ```
4. Click **Deploy the stack** and open `http://<YOUR-SERVER-IP>:8080`.

> **Note on Network Scanning:** `network_mode: host` allows the container to send ONVIF UDP multicast discovery packets directly on your LAN. If your environment requires bridge networking, remove `network_mode: host`, add `ports: ["8080:8080"]`, and enter your LAN subnet (e.g. `192.168.1.0/24`) in the **Network Scan** tab.
