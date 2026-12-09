// Universal IP Camera Brand & Protocol Compatibility Library
// Covers ONVIF Profile S/T, RTSP, RTMP, HTTP MJPEG, HLS and 25+ major camera manufacturers.

const CAMERA_PROFILES = [
  {
    id: 'onvif',
    name: 'Generic ONVIF (Auto-Detect)',
    protocol: 'onvif',
    defaultPort: 554,
    defaultOnvifPort: 80,
    mainTemplate: 'rtsp://{auth}{ip}:{port}/stream1',
    subTemplate: 'rtsp://{auth}{ip}:{port}/stream2',
    notes: 'Use ONVIF Probe to automatically fetch exact Main & Sub stream URIs from the camera.',
  },
  {
    id: 'hikvision',
    name: 'Hikvision / HiLook / Annke',
    protocol: 'rtsp',
    defaultPort: 554,
    defaultOnvifPort: 80,
    mainTemplate: 'rtsp://{auth}{ip}:{port}/Streaming/Channels/{ch}01',
    subTemplate: 'rtsp://{auth}{ip}:{port}/Streaming/Channels/{ch}02',
    notes: 'Channel 1 main stream is 101, sub stream is 102.',
  },
  {
    id: 'dahua',
    name: 'Dahua / Amcrest / Lorex / Imou',
    protocol: 'rtsp',
    defaultPort: 554,
    defaultOnvifPort: 80,
    mainTemplate: 'rtsp://{auth}{ip}:{port}/cam/realmonitor?channel={ch}&subtype=0',
    subTemplate: 'rtsp://{auth}{ip}:{port}/cam/realmonitor?channel={ch}&subtype=1',
    notes: 'subtype=0 is Main Stream, subtype=1 is Sub Stream.',
  },
  {
    id: 'reolink',
    name: 'Reolink (IP / PoE / NVR)',
    protocol: 'rtsp',
    defaultPort: 554,
    defaultOnvifPort: 8000,
    mainTemplate: 'rtsp://{auth}{ip}:{port}/h264Preview_{ch2}_main',
    subTemplate: 'rtsp://{auth}{ip}:{port}/h264Preview_{ch2}_sub',
    notes: 'Enable RTSP & ONVIF in Reolink App -> Device Settings -> Network -> Server Settings.',
  },
  {
    id: 'tapo',
    name: 'TP-Link Tapo / Kasa',
    protocol: 'rtsp',
    defaultPort: 554,
    defaultOnvifPort: 2020,
    mainTemplate: 'rtsp://{auth}{ip}:{port}/stream1',
    subTemplate: 'rtsp://{auth}{ip}:{port}/stream2',
    notes: 'Create a Camera Account in Tapo App -> Advanced Settings -> Camera Account. ONVIF port is 2020.',
  },
  {
    id: 'vigi',
    name: 'TP-Link VIGI',
    protocol: 'rtsp',
    defaultPort: 554,
    defaultOnvifPort: 2020,
    mainTemplate: 'rtsp://{auth}{ip}:{port}/stream1',
    subTemplate: 'rtsp://{auth}{ip}:{port}/stream2',
    notes: 'Supports ONVIF on port 2020 and RTSP on port 554.',
  },
  {
    id: 'axis',
    name: 'Axis Communications',
    protocol: 'rtsp',
    defaultPort: 554,
    defaultOnvifPort: 80,
    mainTemplate: 'rtsp://{auth}{ip}:{port}/axis-media/media.amp?videocodec=h264',
    subTemplate: 'rtsp://{auth}{ip}:{port}/axis-media/media.amp?videocodec=h264&resolution=640x360',
    notes: 'VAPIX / ONVIF compatible.',
  },
  {
    id: 'uniview',
    name: 'Uniview (UNV)',
    protocol: 'rtsp',
    defaultPort: 554,
    defaultOnvifPort: 80,
    mainTemplate: 'rtsp://{auth}{ip}:{port}/unicast/c{ch}/s0/live',
    subTemplate: 'rtsp://{auth}{ip}:{port}/unicast/c{ch}/s1/live',
    notes: 's0 is Main Stream, s1 is Sub Stream.',
  },
  {
    id: 'unifi',
    name: 'Ubiquiti UniFi Protect',
    protocol: 'rtsp',
    defaultPort: 7447,
    defaultOnvifPort: 80,
    mainTemplate: 'rtsp://{ip}:{port}/{channel_or_token}',
    subTemplate: '',
    notes: 'Enable RTSP/RTSPS in UniFi Protect camera settings and paste the full stream URL.',
  },
  {
    id: 'wyze',
    name: 'Wyze (RTSP / Bridge)',
    protocol: 'rtsp',
    defaultPort: 554,
    defaultOnvifPort: 80,
    mainTemplate: 'rtsp://{auth}{ip}:{port}/live',
    subTemplate: '',
    notes: 'Works with Wyze RTSP firmware or wyze-bridge.',
  },
  {
    id: 'eufy',
    name: 'Eufy Security (RTSP)',
    protocol: 'rtsp',
    defaultPort: 554,
    defaultOnvifPort: 80,
    mainTemplate: 'rtsp://{auth}{ip}:{port}/live0',
    subTemplate: '',
    notes: 'Enable NAS (RTSP) in Eufy Security app -> Storage.',
  },
  {
    id: 'foscam',
    name: 'Foscam',
    protocol: 'rtsp',
    defaultPort: 88,
    defaultOnvifPort: 888,
    mainTemplate: 'rtsp://{auth}{ip}:{port}/videoMain',
    subTemplate: 'rtsp://{auth}{ip}:{port}/videoSub',
    notes: 'Default RTSP port is 88 or 554 depending on model.',
  },
  {
    id: 'ezviz',
    name: 'Ezviz',
    protocol: 'rtsp',
    defaultPort: 554,
    defaultOnvifPort: 80,
    mainTemplate: 'rtsp://{auth}{ip}:{port}/h264_stream',
    subTemplate: 'rtsp://{auth}{ip}:{port}/h264_stream',
    notes: 'Username is usually admin, password is the 6-letter Verification Code on the camera label.',
  },
  {
    id: 'swann',
    name: 'Swann',
    protocol: 'rtsp',
    defaultPort: 554,
    defaultOnvifPort: 80,
    mainTemplate: 'rtsp://{auth}{ip}:{port}/ch{ch2}/0',
    subTemplate: 'rtsp://{auth}{ip}:{port}/ch{ch2}/1',
    notes: 'ch01/0 is Main Stream, ch01/1 is Sub Stream.',
  },
  {
    id: 'hanwha',
    name: 'Hanwha / Wisenet / Samsung',
    protocol: 'rtsp',
    defaultPort: 554,
    defaultOnvifPort: 80,
    mainTemplate: 'rtsp://{auth}{ip}:{port}/profile2/media.smp',
    subTemplate: 'rtsp://{auth}{ip}:{port}/profile3/media.smp',
    notes: 'Standard SUNAPI / ONVIF profile paths.',
  },
  {
    id: 'bosch',
    name: 'Bosch Security',
    protocol: 'rtsp',
    defaultPort: 554,
    defaultOnvifPort: 80,
    mainTemplate: 'rtsp://{auth}{ip}:{port}/rtsp_tunnel?h26x=4&line={ch}&inst=1',
    subTemplate: 'rtsp://{auth}{ip}:{port}/rtsp_tunnel?h26x=4&line={ch}&inst=2',
    notes: 'inst=1 is primary stream, inst=2 is secondary.',
  },
  {
    id: 'panasonic',
    name: 'Panasonic / i-PRO',
    protocol: 'rtsp',
    defaultPort: 554,
    defaultOnvifPort: 80,
    mainTemplate: 'rtsp://{auth}{ip}:{port}/MediaInput/h264/stream_1',
    subTemplate: 'rtsp://{auth}{ip}:{port}/MediaInput/h264/stream_2',
    notes: 'Standard Panasonic i-PRO RTSP paths.',
  },
  {
    id: 'sony',
    name: 'Sony IPELA',
    protocol: 'rtsp',
    defaultPort: 554,
    defaultOnvifPort: 80,
    mainTemplate: 'rtsp://{auth}{ip}:{port}/media/video1',
    subTemplate: 'rtsp://{auth}{ip}:{port}/media/video2',
    notes: 'Sony SNC series.',
  },
  {
    id: 'vivotek',
    name: 'Vivotek',
    protocol: 'rtsp',
    defaultPort: 554,
    defaultOnvifPort: 80,
    mainTemplate: 'rtsp://{auth}{ip}:{port}/live.sdp',
    subTemplate: 'rtsp://{auth}{ip}:{port}/live2.sdp',
    notes: 'live.sdp is stream 1, live2.sdp is stream 2.',
  },
  {
    id: 'milesight',
    name: 'Milesight',
    protocol: 'rtsp',
    defaultPort: 554,
    defaultOnvifPort: 80,
    mainTemplate: 'rtsp://{auth}{ip}:{port}/main',
    subTemplate: 'rtsp://{auth}{ip}:{port}/sub',
    notes: 'Milesight IP cameras.',
  },
  {
    id: 'sunba',
    name: 'Sunba / Xiongmai (XMeye)',
    protocol: 'rtsp',
    defaultPort: 554,
    defaultOnvifPort: 8899,
    mainTemplate: 'rtsp://{auth}{ip}:{port}/user={user}&password={pass}&channel={ch}&stream=0.sdp',
    subTemplate: 'rtsp://{auth}{ip}:{port}/user={user}&password={pass}&channel={ch}&stream=1.sdp',
    notes: 'Common for budget ONVIF/XMeye PTZ cameras (ONVIF port 8899).',
  },
  {
    id: 'generic_rtsp',
    name: 'Custom RTSP / RTSPS Stream',
    protocol: 'rtsp',
    defaultPort: 554,
    defaultOnvifPort: 80,
    mainTemplate: 'rtsp://{auth}{ip}:{port}/stream1',
    subTemplate: '',
    notes: 'Enter any custom RTSP or RTSPS URL.',
  },
  {
    id: 'generic_rtmp',
    name: 'Custom RTMP / FLV Stream',
    protocol: 'rtmp',
    defaultPort: 1935,
    defaultOnvifPort: 80,
    mainTemplate: 'rtmp://{ip}:{port}/live/stream',
    subTemplate: '',
    notes: 'Compatible with RTMP camera feeds & media servers.',
  },
  {
    id: 'generic_mjpeg',
    name: 'HTTP / MJPEG Camera (ESP32-CAM / Webcam)',
    protocol: 'http-mjpeg',
    defaultPort: 80,
    defaultOnvifPort: 80,
    mainTemplate: 'http://{auth}{ip}:{port}/video',
    subTemplate: '',
    notes: 'Works with ESP32-CAM, IP Webcam (Android), DroidCam, and MJPEG cameras.',
  },
  {
    id: 'generic_hls',
    name: 'HTTP Live Stream (HLS .m3u8)',
    protocol: 'hls',
    defaultPort: 80,
    defaultOnvifPort: 80,
    mainTemplate: 'http://{ip}:{port}/stream/index.m3u8',
    subTemplate: '',
    notes: 'Any HTTP/HTTPS HLS .m3u8 stream URL.',
  },
];

function buildStreamUrls(brandId, opts = {}) {
  const profile = CAMERA_PROFILES.find((p) => p.id === brandId) || CAMERA_PROFILES[0];
  const ip = String(opts.ip || '').trim();
  const port = Number(opts.port) || profile.defaultPort || 554;
  const user = String(opts.username || '');
  const pass = String(opts.password || '');
  const ch = Math.max(1, Number(opts.channel) || 1);
  const ch2 = String(ch).padStart(2, '0');

  const auth = user
    ? `${encodeURIComponent(user)}:${encodeURIComponent(pass)}@`
    : '';

  const fill = (tpl) => {
    if (!tpl || !ip) return '';
    return tpl
      .replace(/\{auth\}/g, auth)
      .replace(/\{ip\}/g, ip)
      .replace(/\{port\}/g, String(port))
      .replace(/\{ch\}/g, String(ch))
      .replace(/\{ch2\}/g, ch2)
      .replace(/\{user\}/g, encodeURIComponent(user))
      .replace(/\{pass\}/g, encodeURIComponent(pass))
      .replace(/\{channel_or_token\}/g, String(ch));
  };

  return {
    profile,
    mainUrl: fill(profile.mainTemplate),
    subUrl: fill(profile.subTemplate),
  };
}

module.exports = {
  CAMERA_PROFILES,
  buildStreamUrls,
};
