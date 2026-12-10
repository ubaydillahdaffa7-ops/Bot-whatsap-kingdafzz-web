import crypto from 'node:crypto';
import { getBotRuntimeContext } from './bot-runtime-context.js';
import { saveSession } from './store.js';

export function getDb() {
  const context = getBotRuntimeContext();
  if (!context?.db) throw new Error('Konteks tenant bot belum dimuat.');
  return context.db;
}
export function logActivity(type, message) {
  const db = getDb();
  db.logs ||= [];
  db.logs.unshift({ id: crypto.randomUUID(), type: String(type || 'event'), message: String(message || '').slice(0, 240), at: new Date().toISOString() });
  db.logs = db.logs.slice(0, 120);
}
export function persist() {
  const context = getBotRuntimeContext();
  if (!context?.db || !context.userId) return Promise.reject(new Error('Konteks tenant bot tidak valid.'));
  const snapshot = { ...context.db };
  delete snapshot.settings;
  const previous = context.persistQueue || Promise.resolve();
  const next = previous.catch(() => {}).then(() => saveSession(context.userId, 'bot:runtime-state', snapshot, 'whatsapp'));
  context.persistQueue = next;
  return next;
}
export function randomToken(bytes = 24) { return crypto.randomBytes(bytes).toString('base64url'); }
export function pruneExpired(now = Date.now()) {
  const db = getDb();
  let removed = 0;
  for (const [key, value] of Object.entries(db.sessions || {})) {
    if (Number(value?.expiresAt || 0) <= now) { delete db.sessions[key]; removed++; }
  }
  for (const [key, value] of Object.entries(db.processedEvents || {})) {
    if (now - Number(value?.createdAt || 0) > 7 * 24 * 60 * 60 * 1000) { delete db.processedEvents[key]; removed++; }
  }
  return removed;
}
