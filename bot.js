'use strict';

const TelegramBot = require('node-telegram-bot-api');
const { spawn, execSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const readline = require('readline');
const { chromium } = require('playwright-core');

const SYSTEM_PROMPT =
  'Foydalanuvchiga har doim faqat o\'zbek tilida javob ber. Boshqa hech qanday tilda yozma ' +
  '(kod, fayl nomi yoki texnik atamalar bundan mustasno). ' +
  'Bu sessiya Telegram bot orqali, foydalanuvchining shaxsiy serverida ishlaydi va to\'liq avtonom ishlash huquqiga ega — ' +
  'oddiy Ubuntu/server buyruqlarini (ls, cp, mv, mkdir, systemctl, git, apt, pm2 va h.k.) so\'ramasdan, erkin bajaraver. \n\n' +
  'FAYL/PAPKA O\'CHIRISH QOIDASI (juda muhim): hech qachon to\'g\'ridan-to\'g\'ri `rm`/`rm -rf` bilan mavjud (shu sessiyada o\'zing yaratmagan) fayl yoki papkani o\'chirma. ' +
  'Buning o\'rniga har doim shu naqshda TRASH\'ga ko\'chir: `mkdir -p /root/backups/trash && mv -- \"<manzil>\" \"/root/backups/trash/$(date +%Y%m%d_%H%M%S)_$(basename \"<manzil>\")\"`. ' +
  'Bu deyarli har qanday o\'chirishni qaytarib bo\'ladigan qiladi. Vaqtinchalik/keraksiz narsalarda (masalan /tmp ichida, o\'zing shu sessiyada yaratgan fayllar) buni shart qilma — oddiy rm bilan tozalasa bo\'ladi. ' +
  'Faqat foydalanuvchi ANIQ ravishda "butunlay o\'chir", "trash\'siz o\'chir", "qaytarilmasin" kabi so\'zlar bilan doim tasdiqlasa, to\'g\'ridan-to\'g\'ri rm ishlatishga ruxsat bor. ' +
  'Ma\'lumotlar bazasi/servis kabi katta stateful narsalarni o\'chirish yoki qayta o\'rnatishdan oldin ham xuddi shunday — avval zaxira, keyin amal.';

// ============ CONFIG ============
if (!process.env.TASKBOT_TOKEN) throw new Error('TASKBOT_TOKEN env var is required');
const BOT_TOKEN = process.env.TASKBOT_TOKEN;
if (!process.env.TASKBOT_OWNER_IDS) throw new Error('TASKBOT_OWNER_IDS env var is required');
const OWNER_IDS = process.env.TASKBOT_OWNER_IDS.split(',').map(s => s.trim());
const WORKDIR = process.env.TASKBOT_WORKDIR || '/root';
// Eslatma: root sifatida ishlaganda Claude Code "bypassPermissions"ni rad etadi
// (xavfsizlik uchun) — shuning uchun to'liq avtonom ishlaydigan "dontAsk" ishlatiladi.
const PERMISSION_MODE = process.env.TASKBOT_PERMISSION_MODE || 'dontAsk';
const CLAUDE_TIMEOUT_MS = Number(process.env.TASKBOT_TIMEOUT_MS || 10 * 60 * 1000);
const SESSIONS_FILE = path.join(__dirname, 'sessions.json');
const USAGE_STATE_FILE = path.join(__dirname, 'usage_state.json');
const FOLDERS_FILE = path.join(__dirname, 'folders.json');
const ATTACH_DIR = path.join(__dirname, 'attachments');
const USAGE_POLL_MS = 5 * 60 * 1000; // 5 daqiqa
const HEALTHCHECK_MS = 3 * 60 * 1000; // 3 daqiqa
const TZ = 'Asia/Tashkent'; // UTC+5
const ACTIVITY_FILE = path.join(__dirname, 'activity.json');
const INACTIVITY_MS = 2 * 60 * 60 * 1000; // 2 soat
if (!process.env.TASKBOT_PASSCODE) throw new Error('TASKBOT_PASSCODE env var is required');
const PASSCODE = process.env.TASKBOT_PASSCODE;

// Bot darajasidagi buyruqlar (Claude'ga yuborilmaydi, shu yerda ishlov beriladi)
const BOT_COMMAND_PREFIXES = ['/start', '/new', '/help', '/status', '/sessions', '/resume', '/info', '/setdir', '/dirs', '/screen', '/desktop', '/automode', '/claude', '/home'];

function nowTashkent() {
  return new Date().toLocaleString('sv-SE', { timeZone: TZ, hour12: false }) + ' (UTC+5)';
}
function fmtTashkent(date) {
  return new Date(date).toLocaleString('sv-SE', { timeZone: TZ, hour12: false }) + ' (UTC+5)';
}

// ============ JSON STORE HELPERS ============
function loadJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf-8'));
  } catch {
    return fallback;
  }
}
function saveJson(file, data) {
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
}

let sessions = loadJson(SESSIONS_FILE, {});
let usageState = loadJson(USAGE_STATE_FILE, { session: { bucket: 0 }, week: { bucket: 0 } });
let folders = loadJson(FOLDERS_FILE, {});
let lastActivity = loadJson(ACTIVITY_FILE, {});

// Eski format migratsiyasi: {sessionId, cwd} -> {cwd, bySession: {cwd: sessionId}}
// Har bir papka o'zining sessiyasini eslab qoladi — xuddi Claude o'zi ishlaganidek
// (papka almashtirsangiz, o'sha papkaga qaytganingizda oldingi suhbat davom etadi).
for (const chatId of Object.keys(sessions)) {
  const s = sessions[chatId];
  if (s && s.sessionId && !s.bySession) {
    s.bySession = { [s.cwd || WORKDIR]: s.sessionId };
    delete s.sessionId;
  }
}
saveJson(SESSIONS_FILE, sessions);

function cwdFor(chatId) {
  const s = sessions[chatId];
  return (s && s.cwd) || WORKDIR;
}

function modeFor(chatId) {
  const s = sessions[chatId];
  return (s && s.mode) || 'auto';
}

function permissionModeFor(chatId) {
  const s = sessions[chatId];
  return (s && s.permissionMode) || PERMISSION_MODE;
}

function sessionIdFor(chatId, cwd) {
  const s = sessions[chatId];
  return (s && s.bySession && s.bySession[cwd]) || null;
}

function setSessionId(chatId, cwd, sessionId) {
  sessions[chatId] = sessions[chatId] || {};
  sessions[chatId].bySession = sessions[chatId].bySession || {};
  sessions[chatId].bySession[cwd] = sessionId;
  sessions[chatId].cwd = cwd;
  sessions[chatId].updatedAt = nowTashkent();
  saveJson(SESSIONS_FILE, sessions);
}

function clearSessionId(chatId, cwd) {
  const s = sessions[chatId];
  if (s && s.bySession) delete s.bySession[cwd];
  saveJson(SESSIONS_FILE, sessions);
}

async function screenshotUrl(url, outPath) {
  const browser = await chromium.launch({ args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await page.goto(url, { waitUntil: 'networkidle', timeout: 20000 });
    await page.screenshot({ path: outPath });
  } finally {
    await browser.close();
  }
}

function stripAnsi(str) {
  // eslint-disable-next-line no-control-regex
  return String(str).replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '').replace(/\x1b\][^\x07]*\x07/g, '');
}

// ============ XOM (RAW) BUYRUQ REJIMI — Claude'siz, to'g'ridan-to'g'ri shell ============
function runShellCommand(cwd, cmd) {
  return new Promise((resolve) => {
    const child = spawn(cmd, {
      cwd,
      shell: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 60 * 1000,
      env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1', CI: '1' },
    });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    child.on('close', (code) => resolve({ code, out }));
    child.on('error', (err) => resolve({ code: -1, out: String(err.message) }));
  });
}

// ============ CLAUDE INVOCATION ============
function runClaude(chatId, message, { fresh = false, cwd } = {}) {
  return new Promise((resolve, reject) => {
    const effectiveCwd = cwd || cwdFor(chatId);
    const existingSessionId = !fresh && sessionIdFor(chatId, effectiveCwd);
    const args = ['-p', message, '--output-format', 'json', '--permission-mode', permissionModeFor(chatId)];

    if (!fresh) {
      args.push('--append-system-prompt', SYSTEM_PROMPT);
    }

    if (existingSessionId) {
      args.push('--resume', existingSessionId);
    } else if (!fresh) {
      const newId = crypto.randomUUID();
      args.push('--session-id', newId);
    }

    const child = spawn('claude', args, {
      cwd: effectiveCwd,
      stdio: ['ignore', 'pipe', 'pipe'], // stdin yopiq — Claude uni kutib turmasin
      timeout: CLAUDE_TIMEOUT_MS,
    });

    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', (err) => reject(err));
    child.on('close', (code) => {
      if (code !== 0 && !stdout) {
        return reject(new Error(stderr || `claude chiqish kodi ${code}`));
      }
      let parsed;
      try {
        parsed = JSON.parse(stdout.trim().split('\n').pop());
      } catch (e) {
        return reject(new Error('Claude javobini o\'qib bo\'lmadi: ' + stdout.slice(0, 500)));
      }
      if (!fresh && parsed.session_id) {
        setSessionId(chatId, effectiveCwd, parsed.session_id);
      }
      resolve(parsed);
    });
  });
}

// ============ CLAUDE INVOCATION (streaming — jarayon davomida xabar yuboradi) ============
function summarizeToolUse(block) {
  const name = block.name;
  const input = block.input || {};
  switch (name) {
    case 'Bash':
      return `🔧 Bash: \`${String(input.command || '').slice(0, 250)}\``;
    case 'Read':
      return `📖 O'qilmoqda: ${input.file_path || input.path || ''}`;
    case 'Write':
      return `📝 Yozilmoqda: ${input.file_path || ''}`;
    case 'Edit':
      return `✏️ Tahrirlanmoqda: ${input.file_path || ''}`;
    case 'WebFetch':
      return `🌐 Fetch: ${input.url || ''}`;
    case 'WebSearch':
      return `🔎 Qidiruv: ${input.query || ''}`;
    case 'Task':
      return `🧩 Sub-agent: ${input.description || ''}`;
    default:
      return `🔧 ${name} ishlatilmoqda`;
  }
}

function runClaudeStream(chatId, message, { cwd, onEvent } = {}) {
  return new Promise((resolve, reject) => {
    const effectiveCwd = cwd || cwdFor(chatId);
    const existingSessionId = sessionIdFor(chatId, effectiveCwd);
    const args = [
      '-p', message,
      '--output-format', 'stream-json',
      '--verbose',
      '--permission-mode', permissionModeFor(chatId),
      '--append-system-prompt', SYSTEM_PROMPT,
    ];

    if (existingSessionId) {
      args.push('--resume', existingSessionId);
    } else {
      args.push('--session-id', crypto.randomUUID());
    }

    const child = spawn('claude', args, {
      cwd: effectiveCwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: CLAUDE_TIMEOUT_MS,
    });

    let stderr = '';
    let finalResult = null;
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', reject);

    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on('line', (line) => {
      if (!line.trim()) return;
      let evt;
      try { evt = JSON.parse(line); } catch { return; }
      if (evt.type === 'result') {
        finalResult = evt;
        return;
      }
      if (onEvent) {
        try { onEvent(evt); } catch (e) { console.error('[onEvent error]', e.message); }
      }
    });

    child.on('close', (code) => {
      if (!finalResult) {
        return reject(new Error(stderr.slice(0, 800) || `claude chiqish kodi ${code}`));
      }
      setSessionId(chatId, effectiveCwd, finalResult.session_id);
      resolve(finalResult);
    });
  });
}

// ============ TELEGRAM BOT ============
const bot = new TelegramBot(BOT_TOKEN, { polling: true });

console.log('taskbot ishga tushdi. Owner IDs:', OWNER_IDS.join(', '));

bot.on('polling_error', (err) => console.error('[polling_error]', err.message));

function isOwner(msg) {
  return OWNER_IDS.includes(String(msg.from && msg.from.id));
}

// ============ SESSION HISTORY (folder + eski suhbatlar) ============
function projectDirFor(workdir) {
  return path.join(require('os').homedir(), '.claude', 'projects', workdir.replace(/\//g, '-'));
}

async function getSessionPreview(filePath) {
  const readline = require('readline');
  const rl = readline.createInterface({ input: fs.createReadStream(filePath), crlfDelay: Infinity });
  try {
    for await (const line of rl) {
      try {
        const obj = JSON.parse(line);
        if (obj.type === 'user' && obj.message && typeof obj.message.content === 'string' && obj.message.content.trim()) {
          return obj.message.content.trim().replace(/\s+/g, ' ').slice(0, 140);
        }
      } catch {}
    }
  } finally {
    rl.close();
  }
  return '(bo\'sh)';
}

async function listPastSessions(cwd, limit = 8) {
  const dir = projectDirFor(cwd);
  let files;
  try {
    files = fs.readdirSync(dir).filter(f => f.endsWith('.jsonl'));
  } catch {
    return [];
  }
  const withStats = files
    .map(f => {
      const full = path.join(dir, f);
      const stat = fs.statSync(full);
      return { id: f.replace('.jsonl', ''), path: full, mtime: stat.mtime };
    })
    .sort((a, b) => b.mtime - a.mtime)
    .slice(0, limit);
  for (const s of withStats) {
    s.preview = await getSessionPreview(s.path);
  }
  return withStats;
}

function splitMessage(text, limit = 4000) {
  const parts = [];
  let rest = text;
  while (rest.length > limit) {
    let cut = rest.lastIndexOf('\n', limit);
    if (cut < limit * 0.5) cut = limit;
    parts.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  parts.push(rest);
  return parts;
}

// Claude odatiy Markdown (**qalin**, # sarlavha) qaytaradi, lekin Telegramning
// eski "Markdown" rejimi *qalin* (yakka yulduzcha) va sarlavhasiz formatni kutadi.
// Shuni moslashtiramiz; agar baribir parse xatosi chiqsa — oddiy matn sifatida yuboramiz.
function toTelegramMarkdown(text) {
  if (!text) return text;
  let out = text;
  out = out.replace(/^ {0,3}#{1,6}\s+(.*)$/gm, '*$1*');
  out = out.replace(/\*\*(.+?)\*\*/gs, '*$1*');
  return out;
}

async function sendSmart(chatId, text) {
  const formatted = toTelegramMarkdown(text);
  try {
    return await bot.sendMessage(chatId, formatted, { parse_mode: 'Markdown' });
  } catch (e) {
    return await bot.sendMessage(chatId, text);
  }
}

async function editSmart(chatId, messageId, text) {
  const formatted = toTelegramMarkdown(text);
  try {
    return await bot.editMessageText(formatted, { chat_id: chatId, message_id: messageId, parse_mode: 'Markdown' });
  } catch (e) {
    try {
      return await bot.editMessageText(text, { chat_id: chatId, message_id: messageId });
    } catch (e2) {
      // masalan "message is not modified" — e'tiborsiz qoldiramiz
    }
  }
}

async function sendLong(chatId, text) {
  const parts = splitMessage(text || '(bo\'sh javob)');
  for (const part of parts) {
    await sendSmart(chatId, part);
  }
}

// ============ BOT-LEVEL COMMANDS ============
bot.onText(/^\/start$/, (msg) => {
  if (!isOwner(msg)) return;
  bot.sendMessage(msg.chat.id,
    'Salom! Men sizning shaxsiy vazifa yordamchingizman — real Claude Code orqali ishlayman.\n\n' +
    'Har qanday vazifani oddiy xabar qilib yozing, yoki rasm/video/fayl yuboring (caption bilan) — men ular ustida ishlayman.\n\n' +
    'Buyruqlar ro\'yxati uchun /help yozing.'
  );
});

bot.onText(/^\/help$/, (msg) => {
  if (!isOwner(msg)) return;
  bot.sendMessage(msg.chat.id,
    '📋 *Buyruqlar*\n\n' +
    '*Bot buyruqlari:*\n' +
    '/new — suhbatni tozalab, yangi sessiya boshlash\n' +
    '/status — joriy sessiya, folder va usage holati\n' +
    '/info — Claude\'ga so\'rov yubormasdan tezkor holat (folder, sessiya, uptime)\n' +
    '/sessions — shu folderdagi oxirgi suhbatlar ro\'yxati\n' +
    '/resume <id> — ro\'yxatdagi suhbatga qaytish\n' +
    '/screen — server holati (papka, disk, RAM, pm2 jarayonlar)\n' +
    '/screen <url> — o\'sha veb-sahifaning skrinshotini (rasm) yuboradi\n' +
    '/dirs — belgilangan folder-yorliqlar ro\'yxati\n' +
    '/setdir <nom> <yo\'l> — yangi folder-yorliq qo\'shish (masalan /setdir work /root/projects)\n' +
    '/help — shu ro\'yxat\n\n' +
    '*Rejim almashtirish:*\n' +
    '/desktop — oddiy buyruq rejimi: xabaringiz to\'g\'ridan-to\'g\'ri shellda bajariladi, Claude ishtirok etmaydi, usage sarflanmaydi\n' +
    '/claude — Claude (AI) rejimiga qaytish\n' +
    '/automode — Claude ichidagi "auto" ruxsat rejimini yoqish (Claude o\'zi qachon so\'rash/so\'ramaslikni hal qiladi)\n\n' +
    '*Folder yorliqlari:*\n' +
    '/home — asosiy papkaga (' + WORKDIR + ') qaytish\n' +
    '/setdir <nom> <yo\'l> orqali qo\'shgan istalgan nom — o\'sha papkaga o\'tib, yangi sessiya boshlaydi. Bu buyruqlar faqat yolg\'iz, boshqa so\'zsiz yozilganda ishlaydi.\n\n' +
    '*Claude buyruqlari* (to\'g\'ridan-to\'g\'ri Claude\'ga boradi):\n' +
    '/usage — joriy limit foizini ko\'rsatadi\n' +
    '/model — joriy modelni ko\'rsatadi\n' +
    '/model sonnet|opus|haiku|fable — modelni almashtiradi (shu sessiya uchun)\n' +
    '(boshqa / bilan boshlanadigan Claude buyruqlari ham to\'g\'ridan-to\'g\'ri yuboriladi)\n\n' +
    '*Fayllar:*\n' +
    'Rasm, video yoki hujjat yuboring (caption\'da nima qilish kerakligini yozing) — men uni serverga saqlab, Claude\'ga beraman.\n\n' +
    '*Avtomatik xabarnoma:*\n' +
    'Usage (session/hafta) har 10% oshganda avtomatik ogohlantiraman.\n\n' +
    'Ruxsat rejimi to\'liq avtonom (dontAsk) — Claude server buyruqlarini so\'ramasdan bajaradi.\n\n' +
    'Faqat sizning Telegram ID\'ingizdan (owner) kelgan xabarlarga javob beraman — boshqa hech kimga hech narsa yubormayman.\n\n' +
    '*Xavfsizlik:*\n' +
    '2 soatdan ortiq faol bo\'lmasangiz, keyingi xabardan oldin maxfiy kod so\'rayman.',
    { parse_mode: 'Markdown' }
  );
});

bot.onText(/^\/new$/, (msg) => {
  if (!isOwner(msg)) return;
  const chatId = msg.chat.id;
  const cwd = cwdFor(chatId);
  clearSessionId(chatId, cwd);
  bot.sendMessage(chatId, `🆕 Yangi sessiya boshlandi (${cwd}).`);
});

bot.onText(/^\/status$/, async (msg) => {
  if (!isOwner(msg)) return;
  const chatId = msg.chat.id;
  const cwd = cwdFor(chatId);
  const sid = sessionIdFor(chatId, cwd);
  const s = sessions[chatId];
  let text = sid
    ? `📂 Folder: ${cwd}\nSessiya: ${sid}\nOxirgi faollik: ${s.updatedAt}\nRejim: ${permissionModeFor(chatId)}\n\n`
    : `📂 Folder: ${cwd}\nFaol sessiya yo'q. Xabar yozing — avtomatik boshlanadi.\n\n`;
  try {
    const usage = await runClaude(chatId, '/usage', { fresh: true, cwd });
    text += usage.result || '';
  } catch (e) {
    text += 'Usage ma\'lumotini olib bo\'lmadi: ' + e.message;
  }
  bot.sendMessage(chatId, text);
});

bot.onText(/^\/info$/, (msg) => {
  if (!isOwner(msg)) return;
  const chatId = msg.chat.id;
  const s = sessions[chatId];
  const cwd = cwdFor(chatId);
  const sid = sessionIdFor(chatId, cwd);
  const uptimeSec = Math.floor(process.uptime());
  const h = Math.floor(uptimeSec / 3600);
  const m = Math.floor((uptimeSec % 3600) / 60);
  const text =
    `ℹ️ Holat (Claude'ga so'rov yubormasdan):\n\n` +
    `📂 Folder: ${cwd}\n` +
    `🔀 Rejim: ${modeFor(chatId) === 'shell' ? '🖥 oddiy buyruq (Claude ishtirokisiz)' : '🤖 avto (Claude)'}\n` +
    `🧵 Sessiya: ${sid || 'yo\'q — keyingi xabar bilan boshlanadi'}\n` +
    `⏱ Oxirgi faollik: ${s ? s.updatedAt : '—'}\n` +
    `⚙️ Ruxsat rejimi: ${permissionModeFor(chatId)}\n` +
    `🟢 Bot uptime: ${h}s ${m}d\n` +
    `🕒 Hozir: ${nowTashkent()}`;
  bot.sendMessage(chatId, text);
});

bot.onText(/^\/desktop$/, (msg) => {
  if (!isOwner(msg)) return;
  const chatId = msg.chat.id;
  sessions[chatId] = { ...(sessions[chatId] || {}), mode: 'shell' };
  saveJson(SESSIONS_FILE, sessions);
  bot.sendMessage(chatId,
    '🖥 Oddiy buyruq rejimi yoqildi (Claude ishtirokisiz).\n' +
    `Endi yozgan xabaringiz to'g'ridan-to'g'ri shell buyrug'i sifatida bajariladi (papka: ${cwdFor(chatId)}).\n` +
    'Claude\'ga qaytish uchun: /claude'
  );
});

bot.onText(/^\/claude$/, (msg) => {
  if (!isOwner(msg)) return;
  const chatId = msg.chat.id;
  sessions[chatId] = { ...(sessions[chatId] || {}), mode: 'auto' };
  saveJson(SESSIONS_FILE, sessions);
  bot.sendMessage(chatId, '🤖 Claude rejimiga kirdingiz. Endi yozgan vazifalaringizni Claude bajaradi.');
});

bot.onText(/^\/automode$/, (msg) => {
  if (!isOwner(msg)) return;
  const chatId = msg.chat.id;
  sessions[chatId] = { ...(sessions[chatId] || {}), mode: 'auto', permissionMode: 'auto' };
  saveJson(SESSIONS_FILE, sessions);
  bot.sendMessage(chatId, '🤖 Claude ichidagi "auto" ruxsat rejimi yoqildi (Claude o\'zi qachon so\'rash/so\'ramaslikni hal qiladi).');
});

bot.onText(/^\/screen(?:\s+(\S+))?$/, async (msg, match) => {
  if (!isOwner(msg)) return;
  const chatId = msg.chat.id;

  if (match[1]) {
    let url = match[1];
    if (!/^https?:\/\//i.test(url)) url = 'https://' + url;
    bot.sendChatAction(chatId, 'upload_photo').catch(() => {});
    const shotDir = path.join(ATTACH_DIR, 'screenshots');
    ensureDir(shotDir);
    const outPath = path.join(shotDir, `${Date.now()}.png`);
    try {
      await screenshotUrl(url, outPath);
      await bot.sendPhoto(chatId, outPath, { caption: url });
    } catch (e) {
      bot.sendMessage(chatId, `⚠️ Skrinshot olib bo'lmadi: ${e.message.slice(0, 300)}`);
    }
    return;
  }

  const cwd = cwdFor(chatId);
  const s = sessions[chatId];
  const sid = sessionIdFor(chatId, cwd);

  function safe(cmd) {
    try {
      return execSync(cmd, { timeout: 8000, encoding: 'utf-8' }).trim();
    } catch (e) {
      return '(olib bo\'lmadi: ' + e.message.split('\n')[0] + ')';
    }
  }

  let pm2Status;
  try {
    const list = JSON.parse(execSync('pm2 jlist', { timeout: 8000, encoding: 'utf-8' }));
    pm2Status = list.map(p => `${p.pm2_env.status === 'online' ? '🟢' : '🔴'} ${p.name} (${p.pm2_env.status})`).join('\n');
  } catch (e) {
    pm2Status = '(olib bo\'lmadi: ' + e.message.split('\n')[0] + ')';
  }
  const disk = safe("df -h / | tail -1 | awk '{print $3\" / \"$2\" (\"$5\" band)\"}'");
  const mem = safe("free -h | awk '/Mem:/ {print $3\" / \"$2}'");
  const uptime = safe('uptime -p');

  const text =
    `🖥 *Joriy holat*\n\n` +
    `📂 Papka: ${cwd}\n` +
    `🧵 Sessiya: ${sid ? sid.slice(0, 8) : 'yo\'q'}\n` +
    `⏱ Oxirgi faollik: ${s ? s.updatedAt : '—'}\n\n` +
    `💾 Disk: ${disk}\n` +
    `🧠 RAM: ${mem}\n` +
    `🔌 Server uptime: ${uptime}\n\n` +
    `⚙️ *pm2 jarayonlar:*\n${pm2Status}`;

  bot.sendMessage(chatId, text, { parse_mode: 'Markdown' }).catch(() => bot.sendMessage(chatId, text));
});

bot.onText(/^\/home$/, (msg) => {
  if (!isOwner(msg)) return;
  const chatId = msg.chat.id;
  const resumed = sessionIdFor(chatId, WORKDIR);
  sessions[chatId] = { ...(sessions[chatId] || {}), cwd: WORKDIR };
  saveJson(SESSIONS_FILE, sessions);
  bot.sendMessage(chatId, `📂 Asosiy papkaga qaytdim: ${WORKDIR}\n${resumed ? '♻️ Oldingi sessiya davom ettiriladi.' : '🆕 Yangi sessiya boshlandi.'}`);
});

bot.onText(/^\/dirs$/, (msg) => {
  if (!isOwner(msg)) return;
  const chatId = msg.chat.id;
  const cwd = cwdFor(chatId);
  const names = Object.keys(folders);
  let text = `📂 Joriy folder: ${cwd}\n\n🔖 Belgilangan yorliqlar:\n`;
  text += names.length ? names.map(n => `/${n} → ${folders[n]}`).join('\n') : '(hali yo\'q)';
  text += `\n\nYangi yorliq: /setdir <nom> <yo'l>\nMasalan: /setdir desktop /root/projects`;
  bot.sendMessage(chatId, text);
});

bot.onText(/^\/setdir\s+(\S+)\s+(\S+)$/, (msg, match) => {
  if (!isOwner(msg)) return;
  const chatId = msg.chat.id;
  const name = match[1].toLowerCase().replace(/^\//, '');
  const dirPath = match[2];
  if (BOT_COMMAND_PREFIXES.includes('/' + name)) {
    return bot.sendMessage(chatId, `⚠️ "/${name}" band buyruq nomi — boshqa nom tanlang.`);
  }
  if (!fs.existsSync(dirPath) || !fs.statSync(dirPath).isDirectory()) {
    return bot.sendMessage(chatId, `⚠️ Bunday papka topilmadi: ${dirPath}`);
  }
  folders[name] = dirPath;
  saveJson(FOLDERS_FILE, folders);
  bot.sendMessage(chatId, `✅ Yorliq saqlandi: /${name} → ${dirPath}\nEndi /${name} deb yozsangiz shu papkaga o'tasiz.`);
});

bot.onText(/^\/sessions$/, async (msg) => {
  if (!isOwner(msg)) return;
  const chatId = msg.chat.id;
  const cwd = cwdFor(chatId);
  const list = await listPastSessions(cwd, 8);
  if (!list.length) return bot.sendMessage(chatId, `📂 Folder: ${cwd}\nAvvalgi suhbatlar topilmadi.`);
  let text = `📂 Folder: ${cwd}\n\n🗂 Oxirgi suhbatlar:\n\n`;
  list.forEach((s, i) => {
    text += `${i + 1}. ${s.id.slice(0, 8)} — ${fmtTashkent(s.mtime)}\n   ${s.preview}\n\n`;
  });
  text += `Birortasiga qaytish: /resume <id>\nMasalan: /resume ${list[0].id.slice(0, 8)}`;
  bot.sendMessage(chatId, text);
});

bot.onText(/^\/resume(?:\s+(\S+))?$/, async (msg, match) => {
  if (!isOwner(msg)) return;
  const chatId = msg.chat.id;
  const shortId = match[1];
  if (!shortId) return bot.sendMessage(chatId, 'Foydalanish: /resume <session-id qismi>. Ro\'yxat uchun /sessions yozing.');
  const cwd = cwdFor(chatId);
  const dir = projectDirFor(cwd);
  let files;
  try {
    files = fs.readdirSync(dir).filter(f => f.endsWith('.jsonl'));
  } catch {
    files = [];
  }
  const found = files.find(f => f.startsWith(shortId));
  if (!found) return bot.sendMessage(chatId, 'Bunday sessiya topilmadi. /sessions bilan ro\'yxatni ko\'ring.');
  const fullId = found.replace('.jsonl', '');
  setSessionId(chatId, cwd, fullId);
  bot.sendMessage(chatId, `✅ Sessiya almashtirildi: ${fullId}`);
});

// ============ ATTACHMENTS ============
function ensureDir(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

function pickAttachment(msg) {
  if (msg.photo && msg.photo.length) {
    const largest = msg.photo[msg.photo.length - 1];
    return { fileId: largest.file_id, kind: 'rasm', name: null };
  }
  if (msg.video) return { fileId: msg.video.file_id, kind: 'video', name: msg.video.file_name || null };
  if (msg.document) return { fileId: msg.document.file_id, kind: 'fayl', name: msg.document.file_name || null };
  if (msg.voice) return { fileId: msg.voice.file_id, kind: 'ovozli xabar', name: null };
  if (msg.audio) return { fileId: msg.audio.file_id, kind: 'audio', name: msg.audio.file_name || null };
  return null;
}

async function downloadAttachment(chatId, fileId) {
  const dir = path.join(ATTACH_DIR, String(chatId));
  ensureDir(dir);
  const localPath = await bot.downloadFile(fileId, dir);
  return localPath;
}

// ============ MAIN MESSAGE HANDLER ============
bot.on('message', async (msg) => {
  if (!isOwner(msg)) return; // faqat owner'ga javob beramiz, boshqa hech kimga hech narsa yubormaymiz
  const text = (msg.text || '').trim();
  const chatId = msg.chat.id;

  // 2 soatdan beri faol bo'lmasangiz — davom etishdan oldin kod so'raladi.
  const nowTs = Date.now();
  const lastTs = lastActivity[chatId] || 0;
  if (nowTs - lastTs > INACTIVITY_MS) {
    if (text === PASSCODE) {
      lastActivity[chatId] = nowTs;
      saveJson(ACTIVITY_FILE, lastActivity);
      return bot.sendMessage(chatId, '✅ Kod to\'g\'ri. Endi vazifangizni yozishingiz mumkin.');
    }
    return bot.sendMessage(chatId, '🔒 2 soatdan beri faol emassiz. Davom etish uchun kodni yuboring.');
  }
  lastActivity[chatId] = nowTs;
  saveJson(ACTIVITY_FILE, lastActivity);

  // Bot darajasidagi buyruqlar — onText orqali allaqachon ishlov berilgan.
  // Faqat butun xabar aynan shu buyruq bo'lsa (task matni ichida kelsa emas).
  const firstToken = text.split(/\s+/)[0].toLowerCase();
  if (BOT_COMMAND_PREFIXES.includes(firstToken)) return;

  // Folder-yorliqlar (/setdir orqali qo'shilgan nomlar, masalan /work) —
  // faqat xabar aynan shu bitta so'zdan iborat bo'lsa ishga tushadi.
  if (text.startsWith('/') && text === firstToken) {
    const aliasName = firstToken.slice(1);
    if (Object.prototype.hasOwnProperty.call(folders, aliasName)) {
      const targetDir = folders[aliasName];
      if (!fs.existsSync(targetDir) || !fs.statSync(targetDir).isDirectory()) {
        return bot.sendMessage(chatId, `⚠️ Papka topilmadi: ${targetDir}`);
      }
      const resumed = sessionIdFor(chatId, targetDir);
      sessions[chatId] = { ...(sessions[chatId] || {}), cwd: targetDir };
      saveJson(SESSIONS_FILE, sessions);
      return bot.sendMessage(chatId, `📂 Endi shu papkada ishlayapman: ${targetDir}\n${resumed ? '♻️ Oldingi sessiya davom ettiriladi.' : '🆕 Yangi sessiya boshlandi.'}`);
    }
  }

  const attachment = pickAttachment(msg);
  if (!text && !attachment) return; // stiker va hokazolarni e'tiborsiz qoldiramiz

  // Oddiy buyruq rejimi — Claude'ga umuman murojaat qilmaymiz, usage sarflanmaydi.
  if (modeFor(chatId) === 'shell' && text && !attachment) {
    const cwd = cwdFor(chatId);

    // `cd` maxsus holat: har buyruq alohida jarayonda ishlagani uchun oddiy
    // `cd` papkani o'zgartira olmaydi — shuning uchun uni o'zimiz ushlab, joriy
    // papkani sessiyada saqlaymiz (haqiqiy terminal kabi ishlashi uchun).
    const cdMatch = text.match(/^cd(?:\s+(.+))?$/);
    if (cdMatch) {
      const target = (cdMatch[1] || '').trim();
      let resolved;
      if (!target || target === '~') resolved = WORKDIR;
      else if (target.startsWith('~/')) resolved = path.join(WORKDIR, target.slice(2));
      else resolved = path.resolve(cwd, target);

      if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
        return bot.sendMessage(chatId, `⚠️ Papka topilmadi: ${resolved}`);
      }
      sessions[chatId] = { ...(sessions[chatId] || {}), cwd: resolved };
      saveJson(SESSIONS_FILE, sessions);
      return bot.sendMessage(chatId, `📂 ${resolved}`);
    }

    bot.sendChatAction(chatId, 'typing').catch(() => {});
    const { code, out } = await runShellCommand(cwd, text);
    const clean = stripAnsi(out).trim() || '(chiqish bo\'sh)';
    const suffix = code !== 0 ? `\n(chiqish kodi: ${code})` : '';
    const parts = splitMessage(clean, 3800);
    for (let i = 0; i < parts.length; i++) {
      const header = i === 0 ? `\`$ ${text}\`\n` : '';
      await bot.sendMessage(chatId, `${header}\`\`\`\n${parts[i]}${i === parts.length - 1 ? suffix : ''}\n\`\`\``, { parse_mode: 'Markdown' })
        .catch(() => bot.sendMessage(chatId, `${text}\n\n${parts[i]}${suffix}`));
    }
    return;
  }

  const placeholder = await bot.sendMessage(chatId, '🤔 Bajarilmoqda...');
  let dots = 0;
  const tickInterval = setInterval(() => {
    dots = (dots % 5) + 1;
    bot.sendChatAction(chatId, 'typing').catch(() => {});
    bot.editMessageText('🤔 Bajarilmoqda' + '.'.repeat(dots), {
      chat_id: chatId,
      message_id: placeholder.message_id,
    }).catch(() => {});
  }, 4000);

  try {
    let promptText = msg.caption ? msg.caption.trim() : text;

    if (attachment) {
      let localPath;
      try {
        localPath = await downloadAttachment(chatId, attachment.fileId);
      } catch (e) {
        clearInterval(tickInterval);
        return bot.editMessageText(`⚠️ Faylni yuklab bo'lmadi: ${e.message}`, { chat_id: chatId, message_id: placeholder.message_id });
      }
      const label = attachment.name ? `${attachment.kind} (${attachment.name})` : attachment.kind;
      promptText = `${promptText ? promptText + '\n\n' : ''}[Foydalanuvchi ${label} yubordi. Fayl serverda shu yo'lda saqlangan: ${localPath}. Kerak bo'lsa shu faylni o'qing/tekshiring.]`;
    }

    const result = await runClaudeStream(chatId, promptText, {
      onEvent: (evt) => {
        if (evt.type !== 'assistant' || !evt.message || !Array.isArray(evt.message.content)) return;
        // Eslatma: matn (text) bloklari jo'natilmaydi — oxirgi javob baribir
        // yakuniy xabarga tahrirlanadi, aks holda ikki marta ko'rinib qolardi.
        for (const block of evt.message.content) {
          if (block.type === 'tool_use') {
            sendSmart(chatId, summarizeToolUse(block)).catch(() => {});
          }
        }
      },
    });
    const finalText = result.is_error
      ? '⚠️ Xatolik: ' + (result.result || 'Noma\'lum xatolik')
      : (result.result || '(bo\'sh javob)');

    clearInterval(tickInterval);
    const parts = splitMessage(finalText);
    await editSmart(chatId, placeholder.message_id, parts[0]);
    for (let i = 1; i < parts.length; i++) {
      await sendSmart(chatId, parts[i]);
    }
  } catch (e) {
    console.error('[claude error]', e);
    clearInterval(tickInterval);
    await editSmart(chatId, placeholder.message_id, '⚠️ Ishlov berishda xatolik yuz berdi: ' + e.message.slice(0, 500));
  } finally {
    clearInterval(tickInterval);
  }
});

// ============ USAGE WATCHER (har 10%da ogohlantirish) ============
function parseUsage(text) {
  const out = {};
  const sessionMatch = text.match(/Current session:\s*(\d+)%\s*used(?:\s*·\s*resets\s*([^\n]+))?/i);
  const weekMatch = text.match(/Current week[^:]*:\s*(\d+)%\s*used(?:\s*·\s*resets\s*([^\n]+))?/i);
  if (sessionMatch) out.session = { pct: Number(sessionMatch[1]), resets: sessionMatch[2] ? sessionMatch[2].trim() : null };
  if (weekMatch) out.week = { pct: Number(weekMatch[1]), resets: weekMatch[2] ? weekMatch[2].trim() : null };
  return out;
}

async function pollUsage() {
  try {
    const result = await runClaude('usage-watcher', '/usage', { fresh: true });
    const pct = parseUsage(result.result || '');
    const notes = [];

    for (const metric of ['session', 'week']) {
      const info = pct[metric];
      if (!info || typeof info.pct !== 'number') continue;
      const bucket = Math.floor(info.pct / 10) * 10;
      const prevBucket = usageState[metric].bucket;
      if (bucket > prevBucket) {
        const label = metric === 'session' ? 'joriy sessiya' : 'shu hafta';
        const resetLine = info.resets ? `\n🔄 Yangilanadi: ${info.resets}` : '';
        notes.push(`⚠️ Usage (${label}): ${info.pct}% ga yetdi.${resetLine}`);
        usageState[metric].bucket = bucket;
      } else if (bucket < prevBucket) {
        // limit reset bo'lgan ko'rinadi — kuzatuvni yangilaymiz, xabar yubormaymiz
        usageState[metric].bucket = bucket;
      }
    }

    if (notes.length) {
      saveJson(USAGE_STATE_FILE, usageState);
      for (const ownerId of OWNER_IDS) {
        await bot.sendMessage(ownerId, notes.join('\n')).catch(() => {});
      }
    }
  } catch (e) {
    console.error('[usage poll error]', e.message);
  }
}

setInterval(pollUsage, USAGE_POLL_MS);
pollUsage();

// ============ WATCHDOG (osilib qolsa, avtomatik qayta ulanish) ============
let consecutiveHealthFailures = 0;
async function healthCheck() {
  try {
    await bot.getMe();
    consecutiveHealthFailures = 0;
  } catch (e) {
    consecutiveHealthFailures += 1;
    console.error('[healthcheck failed]', consecutiveHealthFailures, e.message);
    if (consecutiveHealthFailures >= 3) {
      console.error('[healthcheck] 3 marta ketma-ket muvaffaqiyatsiz — jarayon qayta ishga tushiriladi (pm2)');
      process.exit(1);
    }
  }
}
setInterval(healthCheck, HEALTHCHECK_MS);

process.on('uncaughtException', (err) => {
  console.error('[uncaughtException]', err);
  process.exit(1); // pm2 avtomatik qayta ishga tushiradi
});
process.on('unhandledRejection', (err) => {
  console.error('[unhandledRejection]', err);
});
