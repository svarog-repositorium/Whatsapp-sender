const http = require('http');
const fs = require('fs');
const path = require('path');
const { exec } = require('child_process');
const { Client, LocalAuth, MessageMedia } = require('whatsapp-web.js');
const QRCode = require('qrcode');

const PORT = 3737;
const DIR = __dirname;
const SETTINGS_FILE = path.join(DIR, 'settings.json');
const STATS_FILE = path.join(DIR, 'stats.json');
const DEFAULT_SETTINGS = { groups: [], messages: [''], minDelaySec: 40, maxDelaySec: 120, dailyLimit: 50 };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const randInt = (min, max) => Math.floor(Math.random() * (max - min + 1)) + min;
const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
const today = () => new Date().toLocaleDateString('sv-SE'); // РРРР-ММ-ДД за місцевим часом

function readJson(file, fallback) {
  try { return { ...fallback, ...JSON.parse(fs.readFileSync(file, 'utf8')) }; }
  catch { return { ...fallback }; }
}
const writeJson = (file, data) => fs.writeFileSync(file, JSON.stringify(data, null, 2));

// ---------- Налаштування та денна статистика ----------
function sanitizeSettings(s) {
  const num = (v, d) => (Number.isFinite(+v) ? Math.round(+v) : d);
  const minDelaySec = Math.max(15, num(s.minDelaySec, 40));
  const maxDelaySec = Math.max(minDelaySec, num(s.maxDelaySec, 120));
  const dailyLimit = Math.min(500, Math.max(1, num(s.dailyLimit, 50)));
  const groups = Array.isArray(s.groups) ? s.groups.filter((g) => typeof g === 'string') : [];
  let messages = Array.isArray(s.messages) ? s.messages.filter((m) => typeof m === 'string') : [''];
  if (!messages.length) messages = [''];
  return { groups, messages, minDelaySec, maxDelaySec, dailyLimit };
}
let settings = sanitizeSettings(readJson(SETTINGS_FILE, DEFAULT_SETTINGS));

function getStats() {
  const s = readJson(STATS_FILE, { date: today(), count: 0 });
  return s.date === today() ? s : { date: today(), count: 0 };
}
function addSent() {
  const s = getStats();
  s.count++;
  writeJson(STATS_FILE, s);
}

// ---------- Стан і живі оновлення для сторінки ----------
const state = { status: 'starting', error: null, qr: null, account: null, groups: [], sending: false, progress: { done: 0, total: 0, ok: 0 } };
const listeners = new Set();

const publicState = () => ({ ...state, stats: getStats(), settings });
function emit(type, data) {
  const payload = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of listeners) res.write(payload);
}
const pushState = () => emit('state', publicState());
function log(text, kind = 'info') {
  const entry = { time: new Date().toLocaleTimeString('uk-UA'), text, kind };
  console.log(`[${entry.time}] ${text}`);
  emit('log', entry);
}

// ---------- Браузер для WhatsApp Web ----------
// Якщо puppeteer не завантажив свій Chrome, беремо Chrome або Edge, встановлений у системі
function findBrowser() {
  try {
    const bundled = require('puppeteer').executablePath();
    if (bundled && fs.existsSync(bundled)) return bundled;
    console.log(`Вбудований браузер не знайдено за шляхом: ${bundled}`);
  } catch (err) {
    console.log(`Не вдалося визначити вбудований браузер: ${err.message}`);
  }
  const local = process.env.LOCALAPPDATA || '';
  const candidates = [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    path.join(local, 'Google\\Chrome\\Application\\chrome.exe'),
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
  ];
  return candidates.find((p) => fs.existsSync(p));
}

let client = null;
let restarting = false;
let initAttempts = 0;
const MAX_INIT_ATTEMPTS = 3;

function createClient() {
  const browser = findBrowser();
  if (initAttempts === 0) console.log(`Браузер: ${browser || 'не знайдено'}`);
  const self = new Client({
    authStrategy: new LocalAuth({ dataPath: path.join(DIR, '.wwebjs_auth') }),
    webVersionCache: { type: 'none' }, // завжди актуальний WhatsApp Web, без застарілих збережених копій
    puppeteer: {
      headless: true,
      executablePath: browser,
      args: ['--no-sandbox', '--disable-setuid-sandbox'],
    },
  });
  client = self;
  const current = () => client === self;

  self.on('qr', async (qr) => {
    if (!current()) return;
    state.status = 'qr';
    state.qr = await QRCode.toDataURL(qr, { margin: 1, width: 300 });
    pushState();
  });
  self.on('authenticated', () => {
    if (!current()) return;
    state.status = 'loading';
    state.qr = null;
    pushState();
    log('Акаунт підключено, завантажую групи…');
  });
  self.on('auth_failure', (msg) => {
    if (!current()) return;
    state.status = 'error';
    state.error = `Не вдалося увійти: ${msg}`;
    pushState();
    log(`Не вдалося увійти: ${msg}`, 'error');
  });
  self.on('ready', async () => {
    if (!current()) return;
    state.status = 'loading';
    pushState();
    await sleep(5000); // даємо WhatsApp Web довантажити чати
    state.account = (client.info && (client.info.pushname || client.info.wid?.user)) || null;
    await patchMediaSending();
    await loadGroups();
    state.status = 'ready';
    pushState();
  });
  self.on('disconnected', (reason) => {
    if (!current()) return;
    log(reason === 'LOGOUT'
      ? 'Акаунт WhatsApp відключено. Готую новий вхід…'
      : `З’єднання з WhatsApp розірвано (${reason}). Перепідключаюся…`, 'warn');
    restartClient({ wipeSession: reason === 'LOGOUT' });
  });

  initAttempts++;
  self.initialize().then(() => { initAttempts = 0; }).catch(async (err) => {
    if (!current()) return;
    const message = err && err.message ? err.message : String(err);
    try {
      const url = client.pupPage && client.pupPage.url();
      if (url && url.includes('web.whatsapp.com/login')) {
        initAttempts = 0;
        startManualLogin();
        return;
      }
    } catch {}
    log(`Не вдалося запустити WhatsApp: ${message}`, 'error');
    // На повільних комп'ютерах WhatsApp Web іноді не встигає завантажитися — пробуємо ще раз
    if (initAttempts < MAX_INIT_ATTEMPTS) {
      log(`Пробую ще раз (спроба ${initAttempts + 1} з ${MAX_INIT_ATTEMPTS})…`, 'warn');
      try { await client.destroy(); } catch {}
      await sleep(5000);
      createClient();
      return;
    }
    initAttempts = 0;
    try {
      const shot = path.join(DIR, 'помилка-знімок.png');
      await client.pupPage.screenshot({ path: shot });
      const url = await client.pupPage.url();
      log(`Знімок того, що бачив браузер, збережено у файл ${shot} (адреса: ${url})`, 'warn');
    } catch {}
    state.status = 'error';
    state.error = message;
    pushState();
  });
}

// ---------- Обхід нової сторінки входу WhatsApp (/login/) ----------
// З листопада 2026 WhatsApp Web відкриває для непідключених акаунтів сторінку /login/,
// на якій бібліотека не може показати QR-код. Беремо QR прямо зі сторінки, чекаємо входу
// і перепідключаємося: вже підключені сесії працюють як раніше.
let loginWatch = null;
function stopLoginWatch() {
  if (loginWatch) { clearInterval(loginWatch); loginWatch = null; }
}

async function grabQr(page) {
  // Спершу пробуємо вирізати сам QR-код (найбільший canvas на сторінці)
  try {
    const canvases = await page.$$('canvas');
    let best = null, bestArea = 0;
    for (const c of canvases) {
      const box = await c.boundingBox();
      if (box && box.width * box.height > bestArea) { best = c; bestArea = box.width * box.height; }
    }
    if (best && bestArea > 10000) {
      return `data:image/png;base64,${await best.screenshot({ encoding: 'base64' })}`;
    }
  } catch {}
  // Якщо не вийшло — знімок усієї сторінки WhatsApp, QR-код на ньому теж видно
  return `data:image/png;base64,${await page.screenshot({ encoding: 'base64' })}`;
}

function startManualLogin() {
  log('WhatsApp відкрив нову сторінку входу. Показую QR-код з неї.', 'warn');
  state.status = 'qr';
  state.error = null;
  pushState();
  let busy = false, finishing = false, lastQr = '', failures = 0;
  const watchedClient = client;
  loginWatch = setInterval(async () => {
    if (busy || finishing || client !== watchedClient) return;
    busy = true;
    try {
      const page = watchedClient.pupPage;
      const pathname = await page.evaluate(() => location.pathname);
      if (!pathname.startsWith('/login')) {
        finishing = true;
        stopLoginWatch();
        state.status = 'loading';
        state.qr = null;
        pushState();
        log('Телефон підключено. Зберігаю вхід, це займе до півхвилини…');
        await sleep(20000);
        if (client === watchedClient && state.status !== 'ready') await restartClient();
        return;
      }
      const qr = await grabQr(page);
      failures = 0;
      if (qr !== lastQr) {
        lastQr = qr;
        state.qr = qr;
        pushState();
      }
    } catch (err) {
      // сторінка може саме перезавантажуватися — спробуємо на наступному кроці
      failures++;
      if (failures === 3 || failures % 15 === 0) {
        log(`Не вдається отримати QR-код зі сторінки WhatsApp: ${err && err.message ? err.message : err}`, 'error');
      }
    } finally {
      busy = false;
    }
  }, 2000);
}

async function restartClient({ wipeSession = false } = {}) {
  if (restarting) return;
  restarting = true;
  stopLoginWatch();
  stopRequested = true;
  try { await client.destroy(); } catch {}
  if (wipeSession) {
    // Чекаємо, поки старий браузер повністю закриється, і прибираємо сесію самі
    await sleep(3000);
    try {
      await fs.promises.rm(path.join(DIR, '.wwebjs_auth', 'session'), { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
    } catch (err) {
      log(`Не вдалося прибрати стару сесію: ${err.message}`, 'warn');
    }
  }
  Object.assign(state, { status: 'starting', error: null, qr: null, account: null, groups: [] });
  pushState();
  restarting = false;
  createClient();
}

// Виправлення надсилання картинок: у whatsapp-web.js 1.34.7 внутрішнє поле __x_id
// з даних картинки перезаписує ID повідомлення, і WhatsApp видає помилку
// "Data passed to getter must include an id property". Робимо це поле неперелічуваним,
// щоб воно не копіювалося в повідомлення (так само виправлено в майбутній версії бібліотеки).
async function patchMediaSending() {
  try {
    await client.pupPage.evaluate(() => {
      const W = window.WWebJS;
      if (!W || !W.processMediaData || W.__mediaIdPatched) return;
      const original = W.processMediaData;
      W.processMediaData = async (...args) => {
        const data = await original(...args);
        if (data && Object.prototype.hasOwnProperty.call(data, '__x_id')) {
          const value = data.__x_id;
          Object.defineProperty(data, '__x_id', { value, enumerable: false, writable: true, configurable: true });
        }
        return data;
      };
      W.__mediaIdPatched = true;
    });
  } catch (err) {
    log(`Не вдалося застосувати виправлення для картинок: ${err.message}`, 'warn');
  }
}

// Групи беремо напряму зі сховища WhatsApp Web: client.getChats() зламаний після оновлення WhatsApp
async function loadGroups() {
  try {
    const groups = await client.pupPage.evaluate(() => {
      const C = window.Store || window.require('WAWebCollections');
      return C.Chat.getModelsArray()
        .filter((c) => c.id && c.id.server === 'g.us')
        .map((c) => ({
          id: c.id._serialized || `${c.id.user}@g.us`,
          name: c.formattedTitle || c.name || (c.groupMetadata && c.groupMetadata.subject) || '(без назви)',
        }));
    });
    state.groups = groups.sort((a, b) => a.name.localeCompare(b.name, 'uk'));
    log(`Знайдено груп: ${groups.length}`);
  } catch (err) {
    log(`Не вдалося отримати список груп: ${err.message}`, 'error');
  }
}

// ---------- Розсилка ----------
let stopRequested = false;
async function wait(sec) {
  for (let i = 0; i < sec && !stopRequested; i++) await sleep(1000);
}

function startSend({ groupIds, messages, image }) {
  if (state.status !== 'ready') throw new Error('WhatsApp ще не підключено.');
  if (state.sending) throw new Error('Розсилка вже триває.');
  const texts = (Array.isArray(messages) ? messages : []).map((m) => String(m).trim()).filter(Boolean);
  if (!texts.length) throw new Error('Напишіть текст повідомлення.');
  let targets = state.groups.filter((g) => Array.isArray(groupIds) && groupIds.includes(g.id));
  if (!targets.length) throw new Error('Виберіть хоча б одну групу.');

  const remaining = settings.dailyLimit - getStats().count;
  if (remaining <= 0) throw new Error('Денний ліміт вичерпано. Продовжіть завтра.');
  if (targets.length > remaining) {
    log(`Через денний ліміт повідомлення піде лише в ${remaining} груп.`, 'warn');
    targets = targets.slice(0, remaining);
  }

  const media = image && image.data ? new MessageMedia(image.mimetype, image.data, image.filename) : null;
  const { minDelaySec, maxDelaySec } = settings;

  state.sending = true;
  stopRequested = false;
  state.progress = { done: 0, total: targets.length, ok: 0 };
  pushState();
  log(`Починаю розсилку в ${targets.length} груп.`);

  (async () => {
    if (media) await patchMediaSending(); // на випадок, якщо сторінка WhatsApp перезавантажилась
    for (let i = 0; i < targets.length && !stopRequested; i++) {
      const g = targets[i];
      const text = pick(texts);
      try {
        if (media) await client.sendMessage(g.id, media, { caption: text, sendSeen: false });
        else await client.sendMessage(g.id, text, { sendSeen: false });
        state.progress.ok++;
        addSent();
        log(`Надіслано: ${g.name}`, 'ok');
      } catch (err) {
        // Помилка може виникнути і після фактичної відправки, тому повторно не надсилаємо
        log(`Не вдалося: ${g.name} (${err.message}). Перевірте цю групу вручну.`, 'error');
      }
      state.progress.done++;
      pushState();
      if (i < targets.length - 1 && !stopRequested) {
        const d = randInt(minDelaySec, maxDelaySec);
        log(`Пауза ${d} с перед наступною групою…`);
        await wait(d);
      }
    }
    state.sending = false;
    log(stopRequested
      ? `Розсилку зупинено. Надіслано в ${state.progress.ok} груп.`
      : `Готово: надіслано в ${state.progress.ok} з ${state.progress.total} груп.`, 'ok');
    pushState();
  })();
}

// ---------- Вебсервер (доступний лише з цього комп’ютера) ----------
function readBody(req, limit = 25 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('Файл завеликий.')); req.destroy(); }
      else chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); }
      catch { reject(new Error('Некоректний запит.')); }
    });
  });
}
function json(res, code, data) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (req.method === 'GET' && url.pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return fs.createReadStream(path.join(DIR, 'public', 'index.html')).pipe(res);
    }
    if (req.method === 'GET' && url.pathname === '/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      res.write(`event: state\ndata: ${JSON.stringify(publicState())}\n\n`);
      listeners.add(res);
      req.on('close', () => listeners.delete(res));
      return;
    }
    if (req.method !== 'POST') return json(res, 404, { error: 'Не знайдено' });

    const body = await readBody(req);
    switch (url.pathname) {
      case '/api/settings':
        settings = sanitizeSettings({ ...settings, ...body });
        writeJson(SETTINGS_FILE, settings);
        return json(res, 200, { settings });
      case '/api/refresh':
        if (state.status !== 'ready') throw new Error('WhatsApp ще не підключено.');
        await loadGroups();
        pushState();
        return json(res, 200, { ok: true });
      case '/api/send':
        startSend(body);
        return json(res, 200, { ok: true });
      case '/api/stop':
        stopRequested = true;
        log('Зупиняю розсилку…', 'warn');
        return json(res, 200, { ok: true });
      case '/api/logout':
        if (state.sending) throw new Error('Спочатку зупиніть розсилку.');
        log('Виходжу з акаунта…');
        try { await client.logout(); } catch {}
        await restartClient({ wipeSession: true });
        return json(res, 200, { ok: true });
      default:
        return json(res, 404, { error: 'Не знайдено' });
    }
  } catch (err) {
    return json(res, 400, { error: err.message });
  }
});

function openBrowser() {
  const link = `http://localhost:${PORT}`;
  const cmd = process.platform === 'win32' ? `start "" "${link}"` : process.platform === 'darwin' ? `open "${link}"` : `xdg-open "${link}"`;
  exec(cmd);
}

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.log('Програма вже запущена. Відкриваю її сторінку в браузері.');
    openBrowser();
    setTimeout(() => process.exit(0), 1000);
  } else {
    console.error(err);
    process.exit(1);
  }
});

// Непередбачені помилки бібліотеки не повинні закривати програму
process.on('unhandledRejection', (err) => {
  const msg = err && err.message ? err.message : String(err);
  if (/EBUSY|EPERM/.test(msg)) return; // файли сесії, які ще тримає браузер, — не критично
  log(`Внутрішня помилка: ${msg}`, 'warn');
});
process.on('uncaughtException', (err) => {
  log(`Внутрішня помилка: ${err && err.message ? err.message : err}`, 'warn');
});

try { fs.rmSync(path.join(DIR, '.wwebjs_cache'), { recursive: true, force: true }); } catch {}

server.listen(PORT, '127.0.0.1', () => {
  console.log(`Програма працює: http://localhost:${PORT}`);
  console.log('Не закривайте це вікно, поки користуєтеся розсилкою.');
  openBrowser();
  createClient();
});
