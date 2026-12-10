import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { getDb, logActivity, persist, randomToken, pruneExpired } from './bot-runtime-store.js';
import { getBotRuntimeContext as getTenantContext } from './bot-runtime-context.js';
import { askFreeAI, isFallbackAIResponse } from './ai.js';
import { handleBotCommand, BOT_COMMANDS, AI_TOOL_COMMANDS, LOCAL_AI_TOOL_COMMANDS } from './bot-commands.js';
import { EXTRA_COMMANDS, getExtraCommand, handleExtraCommand } from './extra-commands.js';
import { getGroupCommands, handleGroupMessage } from './group-manager.js';

const tools = JSON.parse(await fs.readFile(path.resolve('tools.json'), 'utf8'));
const CATEGORIES = [
  ['ai-bot', 'AI BOT', ['Berisi 50 perintah AI untuk', 'chat, menjawab, dan membuat konten.']],
  ['foto', 'FOTO', ['Berisi perintah pengolahan foto,', 'gambar, dan efek visual.']],
  ['teks', 'TEKS', ['Berisi perintah pengolah teks,', 'generator, dan manipulasi tulisan.']],
  ['file', 'FILE', ['Berisi perintah pengelolaan', 'dan pemrosesan file.']],
  ['konverter', 'KONVERTER', ['Berisi perintah konversi', 'format dan satuan.']],
  ['keamanan', 'KEAMANAN', ['Berisi perintah keamanan,', 'pemeriksaan, dan perlindungan.']],
  ['web', 'WEB', ['Berisi perintah pencarian,', 'informasi, dan layanan web.']],
  ['group', 'GROUP', ['Berisi perintah pengaturan', 'dan pengelolaan grup.']]
];
const CORE_COMMANDS = [
  { name: 'menu', command: '.menu', description: 'Tampilkan dashboard delapan kategori', usage: '.menu' },
  { name: 'help', command: '.help', description: 'Panduan penggunaan bot', usage: '.help' },
  { name: 'info', command: '.info', description: 'Informasi bot dan jumlah perintah', usage: '.info' },
  { name: 'cancel', command: '.cancel', description: 'Batalkan sesi tool', usage: '.cancel' }
];
const PLATFORM_CATEGORY_COMMANDS = {
  // TikTok memerlukan delapan pembuka kategori; kategori GROUP menjelaskan batasan bridge.
  tiktok: CATEGORIES.map(([slug]) => `.menu ${CATEGORIES.findIndex(item => item[0] === slug) + 1}`),
  // Di WhatsApp/Telegram, .menu 8 adalah alias tampilan dari .groupmenu yang sudah terdaftar.
  whatsapp: CATEGORIES.slice(0, 7).map((_, index) => `.menu ${index + 1}`),
  telegram: CATEGORIES.slice(0, 7).map((_, index) => `.menu ${index + 1}`)
};

function commandOfTool(tool) {
  return String(tool.command || `.${tool.slug}`).toLowerCase();
}
function uniqueCatalogTools(category) {
  const seen = new Set();
  return tools.filter(tool => !category || tool.category === category).filter(tool => {
    const command = commandOfTool(tool);
    if (seen.has(command)) return false;
    seen.add(command);
    return true;
  });
}
const UNIQUE_CATALOG_COMMAND_COUNT = uniqueCatalogTools().length;

function totalCommands(platform) {
  const extraCount = EXTRA_COMMANDS[platform]?.length || 0;
  const groupCount = platform === 'whatsapp' || platform === 'telegram' ? getGroupCommands(platform).length : 0;
  return UNIQUE_CATALOG_COMMAND_COUNT + CORE_COMMANDS.length
    + (PLATFORM_CATEGORY_COMMANDS[platform]?.length || 0) + extraCount + groupCount;
}

function menuText(platform = 'tiktok') {
  return [
    '╭───「 ☾ DAFZZ BOT DASHBOARD ☽ 」───╮',
    '│',
    ...CATEGORIES.flatMap(([slug, name, summary], index) => [
      `│  ${String(index + 1).padStart(2, '0')}. ${name}`,
      `│  ├─ ${summary[0]}`,
      `│  │  ${summary[1]}`,
      `│  └─ Cara buka: .menu ${index + 1}`,
      ...(index === CATEGORIES.length - 1 ? [] : ['│'])
    ]),
    '│',
    '╰────「 DAFZZ BOT 」────╯'
  ].join('\n');
}

function menuIndexSlug(index) {
  return CATEGORIES[Number(index) - 1]?.[0] || null;
}

function catalogEntry(tool) {
  const command = commandOfTool(tool);
  const name = String(tool.name || command).replace(/\s+/g, ' ').trim();
  const description = String(tool.description || name).replace(/\s+/g, ' ').trim();
  let usage = String(tool.usage || '').trim();
  if (!usage) {
    if (tool.group === 'featured') usage = `${command} pertanyaan kamu`;
    else if (tool.group === 'ai-local') usage = `${command} teks yang ingin diproses`;
    else if (tool.group === 'bot-command') usage = command;
    else usage = `${command} lalu buka tautan DAFZZ untuk memasukkan teks atau memilih file`;
  }
  return { command, name, description, usage };
}

function extraEntry(item) {
  return {
    command: item.command,
    name: item.name,
    description: item.description,
    usage: item.usage || item.command
  };
}

function groupEntry(item, platform) {
  const examples = {
    groupmenu: '.menu 8 (alias: .groupmenu)',
    groupinfo: '.groupinfo',
    admins: '.admins',
    members: '.members',
    welcome: '.welcome on atau .welcome off',
    setwelcome: '.setwelcome Selamat datang {user} di {group}',
    goodbye: '.goodbye on atau .goodbye off',
    setgoodbye: '.setgoodbye Sampai jumpa {user}',
    antilink: '.antilink on atau .antilink off',
    antispam: '.antispam on atau .antispam off',
    antiflood: '.antiflood on atau .antiflood off',
    slowmode: '.slowmode 10',
    setrules: '.setrules Saling menghormati sesama anggota.',
    rules: '.rules',
    linkgroup: '.linkgroup',
    poll: '.poll Pilih warna | Merah | Biru',
    close: '.close',
    open: '.open',
    kick: '.kick (balas pesan anggota) atau .kick ID',
    promote: '.promote (balas pesan anggota) atau .promote ID',
    demote: '.demote (balas pesan anggota) atau .demote ID',
    tagall: '.tagall',
    hidetag: '.hidetag Pengumuman untuk semua anggota',
    settitle: '.settitle Nama grup baru',
    setdesc: '.setdesc Deskripsi grup baru',
    mute: '.mute (balas pesan anggota) atau .mute ID',
    unmute: '.unmute (balas pesan anggota) atau .unmute ID',
    pinmsg: '.pinmsg (balas pesan yang ingin disematkan)',
    unpin: '.unpin'
  };
  const entry = {
    command: item.name === 'groupmenu' ? '.menu 8 / .groupmenu' : item.command,
    name: item.description,
    description: item.description,
    usage: examples[item.name] || item.command
  };
  if (item.name === 'groupmenu') entry.description = 'Buka daftar seluruh perintah pengelolaan grup.';
  return entry;
}

function categoryEntries(categorySlug, platform) {
  const platformExtras = EXTRA_COMMANDS[platform] || [];
  if (categorySlug === 'group') {
    if (platform === 'tiktok') {
      return [{
        command: '.menu 8',
        name: 'Kategori GROUP tidak tersedia pada TikTok Bridge',
        description: 'Bridge TikTok yang dipakai hanya mendukung DM teks satu lawan satu dan tidak menyediakan API grup.',
        usage: '.menu 8'
      }];
    }
    return getGroupCommands(platform).map(item => groupEntry(item, platform));
  }
  if (categorySlug === 'chat-tools') {
    return platformExtras.map(extraEntry);
  }
  if (categorySlug === 'ai-bot') {
    const entries = [
      ...uniqueCatalogTools('ai-bot').map(catalogEntry),
      ...CORE_COMMANDS.map(item => ({
        command: item.command, name: item.name, description: item.description, usage: item.usage
      })),
      {
        command: '.menu 1',
        name: 'Buka kategori AI BOT',
        description: 'Tampilkan semua perintah AI BOT pada menu ini.',
        usage: '.menu 1'
      },
      ...platformExtras.map(extraEntry)
    ];
    return entries;
  }
  const categoryIndex = CATEGORIES.findIndex(([slug]) => slug === categorySlug);
  const entries = uniqueCatalogTools(categorySlug).map(catalogEntry);
  if (categoryIndex >= 1 && categoryIndex <= 6) {
    entries.push({
      command: `.menu ${categoryIndex + 1}`,
      name: `Buka kategori ${CATEGORIES[categoryIndex][1]}`,
      description: 'Tampilkan semua perintah pada kategori ini.',
      usage: `.menu ${categoryIndex + 1}`
    });
  }
  return entries;
}

function categoryText(categorySlug, platform = 'tiktok') {
  const entries = categoryEntries(categorySlug, platform);
  const category = CATEGORIES.find(([slug]) => slug === categorySlug);
  const name = category?.[1] || (categorySlug === 'chat-tools' ? 'PERINTAH CHAT' : categorySlug.toUpperCase());
  const lines = [
    `╭───「 ${name} / DAFZZ BOT 」───╮`,
    `│ TOTAL: ${entries.length} PERINTAH`,
    '│',
    ...entries.map((item, index) => [
      `│ ${String(index + 1).padStart(3, '0')}. ${item.command} — ${String(item.name || '').replace(/\s+/g, ' ').slice(0, 110)}`,
      `│      Fungsi: ${String(item.description || '').replace(/\s+/g, ' ').slice(0, 190)}`,
      `│      Contoh: ${String(item.usage || item.command).replace(/\s+/g, ' ').slice(0, 190)}`
    ].join('\n')),
    '│',
    '╰────「 DAFZZ BOT 」────╯'
  ];
  return lines.join('\n');
}

function splitMessage(text, maxLength = 3300) {
  const source = String(text || '');
  const lines = source.split('\n');
  const parts = [];
  let current = '';
  for (const line of lines) {
    if (line.length > maxLength) {
      if (current) { parts.push(current); current = ''; }
      for (let offset = 0; offset < line.length; offset += maxLength) {
        parts.push(line.slice(offset, offset + maxLength));
      }
      continue;
    }
    const next = current ? `${current}\n${line}` : line;
    if (next.length > maxLength && current) {
      parts.push(current);
      current = line;
    } else current = next;
  }
  if (current) parts.push(current);
  return parts.length ? parts : [''];
}

async function sendLongText(sendText, chatId, text, baseId) {
  const parts = splitMessage(text);
  for (let index = 0; index < parts.length; index += 1) {
    const prefix = parts.length > 1 ? `BAGIAN ${index + 1}/${parts.length}\n` : '';
    await sendText(chatId, `${prefix}${parts[index]}`, `${baseId}:${index + 1}`);
  }
}

function publicBase() {
  const configured = getDb().settings.publicBaseUrl || process.env.APP_PUBLIC_URL;
  return String(configured || '').replace(/\/$/, '');
}

export function makePublicBase() { return publicBase(); }

let outgoingQueue = Promise.resolve();
let lastOutgoingAt = 0;

export function sendTikTokText(conversationId, text, idempotencyKey) {
  const operation = outgoingQueue.then(async () => {
    const wait = Math.max(0, 3100 - (Date.now() - lastOutgoingAt));
    if (wait) await new Promise(resolve => setTimeout(resolve, wait));
    const settings = getDb().settings;
    if (!settings.bridgeBaseUrl || !settings.bridgeApiToken) throw new Error('Bridge TikTok belum dikonfigurasi di halaman Admin.');
    const base = settings.bridgeBaseUrl.replace(/\/$/, '');
    const response = await fetch(`${base}/v1/messages`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${settings.bridgeApiToken}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': idempotencyKey || crypto.randomUUID()
      },
      body: JSON.stringify({ conversation_id: conversationId, text: String(text).slice(0, 3900) }),
      signal: AbortSignal.timeout(12_000)
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(`Bridge TikTok menolak pesan (${response.status}): ${payload.detail || payload.message || 'permintaan gagal'}`);
    lastOutgoingAt = Date.now();
    return payload;
  });
  outgoingQueue = operation.catch(() => {});
  return operation;
}

function findTool(message) {
  const command = String(message).trim().toLowerCase().split(/\s+/)[0];
  if (!command.startsWith('.')) return null;
  const slug = command.slice(1);
  return tools.find(tool => tool.slug === slug && !['bot-command', 'featured', 'ai-local'].includes(tool.group)) || null;
}

function normalizedMessage(event) {
  const data = event?.data && typeof event.data === 'object' ? event.data : (event?.payload || {});
  const message = data?.message && typeof data.message === 'object'
    ? data.message
    : (event?.message && typeof event.message === 'object' ? event.message : data);
  const conversation = data?.conversation || message?.conversation || {};
  const sender = data?.sender || message?.sender || {};
  const content = message?.content;
  const textValue = message?.text
    ?? message?.body
    ?? (typeof content === 'string' ? content : content?.text ?? content?.body)
    ?? data?.text
    ?? event?.text
    ?? '';
  const conversationId = message?.conversation_id
    ?? message?.conversationId
    ?? message?.conv_id
    ?? data?.conversation_id
    ?? data?.conversationId
    ?? conversation?.id
    ?? '';
  const senderId = message?.sender_id
    ?? message?.senderId
    ?? message?.from_user_id
    ?? data?.sender_id
    ?? data?.senderId
    ?? sender?.id
    ?? '';
  const messageType = message?.message_type
    ?? message?.content_type
    ?? content?.type
    ?? data?.message_type
    ?? '';
  return {
    text: typeof textValue === 'string' ? textValue : '',
    conversationId: String(conversationId),
    senderId: String(senderId),
    messageType: String(messageType),
    eventName: String(event?.type || event?.event || event?.event_type || event?.name || event?.kind || ''),
    eventId: String(event?.id || '')
  };
}

function createRunUrl(token, slug) {
  const base = publicBase();
  if (!base) return '';
  return `${base}/run/${token}?tool=${encodeURIComponent(slug)}`;
}

async function startToolSession(message, tool, eventId, sendText) {
  const db = getDb();
  const tenantId = getTenantContext()?.userId;
  const token = tenantId ? `${tenantId}.${randomToken(24)}` : randomToken(24);
  const runUrl = createRunUrl(token, tool.slug);
  if (!runUrl) {
    await sendText(message.conversationId,
      `Tool ${tool.name} siap digunakan, tetapi alamat website belum diatur. Buka Konfigurasi Bot lalu isi URL publik HTTPS terlebih dahulu.`,
      `${eventId}:missing-url`);
    return;
  }
  db.sessions[token] = {
    token,
    platform: message.platform || 'tiktok',
    senderId: message.senderId,
    conversationId: message.conversationId,
    toolSlug: tool.slug,
    createdAt: Date.now(),
    expiresAt: Date.now() + 24 * 60 * 60 * 1000,
    state: 'waiting-for-browser-result'
  };
  db.stats.toolLinks += 1;
  await persist();
  const reply = [
    `DAFZZ - ${tool.name.toUpperCase()}`,
    tool.description,
    '',
    'Buka halaman tool berikut. Kamu bisa memilih file atau memasukkan teks di halaman tersebut.',
    runUrl,
    '',
    'Setelah proses selesai, hasil akan dikirim kembali ke chat ini.',
    'Tautan sesi berlaku 24 jam.'
  ].join('\n');
  await sendText(message.conversationId, reply, `${eventId}:tool-link`);
}

async function processIncomingMessage(message, sendText) {
  const platform = message.platform || 'tiktok';
  const db = getDb();
  const enabled = platform === 'tiktok'
    ? db.settings.botEnabled !== false
    : db.settings.platforms?.[platform]?.enabled === true;
  if (!enabled) return { ignored: 'bot_disabled' };

  const rawText = String(message.text || '').trim();
  const id = String(message.messageId || crypto.createHash('sha256')
    .update(`${platform}:${message.conversationId}:${message.senderId}:${rawText}:${Date.now()}`)
    .digest('hex'));
  if (!message.conversationId) return { ignored: 'conversation_id_missing' };

  db.stats.received += 1;
  db.stats.byPlatform ||= { tiktok: 0, whatsapp: 0, telegram: 0 };
  db.stats.byPlatform[platform] = (db.stats.byPlatform[platform] || 0) + 1;
  logActivity('message_received', `Pesan masuk melalui ${platform}`);

  if (!rawText) {
    if (message.messageType === '8' || String(message.messageType || '').toLowerCase().includes('media')) {
      await sendText(message.conversationId,
        'Lampiran belum diproses langsung dari chat ini. Pilih perintah tool terlebih dahulu, lalu unggah file melalui halaman DAFZZ yang dikirim bot.',
        `${id}:media-notice`);
      db.stats.replied += 1;
      logActivity('bot_reply', `Pemberitahuan lampiran dikirim melalui ${platform}`);
    }
    await persist();
    return { ignored: 'empty_or_media' };
  }

  let command = rawText.toLowerCase();
  const categoryAliases = { '.media': '.foto', '.internet': '.web', '.grup': '.groupmenu' };
  command = categoryAliases[command] || command;

  const numberedMenu = rawText.match(/^\.menu\s+([1-8])$/i);
  if (numberedMenu) {
    const categorySlug = menuIndexSlug(numberedMenu[1]);
    if (categorySlug === 'group' && platform === 'tiktok') {
      await sendText(message.conversationId,
        '╭───「 GROUP / DAFZZ BOT 」───╮\n│ TikTok Bridge saat ini hanya mendukung DM teks satu lawan satu.\n│ Fitur grup belum tersedia pada konektor ini.\n╰────「 DAFZZ BOT 」────╯',
        `${id}:category:group-unavailable`);
    } else {
      await sendLongText(sendText, message.conversationId, categoryText(categorySlug, platform), `${id}:category:${categorySlug}`);
    }
    db.stats.replied += 1;
    logActivity('bot_reply', `Daftar kategori ${categorySlug} dikirim melalui ${platform}`);
    await persist();
    return { replied: true, type: 'category', category: categorySlug };
  }

  if (command === '.menu' || command === '.start') {
    const caption = menuText(platform);
    try {
      if ((platform === 'whatsapp' || platform === 'telegram') && typeof sendText.sendMenu === 'function') {
        await sendText.sendMenu(message.conversationId, caption, `${id}:menu`);
      } else {
        await sendText(message.conversationId, caption, `${id}:menu`);
      }
    } catch (error) {
      await sendText(message.conversationId, `${caption}\n\nBanner gagal dikirim: ${error.message}`, `${id}:menu-fallback`);
    }
    db.stats.replied += 1;
    logActivity('bot_reply', `Menu utama dikirim melalui ${platform}`);
    await persist();
    return { replied: true, type: 'menu', commandCount: totalCommands(platform) };
  }
  if (command === '.help') {
    const text = [
      '╔════ PANDUAN DAFZZ BOT ════╗',
      `.menu - menu utama (${totalCommands(platform)} perintah / 8 kategori)`,
      '.ai - bertanya langsung kepada AI',
      '.menu 1 sampai .menu 8 - buka daftar lengkap per kategori',
      '.commands - daftar 50 perintah bot utama',
      platform === 'tiktok' ? '.menu 8 - info dukungan GROUP (belum tersedia di TikTok Bridge)' : '.menu 8 / .groupmenu - daftar perintah pengelolaan grup',
      '.cancel - batalkan sesi tool sebelumnya',
      '.info - informasi dan jumlah perintah bot',
      '╚════════════════════════════╝',
      'Contoh penggunaan: .word-to-pdf'
    ].join('\n');
    await sendText(message.conversationId, text, `${id}:help`);
    db.stats.replied += 1;
    logActivity('bot_reply', `Panduan bot dikirim melalui ${platform}`);
    await persist();
    return { replied: true, type: 'help' };
  }
  if (command === '.cancel') {
    for (const [token, session] of Object.entries(db.sessions)) {
      if (session.platform === platform && session.senderId === message.senderId && session.conversationId === message.conversationId) delete db.sessions[token];
    }
    await sendText(message.conversationId, 'Sesi tool sebelumnya dibatalkan. Ketik .menu untuk mulai kembali.', `${id}:cancel`);
    db.stats.replied += 1;
    logActivity('bot_reply', `Sesi tool dibatalkan melalui ${platform}`);
    await persist();
    return { replied: true, type: 'cancel' };
  }
  if (command === '.info') {
    await sendText(message.conversationId, `╔════ INFO DAFZZ BOT ════╗\nPlatform: ${platform.toUpperCase()}\nTotal perintah: ${totalCommands(platform)}\nJumlah menu: 8\nTools utama: 401\nPerintah tambahan: ${CORE_COMMANDS.length + (EXTRA_COMMANDS[platform]?.length || 0)}\nPerintah grup: ${platform === 'tiktok' ? 0 : getGroupCommands(platform).length}\nKetik .menu untuk melihat daftar lengkap.\n╚════════════════════════╝`, `${id}:info`);
    db.stats.replied += 1;
    logActivity('bot_reply', `Informasi bot dikirim melalui ${platform}`);
    await persist();
    return { replied: true, type: 'info' };
  }

  const extraCommand = await handleExtraCommand(rawText, {
    platform, senderId: message.senderId, conversationId: message.conversationId
  });
  if (extraCommand) {
    if (extraCommand.type === 'audio') {
      if (typeof sendText.sendAudio !== 'function') {
        await sendText(message.conversationId, 'Perintah TTS tersedia pada WhatsApp dan Telegram yang sudah mendukung pengiriman audio.', `${id}:tts-unavailable`);
      } else {
        await sendText.sendAudio(message.conversationId, extraCommand.audio, extraCommand.caption, extraCommand.fileName);
      }
    } else {
      await sendText(message.conversationId, extraCommand.reply, `${id}:extra:${extraCommand.command}`);
    }
    db.stats.replied += 1;
    logActivity('bot_reply', `Perintah ${extraCommand.command} diproses melalui ${platform}`);
    await persist();
    return { replied: true, type: extraCommand.type, command: extraCommand.command };
  }

  const customCommand = await handleBotCommand(rawText);
  if (customCommand) {
    await sendText(message.conversationId, customCommand.reply, `${id}:custom:${customCommand.command}`);
    db.stats.replied += 1;
    if (customCommand.type === 'ai' && !isFallbackAIResponse(customCommand.reply)) db.stats.aiReplies = (db.stats.aiReplies || 0) + 1;
    logActivity(customCommand.type === 'ai' ? (isFallbackAIResponse(customCommand.reply) ? 'ai_error' : 'ai_reply') : 'bot_reply', `Perintah ${customCommand.command} diproses melalui ${platform}`);
    await persist();
    return { replied: true, type: 'bot-command', command: customCommand.command };
  }

  if (command === '.groupmenu' && (platform === 'whatsapp' || platform === 'telegram')) {
    await sendLongText(sendText, message.conversationId, categoryText('group', platform), `${id}:category:group`);
    db.stats.replied += 1;
    logActivity('bot_reply', `Daftar kategori grup dikirim melalui ${platform}`);
    await persist();
    return { replied: true, type: 'category', category: 'group' };
  }

  const categoryMatch = rawText.match(/^\.([a-z0-9-]+)(?:\s+(\d+))?$/i);
  const categorySlug = categoryMatch?.[1]?.toLowerCase();
  const category = CATEGORIES.find(([slug]) => slug === categorySlug);
  const isChatTools = platform === 'tiktok' && categorySlug === 'chat-tools';
  const isGroupMenu = (platform === 'whatsapp' || platform === 'telegram') && categorySlug === 'group';
  if (category || isChatTools || isGroupMenu) {
    const slug = isGroupMenu ? 'group' : isChatTools ? 'chat-tools' : category[0];
    await sendLongText(sendText, message.conversationId, categoryText(slug, platform), `${id}:category:${slug}`);
    db.stats.replied += 1;
    logActivity('bot_reply', `Daftar kategori ${slug} dikirim melalui ${platform}`);
    await persist();
    return { replied: true, type: 'category', category: slug };
  }

  const tool = findTool(rawText);
  if (tool) {
    await startToolSession({ ...message, platform }, tool, id, sendText);
    db.stats.replied += 1;
    logActivity('tool_link', `Tautan sesi tool ${tool.slug} dibuat melalui ${platform}`);
    await persist();
    return { replied: true, type: 'tool', slug: tool.slug };
  }

  const answer = await askFreeAI(rawText, { requesterIp: platform });
  await sendText(message.conversationId, answer, `${id}:ai-fallback`);
  db.stats.replied += 1;
  if (isFallbackAIResponse(answer)) {
    logActivity('ai_error', `Pesan fallback dikirim karena AI tidak tersedia melalui ${platform}`);
  } else {
    db.stats.aiReplies = (db.stats.aiReplies || 0) + 1;
    logActivity('ai_reply', `AI fallback memberikan balasan melalui ${platform}`);
  }
  await persist();
  return { replied: true, type: 'ai-fallback' };
}

export async function handleExternalMessage(message, sendText) {
  if (!message || typeof sendText !== 'function') throw new TypeError('Pesan dan fungsi pengiriman wajib tersedia.');
  const normalized = {
    platform: message.platform,
    conversationId: String(message.conversationId || ''),
    senderId: String(message.senderId || ''),
    messageId: String(message.messageId || ''),
    messageType: String(message.messageType || ''),
    text: String(message.text || '')
  };
  const db = getDb();
  const messageId = normalized.messageId;
  if (messageId && db.processedEvents[messageId]?.status === 'done') return { ignored: 'duplicate_message' };
  try {
    const result = await processIncomingMessage(normalized, sendText);
    if (messageId) {
      db.processedEvents[messageId] = { status: 'done', createdAt: Date.now(), platform: normalized.platform };
      const entries = Object.entries(db.processedEvents);
      if (entries.length > 4000) {
        entries.sort((a, b) => (a[1]?.createdAt || 0) - (b[1]?.createdAt || 0));
        for (const [key] of entries.slice(0, entries.length - 3500)) delete db.processedEvents[key];
      }
      await persist();
    }
    return result;
  } catch (error) {
    if (messageId) delete db.processedEvents[messageId];
    throw error;
  }
}

export async function handleTikTokEvent(event, requestOrigin = '') {
  const msg = normalizedMessage(event);
  if (!msg.conversationId) return { ignored: 'conversation_id_missing' };
  if (msg.eventName && !msg.eventName.includes('message.received')) return { ignored: 'not_incoming_message' };
  const id = msg.eventId || crypto.createHash('sha256').update(JSON.stringify(event)).digest('hex');
  const result = await processIncomingMessage({
    platform: 'tiktok',
    conversationId: msg.conversationId,
    senderId: msg.senderId,
    messageId: id,
    messageType: msg.messageType,
    text: msg.text
  }, sendTikTokText);
  return result;
}

export function getCatalogStats() {
  return { total: tools.length, categories: CATEGORIES.filter(([slug]) => slug !== 'group').map(([slug, name]) => ({ slug, name, count: tools.filter(tool => tool.category === slug).length })) };
}

export function getCommandStats(platform = 'tiktok') {
  return {
    platform,
    total: totalCommands(platform),
    catalogTools: tools.length,
    uniqueCatalogCommands: UNIQUE_CATALOG_COMMAND_COUNT,
    coreCommands: CORE_COMMANDS.length,
    categoryCommands: PLATFORM_CATEGORY_COMMANDS[platform]?.length || 0,
    extraCommands: EXTRA_COMMANDS[platform]?.length || 0,
    groupCommands: platform === 'whatsapp' || platform === 'telegram' ? getGroupCommands(platform).length : 0,
    menuCategories: 8
  };
}

export function getPlatformMenu(platform = 'tiktok') { return menuText(platform); }

export function findCatalogTool(slug) { return tools.find(tool => tool.slug === slug) || null; }

export async function testBotCommand(platform, rawText, requestedMode = 'simulation') {
  const selectedMode = requestedMode === 'live' ? 'live' : 'simulation';
  const match = String(rawText || '').trim().match(/^\.([a-z0-9-]+)(?:\s+([\s\S]*))?$/i);
  if (!match) return { ok: false, mode: 'invalid', output: 'Masukkan perintah dengan awalan titik. Contoh: .menu 1 atau .ping' };
  if (!['tiktok', 'whatsapp', 'telegram'].includes(platform)) return { ok: false, mode: 'invalid', output: 'Platform tidak dikenal.' };

  const name = match[1].toLowerCase();
  const argument = String(match[2] || '').trim();

  if (name === 'menu') {
    if (!argument) return { ok: true, mode: 'handler', output: menuText(platform) };
    if (!/^[1-8]$/.test(argument)) return { ok: false, mode: 'invalid', output: 'Gunakan .menu 1 sampai .menu 8.' };
    const slug = menuIndexSlug(argument);
    if (slug === 'group' && platform === 'tiktok') {
      return { ok: false, mode: 'unsupported', output: 'TikTok Bridge hanya mendukung DM teks satu lawan satu. Fitur GROUP belum tersedia.' };
    }
    return { ok: true, mode: 'handler', output: categoryText(slug, platform) };
  }

  if (['help', 'info', 'cancel'].includes(name)) {
    return { ok: true, mode: 'handler', output: `Handler .${name} terdaftar untuk ${platform}.` };
  }

  if (['ai-bot', 'foto', 'teks', 'file', 'konverter', 'keamanan', 'web'].includes(name)) {
    return { ok: true, mode: 'handler', output: categoryText(name, platform) };
  }
  if (name === 'groupmenu' || name === 'group') {
    if (platform === 'tiktok') return { ok: false, mode: 'unsupported', output: 'TikTok Bridge tidak menyediakan fitur grup.' };
    return { ok: true, mode: 'group-simulation', output: categoryText('group', platform) };
  }
  if (name === 'chat-tools' && platform === 'tiktok') {
    return { ok: true, mode: 'handler', output: categoryText('chat-tools', platform) };
  }

  if (platform !== 'tiktok' && getGroupCommands(platform).some(item => item.name === name)) {
    const output = [];
    const targetChat = platform === 'whatsapp' ? 'tester@g.us' : 'tester-group';
    const handled = await handleGroupMessage({
      platform, chatId: targetChat, text: rawText, senderId: 'tester-admin', senderName: 'Command Tester',
      isAdmin: true, isBotAdmin: true, memberCount: 5, admins: ['tester-admin'], inviteLink: 'https://example.test/invite',
      replyTo: '123456789', dryRun: true, send: async (_chat, text) => output.push(String(text)),
      action: async (kind, data = {}) => `SIMULASI AKSI ${kind.toUpperCase()} BERHASIL${data.target ? ` UNTUK ${data.target}` : ''}.`
    });
    const safetyNote = selectedMode === 'live'
      ? '\nLIVE MODE: aksi grup tetap disimulasikan agar tester tidak mengubah grup sungguhan.'
      : '';
    return {
      ok: Boolean(handled),
      mode: 'group-simulation',
      output: `${output.join('\n') || 'Handler grup dipanggil tanpa mengirim aksi ke grup asli.'}${safetyNote}`
    };
  }

  if (AI_TOOL_COMMANDS.includes(name)) {
    if (selectedMode === 'simulation') {
      return {
        ok: true, mode: 'integration-required',
        output: `Handler AI .${name} terdaftar. Mode simulasi tidak memanggil provider AI. Contoh: .${name} tulis bahan atau topik.`
      };
    }
    const result = await handleBotCommand(rawText);
    return { ok: Boolean(result), mode: 'live-ai-handler', output: result?.reply || `Provider AI belum memberi hasil untuk .${name}.` };
  }

  if (LOCAL_AI_TOOL_COMMANDS.includes(name)) {
    const result = await handleBotCommand(rawText);
    return { ok: Boolean(result), mode: 'handler', output: result?.reply || `Handler lokal .${name} tidak memberi hasil.` };
  }

  const extraDefinition = getExtraCommand(name);
  if (extraDefinition) {
    if (!extraDefinition.platforms.includes(platform)) {
      return { ok: false, mode: 'unsupported', output: `.${name} tidak didukung pada ${platform}.` };
    }
    const changesState = ['setprofile', 'afk', 'back', 'report'].includes(name);
    const useDryRun = selectedMode === 'simulation' || changesState || name === 'tts';
    const result = await handleExtraCommand(rawText, {
      platform, senderId: 'command-tester', conversationId: 'command-tester', dryRun: useDryRun
    });
    if (name === 'tts') {
      return {
        ok: Boolean(result), mode: 'integration-required',
        output: `${result?.reply || 'Handler TTS tersedia.'}\nPengujian pengiriman suara langsung memerlukan koneksi platform dan layanan TTS.`
      };
    }
    if (changesState && selectedMode === 'live') {
      return {
        ok: Boolean(result), mode: 'safe-simulation',
        output: `${result?.reply || `Handler .${name} tersedia.`}\nTester tidak menyimpan profil, status AFK, atau laporan ke data akun.`
      };
    }
    return {
      ok: Boolean(result), mode: selectedMode === 'live' ? 'live-handler' : 'handler',
      output: result?.reply || `Handler .${name} terdaftar.`
    };
  }

  const tool = findTool(rawText);
  if (tool) {
    if (selectedMode === 'live') {
      const captured = [];
      await startToolSession({
        platform,
        conversationId: `command-tester:${platform}`,
        senderId: 'command-tester'
      }, tool, `command-tester:${Date.now()}`, async (_chatId, text) => captured.push(String(text)));
      const output = captured.join('\n') || `Sesi website .${tool.slug} tidak menghasilkan keluaran.`;
      const ready = /https?:\/\//i.test(output);
      return {
        ok: ready,
        mode: ready ? 'live-website-session' : 'configuration-required',
        output
      };
    }
    return {
      ok: true, mode: 'website-session',
      output: `Handler sesi website .${tool.slug} ditemukan. Mode simulasi tidak membuat sesi unduhan sungguhan. Fungsi ${tool.name} dijalankan melalui tautan /run yang dikirim bot.`
    };
  }

  if (BOT_COMMANDS.some(item => item.name === name)) {
    if (selectedMode === 'simulation' && [
      'ai', 'shortlink', 'anime', 'manga', 'randomanime', 'randommanga', 'topanime', 'character',
      'pokemon', 'randompokemon', 'pokemonmove', 'github', 'repo', 'npm', 'book', 'author',
      'country', 'university', 'weather', 'earthquake', 'iss', 'wiki', 'joke', 'dadjoke',
      'fact', 'trivia', 'dog', 'cat', 'define', 'news', 'search', 'yt', 'reddit', 'stack', 'docs'
    ].includes(name)) {
      return {
        ok: true, mode: 'live-api-required',
        output: `Handler .${name} terdaftar. Mode simulasi memeriksa dispatcher tanpa meminta data layanan luar. Pilih LIVE untuk menjalankan handler/provider sebenarnya.`
      };
    }
    const result = await handleBotCommand(rawText);
    return {
      ok: Boolean(result),
      mode: selectedMode === 'live' ? 'live-handler' : 'handler',
      output: result?.reply || `Handler .${name} tidak memberi hasil.`
    };
  }

  return { ok: false, mode: 'missing', output: `Perintah .${name} tidak ditemukan pada handler ${platform}.` };
}
