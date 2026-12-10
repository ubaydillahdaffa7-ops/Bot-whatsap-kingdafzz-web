import { getDb, persist } from './bot-runtime-store.js';

const COMMON = [
  ['ping', 'Cek respons bot', '.ping'],
  ['runtime', 'Lihat waktu aktif bot dan penggunaan memori', '.runtime'],
  ['id', 'Lihat ID pengirim dan percakapan', '.id'],
  ['calc', 'Hitung operasi matematika dasar', '.calc (12+8)*3'],
  ['echo', 'Kirim kembali teks yang dimasukkan', '.echo Halo'],
  ['upper', 'Ubah teks menjadi huruf kapital', '.upper halo'],
  ['lower', 'Ubah teks menjadi huruf kecil', '.lower HALO'],
  ['alive', 'Periksa bahwa handler bot sedang aktif', '.alive']
];
const EXTENDED = [
  ['setprofile', 'Atur nama, umur, dan bio profil bot', '.setprofile Nama | Umur | Bio'],
  ['profile', 'Lihat profil yang sudah dibuat', '.profile'],
  ['tts', 'Ubah teks menjadi audio dan kirim sebagai suara', '.tts Selamat datang'],
  ['afk', 'Pasang status sedang tidak aktif', '.afk sedang belajar'],
  ['back', 'Hapus status tidak aktif', '.back'],
  ['report', 'Kirim laporan masalah kepada pemilik bot', '.report Perintah gagal saat dipakai']
];

export const EXTRA_COMMANDS = {
  tiktok: COMMON.map(([name, description, usage]) => ({ name, command: `.${name}`, description, usage })),
  whatsapp: [...COMMON, ...EXTENDED].map(([name, description, usage]) => ({ name, command: `.${name}`, description, usage })),
  telegram: [...COMMON, ...EXTENDED].map(([name, description, usage]) => ({ name, command: `.${name}`, description, usage }))
};

const allCommands = new Map();
for (const [platform, entries] of Object.entries(EXTRA_COMMANDS)) {
  for (const entry of entries) {
    if (!allCommands.has(entry.name)) allCommands.set(entry.name, { ...entry, platforms: [] });
    allCommands.get(entry.name).platforms.push(platform);
  }
}
export const ALL_EXTRA_COMMANDS = [...allCommands.values()];
export function getExtraCommand(name) { return allCommands.get(String(name || '').toLowerCase()) || null; }

function parseExpression(source) {
  const input = String(source || '').replace(/\s+/g, '');
  if (!input || input.length > 120 || !/^[0-9.+\-*/()%]+$/.test(input)) throw new Error('Format hitungan tidak valid.');
  let index = 0;
  function expression() {
    let value = term();
    while (input[index] === '+' || input[index] === '-') {
      const op = input[index++]; const right = term(); value = op === '+' ? value + right : value - right;
    }
    return value;
  }
  function term() {
    let value = factor();
    while (input[index] === '*' || input[index] === '/') {
      const op = input[index++]; const right = factor();
      if (op === '/' && right === 0) throw new Error('Tidak bisa membagi dengan nol.');
      value = op === '*' ? value * right : value / right;
    }
    return value;
  }
  function factor() {
    if (input[index] === '+') { index++; return factor(); }
    if (input[index] === '-') { index++; return -factor(); }
    if (input[index] === '(') {
      index++; const value = expression();
      if (input[index++] !== ')') throw new Error('Kurung hitungan belum lengkap.');
      return value;
    }
    const match = input.slice(index).match(/^(?:\d+(?:\.\d*)?|\.\d+)/);
    if (!match) throw new Error('Angka tidak dikenali.');
    index += match[0].length;
    return Number(match[0]);
  }
  const result = expression();
  if (index !== input.length || !Number.isFinite(result)) throw new Error('Hitungan tidak valid atau hasil terlalu besar.');
  return Number(result.toFixed(8));
}

function profileKey(platform, senderId) { return `${platform}:${String(senderId || 'unknown').slice(0, 180)}`; }

async function makeTts(text) {
  const value = String(text || '').trim();
  if (!value) throw new Error('Contoh: .tts Selamat datang di DAFZZ BOT');
  if (value.length > 200) throw new Error('Teks TTS maksimal 200 karakter per pesan.');
  const url = `https://translate.google.com/translate_tts?ie=UTF-8&client=tw-ob&tl=id&q=${encodeURIComponent(value)}`;
  const response = await fetch(url, {
    headers: { 'User-Agent': 'Mozilla/5.0 DAFZZ-Bot/1.0', Accept: 'audio/mpeg,audio/*;q=0.9,*/*;q=0.5' },
    signal: AbortSignal.timeout(15_000)
  });
  if (!response.ok) throw new Error(`Layanan suara gagal merespons (HTTP ${response.status}).`);
  const buffer = Buffer.from(await response.arrayBuffer());
  if (buffer.length < 100 || buffer.length > 5 * 1024 * 1024) throw new Error('Audio tidak berhasil dibuat atau ukurannya tidak valid.');
  return buffer;
}

export async function handleExtraCommand(rawText, context = {}) {
  const match = String(rawText || '').trim().match(/^\.([a-z0-9-]+)(?:\s+([\s\S]*))?$/i);
  if (!match) return null;
  const command = match[1].toLowerCase();
  const definition = getExtraCommand(command);
  if (!definition) return null;
  const platform = String(context.platform || 'tiktok').toLowerCase();
  if (!definition.platforms.includes(platform)) {
    return { command, type: 'unsupported', reply: `Perintah .${command} tidak tersedia untuk TikTok Bridge. Gunakan perintah yang ditampilkan pada menu TikTok.` };
  }
  const arg = String(match[2] || '').trim();
  const reply = value => ({ command, type: 'extra-command', reply: String(value).slice(0, 3900) });
  switch (command) {
    case 'ping': return reply(`DAFZZ BOT\nRespons: OK\nPlatform: ${platform.toUpperCase()}`);
    case 'runtime': {
      const memory = process.memoryUsage();
      return reply(`RUNTIME DAFZZ\nUptime: ${Math.floor(process.uptime() / 60)} menit ${Math.floor(process.uptime() % 60)} detik\nNode.js: ${process.version}\nMemori RSS: ${Math.round(memory.rss / 1024 / 1024)} MB`);
    }
    case 'id': return reply(`PLATFORM: ${platform.toUpperCase()}\nID PENGIRIM: ${context.senderId || 'tidak tersedia'}\nID CHAT: ${context.conversationId || 'tidak tersedia'}`);
    case 'calc': {
      try { return reply(`HASIL: ${parseExpression(arg)}`); }
      catch (error) { return reply(`${error.message}\nContoh: .calc (12+8)*3`); }
    }
    case 'echo': return reply(arg || 'Contoh: .echo Halo');
    case 'upper': return reply(arg ? arg.toLocaleUpperCase('id-ID') : 'Contoh: .upper halo');
    case 'lower': return reply(arg ? arg.toLocaleLowerCase('id-ID') : 'Contoh: .lower HALO');
    case 'alive': return reply(`DAFZZ BOT AKTIF\nPlatform: ${platform.toUpperCase()}\nHandler: SIAP\nWaktu server: ${new Date().toISOString()}`);
    case 'setprofile': {
      if (!arg) return reply([
        '╔══════ SET PROFILE ══════╗',
        'Kirim format berikut:',
        '.setprofile Nama | Umur | Bio',
        'Contoh: .setprofile Dafzz | 14 | Developer Bot',
        '',
        platform === 'whatsapp'
          ? 'Foto profil WhatsApp harus kamu ganti sendiri melalui Pengaturan WhatsApp.'
          : 'Foto profil Telegram harus kamu ganti sendiri melalui pengaturan Telegram.',
        '╚═══════════════════════╝'
      ].join('\n'));
      const parts = arg.split('|').map(item => item.trim());
      if (parts.length < 3 || !parts[0] || !/^\d{1,3}$/.test(parts[1]) || !parts[2]) {
        return reply('Format salah. Gunakan: .setprofile Nama | Umur | Bio');
      }
      const age = Number(parts[1]);
      if (age < 1 || age > 120) return reply('Umur harus berupa angka antara 1 sampai 120.');
      const profile = {
        name: parts[0].slice(0, 60), age, bio: parts.slice(2).join(' | ').slice(0, 300), updatedAt: new Date().toISOString()
      };
      if (!context.dryRun) {
        const db = getDb();
        db.profiles ||= {};
        db.profiles[profileKey(platform, context.senderId)] = profile;
        await persist();
      }
      return reply(`${context.dryRun ? 'SIMULASI: profil akan disimpan' : '╔════ PROFILE DISIMPAN ════╗'}\nNama: ${profile.name}\nUmur: ${age}\nBio: ${profile.bio}\n\nFoto profil tetap diganti manual melalui pengaturan ${platform === 'whatsapp' ? 'WhatsApp' : 'Telegram'}.${context.dryRun ? '' : '\n╚════════════════════════╝'}`);
    }
    case 'profile': {
      const profile = getDb().profiles?.[profileKey(platform, context.senderId)];
      if (!profile) return reply('Profil belum dibuat. Ketik .setprofile untuk melihat format pengaturan.');
      return reply(`╔══════ MY PROFILE ══════╗\nNama: ${profile.name}\nUmur: ${profile.age}\nBio: ${profile.bio}\n╚═══════════════════════╝`);
    }
    case 'tts': {
      if (context.dryRun) return reply(arg ? 'Simulasi TTS: teks diterima. Pengujian audio nyata memerlukan koneksi layanan TTS dan akun platform.' : 'Contoh: .tts Selamat datang di DAFZZ BOT');
      try {
        const audio = await makeTts(arg);
        return { command, type: 'audio', audio, fileName: 'dafzz-tts.mp3', caption: `DAFZZ TTS\n${arg.slice(0, 170)}` };
      } catch (error) { return reply(error.message || 'Audio gagal dibuat.'); }
    }
    case 'afk': {
      const reason = arg.slice(0, 180) || 'Sedang tidak aktif';
      if (!context.dryRun) {
        const db = getDb(); db.afkUsers ||= {};
        db.afkUsers[profileKey(platform, context.senderId)] = { reason, at: Date.now() };
        await persist();
      }
      return reply(`${context.dryRun ? 'SIMULASI: ' : ''}Status AFK ${context.dryRun ? 'akan diaktifkan' : 'diaktifkan'}. Alasan: ${reason}`);
    }
    case 'back': {
      if (!context.dryRun) {
        const db = getDb(); db.afkUsers ||= {};
        delete db.afkUsers[profileKey(platform, context.senderId)];
        await persist();
      }
      return reply(`${context.dryRun ? 'SIMULASI: ' : ''}Status AFK ${context.dryRun ? 'akan dinonaktifkan' : 'dinonaktifkan'}.`);
    }
    case 'report': {
      if (!arg) return reply('Contoh: .report Perintah .tts gagal mengirim audio');
      const db = getDb(); db.reports ||= [];
      if (!context.dryRun) {
        db.reports.unshift({ platform, senderId: String(context.senderId || '').slice(0, 180), message: arg.slice(0, 1000), at: new Date().toISOString() });
        db.reports = db.reports.slice(0, 200);
        await persist();
      }
      return reply(context.dryRun ? 'Simulasi laporan berhasil. Tidak ada laporan yang disimpan.' : 'Laporan berhasil disimpan untuk diperiksa pemilik bot.');
    }
    default: return null;
  }
}
