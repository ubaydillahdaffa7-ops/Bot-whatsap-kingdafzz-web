import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import express from 'express';
import { createWhatsAppEngineManager } from './whatsapp-engine-manager.js';
import { createBaileysAdapter } from './whatsapp-engines/baileys-adapter.js';
import { createWhatsAppWebJsAdapter } from './whatsapp-engines/whatsapp-webjs-adapter.js';
import { createWppConnectAdapter } from './whatsapp-engines/wppconnect-adapter.js';
import { createOpenWaAdapter } from './whatsapp-engines/open-wa-adapter.js';
import { createBrowserEngineGuard } from './whatsapp-engines/browser-engine-guard.js';
import { loadSession, saveSession, listSessions, storageReady } from './store.js';
import { createInboundQueue } from './inbound-queue.js';
import { dispatchBotEvent } from './bot-engine.js';
import { startTelegramWorker, stopTelegramWorker, getTelegramWorkerStatus } from './telegram-worker.js';

const app = express();
const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = path.resolve(process.env.APP_DATA_DIR || '.data');
const INTERNAL_SECRET = String(process.env.WHATSAPP_WORKER_SECRET || '');
// Browser-based WhatsApp engines can exceed the 512 MiB Render Free limit.
// Require an explicit second acknowledgement so an old env flag alone cannot
// silently re-enable Chromium and trigger another worker OOM.
const BROWSER_ENGINES_ENABLED = process.env.WHATSAPP_BROWSER_ENGINES_ENABLED === 'true'
  && process.env.WHATSAPP_BROWSER_ENGINES_CONFIRM === 'I_UNDERSTAND_BROWSER_MEMORY_RISK';
const runtimes = new Map();
const runtimePromises = new Map();
const tiktokSendQueues = new Map();
const tiktokLastSentAt = new Map();
const browserEngineGuard = createBrowserEngineGuard();
app.disable('x-powered-by');
app.post('/webhooks/tiktok/:tenantId', express.raw({ type: 'application/json', limit: '64kb' }), async (req, res) => {
  const tenantId = String(req.params.tenantId || '');
  if (!validTenant(tenantId) || !Buffer.isBuffer(req.body)) return res.status(404).send('Webhook tidak ditemukan.');
  let config;
  try { config = await loadSession(tenantId, 'tiktok:bridge-config', 'tiktok'); }
  catch { return res.status(503).send('Konfigurasi webhook belum tersedia.'); }
  if (!config?.enabled || !config.webhookSecret) return res.status(410).send('Webhook TikTok belum diaktifkan.');
  const raw = req.body;
  const header = String(req.get('X-TTDM-Signature') || '');
  const eventId = String(req.get('X-TTDM-Event-ID') || '');
  const match = header.match(/^t=(\d+),v1=([a-f0-9]{64})$/i);
  if (!match || !eventId) return res.status(401).send('Signature tidak valid.');
  const timestamp = Number(match[1]);
  if (!Number.isFinite(timestamp) || Math.abs(Date.now() / 1000 - timestamp) > 300) return res.status(401).send('Webhook kedaluwarsa.');
  const expected = crypto.createHmac('sha256', config.webhookSecret).update(String(timestamp) + '.').update(raw).digest('hex');
  const supplied = Buffer.from(match[2], 'hex');
  const wanted = Buffer.from(expected, 'hex');
  if (supplied.length !== wanted.length || !crypto.timingSafeEqual(supplied, wanted)) return res.status(401).send('Signature tidak valid.');
  let event;
  try { event = JSON.parse(raw.toString('utf8')); } catch { return res.status(400).send('JSON tidak valid.'); }
  if (String(event?.id || '') !== eventId) return res.status(401).send('Event ID tidak cocok.');
  try {
    await relayInbound(tenantId, 'tiktok-bridge', event, 'tiktok');
    return res.status(200).json({ accepted: true });
  } catch (error) {
    console.warn('[tiktok-relay]', String(error?.message || error).slice(0, 240));
    return res.status(503).json({ accepted: false });
  }
});

app.use(express.json({ limit: '1mb' }));
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'DENY');
  next();
});

function timingSafeEqualText(a, b) {
  const left = Buffer.from(String(a || ''));
  const right = Buffer.from(String(b || ''));
  return left.length > 0 && left.length === right.length && crypto.timingSafeEqual(left, right);
}
function requireInternal(req, res, next) {
  if (!INTERNAL_SECRET || !timingSafeEqualText(req.get('authorization')?.replace(/^Bearer\s+/i, ''), INTERNAL_SECRET)) {
    return res.status(401).json({ ok: false, error: 'Akses internal tidak valid.' });
  }
  next();
}
function validTenant(value) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(value || ''));
}
function publicStatus(runtime) {
  const state = runtime.manager.getStatus();
  const adapter = state.activeEngine ? runtime.adapterStates[state.activeEngine] : null;
  return { ...state, job: runtime.connectionJob, connection: adapter ? {
    status: adapter.status || state.status,
    connected: Boolean(adapter.connected),
    qr: adapter.qr || '',
    pairingCode: adapter.pairingCode || '',
    phoneNumber: adapter.phoneNumber || '',
    lastError: adapter.lastError || ''
  } : null };
}
const inboundQueue = createInboundQueue({
  listPending: (tenantId, prefix, platform) => listSessions(tenantId, prefix, platform),
  savePending: (tenantId, key, payload, platform) => saveSession(tenantId, key, payload, platform),
  deletePending: (tenantId, key, platform) => saveSession(tenantId, key, null, platform),
  deliver: async record => {
    if (process.env.BOT_ENGINE_LOCAL_ENABLED === 'true') {
      const platform = record.payload?.platform;
      if (platform === 'whatsapp') {
        const runtime = await getRuntime(record.tenantId);
        return dispatchBotEvent(record, {
          sendWhatsApp: (chatId, message) => runtime.manager.sendText(chatId, message),
          whatsappAction: async (chatId, action, data = {}, item) => {
            const quoted = item?.message?.extendedTextMessage?.contextInfo;
            const messageKey = quoted?.stanzaId
              ? { remoteJid: chatId, id: String(quoted.stanzaId), participant: String(quoted.participant || ''), fromMe: false }
              : item?.key;
            return runtime.manager.groupAction(chatId, action, { ...data, messageKey });
          }
        });
      }
      return dispatchBotEvent(record);
    }
    const target = String(process.env.WHATSAPP_MAIN_WEBHOOK_URL || '');
    const secret = String(process.env.WHATSAPP_MAIN_WEBHOOK_SECRET || '');
    if (!target || !secret) throw new Error('Webhook utama belum dikonfigurasi.');
    const { platform, engine, event, receivedAt } = record.payload;
    const body = JSON.stringify({ platform, tenantId: record.tenantId, engine, event, receivedAt });
    if (Buffer.byteLength(body) > 500000) throw new Error('Pesan masuk melebihi batas relay.');
    const signature = crypto.createHmac('sha256', secret).update(body).digest('hex');
    const response = await fetch(target, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-DAFZZ-Signature': signature },
      body, signal: AbortSignal.timeout(10000)
    });
    if (!response.ok) throw new Error('Webhook bot utama menolak pesan (HTTP ' + response.status + ').');
  }
});
async function relayInbound(tenantId, engine, event, platform = 'whatsapp') {
  return inboundQueue({ tenantId, engine, event, platform });
}
async function getRuntime(tenantId) {
  if (runtimes.has(tenantId)) return runtimes.get(tenantId);
  if (runtimePromises.has(tenantId)) return runtimePromises.get(tenantId);
  const pending = (async () => {
  await fs.mkdir(DATA_DIR, { recursive: true, mode: 0o700 });
  const runtime = { adapterStates: {}, connectionJob: { status: 'idle', startedAt: null, updatedAt: null, error: '' }, connectPromise: null };
  const common = {
    dataDir: DATA_DIR,
    onMessages: async (event, socket) => {
      try {
        const messages = [];
        for (const item of event?.messages || []) {
          const jid = String(item?.key?.remoteJid || '');
          if (jid.endsWith('@g.us')) {
            const metadata = await socket.groupMetadata(jid).catch(() => null);
            const inviteCode = await socket.groupInviteCode(jid).catch(() => '');
            messages.push({
              ...item,
              workerGroup: metadata ? {
                botJid: String(socket.user?.id || ''),
                subject: String(metadata.subject || '').slice(0, 200),
                participants: (metadata.participants || []).map(member => ({
                  id: String(member.id || ''),
                  admin: Boolean(member.admin || member.isAdmin),
                  name: String(member.name || '').slice(0, 80)
                })),
                inviteLink: inviteCode ? 'https://chat.whatsapp.com/' + inviteCode : ''
              } : null
            });
          } else {
            messages.push(item);
          }
        }
        await relayInbound(tenantId, runtime.manager?.getStatus().activeEngine || 'unknown', { ...event, messages });
      } catch (error) {
        console.warn('[inbound-relay]', error.message);
      }
    }
  };
  runtime.manager = createWhatsAppEngineManager({
    tenantId,
    loadSession: (id, key) => loadSession(id, key),
    saveSession: (id, key, payload) => saveSession(id, key, payload),
    deleteSession: (id, key) => saveSession(id, key, null),
    onStateChange: state => {
      runtime.state = state;
      if (state.status === 'connected') {
        inboundQueue.drain(tenantId, 'whatsapp').catch(error => console.warn('[inbound-recovery]', String(error?.message || error).slice(0, 180)));
      }
      const now = new Date().toISOString();
      if (state.status === 'connected') {
        runtime.connectionJob = { ...runtime.connectionJob, status: 'connected', updatedAt: now, error: '' };
      } else if (state.status === 'waiting-for-link') {
        runtime.connectionJob = { ...runtime.connectionJob, status: 'waiting-for-link', updatedAt: now, error: '' };
      } else if (state.status === 'switching-engine' || state.status === 'trying' || state.status === 'starting') {
        runtime.connectionJob = { ...runtime.connectionJob, status: 'switching-engine', updatedAt: now, error: String(state.lastError || '') };
      } else if (state.status === 'error') {
        runtime.connectionJob = { ...runtime.connectionJob, status: 'failed', updatedAt: now, error: String(state.lastError || 'Semua mesin gagal.') };
      }
    }
  });
  const adapters = [
    ['baileys', createBaileysAdapter({ ...common, onStateChange: state => {
      runtime.adapterStates.baileys = state;
      const now = new Date().toISOString();
      if (state.status === 'connected' && state.connected) {
        runtime.connectionJob = { ...runtime.connectionJob, status: 'connected', updatedAt: now, error: '' };
      } else if (state.status === 'waiting-for-link') {
        runtime.connectionJob = { ...runtime.connectionJob, status: 'waiting-for-link', updatedAt: now, error: '' };
      } else if (state.status === 'disconnected' || state.status === 'error') {
        runtime.connectionJob = { ...runtime.connectionJob, status: 'failed', updatedAt: now, error: String(state.lastError || 'Koneksi WhatsApp terputus.').slice(0, 500) };
      } else if (state.status === 'starting') {
        runtime.connectionJob = { ...runtime.connectionJob, status: 'starting', updatedAt: now };
      }
    } })]
  ];
  if (BROWSER_ENGINES_ENABLED) {
    adapters.push(
      ['whatsapp-web.js', browserEngineGuard.wrap('whatsapp-web.js', createWhatsAppWebJsAdapter({ ...common, onStateChange: state => { runtime.adapterStates['whatsapp-web.js'] = state; } }))],
      ['wppconnect', browserEngineGuard.wrap('wppconnect', createWppConnectAdapter({ ...common, onStateChange: state => { runtime.adapterStates.wppconnect = state; } }))],
      ['open-wa', browserEngineGuard.wrap('open-wa', createOpenWaAdapter({ ...common, onStateChange: state => { runtime.adapterStates['open-wa'] = state; } }))]
    );
  }
  for (const [id, adapter] of adapters) runtime.manager.register(id, adapter);
  runtimes.set(tenantId, runtime);
  return runtime;
  })();
  runtimePromises.set(tenantId, pending);
  try {
    return await pending;
  } finally {
    if (runtimePromises.get(tenantId) === pending) runtimePromises.delete(tenantId);
  }
}

app.get('/healthz', (_req, res) => res.json({
  ok: true,
  service: 'Bot-whatsap-kingdafzz-web',
  node: process.version,
  uptimeSeconds: Math.floor(process.uptime()),
  storageConfigured: storageReady(),
  browserEnginesEnabled: BROWSER_ENGINES_ENABLED,
  engines: BROWSER_ENGINES_ENABLED ? ['baileys', 'whatsapp-web.js', 'wppconnect', 'open-wa'] : ['baileys'],
  activeTenants: runtimes.size,
  browserFallback: browserEngineGuard.getStatus()
}));
app.get('/internal/status', requireInternal, async (req, res) => {
  const tenantId = String(req.query.tenantId || '');
  if (!validTenant(tenantId)) return res.status(400).json({ ok: false, error: 'tenantId tidak valid.' });
  let runtime = runtimes.get(tenantId);
  if (!runtime && storageReady()) {
    // Render may restart or sleep while the encrypted auth snapshot remains in
    // Supabase. Rebuild the Baileys runtime only when a saved session exists;
    // never create a fresh QR merely because the dashboard polls status.
    try {
      const engineIds = BROWSER_ENGINES_ENABLED
        ? ['baileys', 'whatsapp-web.js', 'wppconnect', 'open-wa']
        : ['baileys'];
      let savedEngine = '';
      for (const id of engineIds) {
        const saved = await loadSession(tenantId, `whatsapp:${id}:auth`);
        if (saved) { savedEngine = id; break; }
      }
      if (savedEngine) {
        runtime = await getRuntime(tenantId);
        // Status is polled frequently by the dashboard. Only the first poll may
        // start recovery; later polls reuse the same in-flight runtime operation.
        if (!runtime.connectPromise && !['starting', 'switching-engine', 'connected', 'waiting-for-link'].includes(runtime.connectionJob.status)) {
        runtime.connectionJob = {
          status: 'starting',
          startedAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          error: '',
          resumed: true
        };
        const work = runtime.manager.connect({ preferredEngine: savedEngine });
        runtime.connectPromise = work;
        work.then(result => {
          runtime.connectionJob = {
            status: result?.connected ? 'connected' : 'waiting-for-link',
            startedAt: runtime.connectionJob.startedAt,
            updatedAt: new Date().toISOString(),
            error: '',
            engine: result?.engine || savedEngine,
            resumed: true
          };
        }).catch(error => {
          runtime.connectionJob = {
            status: 'failed',
            startedAt: runtime.connectionJob.startedAt,
            updatedAt: new Date().toISOString(),
            error: String(error?.message || 'Pemulihan sesi WhatsApp gagal.').slice(0, 700),
            resumed: true
          };
          console.warn('[whatsapp-session-resume]', runtime.connectionJob.error);
        }).finally(() => { runtime.connectPromise = null; });
        }
      }
    } catch (error) {
      console.warn('[whatsapp-session-restore-check]', String(error?.message || error).slice(0, 240));
      return res.status(503).json({ ok: false, error: 'Status sesi tersimpan belum dapat diperiksa.' });
    }
  }
  if (!runtime) return res.json({ ok: true, status: 'idle', activeEngine: null, connection: null });
  return res.json({ ok: true, ...publicStatus(runtime) });
});
app.post('/internal/connect', requireInternal, async (req, res) => {
  const tenantId = String(req.body?.tenantId || '');
  const method = String(req.body?.method || 'qr');
  const phoneNumber = String(req.body?.phoneNumber || '').replace(/\D/g, '');
  if (!validTenant(tenantId)) return res.status(400).json({ ok: false, error: 'tenantId tidak valid.' });
  if (!['qr', 'text'].includes(method)) return res.status(400).json({ ok: false, error: 'Metode harus qr atau text.' });
  if (method === 'text' && (phoneNumber.length < 8 || phoneNumber.length > 15)) {
    return res.status(400).json({ ok: false, error: 'Nomor telepon harus 8–15 digit dengan kode negara.' });
  }
  if (!storageReady()) return res.status(503).json({ ok: false, error: 'Supabase dan kunci enkripsi worker belum dikonfigurasi.' });
  try {
    const runtime = await getRuntime(tenantId);
    if (runtime.connectPromise || ['starting', 'reconnecting'].includes(runtime.connectionJob.status)) {
      return res.status(202).json({ ok: true, accepted: true, duplicate: true, ...publicStatus(runtime) });
    }
    const currentStatus = runtime.manager.getStatus();
    if (currentStatus.status === 'connected' || runtime.connectionJob.status === 'connected') {
      return res.status(202).json({ ok: true, accepted: true, duplicate: true, ...publicStatus(runtime) });
    }
    // A QR attempt is pending on the same Baileys socket. Stop only that live
    // connection (never clear auth) before requesting a text pairing code.
    if (method === 'text' && currentStatus.status === 'waiting-for-link') {
      await runtime.manager.disconnect('switch-to-text-pairing');
    } else if (currentStatus.status === 'waiting-for-link') {
      return res.status(202).json({ ok: true, accepted: true, duplicate: true, ...publicStatus(runtime) });
    }
    runtime.connectionJob = { status: 'starting', startedAt: new Date().toISOString(), updatedAt: new Date().toISOString(), error: '' };
    const work = runtime.manager.connect({ phoneNumber: method === 'text' ? phoneNumber : '' });
    runtime.connectPromise = work;
    work.then(result => {
      const connected = result?.connected === true;
      const status = connected ? 'connected' : 'waiting-for-link';
      runtime.connectionJob = {
        status,
        startedAt: runtime.connectionJob.startedAt,
        updatedAt: new Date().toISOString(),
        error: '',
        engine: result.engine || 'baileys'
      };
      console.log(connected ? '[whatsapp-connected]' : '[whatsapp-waiting-for-link]', tenantId, result.engine || 'baileys');
    }).catch(error => {
      const attempts = Array.isArray(error?.attempts) ? error.attempts : [];
      const detail = attempts.map(item => {
        const name = String(item?.engine || 'mesin');
        if (item?.skipped) return name + ': belum diaktifkan';
        return name + ': ' + String(item?.reason || (item?.ok ? 'berhasil' : 'gagal')).slice(0, 180);
      }).join(' | ');
      const message = detail ? 'Koneksi WhatsApp gagal — ' + detail : String(error?.message || 'Koneksi WhatsApp gagal.');
      runtime.connectionJob = { status: 'failed', startedAt: runtime.connectionJob.startedAt, updatedAt: new Date().toISOString(), error: message.slice(0, 700) };
      console.error('[whatsapp-connect-failed]', message);
    }).finally(() => { runtime.connectPromise = null; });
    return res.status(202).json({ ok: true, accepted: true, ...publicStatus(runtime) });
  } catch (error) {
    const message = String(error?.message || 'Koneksi WhatsApp gagal.');
    return res.status(503).json({ ok: false, error: message.slice(0, 500) });
  }
});
app.post('/internal/logout', requireInternal, async (req, res) => {
  const tenantId = String(req.body?.tenantId || '');
  if (!validTenant(tenantId)) return res.status(400).json({ ok: false, error: 'tenantId tidak valid.' });
  const runtime = runtimes.get(tenantId);
  if (!runtime) {
    for (const id of ['baileys', 'whatsapp-web.js', 'wppconnect', 'open-wa']) {
      await (async () => {
        const key = `whatsapp:${id}:auth`;
        await import('./store.js').then(({ saveSession }) => saveSession(tenantId, key, null));
      })();
    }
    return res.json({ ok: true, status: 'logged-out' });
  }
  await runtime.manager.clearSession();
  runtime.connectionJob = { status: 'logged-out', startedAt: null, updatedAt: new Date().toISOString(), error: '' };
  res.json({ ok: true, ...publicStatus(runtime) });
});
app.post('/internal/disconnect', requireInternal, async (req, res) => {
  const tenantId = String(req.body?.tenantId || '');
  if (!validTenant(tenantId)) return res.status(400).json({ ok: false, error: 'tenantId tidak valid.' });
  const runtime = runtimes.get(tenantId);
  if (!runtime) return res.json({ ok: true, status: 'idle' });
  await runtime.manager.disconnect('manual');
  runtime.connectionJob = { status: 'idle', startedAt: null, updatedAt: new Date().toISOString(), error: '' };
  res.json({ ok: true, ...publicStatus(runtime) });
});


app.post('/internal/tiktok/config', requireInternal, async (req, res) => {
  const tenantId = String(req.body?.tenantId || '');
  if (!validTenant(tenantId)) return res.status(400).json({ ok: false, error: 'tenantId tidak valid.' });
  const bridgeBaseUrl = String(req.body?.bridgeBaseUrl || '').trim().replace(/\/$/, '');
  const bridgeApiToken = String(req.body?.bridgeApiToken || '').trim();
  const webhookSecret = String(req.body?.webhookSecret || '').trim();
  const enabled = req.body?.enabled === true;
  if (bridgeBaseUrl && (!/^https:\/\//i.test(bridgeBaseUrl) || bridgeBaseUrl.length > 500)) return res.status(400).json({ ok: false, error: 'URL Bridge harus HTTPS.' });
  if (bridgeApiToken.length > 2000 || webhookSecret.length > 1000) return res.status(400).json({ ok: false, error: 'Konfigurasi TikTok terlalu panjang.' });
  if (!bridgeBaseUrl || !bridgeApiToken || !webhookSecret) {
    await saveSession(tenantId, 'tiktok:bridge-config', null, 'tiktok');
    return res.json({ ok: true, configured: false });
  }
  await saveSession(tenantId, 'tiktok:bridge-config', { bridgeBaseUrl, bridgeApiToken, webhookSecret, enabled }, 'tiktok');
  inboundQueue.drain(tenantId, 'tiktok').catch(error => console.warn('[tiktok-inbound-recovery]', String(error?.message || error).slice(0, 180)));
  return res.json({ ok: true, configured: true, enabled });
});
app.post('/internal/tiktok/send', requireInternal, async (req, res) => {
  const tenantId = String(req.body?.tenantId || '');
  const conversationId = String(req.body?.conversationId || '').trim();
  const message = String(req.body?.message || '').trim();
  const idempotencyKey = String(req.body?.idempotencyKey || '').trim().slice(0, 180);
  if (!validTenant(tenantId)) return res.status(400).json({ ok: false, error: 'tenantId tidak valid.' });
  if (!conversationId || conversationId.length > 300 || !message || message.length > 3900) return res.status(400).json({ ok: false, error: 'Tujuan atau pesan tidak valid.' });
  try {
    const config = await loadSession(tenantId, 'tiktok:bridge-config', 'tiktok');
    if (!config?.enabled || !config.bridgeBaseUrl || !config.bridgeApiToken) return res.status(409).json({ ok: false, error: 'TikTok Bridge belum dikonfigurasi.' });
    const previous = tiktokSendQueues.get(tenantId) || Promise.resolve();
    const operation = previous.catch(() => {}).then(async () => {
      const wait = Math.max(0, 3100 - (Date.now() - (tiktokLastSentAt.get(tenantId) || 0)));
      if (wait) await new Promise(resolve => setTimeout(resolve, wait));
      const response = await fetch(config.bridgeBaseUrl.replace(/\/$/, '') + '/v1/messages', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + config.bridgeApiToken, 'Content-Type': 'application/json', 'Idempotency-Key': idempotencyKey || crypto.randomUUID() },
        body: JSON.stringify({ conversation_id: conversationId, text: message }),
        signal: AbortSignal.timeout(12000)
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(String(payload.detail || payload.message || 'TikTok Bridge menolak pesan.').slice(0, 300));
      tiktokLastSentAt.set(tenantId, Date.now());
      return payload;
    });
    tiktokSendQueues.set(tenantId, operation.catch(() => {}));
    await operation;
    return res.json({ ok: true, sent: true });
  } catch (error) {
    return res.status(503).json({ ok: false, error: String(error?.message || 'Pengiriman TikTok gagal.').slice(0, 300) });
  }
});

app.post('/internal/telegram/connect', requireInternal, async (req, res) => {
  const tenantId = String(req.body?.tenantId || '');
  const token = String(req.body?.token || '').trim();
  if (!validTenant(tenantId)) return res.status(400).json({ ok: false, error: 'tenantId tidak valid.' });
  if (!/^\d{5,20}:[A-Za-z0-9_-]{20,}$/.test(token)) return res.status(400).json({ ok: false, error: 'Token Telegram tidak valid.' });
  try {
    const status = await startTelegramWorker(tenantId, token);
    return res.json({ ok: true, ...status });
  } catch (error) {
    return res.status(409).json({ ok: false, error: String(error?.message || 'Telegram worker gagal dimulai.').slice(0, 300) });
  }
});
app.post('/internal/telegram/disconnect', requireInternal, async (req, res) => {
  const tenantId = String(req.body?.tenantId || '');
  if (!validTenant(tenantId)) return res.status(400).json({ ok: false, error: 'tenantId tidak valid.' });
  try {
    await stopTelegramWorker(tenantId);
    return res.json({ ok: true, status: 'stopped', running: false, connected: false });
  } catch (error) {
    return res.status(409).json({ ok: false, error: String(error?.message || 'Telegram worker gagal dihentikan.').slice(0, 300) });
  }
});
app.get('/internal/telegram/status', requireInternal, async (req, res) => {
  const tenantId = String(req.query.tenantId || '');
  if (!validTenant(tenantId)) return res.status(400).json({ ok: false, error: 'tenantId tidak valid.' });
  try {
    const status = await getTelegramWorkerStatus(tenantId);
    return res.json({ ok: true, ...status });
  } catch (error) {
    return res.status(503).json({ ok: false, error: String(error?.message || 'Status Telegram tidak tersedia.').slice(0, 300) });
  }
});

app.post('/internal/group-action', requireInternal, async (req, res) => {
  const tenantId = String(req.body?.tenantId || '');
  const chatId = String(req.body?.chatId || '').trim();
  const action = String(req.body?.action || '').toLowerCase();
  const allowed = new Set(['close', 'open', 'settitle', 'setdesc', 'kick', 'promote', 'demote', 'tagall', 'hidetag', 'poll', 'delete', 'pinmsg', 'unpin']);
  if (!validTenant(tenantId)) return res.status(400).json({ ok: false, error: 'tenantId tidak valid.' });
  if (!chatId.endsWith('@g.us') || chatId.length > 120 || !allowed.has(action)) {
    return res.status(400).json({ ok: false, error: 'Tujuan atau aksi grup tidak valid.' });
  }
  const runtime = runtimes.get(tenantId);
  if (!runtime) return res.status(409).json({ ok: false, error: 'WhatsApp belum dijalankan.' });
  try {
    const message = await runtime.manager.groupAction(chatId, action, {
      target: String(req.body?.target || '').slice(0, 120),
      text: String(req.body?.text || '').slice(0, 2000),
      question: String(req.body?.question || '').slice(0, 255),
      options: Array.isArray(req.body?.options) ? req.body.options.slice(0, 12) : [],
      messageKey: req.body?.messageKey && typeof req.body.messageKey === 'object' ? req.body.messageKey : null
    });
    return res.json({ ok: true, message: String(message || 'Aksi grup selesai.').slice(0, 500) });
  } catch (error) {
    return res.status(409).json({ ok: false, error: String(error?.message || 'Aksi grup gagal.').slice(0, 300) });
  }
});
app.post('/internal/send', requireInternal, async (req, res) => {
  const tenantId = String(req.body?.tenantId || '');
  const chatId = String(req.body?.chatId || '').trim();
  const message = String(req.body?.message || '').trim();
  if (!validTenant(tenantId)) return res.status(400).json({ ok: false, error: 'tenantId tidak valid.' });
  if (!chatId || chatId.length > 120 || !message || message.length > 3900) return res.status(400).json({ ok: false, error: 'Tujuan atau pesan tidak valid.' });
  const runtime = runtimes.get(tenantId);
  if (!runtime) return res.status(409).json({ ok: false, error: 'WhatsApp belum dijalankan.' });
  try {
    const result = await runtime.manager.sendText(chatId, message);
    res.json({ ok: true, sent: true, result: result ? 'accepted' : 'queued' });
  } catch (error) {
    res.status(409).json({ ok: false, error: String(error?.message || 'Pesan tidak terkirim.').slice(0, 180) });
  }
});


app.get('/internal/bot/session', requireInternal, async (req, res) => {
  const tenantId = String(req.query.tenantId || '');
  const token = String(req.query.token || '');
  if (!validTenant(tenantId) || !token.startsWith(tenantId + '.') || token.length > 220) {
    return res.status(400).json({ ok: false, error: 'Sesi bot tidak valid.' });
  }
  try {
    const state = await loadSession(tenantId, 'bot:runtime-state', 'whatsapp');
    const session = state?.sessions?.[token];
    if (!session || Number(session.expiresAt || 0) <= Date.now()) {
      return res.status(404).json({ ok: false, error: 'Sesi tool tidak ditemukan atau kedaluwarsa.' });
    }
    return res.json({ ok: true, session: {
      token: session.token, platform: session.platform, senderId: session.senderId,
      conversationId: session.conversationId, toolSlug: session.toolSlug,
      createdAt: session.createdAt, expiresAt: session.expiresAt,
      state: session.state, lastResultAt: session.lastResultAt || null
    } });
  } catch (error) {
    return res.status(503).json({ ok: false, error: 'Sesi tool worker tidak dapat dibaca.' });
  }
});
app.post('/internal/bot/session/update', requireInternal, async (req, res) => {
  const tenantId = String(req.body?.tenantId || '');
  const token = String(req.body?.token || '');
  if (!validTenant(tenantId) || !token.startsWith(tenantId + '.') || token.length > 220) {
    return res.status(400).json({ ok: false, error: 'Sesi bot tidak valid.' });
  }
  try {
    const state = await loadSession(tenantId, 'bot:runtime-state', 'whatsapp') || {};
    state.sessions ||= {};
    const session = state.sessions[token];
    if (!session || Number(session.expiresAt || 0) <= Date.now()) return res.status(404).json({ ok: false, error: 'Sesi tool tidak ditemukan atau kedaluwarsa.' });
    const patch = req.body?.patch && typeof req.body.patch === 'object' ? req.body.patch : {};
    if (typeof patch.state === 'string' && ['waiting-for-browser-result', 'result-ready'].includes(patch.state)) session.state = patch.state;
    if (Number.isFinite(Number(patch.lastResultAt))) session.lastResultAt = Number(patch.lastResultAt);
    if (typeof patch.lastDownloadToken === 'string' && patch.lastDownloadToken.length <= 500) session.lastDownloadToken = patch.lastDownloadToken;
    if (patch.outputSaved === true) {
      state.stats ||= {};
      state.stats.outputs = (Number(state.stats.outputs) || 0) + 1;
      state.logs ||= [];
      state.logs.unshift({
        id: crypto.randomUUID(), type: 'result_saved',
        message: 'Hasil tool ' + String(patch.toolSlug || session.toolSlug || 'tool').slice(0, 80) + ' disimpan',
        at: new Date().toISOString()
      });
      state.logs = state.logs.slice(0, 120);
    }
    await saveSession(tenantId, 'bot:runtime-state', state, 'whatsapp');
    return res.json({ ok: true });
  } catch (error) {
    return res.status(503).json({ ok: false, error: 'Status sesi tool tidak dapat diperbarui.' });
  }
});

app.get('/internal/bot/stats', requireInternal, async (req, res) => {
  const tenantId = String(req.query.tenantId || '');
  if (!validTenant(tenantId)) return res.status(400).json({ ok: false, error: 'tenantId tidak valid.' });
  try {
    const state = await loadSession(tenantId, 'bot:runtime-state', 'whatsapp') || {};
    const sessions = Object.values(state.sessions || {}).filter(item => Number(item?.expiresAt || 0) > Date.now());
    return res.json({
      ok: true,
      stats: state.stats || {},
      logs: Array.isArray(state.logs) ? state.logs.slice(0, 30) : [],
      activeSessions: sessions.length
    });
  } catch {
    return res.status(503).json({ ok: false, error: 'Statistik bot worker belum tersedia.' });
  }
});

app.post('/internal/bot/test', requireInternal, async (req, res) => {
  const tenantId = String(req.body?.tenantId || '');
  const platform = String(req.body?.platform || '').toLowerCase();
  const command = String(req.body?.command || '').trim();
  const mode = String(req.body?.mode || 'simulation').toLowerCase() === 'live' ? 'live' : 'simulation';
  if (!validTenant(tenantId) || !['tiktok', 'whatsapp', 'telegram'].includes(platform) || !command || command.length > 3500) {
    return res.status(400).json({ ok: false, error: 'Permintaan command tester tidak valid.' });
  }
  try {
    const { result, stats } = await runBotCommandTest(tenantId, platform, command, mode);
    return res.json({ ...result, stats });
  } catch (error) {
    return res.status(503).json({ ok: false, error: 'Command tester worker tidak tersedia.' });
  }
});

app.use((error, _req, res, _next) => {
  console.error('[http]', error?.message || error);
  res.status(400).json({ ok: false, error: 'Permintaan tidak dapat diproses.' });
});

if (!INTERNAL_SECRET) console.warn('[config] WHATSAPP_WORKER_SECRET belum diatur; endpoint internal akan menolak semua permintaan.');
if (!storageReady()) console.warn('[config] Supabase session storage belum lengkap; koneksi tidak akan diaktifkan.');
if (process.env.WHATSAPP_BROWSER_ENGINES_ENABLED === 'true' && !BROWSER_ENGINES_ENABLED) {
  console.warn('[config] Browser engines diminta tetapi dinonaktifkan: WHATSAPP_BROWSER_ENGINES_CONFIRM belum berisi acknowledgement yang diwajibkan.');
}
if (BROWSER_ENGINES_ENABLED) console.warn('[config] Browser engines diaktifkan dengan acknowledgement risiko RAM; jangan gunakan pada instance 512 MiB.');
app.listen(PORT, '0.0.0.0', () => console.log('[worker] Bot-whatsap-kingdafzz-web listening on port ' + PORT));
