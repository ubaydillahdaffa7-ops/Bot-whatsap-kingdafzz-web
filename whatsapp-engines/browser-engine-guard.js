import fs from 'node:fs/promises';

// Chromium-backed adapters are too memory-heavy for small worker containers.
// Render Free is 512 MiB; keep these engines disabled there to avoid OOM restarts.
async function readContainerMemoryLimit() {
  for (const file of ['/sys/fs/cgroup/memory.max', '/sys/fs/cgroup/memory/memory.limit_in_bytes']) {
    try {
      const raw = (await fs.readFile(file, 'utf8')).trim();
      if (raw === 'max') return Infinity;
      const value = Number(raw);
      if (Number.isFinite(value) && value > 0 && value < 2 ** 60) return value;
    } catch {}
  }
  return null;
}

export function createBrowserEngineGuard({
  getMemoryLimitBytes = readContainerMemoryLimit,
  minimumMemoryBytes = 768 * 1024 * 1024
} = {}) {
  let active = null;

  function wrap(engine, adapter) {
    const token = Symbol(engine);
    return {
      async start(options) {
        const limit = await getMemoryLimitBytes();
        if (limit !== null && limit < minimumMemoryBytes) {
          throw new Error(`Mesin ${engine} dilewati: batas RAM container ${Math.round(limit / 1048576)} MiB terlalu kecil untuk Chromium; Baileys tetap menjadi mesin utama.`);
        }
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
