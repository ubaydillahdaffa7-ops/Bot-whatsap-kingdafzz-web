import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { getChromiumLaunchOptions } from './browser-runtime.js';

export function createWppConnectAdapter({
  dataDir,
  loadDependencies = async () => {
    const module = await import('@wppconnect-team/wppconnect');
    const qrcode = await import('qrcode');
    return { create: module.create || module.default?.create, QRCode: qrcode.default || qrcode };
  },
  onMessages = () => {},
  onStateChange = () => {},
  onError = () => {}
} = {}) {
  if (!dataDir) throw new Error('dataDir wajib disediakan untuk WPPConnect.');
  let client = null, startPromise = null, generation = 0, connected = false, cancelPending = null;
  let status = 'idle', qr = '', pairingCode = '', lastError = '', tenantId = '';
  const publish = extra => onStateChange({ engine: 'wppconnect', status, connected, qr, pairingCode, lastError, ...extra });
  const sessionName = id => 'dafzz-' + crypto.createHash('sha256').update(String(id)).digest('hex').slice(0, 20);
  async function start({ tenantId: id, phoneNumber = '', session = null, saveSession = async () => {}, onEngineEvent = () => {} } = {}) {
    if (!id) throw new Error('tenantId wajib disediakan untuk WPPConnect.');
    if (connected && client) return { connected: true, reused: true, engine: 'wppconnect' };
    if (status === 'waiting-for-link') return { connected: false, pending: true, reused: true, engine: 'wppconnect', qr, pairingCode };
    if (startPromise) return startPromise;
    tenantId = String(id); const myGeneration = ++generation;
    status = 'starting'; qr = ''; pairingCode = ''; lastError = ''; publish();
    startPromise = (async () => {
      const [deps, browser] = await Promise.all([loadDependencies(), getChromiumLaunchOptions()]);
      if (typeof deps.create !== 'function') throw new Error('Paket WPPConnect tidak menyediakan create().');
      const profile = path.join(dataDir, 'whatsapp-engine-sessions', 'wppconnect',
        crypto.createHash('sha256').update(tenantId).digest('hex').slice(0, 24));
      await fs.mkdir(profile, { recursive: true, mode: 0o700 });
      let resolvePending;
      let settled = false;
      const firstEvent = new Promise(resolve => { resolvePending = value => { if (!settled) { settled = true; resolve(value); } }; });
      cancelPending = () => resolvePending({ cancelled: true });
      const sessionId = sessionName(tenantId);
      let tokenCache = session && typeof session === 'object' && !Array.isArray(session) ? session : null;
      let persistQueue = Promise.resolve();
      const tokenStore = {
        getToken: async name => name === sessionId ? tokenCache : null,
        listTokens: async () => tokenCache ? [sessionId] : [],
        setToken: async (name, tokenData) => {
          if (name !== sessionId || !tokenData || typeof tokenData !== 'object') return false;
          tokenCache = tokenData;
          persistQueue = persistQueue.catch(() => {}).then(() => saveSession(tokenCache));
          await persistQueue;
          return true;
        },
        removeToken: async name => {
          if (name !== sessionId) return false;
          tokenCache = null;
          persistQueue = persistQueue.catch(() => {}).then(() => saveSession(null));
          await persistQueue;
          return true;
        }
      };
      const createPromise = Promise.resolve(deps.create({
        session: sessionId,
        tokenStore,
        headless: true,
        puppeteerOptions: { ...browser, args: [...browser.args, '--disable-dev-shm-usage'] },
        browserArgs: browser.args,
        logQR: false,
        catchQR: async base64 => {
          if (myGeneration !== generation) return;
          qr = String(base64 || '').startsWith('data:') ? String(base64) : '';
          if (!qr && base64) {
            try { if (!deps.QRCode?.toDataURL) throw new Error('QR encoder tidak tersedia.'); qr = await deps.QRCode.toDataURL(String(base64)); }
            catch (error) { onError(error, 'qr'); }
          }
          status = 'waiting-for-link'; publish();
          resolvePending({ connected: false, pending: true, engine: 'wppconnect', qr });
        },
        catchLinkCode: code => {
          if (myGeneration !== generation) return;
          pairingCode = String(code || '').replace(/[^A-Z0-9]/gi, '').toUpperCase();
          status = 'waiting-for-link'; publish();
          resolvePending({ connected: false, pending: true, engine: 'wppconnect', pairingCode });
        },
        statusFind: sessionStatus => {
          if (myGeneration !== generation) return;
          if (sessionStatus === 'isLogged' || sessionStatus === 'qrReadSuccess') {
            status = 'authenticating'; publish();
          }
          if (['disconnectedMobile', 'desconnectedMobile', 'browserClose', 'serverClose', 'deleteToken'].includes(sessionStatus)) {
            connected = false; status = 'disconnected'; lastError = String(sessionStatus); publish();
            onEngineEvent({ type: 'disconnected', engine: 'wppconnect', reason: lastError });
          }
        },
        autoClose: 0,
        disableWelcome: true,
        updatesLog: false
      }));

      const activationPromise = createPromise.then(async value => {
        if (!value || typeof value.start !== 'function') {
          throw new Error('WPPConnect mengembalikan client tanpa start(); koneksi tidak dapat dinyatakan siap.');
        }
        const startedClient = await value.start();
        const activeClient = startedClient && typeof startedClient.sendText === 'function' ? startedClient : value;
        if (myGeneration !== generation) {
          try { await activeClient.close?.(); } catch {}
          throw new Error('Startup WPPConnect dibatalkan.');
        }
        client = activeClient;
        client.onMessage?.(message => Promise.resolve(onMessages(message, client)).catch(error => onError(error, 'message')));
        connected = true; status = 'connected'; qr = ''; pairingCode = ''; lastError = ''; publish();
        onEngineEvent({ type: 'connected', engine: 'wppconnect' });
        return { connected: true, engine: 'wppconnect' };
      }).catch(error => {
        if (myGeneration === generation) {
          connected = false; status = 'error'; lastError = error?.message || 'WPPConnect gagal mencapai status siap.';
          publish();
          if (settled) onEngineEvent({ type: 'disconnected', engine: 'wppconnect', reason: lastError });
          else resolvePending({ error });
        }
        throw error;
      });

      const first = await Promise.race([
        activationPromise.then(value => ({ kind: 'ready', value })),
        firstEvent.then(value => ({ kind: 'pending', value }))
      ]);
      if (myGeneration !== generation) throw new Error('Startup WPPConnect dibatalkan.');
      if (first.kind === 'pending' && first.value?.error) throw first.value.error;
      if (first.kind === 'pending' && first.value?.cancelled) throw new Error('Startup WPPConnect dibatalkan.');
      if (first.kind === 'pending') {
        activationPromise.catch(() => {});
        return first.value;
      }
      return first.value;
    })().catch(error => {
      if (myGeneration === generation) { connected = false; status = 'error'; lastError = error?.message || 'WPPConnect gagal dimulai.'; publish(); }
      throw error;
    }).finally(() => { if (myGeneration === generation) startPromise = null; });
    return startPromise;
  }
  async function stop({ reason = 'manual' } = {}) {
    ++generation; cancelPending?.(); cancelPending = null; const current = client; client = null; connected = false;
    try { await current?.close?.(); } catch (error) { onError(error, 'stop'); }
    status = 'stopped'; qr = ''; pairingCode = ''; publish({ reason });
    startPromise = null;
  }
  async function sendText(chatId, message) {
    if (!client || !connected) throw new Error('WPPConnect belum terhubung.');
    return client.sendText(String(chatId), String(message || '').slice(0, 3900));
  }
  async function clearSession() {
    const id = tenantId; await stop({ reason: 'logout' });
    if (id) await fs.rm(path.join(dataDir, 'whatsapp-engine-sessions', 'wppconnect',
      crypto.createHash('sha256').update(id).digest('hex').slice(0, 24)), { recursive: true, force: true });
    status = 'logged-out'; publish();
  }
  return { start, stop, sendText, clearSession, getStatus: () => ({ engine: 'wppconnect', status, connected, qr, pairingCode, lastError, running: Boolean(client) }) };
}
