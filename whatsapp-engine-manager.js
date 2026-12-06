const ENGINE_ORDER = Object.freeze(['baileys', 'whatsapp-web.js', 'wppconnect', 'open-wa']);

export function createWhatsAppEngineManager({
  tenantId, loadSession, saveSession, deleteSession, notifyOwner = async () => {}, onStateChange = () => {},
  startupTimeoutMs, pairingTimeoutMs = 75000
}) {
  if (!tenantId) throw new Error('tenantId wajib diisi.');
  if (typeof loadSession !== 'function' || typeof saveSession !== 'function') throw new Error('Penyimpanan sesi per mesin wajib disediakan.');

  const removeSession = typeof deleteSession === 'function'
    ? deleteSession
    : ((_tenant, key) => saveSession(tenantId, key, null));

  const adapters = new Map();
  let active = null;
  let operation = Promise.resolve();
  let generation = 0;
  let failoverPromise = null;
  let connectRequest = null;
  let startingEngine = null;
  let state = { status: 'idle', activeEngine: null, lastError: '', attempts: [] };
  const configuredTimeout = Number(process.env.WHATSAPP_ENGINE_START_TIMEOUT_MS || 18000);
  const startTimeoutMs = Number.isFinite(Number(startupTimeoutMs))
    ? Math.max(1, Number(startupTimeoutMs))
    : (Number.isFinite(configuredTimeout) ? Math.max(12000, Math.min(60000, configuredTimeout)) : 25000);
  const textPairingTimeoutMs = Number.isFinite(Number(pairingTimeoutMs))
    ? Math.max(startTimeoutMs, Number(pairingTimeoutMs))
    : Math.max(startTimeoutMs, 75000);

  const publish = patch => {
    state = { ...state, ...patch };
    onStateChange({ ...state, attempts: [...state.attempts] });
    return state;
  };
  const serialize = task => {
    const next = operation.catch(() => {}).then(task);
    operation = next;
    return next;
  };

  function register(id, adapter) {
    if (!ENGINE_ORDER.includes(id)) throw new Error(`Mesin tidak dikenal: ${id}`);
    if (!adapter || typeof adapter.start !== 'function' || typeof adapter.stop !== 'function') throw new Error(`Adapter ${id} wajib memiliki start() dan stop().`);
    adapters.set(id, adapter);
  }

  async function stopActive(reason = 'switch') {
    const previous = active;
    active = null;
    if (!previous) return;
    try { await previous.adapter.stop({ reason }); }
    finally { publish({ activeEngine: null, status: 'stopped' }); }
  }

  async function tryEngine(id, options, attemptGeneration, failoverFrom = null) {
    const adapter = adapters.get(id);
    if (!adapter) throw new Error(`Adapter ${id} belum dipasang atau belum lulus uji.`);
    await stopActive('failover');
    if (attemptGeneration !== generation) throw new Error('Percobaan koneksi dibatalkan.');

    const sessionKey = `whatsapp:${id}:auth`;
    const session = await loadSession(tenantId, sessionKey);
    if (attemptGeneration !== generation) throw new Error('Percobaan koneksi dibatalkan.');
    const queuedEvents = [];
    let ownerNotified = false;
    const notifyFailoverOwner = async () => {
      if (!failoverFrom || ownerNotified) return;
      ownerNotified = true;
      await notifyOwner({
        tenantId, event: 'whatsapp_engine_failover', from: failoverFrom, to: id,
        message: `WhatsApp berhasil berpindah dari ${failoverFrom} ke ${id}.`
      });
    };
    const handleEngineEvent = event => {
      if (attemptGeneration !== generation) return;
      if (!active || active.id !== id) { queuedEvents.push(event); return; }
      if (event?.type === 'connected') {
        publish({ status: 'connected', activeEngine: id, lastError: '' });
        notifyFailoverOwner().catch(error => publish({ lastError: error?.message || 'Notifikasi Owner gagal dikirim.' }));
      } else if (event?.type === 'disconnected') {
        publish({ status: 'switching-engine', activeEngine: id, lastError: String(event.reason || 'Koneksi mesin terputus; berpindah ke mesin berikutnya.') });
        requestFailover(event.reason || 'connection-lost', options).catch(error => {
          publish({ status: 'error', activeEngine: null, lastError: error?.message || 'Failover gagal.' });
        });
      }
    };

    publish({ status: 'starting', activeEngine: null, lastError: '' });
    startingEngine = id;
    let result;
    try {
      const startTask = Promise.resolve(adapter.start({
        ...options, tenantId, session: session ?? null,
        saveSession: payload => payload == null
          ? removeSession(tenantId, sessionKey)
          : saveSession(tenantId, sessionKey, payload),
        onEngineEvent: handleEngineEvent
      }));
      // Prevent a late rejection from an adapter that is stopped after its timeout.
      startTask.catch(() => {});
      const engineTimeoutMs = id === 'baileys' && options.phoneNumber ? textPairingTimeoutMs : startTimeoutMs;
      let timeoutHandle;
      try {
        result = await Promise.race([
          startTask,
          new Promise((_, reject) => {
            timeoutHandle = setTimeout(() => reject(new Error(`Startup ${id} melewati batas waktu ${engineTimeoutMs} ms.`)), engineTimeoutMs);
          })
        ]);
      } finally {
        if (timeoutHandle) clearTimeout(timeoutHandle);
      }
      if (!result || (result.connected !== true && result.pending !== true)) {
        throw new Error(result?.lastError || `Mesin ${id} tidak mengonfirmasi koneksi atau status penautan.`);
      }
    } catch (error) {
      try { await adapter.stop({ reason: 'start-failed' }); } catch {}
      if (startingEngine === id) startingEngine = null;
      throw error;
    }

    if (attemptGeneration !== generation) {
      if (startingEngine === id) startingEngine = null;
      try { await adapter.stop({ reason: 'superseded' }); } catch {}
      throw new Error('Percobaan koneksi dibatalkan.');
    }
    if (startingEngine === id) startingEngine = null;
    active = { id, adapter };
    publish({ status: result.connected ? 'connected' : 'waiting-for-link', activeEngine: id, lastError: '' });
    for (const event of queuedEvents) handleEngineEvent(event);
    if (result.connected === true) await notifyFailoverOwner();
    return { engine: id, ...result };
  }

  function connect(options = {}, { fromEngine = null } = {}) {
    if (connectRequest) return connectRequest;
    if (active && ['waiting-for-link', 'connected'].includes(state.status)) {
      return Promise.resolve({ engine: active.id, connected: state.status === 'connected', pending: state.status !== 'connected', status: state.status, reused: true });
    }
    const request = serialize(async () => {
      const attemptGeneration = ++generation;
      const startIndex = fromEngine ? Math.max(0, ENGINE_ORDER.indexOf(fromEngine) + 1) : 0;
      const attempts = [];
      publish({ status: 'trying', activeEngine: active?.id || null, lastError: '', attempts: [] });
      for (const id of ENGINE_ORDER.slice(startIndex)) {
        if (!adapters.has(id)) {
          attempts.push({ engine: id, ok: false, skipped: true, reason: 'Adapter belum tersedia.' });
          publish({ attempts: [...attempts] });
          continue;
        }
        try {
          const result = await tryEngine(id, options, attemptGeneration, fromEngine && id !== fromEngine ? fromEngine : null);
          attempts.push({ engine: id, ok: true });
          publish({ attempts: [...attempts] });
          return { ...result, attempts: [...attempts] };
        } catch (error) {
          attempts.push({ engine: id, ok: false, reason: String(error?.message || 'Koneksi gagal').slice(0, 240) });
          publish({ status: 'trying', activeEngine: null, lastError: attempts.at(-1).reason, attempts: [...attempts] });
        }
      }
      await stopActive('all-engines-failed');
      const message = 'Semua mesin WhatsApp yang tersedia gagal tersambung.';
      publish({ status: 'error', activeEngine: null, lastError: message, attempts: [...attempts] });
      throw Object.assign(new Error(message), { attempts });
    });
    const tracked = request.finally(() => {
      if (connectRequest === tracked) connectRequest = null;
    });
    connectRequest = tracked;
    return tracked;
  }

  async function connectAfterStop(options, failedEngine) {
    const attempts = [];
    const attemptGeneration = generation;
    for (const id of ENGINE_ORDER.slice(Math.max(0, ENGINE_ORDER.indexOf(failedEngine) + 1))) {
      if (!adapters.has(id)) {
        attempts.push({ engine: id, ok: false, skipped: true, reason: 'Adapter belum tersedia.' });
        continue;
      }
      try {
        const result = await tryEngine(id, options, attemptGeneration, failedEngine);
        attempts.push({ engine: id, ok: true });
        publish({ attempts: [...attempts] });
        return { ...result, attempts: [...attempts] };
      } catch (error) {
        attempts.push({ engine: id, ok: false, reason: String(error?.message || 'Koneksi gagal').slice(0, 240) });
        publish({ attempts: [...attempts], activeEngine: null, status: 'trying' });
      }
    }
    publish({ status: 'error', activeEngine: null, lastError: 'Tidak ada mesin cadangan yang berhasil tersambung.', attempts: [...attempts] });
    throw Object.assign(new Error('Tidak ada mesin cadangan yang berhasil tersambung.'), { attempts });
  }

  function requestFailover(reason = 'connection-lost', options = {}) {
    if (failoverPromise) return failoverPromise;
    const failedEngine = active?.id || state.activeEngine;
    if (!failedEngine) return Promise.reject(new Error('Tidak ada mesin aktif untuk dipindahkan.'));
    failoverPromise = serialize(async () => {
      ++generation;
      await stopActive(reason);
      return connectAfterStop(options, failedEngine);
    }).finally(() => { failoverPromise = null; });
    return failoverPromise;
  }

  function failover(reason = 'connection-lost', options = {}) {
    return requestFailover(reason, options);
  }

  async function cancelPendingConnect(reason = 'replaced') {
    const pending = connectRequest;
    if (!pending) return false;
    ++generation;
    const target = active?.adapter || adapters.get(startingEngine || state.activeEngine || 'baileys');
    if (target) {
      try { await target.stop({ reason }); } catch {}
    }
    await pending.catch(() => {});
    if (active?.adapter === target) active = null;
    return true;
  }

  async function disconnect(reason = 'manual') {
    return serialize(async () => {
      ++generation;
      await stopActive(reason);
      publish({ status: 'idle', activeEngine: null, lastError: '' });
      return { ...state, attempts: [...state.attempts] };
    });
  }

  async function clearSession() {
    return serialize(async () => {
      ++generation;
      const previous = active;
      active = null;
      if (previous?.adapter?.clearSession) {
        await previous.adapter.clearSession();
      } else if (previous) {
        try { await previous.adapter.stop({ reason: 'logout' }); } catch {}
      }
      for (const id of ENGINE_ORDER) {
        await removeSession(tenantId, `whatsapp:${id}:auth`);
      }
      publish({ status: 'logged-out', activeEngine: null, lastError: '' });
      return { ...state, attempts: [...state.attempts] };
    });
  }

  async function sendText(chatId, message) {
    if (!active || typeof active.adapter.sendText !== 'function') throw new Error('WhatsApp belum terhubung melalui mesin aktif.');
    return active.adapter.sendText(chatId, message);
  }

  return {
    register, connect, failover, cancelPendingConnect, disconnect, clearSession, sendText,
    getStatus: () => ({ ...state, attempts: [...state.attempts] })
  };
}
export { ENGINE_ORDER };
