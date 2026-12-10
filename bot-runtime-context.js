import { AsyncLocalStorage } from 'node:async_hooks';
import { loadUserConfig, loadSession } from './store.js';

const storage = new AsyncLocalStorage();
const DEFAULT_RUNTIME = {
  sessions: {}, processedEvents: {}, downloads: {},
  stats: { received: 0, replied: 0, aiReplies: 0, toolLinks: 0, outputs: 0, byPlatform: { tiktok: 0, whatsapp: 0, telegram: 0 } },
  logs: [], profiles: {}, afkUsers: {}, reports: [],
  groupSettings: {}, groupRate: {}, groupSlowmode: {}
};

export function getBotRuntimeContext() { return storage.getStore() || null; }
export function runWithBotRuntimeContext(context, callback) { return storage.run(context, callback); }

export async function createBotRuntimeContext(tenantId) {
  const id = String(tenantId || '');
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) {
    throw new Error('Tenant bot tidak valid.');
  }
  const [config, saved] = await Promise.all([
    loadUserConfig(id),
    loadSession(id, 'bot:runtime-state', 'whatsapp').catch(() => null)
  ]);
  const runtime = { ...structuredClone(DEFAULT_RUNTIME), ...(saved || {}) };
  runtime.stats = { ...DEFAULT_RUNTIME.stats, ...(saved?.stats || {}), byPlatform: { ...DEFAULT_RUNTIME.stats.byPlatform, ...(saved?.stats?.byPlatform || {}) } };
  runtime.settings = config && typeof config === 'object' ? (config.settings || {}) : {};
  runtime.sessions ||= {};
  runtime.processedEvents ||= {};
  runtime.logs = Array.isArray(runtime.logs) ? runtime.logs.slice(0, 120) : [];
  return { userId: id, db: runtime, persistQueue: Promise.resolve() };
}
