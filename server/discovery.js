const dgram = require('dgram');
const net = require('net');
const os = require('os');
const crypto = require('crypto');
const { v4: uuidv4 } = require('uuid');

const ONVIF_MULTICAST_ADDR = '239.255.255.250';
const ONVIF_MULTICAST_PORT = 3702;

function getLocalSubnets() {
  const ifaces = os.networkInterfaces();
  const subnets = [];
  for (const [name, addrs] of Object.entries(ifaces)) {
    for (const addr of addrs || []) {
      if (addr.family === 'IPv4' && !addr.internal && addr.address) {
        const parts = addr.address.split('.');
        if (parts.length === 4) {
          subnets.push({
            interface: name,
            ip: addr.address,
            cidr: `${parts[0]}.${parts[1]}.${parts[2]}.0/24`,
            prefix: `${parts[0]}.${parts[1]}.${parts[2]}`,
          });
        }
      }
    }
  }
  return subnets;
}

function buildWsDiscoveryProbe() {
  const msgId = `urn:uuid:${uuidv4()}`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<e:Envelope xmlns:e="http://www.w3.org/2003/05/soap-envelope"
  xmlns:w="http://schemas.xmlsoap.org/ws/2004/08/addressing"
  xmlns:d="http://schemas.xmlsoap.org/ws/2005/04/discovery"
  xmlns:dn="http://www.onvif.org/ver10/network/wsdl">
  <e:Header>
    <w:MessageID>${msgId}</w:MessageID>
    <w:To e:mustUnderstand="true">urn:schemas-xmlsoap-org:ws:2005:04:discovery</w:To>
    <w:Action a:mustUnderstand="true" xmlns:a="http://schemas.xmlsoap.org/ws/2004/08/addressing">http://schemas.xmlsoap.org/ws/2005/04/discovery/Probe</w:Action>
  </e:Header>
  <e:Body>
    <d:Probe>
      <d:Types>dn:NetworkVideoTransmitter</d:Types>
    </d:Probe>
  </e:Body>
</e:Envelope>`;
}

function extractXmlTag(xml, tagName) {
  const re = new RegExp(`<(?:[\\w-]+:)?${tagName}[^>]*>([\\s\\S]*?)<\\/(?:[\\w-]+:)?${tagName}>`, 'i');
  const m = xml.match(re);
  return m ? m[1].trim() : '';
}

function inferBrandFromText(text) {
  const t = String(text || '').toLowerCase();
  if (t.includes('hikvision') || t.includes('hilook') || t.includes('annke')) return 'hikvision';
  if (t.includes('dahua') || t.includes('amcrest') || t.includes('lorex') || t.includes('imou')) return 'dahua';
  if (t.includes('reolink')) return 'reolink';
  if (t.includes('tapo')) return 'tapo';
  if (t.includes('vigi')) return 'vigi';
  if (t.includes('axis')) return 'axis';
  if (t.includes('uniview') || t.includes('unv')) return 'uniview';
  if (t.includes('unifi') || t.includes('ubiquiti')) return 'unifi';
  if (t.includes('foscam')) return 'foscam';
  if (t.includes('ezviz')) return 'ezviz';
  if (t.includes('swann')) return 'swann';
  if (t.includes('hanwha') || t.includes('wisenet') || t.includes('samsung')) return 'hanwha';
  if (t.includes('bosch')) return 'bosch';
  if (t.includes('panasonic') || t.includes('i-pro')) return 'panasonic';
  if (t.includes('sony')) return 'sony';
  if (t.includes('vivotek')) return 'vivotek';
  if (t.includes('milesight')) return 'milesight';
  if (t.includes('sunba') || t.includes('xmeye') || t.includes('ipc')) return 'sunba';
  return 'onvif';
}

function discoverOnvif(timeoutMs = 3500) {
  return new Promise((resolve) => {
    const found = new Map();
    const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });

    socket.on('error', () => {
      try { socket.close(); } catch {}
      resolve(Array.from(found.values()));
    });

    socket.on('message', (msg, rinfo) => {
      const xml = msg.toString('utf8');
      const xaddrsRaw = extractXmlTag(xml, 'XAddrs');
      const scopesRaw = extractXmlTag(xml, 'Scopes');
      const xaddrs = xaddrsRaw.split(/\s+/).filter(Boolean);
      const xaddr = xaddrs.find((u) => u.startsWith('http://')) || xaddrs[0] || `http://${rinfo.address}/onvif/device_service`;

      let onvifPort = 80;
      try {
        const parsed = new URL(xaddr);
        onvifPort = Number(parsed.port) || 80;
      } catch {}

      let name = '';
      let hardware = '';
      for (const scope of scopesRaw.split(/\s+/)) {
        if (scope.includes('onvif://www.onvif.org/name/')) {
          name = decodeURIComponent(scope.split('/name/')[1] || '');
        } else if (scope.includes('onvif://www.onvif.org/hardware/')) {
          hardware = decodeURIComponent(scope.split('/hardware/')[1] || '');
        }
      }

      const brand = inferBrandFromText(`${name} ${hardware} ${scopesRaw}`);
      found.set(rinfo.address, {
        ip: rinfo.address,
        name: name || hardware || `ONVIF Camera (${rinfo.address})`,
        hardware,
        brand,
        onvif: true,
        onvifPort,
        xaddr,
        openPorts: [554, onvifPort],
        source: 'onvif-ws-discovery',
      });
    });

    socket.bind(() => {
      try {
        socket.setBroadcast(true);
        const probe = Buffer.from(buildWsDiscoveryProbe());
        socket.send(probe, 0, probe.length, ONVIF_MULTICAST_PORT, ONVIF_MULTICAST_ADDR);
        setTimeout(() => {
          try {
            socket.send(probe, 0, probe.length, ONVIF_MULTICAST_PORT, ONVIF_MULTICAST_ADDR);
          } catch {}
        }, 500);
      } catch {}
    });

    setTimeout(() => {
      try { socket.close(); } catch {}
      resolve(Array.from(found.values()));
    }, timeoutMs);
  });
}

function checkPort(ip, port, timeoutMs = 400) {
  return new Promise((resolve) => {
    const sock = new net.Socket();
    let done = false;
    const finish = (open) => {
      if (done) return;
      done = true;
      sock.destroy();
      resolve(open);
    };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => finish(true));
    sock.once('timeout', () => finish(false));
    sock.once('error', () => finish(false));
    sock.connect(port, ip);
  });
}

async function scanSubnet(subnetInput) {
  const localSubnets = getLocalSubnets();
  let prefix = '';

  if (subnetInput && /^\d{1,3}\.\d{1,3}\.\d{1,3}/.test(subnetInput.trim())) {
    const parts = subnetInput.trim().split('.');
    prefix = `${parts[0]}.${parts[1]}.${parts[2]}`;
  } else if (localSubnets.length > 0) {
    prefix = localSubnets[0].prefix;
  } else {
    return [];
  }

  const ips = [];
  for (let i = 1; i <= 254; i++) {
    ips.push(`${prefix}.${i}`);
  }

  const results = [];
  const concurrency = 28;
  let idx = 0;

  async function worker() {
    while (idx < ips.length) {
      const ip = ips[idx++];
      const primaryPorts = [554, 8554, 2020, 8899, 37777, 8000];
      const checks = await Promise.all(primaryPorts.map((p) => checkPort(ip, p, 350)));
      const openPorts = primaryPorts.filter((_, i) => checks[i]);

      if (openPorts.length > 0) {
        const httpChecks = await Promise.all([80, 8080].map((p) => checkPort(ip, p, 300)));
        if (httpChecks[0]) openPorts.push(80);
        if (httpChecks[1]) openPorts.push(8080);

        let brand = 'generic_rtsp';
        let onvifPort = 80;
        if (openPorts.includes(2020)) {
          brand = 'tapo';
          onvifPort = 2020;
        } else if (openPorts.includes(8899)) {
          brand = 'sunba';
          onvifPort = 8899;
        } else if (openPorts.includes(37777)) {
          brand = 'dahua';
          onvifPort = 80;
        } else if (openPorts.includes(8000)) {
          brand = 'hikvision';
          onvifPort = 80;
        }

        results.push({
          ip,
          name: `IP Camera (${ip})`,
          hardware: '',
          brand,
          onvif: openPorts.includes(2020) || openPorts.includes(8899) || openPorts.includes(80),
          onvifPort,
          xaddr: `http://${ip}:${onvifPort}/onvif/device_service`,
          openPorts: Array.from(new Set(openPorts)).sort((a, b) => a - b),
          source: 'subnet-scan',
        });
      }
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  return results;
}

async function scanNetwork({ subnet, includeSubnetScan = true } = {}) {
  const [onvifDevices, subnetDevices] = await Promise.all([
    discoverOnvif(3200),
    includeSubnetScan ? scanSubnet(subnet) : Promise.resolve([]),
  ]);

  const merged = new Map();
  for (const dev of subnetDevices) {
    merged.set(dev.ip, dev);
  }
  for (const dev of onvifDevices) {
    const prev = merged.get(dev.ip);
    if (prev) {
      merged.set(dev.ip, {
        ...prev,
        ...dev,
        openPorts: Array.from(new Set([...(prev.openPorts || []), ...(dev.openPorts || [])])).sort((a, b) => a - b),
        source: 'onvif+subnet',
      });
    } else {
      merged.set(dev.ip, dev);
    }
  }

  return Array.from(merged.values()).sort((a, b) => {
    const pa = a.ip.split('.').map(Number);
    const pb = b.ip.split('.').map(Number);
    for (let i = 0; i < 4; i++) {
      if (pa[i] !== pb[i]) return pa[i] - pb[i];
    }
    return 0;
  });
}

function buildWsseHeader(username, password) {
  if (!username) return '';
  const nonceBuf = crypto.randomBytes(16);
  const created = new Date().toISOString();
  const sha1 = crypto.createHash('sha1');
  sha1.update(nonceBuf);
  sha1.update(Buffer.from(created, 'utf8'));
  sha1.update(Buffer.from(password || '', 'utf8'));
  const digest = sha1.digest('base64');
  const nonceB64 = nonceBuf.toString('base64');

  return `<s:Header>
    <Security s:mustUnderstand="1" xmlns="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-secext-1.0.xsd">
      <UsernameToken>
        <Username>${escapeXml(username)}</Username>
        <Password Type="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-username-token-profile-1.0#PasswordDigest">${digest}</Password>
        <Nonce EncodingType="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-soap-message-security-1.0#Base64Binary">${nonceB64}</Nonce>
        <Created xmlns="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-utility-1.0.xsd">${created}</Created>
      </UsernameToken>
    </Security>
  </s:Header>`;
}

function escapeXml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

async function soapRequest(url, bodyXml, username, password, soapAction = '') {
  const envelope = `<?xml version="1.0" encoding="UTF-8"?>
<s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope"
  xmlns:tds="http://www.onvif.org/ver10/device/wsdl"
  xmlns:trt="http://www.onvif.org/ver10/media/wsdl"
  xmlns:tptz="http://www.onvif.org/ver20/ptz/wsdl"
  xmlns:tt="http://www.onvif.org/ver10/schema">
  ${buildWsseHeader(username, password)}
  <s:Body>${bodyXml}</s:Body>
</s:Envelope>`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 6000);
  try {
    const headers = {
      'Content-Type': soapAction
        ? `application/soap+xml; charset=utf-8; action="${soapAction}"`
        : 'application/soap+xml; charset=utf-8',
    };
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: envelope,
      signal: controller.signal,
    });
    const text = await res.text();
    if (!res.ok && !text.includes('Envelope')) {
      throw new Error(`ONVIF HTTP ${res.status}`);
    }
    return text;
  } finally {
    clearTimeout(timer);
  }
}

function injectCredentialsIntoUrl(streamUrl, username, password) {
  if (!streamUrl || !username) return streamUrl;
  try {
    const u = new URL(streamUrl);
    if (!u.username) {
      u.username = username;
      u.password = password || '';
    }
    return u.toString();
  } catch {
    return streamUrl;
  }
}

async function probeOnvifDevice({ ip, onvifPort = 80, xaddr, username = '', password = '' }) {
  const deviceUrl = xaddr || `http://${ip}:${onvifPort}/onvif/device_service`;

  let manufacturer = '';
  let model = '';
  try {
    const infoXml = await soapRequest(deviceUrl, '<tds:GetDeviceInformation/>', username, password);
    manufacturer = extractXmlTag(infoXml, 'Manufacturer');
    model = extractXmlTag(infoXml, 'Model');
  } catch {}

  let mediaUrl = deviceUrl.replace('/device_service', '/media_service');
  let ptzUrl = '';
  try {
    const capXml = await soapRequest(
      deviceUrl,
      '<tds:GetCapabilities><tds:Category>All</tds:Category></tds:GetCapabilities>',
      username,
      password
    );
    const mediaBlock = extractXmlTag(capXml, 'Media');
    const ptzBlock = extractXmlTag(capXml, 'PTZ');
    const mAddr = extractXmlTag(mediaBlock, 'XAddr');
    const pAddr = extractXmlTag(ptzBlock, 'XAddr');
    if (mAddr) mediaUrl = mAddr;
    if (pAddr) ptzUrl = pAddr;
  } catch {}

  const profilesXml = await soapRequest(mediaUrl, '<trt:GetProfiles/>', username, password);
  const profileMatches = [...profilesXml.matchAll(/<(?:\w+:)?Profiles[^>]*token="([^"]+)"[^>]*>/gi)];
  const tokens = profileMatches.map((m) => m[1]);

  const streams = [];
  for (const token of tokens.slice(0, 2)) {
    try {
      const uriXml = await soapRequest(
        mediaUrl,
        `<trt:GetStreamUri>
          <trt:StreamSetup>
            <tt:Stream>RTP-Unicast</tt:Stream>
            <tt:Transport><tt:Protocol>RTSP</tt:Protocol></tt:Transport>
          </trt:StreamSetup>
          <trt:ProfileToken>${escapeXml(token)}</trt:ProfileToken>
        </trt:GetStreamUri>`,
        username,
        password
      );
      const rawUri = extractXmlTag(uriXml, 'Uri').replace(/&amp;/g, '&');
      if (rawUri) {
        streams.push({
          token,
          uri: injectCredentialsIntoUrl(rawUri, username, password),
        });
      }
    } catch {}
  }

  return {
    manufacturer,
    model,
    brand: inferBrandFromText(`${manufacturer} ${model}`),
    deviceUrl,
    mediaUrl,
    ptzUrl,
    ptzSupported: Boolean(ptzUrl),
    profileToken: tokens[0] || '',
    mainStreamUrl: streams[0]?.uri || '',
    subStreamUrl: streams[1]?.uri || '',
    streams,
  };
}

function getPtzEndpoint(camera) {
  return camera.onvifPtzUrl || (camera.onvifXAddr
    ? camera.onvifXAddr.replace('/device_service', '/ptz_service')
    : `http://${camera.ip}:${camera.onvifPort || 80}/onvif/ptz_service`);
}

async function sendPtzCommand(camera, action, speed = 0.5) {
  const ptzUrl = getPtzEndpoint(camera);
  const token = camera.onvifProfileToken || 'Profile_1';
  const spd = Math.max(0.1, Math.min(1.0, Number(speed) || 0.5));

  if (action === 'stop') {
    await soapRequest(
      ptzUrl,
      `<tptz:Stop>
        <tptz:ProfileToken>${escapeXml(token)}</tptz:ProfileToken>
        <tptz:PanTilt>true</tptz:PanTilt>
        <tptz:Zoom>true</tptz:Zoom>
      </tptz:Stop>`,
      camera.username,
      camera.password
    );
    return { ok: true, action };
  }

  if (action === 'home') {
    await soapRequest(
      ptzUrl,
      `<tptz:GotoHomePosition>
        <tptz:ProfileToken>${escapeXml(token)}</tptz:ProfileToken>
      </tptz:GotoHomePosition>`,
      camera.username,
      camera.password
    );
    return { ok: true, action };
  }

  const vectors = {
    up: { x: 0, y: spd, z: 0 },
    down: { x: 0, y: -spd, z: 0 },
    left: { x: -spd, y: 0, z: 0 },
    right: { x: spd, y: 0, z: 0 },
    upleft: { x: -spd, y: spd, z: 0 },
    upright: { x: spd, y: spd, z: 0 },
    downleft: { x: -spd, y: -spd, z: 0 },
    downright: { x: spd, y: -spd, z: 0 },
    zoomin: { x: 0, y: 0, z: spd },
    zoomout: { x: 0, y: 0, z: -spd },
  };

  const vec = vectors[action];
  if (!vec) throw new Error(`Unknown PTZ action: ${action}`);

  await soapRequest(
    ptzUrl,
    `<tptz:ContinuousMove>
      <tptz:ProfileToken>${escapeXml(token)}</tptz:ProfileToken>
      <tptz:Velocity>
        <tt:PanTilt x="${vec.x}" y="${vec.y}"/>
        <tt:Zoom x="${vec.z}"/>
      </tptz:Velocity>
      <tptz:Timeout>PT2S</tptz:Timeout>
    </tptz:ContinuousMove>`,
    camera.username,
    camera.password
  );
  return { ok: true, action };
}

async function gotoPtzPreset(camera, presetToken) {
  const ptzUrl = getPtzEndpoint(camera);
  const token = camera.onvifProfileToken || 'Profile_1';

  await soapRequest(
    ptzUrl,
    `<tptz:GotoPreset>
      <tptz:ProfileToken>${escapeXml(token)}</tptz:ProfileToken>
      <tptz:PresetToken>${escapeXml(presetToken)}</tptz:PresetToken>
    </tptz:GotoPreset>`,
    camera.username,
    camera.password
  );
  return { ok: true, presetToken };
}

async function getPtzPresets(camera) {
  const ptzUrl = getPtzEndpoint(camera);
  const token = camera.onvifProfileToken || 'Profile_1';
  const xml = await soapRequest(
    ptzUrl,
    `<tptz:GetPresets><tptz:ProfileToken>${escapeXml(token)}</tptz:ProfileToken></tptz:GetPresets>`,
    camera.username,
    camera.password
  );
  const presets = [];
  const regex = /<(?:\w+:)?Preset\b([^>]*)>([\s\S]*?)<\/(?:\w+:)?Preset>/gi;
  let m;
  while ((m = regex.exec(xml)) !== null) {
    const attrs = m[1] || '';
    const inner = m[2] || '';
    const tokMatch = attrs.match(/token="([^"]+)"/i);
    const presetToken = tokMatch ? tokMatch[1] : '';
    const name = extractXmlTag(inner, 'Name') || `Preset ${presetToken}`;
    if (presetToken) presets.push({ token: presetToken, name });
  }
  return presets;
}

async function setPtzPreset(camera, presetName) {
  const ptzUrl = getPtzEndpoint(camera);
  const token = camera.onvifProfileToken || 'Profile_1';
  const cleanName = String(presetName || 'Preset').trim().slice(0, 32);
  const xml = await soapRequest(
    ptzUrl,
    `<tptz:SetPreset>
      <tptz:ProfileToken>${escapeXml(token)}</tptz:ProfileToken>
      <tptz:PresetName>${escapeXml(cleanName)}</tptz:PresetName>
    </tptz:SetPreset>`,
    camera.username,
    camera.password
  );
  const presetToken = extractXmlTag(xml, 'PresetToken');
  return { ok: true, token: presetToken, name: cleanName };
}

async function removePtzPreset(camera, presetToken) {
  const ptzUrl = getPtzEndpoint(camera);
  const token = camera.onvifProfileToken || 'Profile_1';
  await soapRequest(
    ptzUrl,
    `<tptz:RemovePreset>
      <tptz:ProfileToken>${escapeXml(token)}</tptz:ProfileToken>
      <tptz:PresetToken>${escapeXml(presetToken)}</tptz:PresetToken>
    </tptz:RemovePreset>`,
    camera.username,
    camera.password
  );
  return { ok: true, presetToken };
}

module.exports = {
  getLocalSubnets,
  discoverOnvif,
  scanSubnet,
  scanNetwork,
  probeOnvifDevice,
  sendPtzCommand,
  gotoPtzPreset,
  getPtzPresets,
  setPtzPreset,
  removePtzPreset,
};
