const fs = require('fs');
const path = require('path');
const store = require('./store');

const lastAlertSent = new Map();

async function sendDiscord(webhookUrl, title, message, imagePath) {
  const form = new FormData();
  form.append('payload_json', JSON.stringify({
    username: 'LQUID8 Surveillance',
    embeds: [{
      title,
      description: message,
      color: title.toLowerCase().includes('offline') ? 15548997 : 15105570,
      timestamp: new Date().toISOString(),
      ...(imagePath && fs.existsSync(imagePath) ? { image: { url: 'attachment://snapshot.jpg' } } : {}),
    }],
  }));

  if (imagePath && fs.existsSync(imagePath)) {
    const buf = fs.readFileSync(imagePath);
    form.append('files[0]', new Blob([buf], { type: 'image/jpeg' }), 'snapshot.jpg');
  }

  const res = await fetch(webhookUrl, { method: 'POST', body: form });
  if (!res.ok) throw new Error(`Discord HTTP ${res.status}`);
}

async function sendTelegram(botToken, chatId, title, message, imagePath) {
  const caption = `${title}\n${message}`;
  if (imagePath && fs.existsSync(imagePath)) {
    const form = new FormData();
    form.append('chat_id', chatId);
    form.append('caption', caption);
    const buf = fs.readFileSync(imagePath);
    form.append('photo', new Blob([buf], { type: 'image/jpeg' }), 'snapshot.jpg');
    const res = await fetch(`https://api.telegram.org/bot${botToken}/sendPhoto`, { method: 'POST', body: form });
    if (!res.ok) throw new Error(`Telegram HTTP ${res.status}`);
  } else {
    const res = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text: caption }),
    });
    if (!res.ok) throw new Error(`Telegram HTTP ${res.status}`);
  }
}

async function sendNtfy(ntfyUrl, title, message, imagePath) {
  const headers = {
    Title: title,
    Tags: title.toLowerCase().includes('offline') ? 'warning,camera' : 'camera,rotating_light',
  };
  if (imagePath && fs.existsSync(imagePath)) {
    headers.Filename = 'snapshot.jpg';
    const buf = fs.readFileSync(imagePath);
    const res = await fetch(ntfyUrl, { method: 'POST', headers, body: buf });
    if (!res.ok) throw new Error(`ntfy HTTP ${res.status}`);
  } else {
    const res = await fetch(ntfyUrl, { method: 'POST', headers, body: message });
    if (!res.ok) throw new Error(`ntfy HTTP ${res.status}`);
  }
}

async function dispatchAlert({ key, type, title, message, imagePath = null, bypassCooldown = false }) {
  const settings = store.getSettings();
  const alerts = settings.alerts || {};

  if (!bypassCooldown) {
    if (type === 'motion' && !alerts.motionAlertsEnabled) return { skipped: 'motion_disabled' };
    if (type === 'offline' && !alerts.offlineAlertsEnabled) return { skipped: 'offline_disabled' };

    const cooldownMs = Math.max(10, Number(alerts.cooldownSeconds) || 60) * 1000;
    const prev = lastAlertSent.get(key) || 0;
    if (Date.now() - prev < cooldownMs) {
      return { skipped: 'cooldown' };
    }
    lastAlertSent.set(key, Date.now());
  }

  const results = [];
  if (alerts.discordWebhook) {
    try {
      await sendDiscord(alerts.discordWebhook, title, message, imagePath);
      results.push({ channel: 'discord', ok: true });
    } catch (err) {
      results.push({ channel: 'discord', ok: false, error: err.message });
    }
  }
  if (alerts.telegramBotToken && alerts.telegramChatId) {
    try {
      await sendTelegram(alerts.telegramBotToken, alerts.telegramChatId, title, message, imagePath);
      results.push({ channel: 'telegram', ok: true });
    } catch (err) {
      results.push({ channel: 'telegram', ok: false, error: err.message });
    }
  }
  if (alerts.ntfyUrl) {
    try {
      await sendNtfy(alerts.ntfyUrl, title, message, imagePath);
      results.push({ channel: 'ntfy', ok: true });
    } catch (err) {
      results.push({ channel: 'ntfy', ok: false, error: err.message });
    }
  }

  return { sent: results };
}

module.exports = {
  dispatchAlert,
};
