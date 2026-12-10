import { getDb, persist } from './bot-runtime-store.js';

const COMMON_GROUP = [
  ['groupmenu','Daftar perintah grup'],['groupinfo','Info grup'],['admins','Daftar admin'],['members','Jumlah anggota'],
  ['welcome','Aktif/nonaktif pesan anggota masuk'],['setwelcome','Atur pesan sambutan'],['goodbye','Aktif/nonaktif pesan anggota keluar'],['setgoodbye','Atur pesan keluar'],
  ['antilink','Aktif/nonaktif anti-link'],['antispam','Aktif/nonaktif anti-spam'],['antiflood','Aktif/nonaktif anti-flood'],['slowmode','Atur jeda pesan'],
  ['setrules','Atur peraturan grup'],['rules','Lihat peraturan'],['linkgroup','Tautan undangan grup'],['poll','Buat polling'],
  ['close','Batasi kirim pesan'],['open','Buka kirim pesan'],['kick','Keluarkan anggota (reply/ID)'],['promote','Jadikan admin'],['demote','Cabut admin']
];
const WHATSAPP_ONLY = [['tagall','Tandai semua anggota'],['hidetag','Pengumuman dengan mention tersembunyi'],['settitle','Ubah nama grup'],['setdesc','Ubah deskripsi grup']];
const TELEGRAM_ONLY = [['mute','Bisukan anggota'],['unmute','Buka bisu anggota'],['pinmsg','Pin pesan'],['unpin','Lepas pin pesan']];
const toItems = rows => rows.map(([name, description]) => ({ name, command: `.${name}`, description }));
export const WHATSAPP_GROUP_COMMANDS = toItems([...COMMON_GROUP, ...WHATSAPP_ONLY]);
export const TELEGRAM_GROUP_COMMANDS = toItems([...COMMON_GROUP, ...TELEGRAM_ONLY]);
export const GROUP_COMMANDS = WHATSAPP_GROUP_COMMANDS;
export function getGroupCommands(platform) { return platform === 'telegram' ? TELEGRAM_GROUP_COMMANDS : WHATSAPP_GROUP_COMMANDS; }

function stateFor(chatId, dryRun = false) {
  const db = getDb();
  const defaults = {
    welcome: false, goodbye: false, antilink: false, antispam: false, antiflood: false,
    slowmode: 0, welcomeText: 'Selamat datang {user} di {group}!',
    goodbyeText: 'Sampai jumpa {user}!', rules: ''
  };
  if (dryRun) return { ...defaults, ...(db.groupSettings?.[chatId] || {}) };
  db.groupSettings ||= {};
  db.groupSettings[chatId] ||= { ...defaults };
  return db.groupSettings[chatId];
}
const yesNo = value => /^(on|aktif|1|yes|true)$/i.test(value);

export async function handleGroupMessage({ platform, chatId, text, senderId, senderName, isAdmin, isBotAdmin, memberCount, admins = [], inviteLink = '', replyTo = '', send, action, dryRun = false }) {
  if (!chatId || (platform === 'whatsapp' && !String(chatId).endsWith('@g.us'))) return null;
  const raw = String(text || '').trim();
  const match = raw.match(/^\.([a-z0-9-]+)(?:\s+([\s\S]*))?$/i);
  const command = match?.[1]?.toLowerCase();
  const arg = (match?.[2] || '').trim();
  const state = stateFor(String(chatId), dryRun);
  const commands = getGroupCommands(platform);
  const allowed = new Set(commands.map(item => item.name));
  const reply = async value => { await send(String(chatId), value); return { handled: true, command }; };

  if (!allowed.has(command)) {
    if (platform === 'telegram' && ['tagall','hidetag'].includes(command)) return reply('Telegram Bot API tidak menyediakan daftar seluruh anggota grup. Perintah ini tidak ditampilkan di menu Telegram.');
    if (platform === 'whatsapp' && ['mute','unmute'].includes(command)) return reply('WhatsApp tidak menyediakan pembisuan satu anggota melalui konektor ini. Perintah tersebut tidak ditampilkan di menu WhatsApp.');
    if (state.antilink && /(https?:\/\/|chat\.whatsapp\.com\/|t\.me\/)/i.test(raw) && !isAdmin) {
      if (!isBotAdmin) return reply('Anti-link aktif, tetapi bot harus menjadi admin untuk menghapus pesan.');
      await action?.('delete', { senderId });
      return reply('Tautan terdeteksi. Pesan dihapus sesuai aturan grup.');
    }
    if (state.antiflood || state.antispam) {
      const db = getDb(); db.groupRate ||= {};
      const key = `${chatId}:${senderId}`; const now = Date.now();
      const previous = db.groupRate[key] || [];
      const recent = previous.filter(time => now - time < (state.antiflood ? 5000 : 10000));
      recent.push(now); db.groupRate[key] = recent;
      if (recent.length > (state.antiflood ? 5 : 8) && !isAdmin) {
        if (isBotAdmin) await action?.('delete', { senderId });
        return reply('Terlalu banyak pesan. Mohon perlambat.');
      }
    }
    if (state.slowmode > 0 && !isAdmin) {
      const db = getDb(); db.groupSlowmode ||= {};
      const key = `${chatId}:${senderId}`; const now = Date.now();
      const previous = Number(db.groupSlowmode[key] || 0);
      db.groupSlowmode[key] = now;
      if (previous && now - previous < state.slowmode * 1000) {
        if (isBotAdmin) await action?.('delete', { senderId });
        return reply(isBotAdmin ? `Slow mode aktif: jeda ${state.slowmode} detik.` : `Slow mode disetel ${state.slowmode} detik, tetapi bot perlu menjadi admin untuk menghapus pesan yang melanggar.`);
      }
    }
    return null;
  }

  if (command === 'groupmenu') {
    return reply([
      '╔════ DAFZZ GROUP MANAGER ════╗',
      ...commands.map(item => `${item.command}  |  ${item.description}`),
      '╚════════════════════════════╝',
      'Pengaturan moderasi membutuhkan izin admin bot.'
    ].join('\n').slice(0, 3900));
  }
  if (command === 'groupinfo') return reply(`╔════ INFO GRUP ════╗\nPlatform: ${platform}\nID: ${chatId}\nAnggota: ${memberCount ?? 'tidak tersedia'}\nAdmin: ${admins.length}\n╚═══════════════════╝`);
  if (command === 'admins') return reply(admins.length ? `DAFTAR ADMIN\n${admins.map(item => `- ${item}`).join('\n')}` : 'Daftar admin tidak tersedia dari konektor ini.');
  if (command === 'members') return reply(`Jumlah anggota: ${memberCount ?? 'API tidak menyediakan data ini.'}`);
  if (command === 'rules') return reply(state.rules ? `PERATURAN GRUP\n${state.rules}` : 'Peraturan grup belum diatur.');
  if (!isAdmin && !['rules','groupmenu'].includes(command)) return reply('Perintah ini hanya bisa digunakan admin grup.');

  if (['welcome','goodbye','antilink','antispam','antiflood'].includes(command)) {
    if (arg) state[command] = yesNo(arg); else state[command] = !state[command];
    if (!dryRun) await persist(); return reply(`${command}: ${state[command] ? 'AKTIF' : 'NONAKTIF'}`);
  }
  if (command === 'setwelcome' || command === 'setgoodbye') {
    const key = command === 'setwelcome' ? 'welcomeText' : 'goodbyeText';
    if (!arg) return reply(`Contoh: .${command} Selamat datang {user} di {group}`);
    state[key] = arg.slice(0, 500); if (!dryRun) await persist(); return reply('Pesan otomatis berhasil disimpan.');
  }
  if (command === 'slowmode') {
    if (!/^\d+$/.test(arg)) return reply('Contoh: .slowmode 10 (detik), 0 untuk mati.');
    const n = Math.max(0, Math.min(3600, Number(arg)));
    state.slowmode = n; if (!dryRun) await persist(); return reply(`Slow mode disetel ${n} detik.`);
  }
  if (command === 'setrules') { if (!arg) return reply('Contoh: .setrules Saling menghormati sesama anggota.'); state.rules = arg.slice(0, 1500); if (!dryRun) await persist(); return reply('Peraturan grup disimpan.'); }
  if (command === 'linkgroup') return reply(inviteLink || 'Tautan undangan tidak tersedia untuk konektor ini.');
  if (command === 'poll') {
    const [question, ...options] = arg.split('|').map(value => value.trim()).filter(Boolean);
    if (!question || options.length < 2) return reply('Format: .poll Pertanyaan | Opsi 1 | Opsi 2');
    return action ? reply(await action('poll', { question, options: options.slice(0, 10) })) : reply('Polling belum didukung konektor ini.');
  }
  if (['tagall','hidetag','close','open','kick','promote','demote','mute','unmute','pinmsg','unpin','settitle','setdesc'].includes(command)) {
    if (!isBotAdmin) return reply('Bot harus menjadi admin grup untuk menjalankan aksi ini.');
    if (!action) return reply('Aksi belum tersedia pada konektor platform.');
    if (['settitle','setdesc'].includes(command) && !arg) return reply(`Contoh: .${command} ${command === 'settitle' ? 'Nama grup baru' : 'Deskripsi grup baru'}`);
    const result = await action(command, { target: arg || replyTo, text: arg });
    return reply(result || 'Perintah selesai.');
  }
  return null;
}

export async function groupMemberNotice({ chatId, platform, user, group, joined, send }) {
  const state = getDb().groupSettings?.[String(chatId)];
  if (!state || !(joined ? state.welcome : state.goodbye)) return;
  const template = joined ? state.welcomeText : state.goodbyeText;
  const message = template.replaceAll('{user}', String(user || 'anggota')).replaceAll('{group}', String(group || 'grup'));
  await send(String(chatId), message);
}
