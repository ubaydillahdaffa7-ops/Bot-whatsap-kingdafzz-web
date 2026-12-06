import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { getChromiumLaunchOptions } from './browser-runtime.js';

export function createOpenWaAdapter({
  dataDir,
  loadDependencies = async () => {
    const module = await import('@open-wa/wa-automate');
    const qrcode = await import('qrcode');
    return { create: module.create, ev: module.ev, QRCode: qrcode.default || qrcode };
  },
  onMessages = () => {},
  onStateChange = () => {},
  onError = () => {},
  sessionDataEncryptionKey = null
} = {}) {
  if (!dataDir) throw new Error('dataDir wajib disediakan untuk open-wa.');
  let client = null, startPromise = null, generation = 0, connected = false, cancelPending = null;
  let status = 'idle', qr = '', pairingCode = '', lastError = '', tenantId = '';
  let activeEvents = [], eventBus = null, sessionPersistQueue = Promise.resolve(), persistSession = async () => {};
  const publish = extra => onStateChange({ engine: 'open-wa', status, connected, qr, pairingCode, lastError, ...extra });
  const sessionName = id => 'dafzz-' + crypto.createHash('sha256').update(String(id)).digest('hex').slice(0, 20);
  function detachEvents(ev) {
    for (const [name, handler] of activeEvents.splice(0)) ev.off?.(name, handler);
  }
  async function start({ tenantId: id, phoneNumber = '', session = null, saveSession = async () => {}, onEngineEvent = () => {} } = {}) {
    if (!id) throw new Error('tenantId wajib disediakan untuk open-wa.');
    if (connected && client) return { connected: true, reused: true, engine: 'open-wa' };
    if (status === 'waiting-for-link') return { connected: false, pending: true, reused: true, engine: 'open-wa', qr, pairingCode };
    if (startPromise) return startPromise;
    tenantId = String(id); const myGeneration = ++generation;
    status = 'starting'; qr = ''; pairingCode = ''; lastError = ''; publish();
    startPromise = (async () => {
      const [deps, browser] = await Promise.all([loadDependencies(), getChromiumLaunchOptions()]);
      if (typeof deps.create !== 'function' || !deps.ev) throw new Error('Paket open-wa tidak menyediakan create() dan event bus.');
      const sessionId = sessionName(tenantId);
      const rawEncryptionKey = String(process.env.DAFZZ_ENCRYPTION_KEY || '');
      const derivedKey = sessionDataEncryptionKey || (/^[a-f0-9]{64}$/i.test(rawEncryptionKey)
        ? Buffer.from(crypto.hkdfSync('sha256', Buffer.from(rawEncryptionKey, 'hex'), Buffer.from('dafzz-openwa-v1'), Buffer.from('open-wa-session-data'), 32)).toString('base64')
        : '');
      if (!derivedKey) throw new Error('Kunci enkripsi sesi open-wa belum tersedia.');
      eventBus = deps.ev;
      sessionPersistQueue = Promise.resolve();
      persistSession = value => {
        sessionPersistQueue = sessionPersistQueue.catch(() => {}).then(() => saveSession(value));
        return sessionPersistQueue;
      };
      const profile = path.join(dataDir, 'whatsapp-engine-sessions', 'open-wa',
        crypto.createHash('sha256').update(tenantId).digest('hex').slice(0, 24));
      await fs.mkdir(profile, { recursive: true, mode: 0o700 });
      let resolvePending, settled = false;
      const firstEvent = new Promise(resolve => { resolvePending = value => { if (!settled) { settled = true; resolve(value); } }; });
      cancelPending = () => resolvePending({ cancelled: true });
      const listen = (name, handler) => { deps.ev.on(name, handler); activeEvents.push([name, handler]); };
      listen('launch.auth.qr.generated', async (event, eventSession) => {
        if (myGeneration !== generation || (eventSession || event?.sessionId) && (eventSession || event.sessionId) !== sessionId) return;
        try {
          if (!deps.QRCode?.toDataURL) throw new Error('QR encoder tidak tersedia.');
          qr = await deps.QRCode.toDataURL(String(event?.details?.qr || event?.qr || ''));
          status = 'waiting-for-link'; publish();
          resolvePending({ connected: false, pending: true, engine: 'open-wa', qr });
        } catch (error) { onError(error, 'qr'); }
      });
      listen('launch.auth.linkCode.generated', (event, eventSession) => {
        if (myGeneration !== generation || (eventSession || event?.sessionId) && (eventSession || event.sessionId) !== sessionId) return;
        pairingCode = String(event?.details?.linkCode || event?.linkCode || '').toUpperCase();
        status = 'waiting-for-link'; publish();
        resolvePending({ connected: false, pending: true, engine: 'open-wa', pairingCode });
      });
      const onSessionData = (data, eventSession) => {
        if (myGeneration !== generation || eventSession !== sessionId || !data) return;
        persistSession(data).catch(error => onError(error, 'session-persist'));
      };
      deps.ev.on('sessionData.**', onSessionData);
      activeEvents.push(['sessionData.**', onSessionData]);
      listen('session.connection.disconnected', (event, eventSession) => {
        if (myGeneration !== generation || eventSession && eventSession !== sessionId) return;
        connected = false; status = 'disconnected'; lastError = String(event?.details?.reason || 'Sesi open-wa terputus.');
        publish(); onEngineEvent({ type: 'disconnected', engine: 'open-wa', reason: lastError });
      });
      const resultPromise = deps.create({
        sessionId, sessionDataPath: profile, headless: true, executablePath: browser.executablePath,
        args: browser.args, useChrome: false, qrTimeout: 0, qrLogSkip: true,
        sessionDataEncryptionKey: derivedKey,
        ...(session ? { sessionData: session } : {}),
        ...(phoneNumber ? { linkCode: String(phoneNumber).replace(/\D/g, '') } : {})
      });
      // If the manager times out and advances to another engine, close a client
      // that finishes launching later instead of leaving a Chromium process behind.
      resultPromise.then(value => {
        if (myGeneration !== generation) {
          Promise.resolve(value?.stop?.()).catch(error => onError(error, 'late-start-cleanup'));
        }
      }, () => {});
      resultPromise.catch(error => {
        if (myGeneration !== generation) return;
        lastError = error?.message || 'open-wa gagal dimulai.'; status = 'error'; publish();
        if (settled) onEngineEvent({ type: 'disconnected', engine: 'open-wa', reason: lastError });
        else resolvePending({ error });
      });
      const first = await Promise.race([
        resultPromise.then(value => ({ kind: 'client', value })),
        firstEvent.then(value => ({ kind: 'pending', value }))
      ]);
      if (myGeneration !== generation) throw new Error('Startup open-wa dibatalkan.');
      if (first.kind === 'pending' && first.value?.error) throw first.value.error;
      if (first.kind === 'pending' && first.value?.cancelled) throw new Error('Startup open-wa dibatalkan.');
      if (first.kind === 'pending') {
        resultPromise.then(value => {
          if (myGeneration !== generation) return;
          client = value; connected = true; status = 'connected'; qr = ''; pairingCode = ''; lastError = ''; publish();
          onEngineEvent({ type: 'connected', engine: 'open-wa' });
          client.onMessage?.(message => Promise.resolve(onMessages(message, client)).catch(error => onError(error, 'message')));
        }).catch(() => {});
        return first.value;
      }
      client = first.value; connected = true; status = 'connected'; qr = ''; pairingCode = ''; publish();
      client.onMessage?.(message => Promise.resolve(onMessages(message, client)).catch(error => onError(error, 'message')));
      onEngineEvent({ type: 'connected', engine: 'open-wa' });
      return { connected: true, engine: 'open-wa' };
    })().catch(error => {
      if (myGeneration === generation) { connected = false; status = 'error'; lastError = error?.message || 'open-wa gagal dimulai.'; publish(); }
      throw error;
    }).finally(() => { if (myGeneration === generation) startPromise = null; });
    return startPromise;
  }
  async function stop({ reason = 'manual' } = {}) {
    ++generation; cancelPending?.(); cancelPending = null; if (eventBus) detachEvents(eventBus); eventBus = null; const current = client; client = null; connected = false;
    try { await current?.stop?.(); } catch (error) { onError(error, 'stop'); }
    status = 'stopped'; qr = ''; pairingCode = ''; publish({ reason });
    startPromise = null;
  }
  async function sendText(chatId, message) {
    if (!client || !connected) throw new Error('open-wa belum terhubung.');
    return client.sendText(String(chatId), String(message || '').slice(0, 3900));
  }
  async function clearSession() {
    const id = tenantId; await stop({ reason: 'logout' });
    if (id) await fs.rm(path.join(dataDir, 'whatsapp-engine-sessions', 'open-wa',
      crypto.createHash('sha256').update(id).digest('hex').slice(0, 24)), { recursive: true, force: true });
    await persistSession(null);
    status = 'logged-out'; publish();
  }
  return { start, stop, sendText, clearSession, getStatus: () => ({ engine: 'open-wa', status, connected, qr, pairingCode, lastError, running: Boolean(client) }), detach: deps => detachEvents(deps.ev) };
}
