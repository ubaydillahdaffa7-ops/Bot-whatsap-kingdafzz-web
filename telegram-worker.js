import crypto from 'node:crypto';
import { loadSession, saveSession, listSessions } from './store.js';
import { createInboundQueue } from './inbound-queue.js';
import { dispatchBotEvent } from './bot-engine.js';

const runtimes = new Map();
const starts = new Map();

async function telegramCall(token, method, body = {}, timeout = 30000) {
  const response = await fetch('https://api.telegram.org/bot' + token + '/' + method, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeout)
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || payload.ok !== true) throw new Error(String(payload.description || 'Telegram API HTTP ' + response.status).slice(0, 240));
  return payload.result;
}
const inboundQueue = createInboundQueue({
  listPending: (tenantId, prefix, platform) => listSessions(tenantId, prefix, platform),
  savePending: (tenantId, key, payload, platform) => saveSession(tenantId, key, payload, platform),
  deletePending: (tenantId, key, platform) => saveSession(tenantId, key, null, platform),
  deliver: async record => {
    if (process.env.BOT_ENGINE_LOCAL_ENABLED === 'true') {
      return dispatchBotEvent(record, {
        sendTelegram: (token, chatId, text) => telegramCall(token, 'sendMessage', { chat_id: chatId, text }, 12000),
        sendTelegramAudio: async (token, chatId, audio, caption, fileName) => {
          const form = new FormData();
          form.append('chat_id', String(chatId));
          form.append('caption', String(caption || '').slice(0, 900));
          form.append('audio', new Blob([audio], { type: 'audio/mpeg' }), String(fileName || 'dafzz-tts.mp3'));
          const response = await fetch('https://api.telegram.org/bot' + token + '/sendAudio', { method: 'POST', body: form, signal: AbortSignal.timeout(20000) });
          const payload = await response.json().catch(() => ({}));
          if (!response.ok || payload.ok !== true) throw new Error(String(payload.description || 'Telegram gagal mengirim audio.'));
          return payload.result;
        },
        telegramGetMe: (token) => telegramCall(token, 'getMe', {}, 10000),
        telegramGetChatAdministrators: (token, chatId) => telegramCall(token, 'getChatAdministrators', { chat_id: chatId }, 10000),
        telegramGetChatMemberCount: (token, chatId) => telegramCall(token, 'getChatMemberCount', { chat_id: chatId }, 10000),
        telegramGetChat: (token, chatId) => telegramCall(token, 'getChat', { chat_id: chatId }, 10000),
        telegramAction: async (token, chatId, action, data = {}, message = {}) => {
          const target = Number(data.target || 0);
          const replyMessageId = Number(message.reply_to_message?.message_id || 0);
          const permissions = allow => ({
            can_send_messages: allow, can_send_audios: allow, can_send_documents: allow,
            can_send_photos: allow, can_send_videos: allow, can_send_video_notes: allow,
            can_send_voice_notes: allow, can_send_polls: allow, can_send_other_messages: allow,
            can_add_web_page_previews: allow
          });
          if (action === 'close' || action === 'open') {
            await telegramCall(token, 'setChatPermissions', { chat_id: chatId, permissions: permissions(action === 'open'), use_independent_chat_permissions: true });
            return action === 'close' ? 'Grup dibatasi untuk anggota.' : 'Izin kirim pesan grup dibuka.';
          }
          if (action === 'kick' && target) {
            await telegramCall(token, 'banChatMember', { chat_id: chatId, user_id: target });
            return 'Anggota dikeluarkan dari grup.';
          }
          if (action === 'mute' && target) {
            await telegramCall(token, 'restrictChatMember', { chat_id: chatId, user_id: target, permissions: permissions(false), use_independent_chat_permissions: true });
            return 'Anggota dibisukan.';
          }
          if (action === 'unmute' && target) {
            await telegramCall(token, 'restrictChatMember', { chat_id: chatId, user_id: target, permissions: permissions(true), use_independent_chat_permissions: true });
            return 'Pembatasan anggota dibuka.';
          }
          if (action === 'promote' && target) {
            await telegramCall(token, 'promoteChatMember', { chat_id: chatId, user_id: target, can_delete_messages: true, can_restrict_members: true, can_invite_users: true, can_pin_messages: true });
            return 'Anggota dipromosikan menjadi admin.';
          }
          if (action === 'demote' && target) {
            await telegramCall(token, 'promoteChatMember', { chat_id: chatId, user_id: target, can_change_info: false, can_post_messages: false, can_edit_messages: false, can_delete_messages: false, can_invite_users: false, can_restrict_members: false, can_pin_messages: false, can_promote_members: false, can_manage_video_chats: false, can_manage_topics: false });
            return 'Hak admin anggota dicabut.';
          }
          if (action === 'pinmsg' && replyMessageId) {
            await telegramCall(token, 'pinChatMessage', { chat_id: chatId, message_id: replyMessageId });
            return 'Pesan berhasil dipin.';
          }
          if (action === 'unpin') {
            await telegramCall(token, 'unpinChatMessage', { chat_id: chatId, ...(replyMessageId ? { message_id: replyMessageId } : {}) });
            return 'Permintaan unpin berhasil.';
          }
          if (action === 'poll') {
            await telegramCall(token, 'sendPoll', { chat_id: chatId, question: data.question, options: data.options });
            return 'Polling berhasil dikirim.';
          }
          throw new Error('Aksi grup Telegram tidak didukung.');
        }
      });
    }
    const target = String(process.env.WHATSAPP_MAIN_WEBHOOK_URL || '');
    const secret = String(process.env.WHATSAPP_MAIN_WEBHOOK_SECRET || '');
    if (!target || !secret) throw new Error('Webhook utama belum dikonfigurasi.');
    const { platform, engine, event, receivedAt } = record.payload;
    const body = JSON.stringify({ platform, tenantId: record.tenantId, engine, event, receivedAt });
    if (Buffer.byteLength(body) > 500000) throw new Error('Update Telegram terlalu besar.');
    const signature = crypto.createHmac('sha256', secret).update(body).digest('hex');
    const response = await fetch(target, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-DAFZZ-Signature': signature }, body, signal: AbortSignal.timeout(12000) });
    if (!response.ok) throw new Error('Server utama menolak update Telegram (HTTP ' + response.status + ').');
  }
});
async function relay(tenantId, update) {
  return inboundQueue({ tenantId, platform: 'telegram', engine: 'telegram-bot-api', event: { updates: [update] } });
}
function publicStatus(runtime) {
  return { running: Boolean(runtime?.running), connected: Boolean(runtime?.connected), username: runtime?.username || '', displayName: runtime?.displayName || '', lastError: runtime?.lastError || '', lastUpdateAt: runtime?.lastUpdateAt || null };
}
export async function startTelegramWorker(tenantId, token) {
  if (starts.has(tenantId)) return starts.get(tenantId);
  const pending = (async () => {
    const identity = await telegramCall(token, 'getMe', {}, 10000);
    const webhook = await telegramCall(token, 'getWebhookInfo', {}, 10000);
    if (webhook?.url) await telegramCall(token, 'deleteWebhook', { drop_pending_updates: false }, 10000);
    const previous = runtimes.get(tenantId);
    if (previous?.running && previous.token === token) return publicStatus(previous);
    if (previous) await stopTelegramWorker(tenantId);
    await saveSession(tenantId, 'telegram:bot-token', { token }, 'telegram');
    const offsetRecord = await loadSession(tenantId, 'telegram:update-offset', 'telegram').catch(() => null);
    const runtime = {
      token, username: String(identity.username || ''), displayName: [identity.first_name, identity.last_name].filter(Boolean).join(' '),
      offset: Math.max(0, Number(offsetRecord?.offset || 0)), running: true, connected: false, lastError: '', lastUpdateAt: null, abort: null, loop: null
    };
    runtimes.set(tenantId, runtime);
    inboundQueue.drain(tenantId, 'telegram').catch(error => console.warn('[telegram-inbound-recovery]', String(error?.message || error).slice(0, 180)));
    runtime.loop = (async () => {
      while (runtime.running) {
        try {
          runtime.abort = new AbortController();
          const response = await fetch('https://api.telegram.org/bot' + token + '/getUpdates?' + new URLSearchParams({
            offset: String(runtime.offset), timeout: '20', allowed_updates: JSON.stringify(['message', 'edited_message'])
          }), { signal: runtime.abort.signal });
          const payload = await response.json().catch(() => ({}));
          if (!response.ok || payload.ok !== true) throw new Error(String(payload.description || 'Telegram polling HTTP ' + response.status).slice(0, 240));
          runtime.connected = true; runtime.lastError = '';
          for (const update of Array.isArray(payload.result) ? payload.result : []) {
            if (!runtime.running) break;
            await relay(tenantId, update);
            runtime.offset = Number(update.update_id) + 1;
            await saveSession(tenantId, 'telegram:update-offset', { offset: runtime.offset }, 'telegram');
            runtime.lastUpdateAt = new Date().toISOString();
          }
        } catch (error) {
          if (!runtime.running && error?.name === 'AbortError') break;
          runtime.connected = false; runtime.lastError = String(error?.message || 'Telegram polling gagal.').slice(0, 240);
          console.warn('[telegram-worker]', runtime.lastError);
          await new Promise(resolve => setTimeout(resolve, 3500));
        } finally { runtime.abort = null; }
      }
      runtime.running = false; runtime.connected = false;
    })().finally(() => { if (runtimes.get(tenantId) === runtime) runtime.running = false; });
    return publicStatus(runtime);
  })().finally(() => starts.delete(tenantId));
  starts.set(tenantId, pending);
  return pending;
}
export async function stopTelegramWorker(tenantId) {
  const runtime = runtimes.get(tenantId);
  if (!runtime) return;
  runtime.running = false; runtime.abort?.abort();
  if (runtime.loop) await Promise.race([runtime.loop.catch(() => {}), new Promise(resolve => setTimeout(resolve, 1500))]);
  runtimes.delete(tenantId);
}
export async function getTelegramWorkerStatus(tenantId) {
  const runtime = runtimes.get(tenantId);
  if (runtime) return publicStatus(runtime);
  const saved = await loadSession(tenantId, 'telegram:bot-token', 'telegram');
  if (saved?.token) return startTelegramWorker(tenantId, saved.token);
  return publicStatus(null);
}
