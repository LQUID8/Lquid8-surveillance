const fs = require('fs');
const store = require('./store');

async function detectObjects(imagePath) {
  const settings = store.getSettings();
  const ai = settings.ai || {};
  if (!ai.enabled || !ai.endpointUrl) {
    return { enabled: false, detections: [], labels: [], matchedAlertLabels: [] };
  }
  if (!imagePath || !fs.existsSync(imagePath)) {
    return { enabled: true, error: 'Image not found', detections: [], labels: [], matchedAlertLabels: [] };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const buf = fs.readFileSync(imagePath);
    const form = new FormData();
    form.append('image', new Blob([buf], { type: 'image/jpeg' }), 'frame.jpg');
    form.append('min_confidence', String(ai.minConfidence || 0.45));

    const headers = {};
    if (ai.apiKey) {
      headers.Authorization = `Bearer ${ai.apiKey}`;
      headers['X-API-Key'] = ai.apiKey;
    }

    const res = await fetch(ai.endpointUrl, {
      method: 'POST',
      headers,
      body: form,
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`AI server HTTP ${res.status}`);
    }
    const data = await res.json();
    const rawPreds = Array.isArray(data.predictions)
      ? data.predictions
      : (Array.isArray(data.detections) ? data.detections : []);

    const minConf = Number(ai.minConfidence) || 0.45;
    const detections = rawPreds
      .map((p) => ({
        label: String(p.label || p.class || p.name || '').toLowerCase().trim(),
        confidence: Number(p.confidence ?? p.score ?? 0),
      }))
      .filter((p) => p.label && p.confidence >= minConf)
      .sort((a, b) => b.confidence - a.confidence);

    const labels = Array.from(new Set(detections.map((d) => d.label)));
    const allowed = new Set((ai.alertLabels || []).map((l) => l.toLowerCase()));
    const matchedAlertLabels = allowed.size > 0
      ? labels.filter((l) => allowed.has(l))
      : labels;

    return {
      enabled: true,
      ok: true,
      detections: detections.slice(0, 10),
      labels,
      matchedAlertLabels,
    };
  } catch (err) {
    console.warn('[aiDetector] Detection failed:', err.message);
    return {
      enabled: true,
      ok: false,
      error: err.message,
      detections: [],
      labels: [],
      matchedAlertLabels: [],
    };
  } finally {
    clearTimeout(timer);
  }
}

async function testAiEndpoint(endpointUrl) {
  if (!endpointUrl) throw new Error('AI Endpoint URL is required.');
  const u = new URL(endpointUrl);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetch(u.origin, { method: 'GET', signal: controller.signal });
    return { ok: true, status: res.status, origin: u.origin };
  } finally {
    clearTimeout(timer);
  }
}

module.exports = {
  detectObjects,
  testAiEndpoint,
};
