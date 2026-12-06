import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { getChromiumLaunchOptions } from './browser-runtime.js';

export function createWhatsAppWebJsAdapter({
  dataDir,
  loadDependencies = async () => {
    const module = await import('whatsapp-web.js');
    const qrcode = await import('qrcode');
    const webjs = module.default || module;
    return { Client: module.Client || webjs.Client, RemoteAuth: module.RemoteAuth || webjs.RemoteAuth, QRCode: qrcode.default || qrcode };
  },
  onMessages = () => {},
  onStateChange = () => {},
  onError = () => {}
} = {}) {
  if (!dataDir) throw new Error('dataDir wajib disediakan untuk whatsapp-web.js.');
  let client = null, clientPromise = null, generation = 0, connected = false, cancelPending = null;
  let status = 'idle', qr = '', pairingCode = '', lastError = '', tenantId = '', sessionSaved = false;
  let clearRemoteSession = async () => {};
  const listeners = [];
  const publish = extra => onStateChange({ engine: 'whatsapp-web.js', status, connected, qr, pairingCode, lastError, ...extra });
  const sessionDirectory = id => path.join(dataDir, 'whatsapp-engine-sessions', 'whatsapp-web.js',
    crypto.createHash('sha256').update(String(id)).digest('hex').slice(0, 24));
  function listen(target, event, handler) { target.on(event, handler); listeners.push([target, event, handler]); }
  function detach() { for (const [target, event, handler] of listeners.splice(0)) target.off?.(event, handler); }

  async function start({ tenantId: id, phoneNumber = '', session = null, saveSession = async () => {}, onEngineEvent = () => {} } = {}) {
    if (!id) throw new Error('tenantId wajib disediakan untuk whatsapp-web.js.');
    if (connected && client) return { connected: true, reused: true, engine: 'whatsapp-web.js' };
    if (status === 'waiting-for-link') return { connected: false, pending: true, reused: true, engine: 'whatsapp-web.js', qr, pairingCode };
    if (clientPromise) return clientPromise;
    tenantId = String(id);
    const myGeneration = ++generation;
    status = 'starting'; qr = ''; pairingCode = ''; lastError = ''; sessionSaved = Boolean(session?.zipBase64); publish();
    clientPromise = (async () => {
      const [deps, browser] = await Promise.all([loadDependencies(), getChromiumLaunchOptions()]);
      if (typeof deps.Client !== 'function' || typeof deps.RemoteAuth !== 'function') {
        throw new Error('Paket whatsapp-web.js harus menyediakan Client dan RemoteAuth beserta optional dependencies fs-extra, archiver, dan unzipper.');
      }
      const authPath = sessionDirectory(tenantId);
      await fs.mkdir(authPath, { recursive: true, mode: 0o700 });
      const clientId = 'dafzz-' + crypto.createHash('sha256').update(tenantId).digest('hex').slice(0, 20);
      let archive = session && typeof session.zipBase64 === 'string' ? session.zipBase64 : '';
      const remoteSessionStore = {
        sessionExists: async ({ session: name }) => name === 'RemoteAuth-' + clientId && Boolean(archive),
        save: async ({ session: name }) => {
          if (name !== 'RemoteAuth-' + clientId) return false;
          const zipPath = path.join(authPath, name + '.zip');
          const bytes = await fs.readFile(zipPath);
          if (bytes.length > 4 * 1024 * 1024) throw new Error('Arsip sesi whatsapp-web.js melewati batas 4 MB.');
          archive = bytes.toString('base64');
          await saveSession({ zipBase64: archive, savedAt: new Date().toISOString() });
          return true;
        },
        extract: async ({ session: name, path: destination }) => {
          if (name !== 'RemoteAuth-' + clientId || !archive) throw new Error('Arsip sesi whatsapp-web.js tidak ditemukan.');
          const bytes = Buffer.from(archive, 'base64');
          if (bytes.length > 4 * 1024 * 1024) throw new Error('Arsip sesi whatsapp-web.js melewati batas 4 MB.');
          await fs.writeFile(destination, bytes, { mode: 0o600 });
        },
        delete: async ({ session: name }) => {
          if (name !== 'RemoteAuth-' + clientId) return false;
          archive = '';
          await saveSession(null);
          return true;
        }
      };
      clearRemoteSession = () => remoteSessionStore.delete({ session: 'RemoteAuth-' + clientId });
      const options = {
        authStrategy: new deps.RemoteAuth({
          clientId,
          dataPath: authPath,
          store: remoteSessionStore,
          backupSyncIntervalMs: 300000
        }),
        puppeteer: { ...browser, args: [...browser.args, '--disable-dev-shm-usage'] }
      };
      if (phoneNumber) options.pairWithPhoneNumber = { phoneNumber: String(phoneNumber).replace(/\D/g, ''), showNotification: true };
      const next = new deps.Client(options);
      client = next;
      const pending = new Promise(resolve => {
        const finishPending = value => { if (!settled) { settled = true; resolve(value); } };
        let settled = false;
        cancelPending = () => finishPending({ cancelled: true });
        listen(next, 'qr', async value => {
          if (myGeneration !== generation) return;
          try {
            const qrLib = deps.QRCode;
            if (!qrLib?.toDataURL) throw new Error('QR encoder tidak tersedia.');
            qr = await qrLib.toDataURL(value, { width: 280, margin: 1 });
            status = 'waiting-for-link'; publish(); finishPending({ connected: false, pending: true, engine: 'whatsapp-web.js', qr });
          } catch (error) { onError(error, 'qr'); }
        });
        listen(next, 'code', value => {
          if (myGeneration !== generation) return;
          pairingCode = String(value || '').replace(/[^A-Z0-9]/gi, '').toUpperCase();
          status = 'waiting-for-link'; publish();
          finishPending({ connected: false, pending: true, engine: 'whatsapp-web.js', pairingCode });
        });
        listen(next, 'remote_session_saved', () => {
          if (myGeneration !== generation) return;
          sessionSaved = true; publish();
        });
        listen(next, 'ready', () => {
          if (myGeneration !== generation) return;
          connected = true; status = 'connected'; qr = ''; pairingCode = ''; lastError = ''; publish();
          onEngineEvent({ type: 'connected', engine: 'whatsapp-web.js' });
          finishPending({ connected: true, engine: 'whatsapp-web.js' });
        });
        listen(next, 'disconnected', reason => {
          if (myGeneration !== generation) return;
          connected = false; status = 'disconnected'; qr = ''; pairingCode = '';
          lastError = String(reason || 'Koneksi whatsapp-web.js terputus.'); publish();
          onEngineEvent({ type: 'disconnected', engine: 'whatsapp-web.js', reason: lastError });
        });
        listen(next, 'auth_failure', reason => {
          if (myGeneration !== generation) return;
          lastError = String(reason || 'Autentikasi whatsapp-web.js gagal.'); status = 'error'; publish();
          onEngineEvent({ type: 'disconnected', engine: 'whatsapp-web.js', reason: lastError });
        });
        listen(next, 'message', message => {
          if (myGeneration !== generation) return;
          Promise.resolve(onMessages(message, next)).catch(error => onError(error, 'message'));
        });
        Promise.resolve(next.initialize()).catch(error => {
          if (myGeneration !== generation) return;
          lastError = error?.message || 'Inisialisasi whatsapp-web.js gagal.';
          status = 'error'; publish();
          if (settled) onEngineEvent({ type: 'disconnected', engine: 'whatsapp-web.js', reason: lastError });
          else finishPending({ error });
        });
      });
      const result = await pending;
      if (result?.error) throw result.error;
      if (result?.cancelled || myGeneration !== generation) throw new Error('Startup whatsapp-web.js dibatalkan.');
      return result;
    })().catch(error => {
      if (myGeneration === generation) { connected = false; status = 'error'; lastError = error?.message || 'whatsapp-web.js gagal dimulai.'; publish(); }
      throw error;
    }).finally(() => { if (myGeneration === generation) clientPromise = null; });
    return clientPromise;
  }
  async function stop({ reason = 'manual' } = {}) {
    ++generation; cancelPending?.(); cancelPending = null; const current = client; client = null; connected = false; detach();
    try { await current?.destroy?.(); } catch (error) { onError(error, 'stop'); }
    status = 'stopped'; qr = ''; pairingCode = ''; publish({ reason });
    clientPromise = null;
  }
  async function sendText(chatId, message) {
    if (!client || !connected) throw new Error('whatsapp-web.js belum terhubung.');
    return client.sendMessage(String(chatId), String(message || '').slice(0, 3900));
  }
  async function clearSession() {
    const id = tenantId; await stop({ reason: 'logout' });
    if (id) await fs.rm(sessionDirectory(id), { recursive: true, force: true });
    await clearRemoteSession();
    sessionSaved = false;
    status = 'logged-out'; publish();
  }
  return { start, stop, sendText, clearSession, getStatus: () => ({ engine: 'whatsapp-web.js', status, connected, qr, pairingCode, lastError, sessionSaved, running: Boolean(client) }) };
}
