import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

export function createBaileysAdapter({
  dataDir,
  loadDependencies = async () => {
    const baileys = await import('@whiskeysockets/baileys');
    const qrcode = await import('qrcode');
    return {
      makeWASocket: baileys.default,
      useMultiFileAuthState: baileys.useMultiFileAuthState,
      fetchLatestBaileysVersion: baileys.fetchLatestBaileysVersion,
      fetchLatestWaWebVersion: baileys.fetchLatestWaWebVersion,
      Browsers: baileys.Browsers,
      QRCode: qrcode.default || qrcode
    };
  },
  onConnectionUpdate = () => {},
  onMessages = () => {},
  onGroupParticipantsUpdate = () => {},
  onStateChange = () => {},
  qrStartupTimeoutMs = 15000,
  pairingStartupTimeoutMs = 70000,
  pairingSocketWaitMs = 45000
} = {}) {
  if (!dataDir) throw new Error('dataDir wajib disediakan untuk adapter Baileys.');

  let socket = null;
  let startPromise = null;
  let generation = 0;
  let connected = false;
  let status = 'idle';
  let qr = '';
  let pairingCode = '';
  let lastError = '';
  let activeTenantId = '';
  let linkedPhoneNumber = '';

  function authDirectory(tenantId) {
    const tenantHash = crypto.createHash('sha256').update(String(tenantId)).digest('hex').slice(0, 24);
    return path.join(dataDir, 'whatsapp-engine-sessions', 'baileys', tenantHash);
  }
  function publish(extra = {}) {
    onStateChange({ engine: 'baileys', status, connected, qr, pairingCode, phoneNumber: linkedPhoneNumber, lastError, ...extra });
  }
  async function exportSession(directory) {
    const names = await fs.readdir(directory).catch(() => []);
    const files = {};
    let total = 0;
    for (const name of names) {
      if (!/^[a-zA-Z0-9._-]+\.json$/.test(name)) continue;
      const value = await fs.readFile(path.join(directory, name), 'utf8');
      total += Buffer.byteLength(value, 'utf8');
      if (total > 1500000) throw new Error('Sesi Baileys melebihi batas penyimpanan 1,5 MB.');
      files[name] = value;
    }
    return files;
  }
  async function restoreSession(directory, snapshot) {
    if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) return;
    for (const [name, value] of Object.entries(snapshot)) {
      if (!/^[a-zA-Z0-9._-]+\.json$/.test(name) || typeof value !== 'string' || value.length > 500000) continue;
      await fs.writeFile(path.join(directory, name), value, { mode: 0o600 });
    }
  }
  async function stop({ reason = 'manual' } = {}) {
    ++generation;
    const current = socket;
    socket = null;
    connected = false;
    qr = '';
    pairingCode = '';
    status = 'stopped';
    publish({ reason });
    if (current) { try { current.end(undefined); } catch {} }
    if (startPromise) { await startPromise.catch(() => {}); startPromise = null; }
  }

  async function start({ tenantId, session, saveSession: persistSession, phoneNumber = '', onEngineEvent = () => {} } = {}) {
    let initialTimer = null;
    if (!tenantId || typeof persistSession !== 'function') throw new Error('tenantId dan penyimpan sesi wajib tersedia untuk Baileys.');
    if (connected && socket) return { connected: true, reused: true, engine: 'baileys' };
    if (startPromise) return startPromise;

    const myGeneration = ++generation;
    activeTenantId = String(tenantId);
    linkedPhoneNumber = String(phoneNumber || '').replace(/\D/g, '');
    startPromise = (async () => {
      status = 'starting'; lastError = ''; qr = ''; pairingCode = ''; publish();
      const deps = await loadDependencies();
      const directory = authDirectory(tenantId);
      await fs.mkdir(directory, { recursive: true, mode: 0o700 });
      const existing = await fs.readdir(directory).catch(() => []);
      if (!existing.length) await restoreSession(directory, session);
      const auth = await deps.useMultiFileAuthState(directory);
      const fetchVersionWithTimeout = async (fetcher, timeoutMs) => {
        if (typeof fetcher !== 'function') return null;
        let timer;
        try {
          return await Promise.race([
            Promise.resolve().then(() => fetcher({ timeout: timeoutMs })).catch(() => null),
            new Promise(resolve => { timer = setTimeout(() => resolve(null), timeoutMs); })
          ]);
        } finally {
          if (timer) clearTimeout(timer);
        }
      };
      // WhatsApp may reject the revision published in Baileys' repository with
      // 405. Prefer the live client_revision served by web.whatsapp.com/sw.js.
      const liveVersion = await fetchVersionWithTimeout(deps.fetchLatestWaWebVersion, 6500);
      let latest = liveVersion?.version && liveVersion.isLatest !== false ? liveVersion : null;
      let versionSource = latest ? 'whatsapp-web-live' : '';
      if (!latest) {
        const maintainedVersion = await fetchVersionWithTimeout(deps.fetchLatestBaileysVersion, 5000);
        if (maintainedVersion?.version) {
          latest = maintainedVersion;
          versionSource = maintainedVersion.isLatest === false ? 'baileys-fallback-not-latest' : 'baileys-maintainer';
        }
      }
      if (latest?.version) {
        console.info('[baileys-version]', JSON.stringify({ source: versionSource, version: latest.version }));
      } else {
        console.warn('[baileys-version] No remote version could be resolved; using the bundled default.');
      }
      if (myGeneration !== generation) throw new Error('Startup Baileys dibatalkan.');

      const nextSocket = deps.makeWASocket({
        auth: auth.state,
        ...(latest?.version ? { version: latest.version } : {}),
        printQRInTerminal: false,
        browser: deps.Browsers?.ubuntu ? deps.Browsers.ubuntu('DAFZZ Bot') : undefined,
        markOnlineOnConnect: false, syncFullHistory: false, generateHighQualityLinkPreview: false
      });
      socket = nextSocket;
      let resolveInitial, rejectInitial;
      let initialSettled = false;
      let pairingTransportReadySeen = false;
      let pairingTransportReadyResolve;
      const pairingTransportReady = new Promise(resolve => {
        pairingTransportReadyResolve = () => { pairingTransportReadySeen = true; resolve(); };
      });
      const initialReady = new Promise((resolve, reject) => {
        resolveInitial = value => { if (!initialSettled) { initialSettled = true; resolve(value); } };
        rejectInitial = error => { if (!initialSettled) { initialSettled = true; reject(error); } };
      });
      // Pairing-code startup must be allowed to wait for the WhatsApp WebSocket.
      // QR keeps its existing 15-second startup window.
      const startupTimeoutMs = phoneNumber ? pairingStartupTimeoutMs : qrStartupTimeoutMs;
      initialTimer = setTimeout(() => {
        rejectInitial(new Error(phoneNumber
          ? `Baileys tidak berhasil menyiapkan kode pairing dalam ${Math.round(startupTimeoutMs / 1000)} detik.`
          : `Baileys tidak menerima QR atau status terhubung dalam ${Math.round(startupTimeoutMs / 1000)} detik; pindah ke mesin berikutnya.`));
      }, startupTimeoutMs);
      // A stop/socket error can exit the pairing wait before initialReady is awaited.
      // Attach a handler immediately so a later timer rejection cannot crash Node.
      initialReady.catch(() => {});
      status = 'starting'; publish();

      nextSocket.ev.on('creds.update', async (...args) => {
        if (myGeneration !== generation || socket !== nextSocket) return;
        try {
          await auth.saveCreds(...args);
          const snapshot = await exportSession(directory);
          if (Object.keys(snapshot).length) await persistSession(snapshot);
        } catch (error) {
          lastError = 'Penyimpanan sesi Baileys gagal.'; publish();
          console.warn('[baileys-adapter-session]', error?.message || error);
        }
      });
      nextSocket.ev.on('messages.upsert', event => {
        if (myGeneration !== generation || socket !== nextSocket) return;
        Promise.resolve(onMessages(event, nextSocket)).catch(error => console.warn('[baileys-adapter-messages]', error?.message || error));
      });
      nextSocket.ev.on('group-participants.update', event => {
        if (myGeneration !== generation || socket !== nextSocket) return;
        Promise.resolve(onGroupParticipantsUpdate(event, nextSocket)).catch(error => console.warn('[baileys-adapter-group]', error?.message || error));
      });
      nextSocket.ev.on('connection.update', update => {
        if (myGeneration !== generation || socket !== nextSocket) return;
        // Baileys may emit its registration QR before the public ws.readyState
        // reflects OPEN. For phone pairing this is a usable transport-ready signal.
        if (phoneNumber && update.qr && !pairingTransportReadySeen) pairingTransportReadyResolve();
        const closeError = update.lastDisconnect?.error;
        const closeCode = closeError?.output?.statusCode || closeError?.data?.statusCode || null;
        if (update.connection || update.qr || closeError) {
          console.info('[baileys-connection-update]', JSON.stringify({
            connection: update.connection || null,
            hasQr: Boolean(update.qr),
            closeCode,
            errorName: closeError?.name || null,
            errorMessage: String(closeError?.message || '').slice(0, 180)
          }));
        }
        if (update.connection === 'connecting') {
          status = 'starting';
          publish();
        }
        if (update.qr && !phoneNumber) {
          status = 'waiting-for-link';
          publish({ qrReceived: true });
          Promise.resolve(deps.QRCode?.toDataURL(update.qr, { width: 280, margin: 1, errorCorrectionLevel: 'M' }))
            .then(value => {
              if (myGeneration !== generation || socket !== nextSocket) return;
              qr = value || '';
              publish({ qrGenerated: Boolean(qr) });
              if (!qr) {
                lastError = 'QR diterima tetapi gambar QR gagal dibuat.';
                publish();
                rejectInitial(new Error(lastError));
              } else {
                status = 'waiting-for-link';
                publish();
                resolveInitial({ connected: false, pending: true, engine: 'baileys', qr, status });
              }
            })
            .catch(error => { lastError = 'QR gagal dibuat.'; publish({ qrGenerated: false }); rejectInitial(new Error(lastError)); console.warn('[baileys-adapter-qr]', error?.message || error); });
        }
        if (update.connection === 'open') {
          connected = true; status = 'connected'; qr = ''; pairingCode = ''; lastError = '';
          publish({ displayName: nextSocket.user?.name || nextSocket.user?.verifiedName || '' });
          onEngineEvent({ type: 'connected', engine: 'baileys' });
          resolveInitial({ connected: true, engine: 'baileys', status });
          exportSession(directory)
            .then(value => Object.keys(value).length ? persistSession(value) : undefined)
            .catch(error => {
              lastError = 'Sinkronisasi sesi Baileys gagal.';
              publish();
              console.warn('[baileys-adapter-session]', error?.message || error);
            });
        }
        if (update.connection === 'close') {
          connected = false; qr = ''; status = 'disconnected';
          lastError = closeCode
            ? `Koneksi Baileys terputus (kode ${closeCode}): ${closeError?.message || 'tanpa keterangan'}`
            : (closeError?.message || 'Koneksi Baileys terputus.');
          publish({ closeCode });
          rejectInitial(new Error(lastError));
          onEngineEvent({ type: 'disconnected', engine: 'baileys', reason: lastError });
        }
        Promise.resolve(onConnectionUpdate(update, nextSocket)).catch(error => console.warn('[baileys-adapter-status]', error?.message || error));
      });

      if (phoneNumber && !auth.state.creds?.registered) {
        const startedAt = Date.now();
        while (nextSocket.ws?.readyState !== 1 && !pairingTransportReadySeen && Date.now() - startedAt < pairingSocketWaitMs) {
          if (myGeneration !== generation || socket !== nextSocket) throw new Error('Startup pairing Baileys dibatalkan.');
          if (nextSocket.ws?.readyState === 3) throw new Error('WebSocket Baileys tertutup sebelum kode pairing dibuat.');
          await Promise.race([
            new Promise(resolve => setTimeout(resolve, 100)),
            pairingTransportReady
          ]);
        }
        if (nextSocket.ws?.readyState !== 1 && !pairingTransportReadySeen) {
          throw new Error('WebSocket Baileys belum siap untuk kode pairing.');
        }
        const code = await nextSocket.requestPairingCode(linkedPhoneNumber);
        if (myGeneration !== generation || socket !== nextSocket) throw new Error('Permintaan kode pairing dibatalkan.');
        pairingCode = String(code || '').replace(/[^A-Z0-9]/gi, '').toUpperCase();
        if (!pairingCode) throw new Error('Baileys tidak mengembalikan kode pairing.');
        status = 'waiting-for-link'; publish();
        resolveInitial({ connected: false, pending: true, engine: 'baileys', qr, pairingCode, status });
      }
      try {
        return await initialReady;
      } finally {
        clearTimeout(initialTimer);
      }
    })().catch(error => {
      clearTimeout(initialTimer);
      if (myGeneration === generation) {
        connected = false; status = 'error'; lastError = error?.message || 'Baileys gagal dimulai.'; publish();
      }
      throw error;
    }).finally(() => { if (myGeneration === generation) startPromise = null; });
    return startPromise;
  }

  async function sendText(chatId, message) {
    if (!socket || !connected) throw new Error('Baileys belum terhubung.');
    return socket.sendMessage(String(chatId), { text: String(message || '').slice(0, 3900) });
  }
  async function groupAction(chatId, action, payload = {}) {
    if (!socket || !connected) throw new Error('Baileys belum terhubung.');
    const jid = String(chatId || '').trim();
    if (!jid.endsWith('@g.us')) throw new Error('Aksi hanya diizinkan untuk chat grup WhatsApp.');
    const value = String(action || '').toLowerCase();
    if (value === 'close' || value === 'open') {
      await socket.groupSettingUpdate(jid, value === 'close' ? 'announcement' : 'not_announcement');
      return value === 'close' ? 'Grup ditutup untuk anggota.' : 'Grup dibuka untuk semua anggota.';
    }
    if (value === 'settitle') {
      const title = String(payload.text || '').trim().slice(0, 100);
      if (!title) throw new Error('Nama grup tidak boleh kosong.');
      await socket.groupUpdateSubject(jid, title);
      return 'Nama grup berhasil diperbarui.';
    }
    if (value === 'setdesc') {
      const description = String(payload.text || '').trim().slice(0, 2048);
      if (!description) throw new Error('Deskripsi grup tidak boleh kosong.');
      await socket.groupUpdateDescription(jid, description);
      return 'Deskripsi grup berhasil diperbarui.';
    }
    if (['kick', 'promote', 'demote'].includes(value)) {
      const rawTarget = String(payload.target || '').trim();
      const target = rawTarget.includes('@') ? rawTarget : rawTarget.replace(/[^0-9]/g, '') + '@s.whatsapp.net';
      if (!/^\d{8,20}@s\.whatsapp\.net$/.test(target)) throw new Error('Target anggota tidak valid. Gunakan nomor dengan kode negara.');
      await socket.groupParticipantsUpdate(jid, [target], value === 'kick' ? 'remove' : value);
      return value === 'kick' ? 'Anggota dikeluarkan dari grup.' : value === 'promote' ? 'Anggota dipromosikan menjadi admin.' : 'Hak admin anggota dicabut.';
    }
    if (value === 'tagall' || value === 'hidetag') {
      const metadata = await socket.groupMetadata(jid);
      const participants = (metadata?.participants || []).map(item => String(item.id || '')).filter(Boolean);
      if (!participants.length) throw new Error('Daftar anggota grup tidak tersedia.');
      const message = String(payload.text || '').trim();
      const text = [message, ...participants.map(id => '@' + id.split('@')[0].split(':')[0])].filter(Boolean).join('\n').slice(0, 3900);
      await socket.sendMessage(jid, { text, mentions: participants });
      return value === 'hidetag' ? 'Pesan pemberitahuan terkirim ke anggota grup.' : 'Semua anggota berhasil ditandai.';
    }
    if (value === 'poll') {
      const question = String(payload.question || '').trim().slice(0, 255);
      const options = Array.isArray(payload.options) ? payload.options.map(item => String(item).trim().slice(0, 100)).filter(Boolean).slice(0, 12) : [];
      if (!question || options.length < 2) throw new Error('Polling membutuhkan pertanyaan dan minimal dua opsi.');
      await socket.sendMessage(jid, { poll: { name: question, values: options, selectableCount: 1 } });
      return 'Polling berhasil dikirim.';
    }
    if (value === 'delete') {
      const key = payload.messageKey;
      if (!key || String(key.remoteJid || '') !== jid || !key.id) throw new Error('Referensi pesan yang akan dihapus tidak valid.');
      await socket.sendMessage(jid, { delete: key });
      return 'Pesan berhasil dihapus.';
    }
    if (value === 'pinmsg' || value === 'unpin') {
      const key = payload.messageKey;
      if (!key || String(key.remoteJid || '') !== jid || !key.id) throw new Error('Balas pesan yang ingin dipin atau unpin.');
      await socket.sendMessage(jid, { pin: { key, type: value === 'pinmsg' ? 1 : 0 } });
      return value === 'pinmsg' ? 'Pesan berhasil dipin.' : 'Permintaan unpin berhasil dikirim.';
    }
    throw new Error('Aksi grup tidak didukung oleh worker.');
  }

  async function clearSession() {
    const tenantId = activeTenantId;
    await stop({ reason: 'logout' });
    if (tenantId) await fs.rm(authDirectory(tenantId), { recursive: true, force: true });
    activeTenantId = '';
    status = 'logged-out'; qr = ''; pairingCode = ''; connected = false; publish();
  }

  return {
    start, stop, sendText, groupAction, clearSession,
    getStatus: () => ({ engine: 'baileys', connected, status, qr, pairingCode, phoneNumber: linkedPhoneNumber, lastError, running: Boolean(socket) })
  };
}
