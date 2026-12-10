import { handleExternalMessage, handleTikTokEvent, testBotCommand, getCommandStats } from './bot.js';
import { handleGroupMessage } from './group-manager.js';
import { createBotRuntimeContext, runWithBotRuntimeContext } from './bot-runtime-context.js';
import { loadSession } from './store.js';

const tenantLocks = new Map();
function withTenantLock(tenantId, callback) {
  const key = String(tenantId || '');
  const previous = tenantLocks.get(key) || Promise.resolve();
  const current = previous.catch(() => {}).then(callback);
  tenantLocks.set(key, current);
  return current.finally(() => { if (tenantLocks.get(key) === current) tenantLocks.delete(key); });
}

function textOf(message = {}) {
  const value = message.conversation
    || message.extendedTextMessage?.text
    || message.imageMessage?.caption
    || message.videoMessage?.caption
    || message.documentMessage?.caption
    || message.buttonsResponseMessage?.selectedButtonId
    || message.listResponseMessage?.singleSelectReply?.selectedRowId
    || message.templateButtonReplyMessage?.selectedId
    || '';
  return String(value || '').trim();
}
function whatsappSameId(a,b) {
  return String(a || '').split(':')[0].split('@')[0] === String(b || '').split(':')[0].split('@')[0];
}
export async function dispatchBotEvent(record, adapters = {}) {
  const { tenantId, platform, event } = record.payload || {};
  const scopedTenantId = tenantId || record.tenantId;
  return withTenantLock(scopedTenantId, async () => {
    const context = await createBotRuntimeContext(scopedTenantId);
    return runWithBotRuntimeContext(context, async () => {
    if (platform === 'tiktok') {
      return handleTikTokEvent(event || {});
    }
    if (platform === 'whatsapp') {
      let processed = 0;
      for (const item of Array.isArray(event?.messages) ? event.messages : []) {
        const jid = String(item?.key?.remoteJid || '');
        if (!jid || item.key?.fromMe || jid === 'status@broadcast' || jid.endsWith('@broadcast')) continue;
        const messageText = textOf(item.message || {});
        const messageId = 'whatsapp:' + String(item.key?.id || item.messageTimestamp || Date.now());
        if (jid.endsWith('@g.us')) {
          const group = item.workerGroup;
          if (group && Array.isArray(group.participants)) {
            const participant = String(item.key?.participant || '');
            const actor = group.participants.find(member => whatsappSameId(member.id, participant));
            const bot = group.participants.find(member => whatsappSameId(member.id, group.botJid));
            const handled = await handleGroupMessage({
              platform: 'whatsapp', chatId: jid, text: messageText, senderId: participant,
              senderName: actor?.name || participant, isAdmin: Boolean(actor?.admin), isBotAdmin: Boolean(bot?.admin),
              memberCount: group.participants.length, admins: group.participants.filter(member => member.admin).map(member => member.id),
              inviteLink: String(group.inviteLink || ''), replyTo: item.message?.extendedTextMessage?.contextInfo?.participant || '',
              send: (chatId, reply) => adapters.sendWhatsApp(chatId, reply),
              action: (name, data = {}) => adapters.whatsappAction?.(jid, name, data, item) || Promise.resolve('Aksi grup belum tersedia.')
            });
            if (handled) { processed++; continue; }
          }
          if (!messageText.startsWith('.')) continue;
        }
        await handleExternalMessage({
          platform: 'whatsapp', conversationId: jid, senderId: item.key?.participant || jid,
          messageId, text: messageText,
          messageType: item.message?.imageMessage || item.message?.documentMessage || item.message?.videoMessage ? 'media' : 'text'
        }, adapters.sendWhatsApp);
        processed++;
      }
      return { ok: true, processed };
    }
    if (platform === 'telegram') {
      const updates = Array.isArray(event?.updates) ? event.updates : [];
      let processed = 0;
      const saved = await loadSession(context.userId, 'telegram:bot-token', 'telegram').catch(() => null);
      const token = String(saved?.token || '');
      for (const update of updates) {
        const message = update?.message || update?.edited_message;
        if (!message?.chat?.id || !message?.from?.id) continue;
        const chatId = String(message.chat.id);
        const rawText = String(message.text || message.caption || '').trim();
        const sender = message.from;
        const send = async (_chat, reply) => adapters.sendTelegram(token, chatId, reply);
        if (typeof adapters.sendTelegramAudio === 'function') {
          send.sendAudio = (_chat, audio, caption, fileName) => adapters.sendTelegramAudio(token, chatId, audio, caption, fileName);
        }
        if (message.chat.type !== 'private' && rawText.startsWith('.')) {
          let admins = [], botIdentity = null, memberCount = null, inviteLink = '';
          try {
            [admins, botIdentity, memberCount] = await Promise.all([
              adapters.telegramGetChatAdministrators?.(token, chatId).catch(() => []) || [],
              adapters.telegramGetMe?.(token).catch(() => null) || null,
              adapters.telegramGetChatMemberCount?.(token, chatId).catch(() => null) || null
            ]);
            inviteLink = await adapters.telegramGetChat?.(token, chatId).then(chat => chat?.invite_link || '').catch(() => '');
          } catch {}
          const isAdmin = admins.some(item => String(item?.user?.id || '') === String(sender.id));
          const isBotAdmin = Boolean(botIdentity && admins.some(item => String(item?.user?.id || '') === String(botIdentity.id)));
          const handled = await handleGroupMessage({
            platform: 'telegram', chatId, text: rawText, senderId: String(sender.id),
            senderName: [sender.first_name, sender.last_name].filter(Boolean).join(' '),
            isAdmin, isBotAdmin, memberCount, admins: admins.map(item => item?.user?.username || item?.user?.id).filter(Boolean),
            inviteLink, replyTo: String(message.reply_to_message?.from?.id || ''),
            send, action: adapters.telegramAction ? (name,data)=>adapters.telegramAction(token,chatId,name,data,message) : null
          });
          if (handled) { processed++; continue; }
        }
        await handleExternalMessage({
          platform: 'telegram', conversationId: chatId, senderId: String(sender.id),
          messageId: 'telegram:' + String(update.update_id || ''), text: rawText,
          messageType: message.photo || message.document || message.video ? 'media' : 'text'
        }, send);
        processed++;
      }
      return { ok: true, processed };
    }
    throw new Error('Platform bot tidak dikenal.');
    });
  });
}


export async function runBotCommandTest(tenantId, platform, rawText, mode = 'simulation') {
  return withTenantLock(tenantId, async () => {
    const context = await createBotRuntimeContext(tenantId);
    return runWithBotRuntimeContext(context, async () => ({
      result: await testBotCommand(platform, rawText, mode),
      stats: getCommandStats(platform)
    }));
  });
}
