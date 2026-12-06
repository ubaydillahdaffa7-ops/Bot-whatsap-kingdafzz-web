// Keep Chromium-backed WhatsApp engines mutually exclusive on small Render instances.
export function createBrowserEngineGuard() {
  let active = null;

  function wrap(engine, adapter) {
    const token = Symbol(engine);
    return {
      async start(options) {
        if (active && active.token !== token) {
          throw new Error(`Mesin browser ${active.engine} masih aktif; ${engine} dilewati untuk mencegah RAM penuh.`);
        }
        active = { token, engine };
        try {
          return await adapter.start(options);
        } catch (error) {
          if (active?.token === token) active = null;
          throw error;
        }
      },
      async stop(options) {
        try {
          return await adapter.stop(options);
        } finally {
          if (active?.token === token) active = null;
        }
      },
      async clearSession(...args) {
        try {
          if (typeof adapter.clearSession === 'function') return await adapter.clearSession(...args);
          return await adapter.stop({ reason: 'logout' });
        } finally {
          if (active?.token === token) active = null;
        }
      },
      sendText(...args) {
        if (typeof adapter.sendText !== 'function') throw new Error(`Mesin ${engine} tidak mendukung pengiriman pesan.`);
        return adapter.sendText(...args);
      },
      getStatus() {
        return {
          ...(adapter.getStatus?.() || {}),
          browserSlot: active?.token === token ? 'held' : (active ? 'occupied' : 'free')
        };
      }
    };
  }

  return {
    wrap,
    getStatus: () => ({ activeEngine: active?.engine || null, occupied: Boolean(active) })
  };
}
