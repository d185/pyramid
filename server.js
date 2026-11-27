'use strict';
/*
 * Pyramid — сервер комнаты.
 * Делает три вещи: раздаёт статику и треки, служит точкой обмена для WebRTC
 * и держит единые часы, по которым оба устройства заводят музыку.
 * Сам звук через сервер НЕ идёт: голос — напрямую peer-to-peer,
 * музыка — локальный файл у каждого, синхронизированный по времени.
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 8080;
const ROOT = __dirname;
const PUBLIC = path.join(ROOT, 'public');
const TRACKS = path.join(ROOT, 'tracks');

/* ---------- фонотека: каждая подпапка в tracks — своя группа ---------- */
const TRACK_DIRS = [path.join(ROOT, 'tracks'), path.join(ROOT, 'track')];
for (const d of TRACK_DIRS) if (!fs.existsSync(d)) { try { fs.mkdirSync(d, { recursive: true }); } catch (e) { } }

/* Проверка содержимого: браузер сообщает «не тот формат» и тогда, когда
   вместо звука получает что-то другое. Смотрим первые байты файла и
   говорим прямо, что внутри. */
const sniffCache = new Map();
function sniff(file) {
  let st;
  try { st = fs.statSync(file); } catch (e) { return { bad: 'missing' }; }
  const key = file + ':' + st.size + ':' + st.mtimeMs;
  if (sniffCache.has(key)) return sniffCache.get(key);
  let res = { size: st.size };
  if (st.size === 0) res.bad = 'empty';
  else {
    const b = Buffer.alloc(Math.min(64, st.size));
    try { const fd = fs.openSync(file, 'r'); fs.readSync(fd, b, 0, b.length, 0); fs.closeSync(fd); } catch (e) { }
    const txt = b.toString('latin1');
    if (txt.startsWith('version https://git-lfs')) res.bad = 'lfs';
    else if (/^\s*</.test(txt)) res.bad = 'html';
    else if (txt.startsWith('ID3') || (b[0] === 0xFF && (b[1] & 0xE0) === 0xE0)) res.kind = 'mp3';
    else if (txt.slice(4, 8) === 'ftyp') res.kind = 'm4a';
    else if (txt.startsWith('RIFF')) res.kind = 'wav';
    else if (txt.startsWith('OggS')) res.kind = 'ogg';
    else if (txt.startsWith('fLaC')) res.kind = 'flac';
    else if (txt.startsWith('FORM')) res.kind = 'aiff';
    else res.bad = 'unknown';
    if (!res.bad && st.size < 4096) res.bad = 'tiny';
  }
  sniffCache.set(key, res);
  return res;
}

function listTracks() {
  const out = [];
  for (const base of TRACK_DIRS) {
    if (!fs.existsSync(base)) continue;
    const rel = path.basename(base);
    let entries = [];
    try { entries = fs.readdirSync(base, { withFileTypes: true }); } catch (e) { continue; }
    for (const e of entries) {
      if (e.isDirectory()) {
        let files = [];
        try { files = fs.readdirSync(path.join(base, e.name)); } catch (err) { continue; }
        files.filter(f => AUDIO_RE.test(f)).forEach(f => {
          const info = sniff(path.join(base, e.name, f));
          out.push({
            id: rel + '/' + e.name + '/' + f,
            title: f.replace(/\.[^.]+$/, '').replace(/[-_]/g, ' '),
            url: '/tracks/' + encodeURIComponent(rel) + '/' + encodeURIComponent(e.name) + '/' + encodeURIComponent(f),
            group: e.name, size: info.size || 0, bad: info.bad || null
          });
        });
      } else if (AUDIO_RE.test(e.name)) {
        const info = sniff(path.join(base, e.name));
        out.push({
          id: rel + '/' + e.name,
          title: e.name.replace(/^[a-z0-9]{7,12}-/, '').replace(/\.[^.]+$/, ''),
          url: '/tracks/' + encodeURIComponent(rel) + '/' + encodeURIComponent(e.name),
          group: 'upload', size: info.size || 0, bad: info.bad || null
        });
      }
    }
  }
  return out;
}

/* куда класть присланный файл */
const UPLOAD_DIR = path.join(ROOT, 'tracks');

/* ---------- статика ---------- */
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.mp3': 'audio/mpeg', '.mpga': 'audio/mpeg', '.mp2': 'audio/mpeg',
  '.m4a': 'audio/mp4', '.m4b': 'audio/mp4', '.mp4': 'audio/mp4', '.aac': 'audio/aac',
  '.adts': 'audio/aac', '.wav': 'audio/wav', '.wave': 'audio/wav',
  '.aif': 'audio/aiff', '.aiff': 'audio/aiff', '.aifc': 'audio/aiff', '.caf': 'audio/x-caf',
  '.flac': 'audio/flac', '.ogg': 'audio/ogg', '.oga': 'audio/ogg', '.opus': 'audio/ogg',
  '.weba': 'audio/webm', '.webm': 'audio/webm', '.amr': 'audio/amr',
  '.wma': 'audio/x-ms-wma', '.3gp': 'audio/3gpp', '.alac': 'audio/mp4'
};

/* Всё, что похоже на звук. Открыть файл в итоге должен браузер:
   Safari не умеет ogg и opus, Chrome не умеет alac и wma.
   Поэтому берём файл любой, а о неудаче честно сообщаем в комнату. */
const AUDIO_RE = /\.(mp3|mpga|mp2|m4a|m4b|mp4|aac|adts|wav|wave|aif|aiff|aifc|caf|flac|ogg|oga|opus|weba|webm|amr|wma|alac|3gp)$/i;

/* Отдача файла с поддержкой кусков (HTTP Range).
   Без неё Safari отказывается играть звук, а перемотка не может прыгнуть
   в середину трека: плеер просит «байты с такого-то», а получал весь файл
   с начала. Отсюда были ложные «нужен другой формат», остановка на +15
   и заикание у гостя. */
function serveFile(res, file, req) {
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404); return res.end('нет такого файла'); }
    const type = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
    const isMedia = /^audio\//.test(type);
    // библиотека трёхмерной графики не меняется никогда — пусть лежит в памяти браузера
    const cache = isMedia ? 'public, max-age=86400'
      : path.basename(file) === 'three.min.js' ? 'public, max-age=31536000, immutable' : 'no-cache';
    const head = req && req.method === 'HEAD';
    const range = req && req.headers.range;

    if (range && isMedia) {
      const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
      let start, end;
      if (m && m[1] === '' && m[2] !== '') {          // «последние N байт»
        start = Math.max(0, st.size - parseInt(m[2], 10)); end = st.size - 1;
      } else if (m) {
        start = m[1] === '' ? 0 : parseInt(m[1], 10);
        end = m[2] === '' ? st.size - 1 : Math.min(parseInt(m[2], 10), st.size - 1);
      }
      if (!m || isNaN(start) || isNaN(end) || start > end || start >= st.size) {
        res.writeHead(416, { 'Content-Range': 'bytes */' + st.size });
        return res.end();
      }
      res.writeHead(206, {
        'Content-Type': type, 'Content-Length': end - start + 1,
        'Content-Range': 'bytes ' + start + '-' + end + '/' + st.size,
        'Accept-Ranges': 'bytes', 'Cache-Control': cache
      });
      if (head) return res.end();
      return fs.createReadStream(file, { start, end }).pipe(res);
    }

    res.writeHead(200, {
      'Content-Type': type, 'Content-Length': st.size,
      'Accept-Ranges': isMedia ? 'bytes' : 'none', 'Cache-Control': cache
    });
    if (head) return res.end();
    fs.createReadStream(file).pipe(res);
  });
}

/* Родное приложение открывает страницу из своей оболочки (capacitor://localhost
   на айфоне, http://localhost на андроиде) и ходит к нам как на чужой домен.
   Разрешаем это для данных и звука; для звука ещё и запросы кусками. */
function cors(req, res) {
  const origin = req.headers.origin || '';
  if (!/^(capacitor|ionic):\/\/localhost$|^https?:\/\/localhost(:\d+)?$/.test(origin)) return;
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, HEAD, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Range, Content-Type');
  res.setHeader('Access-Control-Expose-Headers', 'Content-Range, Accept-Ranges, Content-Length');
  res.setHeader('Access-Control-Max-Age', '86400');
}

const server = http.createServer((req, res) => {
  cors(req, res);
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  const url = new URL(req.url, 'http://x');
  const p = decodeURIComponent(url.pathname);

  if (p === '/healthz') { res.writeHead(200); return res.end('ok'); }

  if (p === '/api/config') {
    /* Пароли ретранслятора по открытому адресу больше не раздаются: любой, кто
       знал адрес, мог тратить чужой трафик TURN. Их получает только участник
       комнаты — в приветствии по сокету. Здесь остаётся общедоступный STUN. */
    iceFor(2500).then(ice => {
      res.writeHead(200, { 'Content-Type': MIME['.json'], 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ iceServers: publicIce(ice), hasTurn: hasTurn(ice) }));
    });
    return;
  }

  if (p === '/api/rooms') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({ rooms: [...rooms.values()].filter(r => r.peers.size).length }));
  }
  if (p === '/api/tracks') {
    res.writeHead(200, { 'Content-Type': MIME['.json'] });
    return res.end(JSON.stringify(listTracks()));
  }

  if (p === '/api/upload' && req.method === 'POST') {
    const given = (url.searchParams.get('name') || 'upload').slice(-90);
    let ext = (given.match(/\.[A-Za-z0-9]{1,5}$/) || [''])[0].toLowerCase();
    let base = given.slice(0, given.length - ext.length).replace(/[^\wА-Яа-яЁё .\-]/g, '_').trim() || 'трек';
    // iPhone иногда отдаёт файл без расширения — тогда считаем его mp4-аудио
    if (!ext || !AUDIO_RE.test('x' + ext)) ext = ext && MIME[ext] ? ext : '.m4a';
    const name = Date.now().toString(36) + '-' + base + ext;
    const dest = path.join(UPLOAD_DIR, name);
    const out = fs.createWriteStream(dest);
    let size = 0, tooBig = false;
    req.on('data', c => { size += c.length; if (size > 80e6) { tooBig = true; req.destroy(); } });
    req.on('aborted', () => { out.destroy(); fs.existsSync(dest) && fs.unlinkSync(dest); });
    req.pipe(out);
    out.on('error', () => { res.writeHead(500); res.end('не смог сохранить'); });
    out.on('finish', () => {
      if (tooBig) { fs.existsSync(dest) && fs.unlinkSync(dest); res.writeHead(413); return res.end('файл больше 80 МБ'); }
      if (!size) { fs.existsSync(dest) && fs.unlinkSync(dest); res.writeHead(400); return res.end('пустой файл'); }
      console.log('принят файл', name, Math.round(size / 1e6) + ' МБ');
      broadcastAll({ type: 'tracks', tracks: listTracks() });
      res.writeHead(200, { 'Content-Type': MIME['.json'] });
      res.end(JSON.stringify({ id: name, title: base }));
    });
    return;
  }

  if (p === '/api/fetch' && req.method === 'POST') {
    const raw = url.searchParams.get('url') || '';
    let target;
    try { target = new URL(raw); } catch (e) { res.writeHead(400); return res.end('это не ссылка'); }
    if (!/^https?:$/.test(target.protocol)) { res.writeHead(400); return res.end('нужна ссылка http или https'); }
    // не пускаем сервер стучаться внутрь себя и в локальную сеть
    if (/^(localhost|0\.0\.0\.0|\[?::1\]?|10\.|127\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/i.test(target.hostname)) {
      res.writeHead(400); return res.end('такой адрес недоступен');
    }
    fetch(target.href, { redirect: 'follow' }).then(async r => {
      if (!r.ok) { res.writeHead(502); return res.end('источник ответил ' + r.status); }
      const len = +(r.headers.get('content-length') || 0);
      if (len > 80e6) { res.writeHead(413); return res.end('файл больше 80 МБ'); }
      const buf = Buffer.from(await r.arrayBuffer());
      if (buf.length > 80e6) { res.writeHead(413); return res.end('файл больше 80 МБ'); }
      let base = decodeURIComponent(target.pathname.split('/').pop() || 'track');
      let ext = (base.match(/\.[A-Za-z0-9]{1,5}$/) || [''])[0].toLowerCase();
      base = base.slice(0, base.length - ext.length).replace(/[^\wА-Яа-яЁё .\-]/g, '_').trim() || 'track';
      if (!ext || !AUDIO_RE.test('x' + ext)) {
        const ct = (r.headers.get('content-type') || '').split(';')[0];
        ext = Object.keys(MIME).find(k => MIME[k] === ct) || '.mp3';
      }
      const name = Date.now().toString(36) + '-' + base + ext;
      fs.writeFileSync(path.join(UPLOAD_DIR, name), buf);
      console.log('скачан по ссылке', name, Math.round(buf.length / 1e6) + ' МБ');
      broadcastAll({ type: 'tracks', tracks: listTracks() });
      res.writeHead(200, { 'Content-Type': MIME['.json'] });
      res.end(JSON.stringify({ id: name, title: base }));
    }).catch(e => { res.writeHead(502); res.end('не смог забрать файл'); });
    return;
  }

  if (p.startsWith('/tracks/')) {
    const parts = p.slice(8).split('/').filter(Boolean).map(x => path.basename(x));
    if (!parts.length) { res.writeHead(404); return res.end('нет файла'); }
    const base = parts[0] === 'track' || parts[0] === 'tracks'
      ? path.join(ROOT, parts.shift()) : path.join(ROOT, 'tracks');
    return serveFile(res, path.join(base, ...parts), req);
  }

  const file = p === '/' ? path.join(PUBLIC, 'index.html') : path.join(PUBLIC, path.normalize(p).replace(/^(\.\.[/\\])+/, ''));
  serveFile(res, file, req);
});

/* ---------- TURN: ретранслятор для звонков между разными сетями ----------
   Два телефона в разных сетях, особенно на мобильном интернете, почти никогда
   не соединяются напрямую. TURN пересылает звук, когда прямой канал закрыт.
   Бесплатно: Open Relay от Metered, 20 ГБ в месяц.
   Ключ хранится только здесь, в переменных окружения, и в браузер не попадает. */
let iceCache = null, iceCacheAt = 0;

/* Metered показывает настройки как кусок кода на JavaScript, а не как строгий JSON:
   ключи без кавычек, одинарные кавычки, запятые в конце. Принимаем любой вариант —
   хоть весь фрагмент целиком, хоть только массив. */
function parseIceText(text) {
  if (!text) return null;
  const start = text.indexOf('[');
  if (start < 0) return null;
  let depth = 0, end = -1;
  for (let i = start; i < text.length; i++) {
    if (text[i] === '[') depth++;
    else if (text[i] === ']' && --depth === 0) { end = i; break; }
  }
  if (end < 0) return null;
  let body = text.slice(start, end + 1)
    .replace(/\/\/[^\n]*/g, '')                            // комментарии
    .replace(/'([^']*)'/g, (m, v) => JSON.stringify(v))      // одинарные кавычки
    .replace(/([{,]\s*)([A-Za-z_][A-Za-z0-9_]*)\s*:/g, '$1"$2":')  // ключи без кавычек
    .replace(/,\s*([}\]])/g, '$1');                          // запятые в конце
  try {
    const arr = JSON.parse(body);
    return Array.isArray(arr) && arr.length ? arr : null;
  } catch (e) { return null; }
}

async function getIceServers() {
  /* Cloudflare Realtime TURN: 1000 ГБ в месяц бесплатно, 330 точек по миру,
     подключение к ближайшей. Сервер сам берёт у Cloudflare свежие пароли по
     ключу приложения; ключ в браузер не уходит. */
  if (process.env.CF_TURN_KEY_ID && process.env.CF_TURN_API_TOKEN) {
    /* Пароль живёт сутки, обновляем каждые 12 часов: выданному участнику паролю
       остаётся жить не меньше полусуток, и долгая встреча не упрётся в срок. */
    if (iceCache && Date.now() - iceCacheAt < 12 * 3600e3) return iceCache;
    try {
      const r = await fetch('https://rtc.live.cloudflare.com/v1/turn/keys/' + encodeURIComponent(process.env.CF_TURN_KEY_ID) + '/credentials/generate-ice-servers', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer ' + process.env.CF_TURN_API_TOKEN, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ttl: 86400 })
      });
      const j = r.ok ? await r.json() : null;
      let list = j && j.iceServers;
      if (list && !Array.isArray(list)) list = [list];
      if (list && list.length) { iceCache = list; iceCacheAt = Date.now(); return list; }
      console.log('Cloudflare TURN ответил', r.status, '— проверьте ключ и токен');
    } catch (e) { console.log('Cloudflare TURN недоступен:', e.message); }
  }
  // вариант 0: настройки из панели Metered вставлены целиком
  const pasted = parseIceText(process.env.ICE_SERVERS);
  if (pasted) return pasted;

  const base = [{ urls: (process.env.STUN_URL || 'stun:stun.l.google.com:19302').split(',') }];
  // вариант 0б: полный адрес запроса из кнопки Show API Key
  if (process.env.METERED_URL) {
    if (iceCache && Date.now() - iceCacheAt < 3600e3) return iceCache;
    try {
      const r = await fetch(process.env.METERED_URL);
      const list = r.ok ? await r.json() : null;
      if (Array.isArray(list) && list.length) { iceCache = list; iceCacheAt = Date.now(); return list; }
      console.log('Metered ответил', r.status);
    } catch (e) { console.log('Metered недоступен:', e.message); }
  }
  // вариант 1: Metered выдаёт свежие пароли по ключу
  if (process.env.METERED_APP && process.env.METERED_KEY) {
    if (iceCache && Date.now() - iceCacheAt < 3600e3) return iceCache;
    try {
      const u = 'https://' + process.env.METERED_APP + '.metered.live/api/v1/turn/credentials?apiKey='
        + encodeURIComponent(process.env.METERED_KEY);
      const r = await fetch(u);
      if (r.ok) {
        const list = await r.json();
        if (Array.isArray(list) && list.length) {
          iceCache = base.concat(list); iceCacheAt = Date.now();
          return iceCache;
        }
      }
      console.log('Metered ответил', r.status, '— звонки пойдут без ретранслятора');
    } catch (e) { console.log('Metered недоступен:', e.message); }
  }
  // вариант 2: адрес и пароль заданы вручную
  if (process.env.TURN_URL) {
    base.push({
      urls: process.env.TURN_URL.split(','),
      username: process.env.TURN_USER || '',
      credential: process.env.TURN_PASS || ''
    });
  }
  return base;
}

const hasTurn = ice => ice.some(x => String(x.urls).includes('turn'));
const publicIce = ice => ice.filter(x => !x.username && !x.credential);
const STUN_ONLY = [{ urls: (process.env.STUN_URL || 'stun:stun.l.google.com:19302').split(',') }];
/* Настройки связи без долгого ожидания: если поставщик TURN задумался, вход в
   комнату не должен висеть — отдаём то, что есть, свежие дойдут следующим запросом. */
function iceFor(timeoutMs) {
  return Promise.race([
    getIceServers().catch(() => iceCache || STUN_ONLY),
    new Promise(r => setTimeout(() => r(iceCache || STUN_ONLY), timeoutMs))
  ]);
}

/* ---------- комнаты ---------- */
const wss = new WebSocketServer({ server });
const rooms = new Map();

/* В комнате двое. Третий, открывший ту же ссылку, раньше ломал звонок обоим:
   сигналы связи рассылались всем подряд. Теперь он получает вежливый отказ. */
const MAX_PEERS = +process.env.MAX_PEERS || 2;
/* Сколько сервер держит место за участником, у которого пропал сокет. Сокет на
   телефоне рвётся постоянно — сменилась сеть, экран погас, пришло сообщение, — а
   голос идёт напрямую и от сокета не зависит. Раньше каждый такой обрыв выглядел
   как «ушёл и пришёл новый»: звонок рвался, музыка вставала. Теперь собеседник
   этого не замечает, если участник вернулся за это время. */
const HOLD = +process.env.PEER_HOLD_MS || 15000;
/* Сколько тишины от участника считать потерей связи (он шлёт часы каждые 2 с) */
const GHOST = +process.env.PEER_GHOST_MS || 10000;

function getRoom(id) {
  if (!rooms.has(id)) {
    rooms.set(id, {
      id, peers: new Map(), masterId: null, masterKey: '', masterLeftAt: 0,
      state: { trackId: null, playing: false, paused: false, offset: 0, startAt: 0, firstReadyAt: 0, style: 'green' },
      chat: []
    });
  }
  return rooms.get(id);
}

function send(ws, obj) { if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj)); }
/* Участник, которому ещё не ушло приветствие, рассылок не получает: иначе список
   комнаты обгонял приветствие, и клиент не знал собственного номера. */
function broadcast(room, obj, except) {
  for (const [id, p] of room.peers) if (id !== except && !p.pending) send(p.ws, obj);
}
function broadcastAll(obj) { for (const room of rooms.values()) broadcast(room, obj); }

function peersInfo(room) {
  return [...room.peers.entries()].map(([id, p]) => ({
    id, name: p.name, role: id === room.masterId ? 'master' : 'guest', away: !p.ws
  }));
}

/* Сколько комната ждёт Мастера, если у него оборвалась связь. Вышел сам —
   комната закрывается сразу; пропал — музыка встаёт, и через это время
   гость тоже уходит на главную. Пять минут: столько длится обычный телефонный
   разговор, из-за которого Мастер и пропадает чаще всего. */
const GRACE = +process.env.MASTER_GRACE_MS || 300000;

/* Комната закрыта: всем оставшимся — сообщение «закрыто» (приложение само
   уходит на главную), потом соединения рвём, а комнату стираем. */
function closeRoom(room, reason) {
  if (rooms.get(room.id) === room) rooms.delete(room.id);
  broadcast(room, { type: 'closed', reason });
  const left = [...room.peers.values()];
  room.peers.clear();
  room.state.playing = false;
  left.forEach(p => clearTimeout(p.awayTimer));
  setTimeout(() => left.forEach(p => { try { p.ws && p.ws.close(); } catch (e) { } }), 200);
}

/* Музыка встаёт там, где остановилась: у гостя она больше не должна играть.
   auto — паузу поставил сервер, потому что пропал Мастер: когда он вернётся,
   музыка продолжится сама, нажимать ничего не надо. */
function pauseRoom(room, auto) {
  const st = room.state;
  if (!st.trackId) return;
  const was = st.playing;
  if (st.playing) st.offset = Math.max(0, st.offset + Math.max(0, Date.now() - st.startAt) / 1000);
  st.playing = false; st.paused = true; st.startAt = 0; st.firstReadyAt = 0;
  st.autoPaused = !!auto && was;
  broadcast(room, { type: 'paused', offset: st.offset });
}

/* Участник ушёл насовсем. Мастер пропал — ждём его возвращения GRACE, потом закрываем комнату */
function dropPeer(room, id) {
  const gone = room.peers.get(id);
  if (!gone) return;
  clearTimeout(gone.awayTimer);
  room.peers.delete(id);
  if (room.masterId === id) {
    room.masterId = null; room.masterLeftAt = Date.now();
    if (room.peers.size) {
      pauseRoom(room, true);
      broadcast(room, { type: 'master-away', graceMs: GRACE });
      setTimeout(() => {
        if (rooms.get(room.id) === room && !room.masterId && room.peers.size &&
            Date.now() - room.masterLeftAt >= GRACE - 50) closeRoom(room, 'master-gone');
      }, GRACE + 100);
    }
  }
  if (!room.peers.size) { setTimeout(() => { if (!room.peers.size && rooms.get(room.id) === room) rooms.delete(room.id); }, 120000); return; }
  /* Сначала «ушёл такой-то», потом новый список — и всегда с номером ушедшего.
     Клиент закрывает звонок, только если ушёл именно его собеседник: раньше
     запоздавшее «ушёл» от старого сокета рвало уже новый звонок у обоих. */
  broadcast(room, { type: 'peer-left', id });
  broadcast(room, { type: 'peers', peers: peersInfo(room), masterId: room.masterId });
  maybeStart(room);
}

/* Сокет пропал, но место за участником остаётся на HOLD: вернётся с той же
   страницы — получит прежний номер, и для собеседника ничего не случится. */
function markAway(room, id) {
  const p = room.peers.get(id);
  if (!p || !p.ws) return;
  p.ws = null; p.awaySince = Date.now();
  if (p.speaking) { p.speaking = false; broadcast(room, { type: 'speaking', id, on: false }, id); }
  clearTimeout(p.awayTimer);
  p.awayTimer = setTimeout(() => { if (room.peers.get(id) === p && !p.ws) dropPeer(room, id); }, HOLD);
  broadcast(room, { type: 'peers', peers: peersInfo(room), masterId: room.masterId }, id);
  maybeStart(room);
}

/* Призраки: соединение на мобильной сети рвётся незаметно для сервера, и участник
   остаётся в комнате, никогда не отвечая «готов». Без этой чистки ни один трек
   не мог начаться — он ждал призрака. */
setInterval(() => {
  const now = Date.now();
  for (const room of rooms.values())
    for (const [id, p] of [...room.peers.entries()])
      if (p.ws && now - (p.seen || 0) > GHOST) { const w = p.ws; markAway(room, id); try { w.terminate(); } catch (e) { } }
}, 2500);

function maybeStart(room) {
  const st = room.state;
  if (!st.trackId || st.playing || st.paused || !room.masterId) return;   // на паузе и без Мастера музыку не запускаем
  const peers = [...room.peers.values()].filter(p => p.ws);               // тех, кто без связи, не ждём
  if (!peers.length) return;
  const ready = peers.filter(p => p.ready === st.trackId);
  if (!ready.length) return;
  // ждём всех, но не дольше 8 секунд: опоздавший подключится с нужного места
  if (ready.length < peers.length) {
    if (!st.firstReadyAt) { st.firstReadyAt = Date.now(); setTimeout(() => maybeStart(room), 8200); }
    if (Date.now() - st.firstReadyAt < 8000) return;
  }
  st.firstReadyAt = 0;
  st.startAt = Date.now() + 500;      // запас на доставку команды
  st.playing = true;
  broadcast(room, { type: 'play', startAt: st.startAt, offset: st.offset, trackId: st.trackId });
}

wss.on('connection', ws => {
  let room = null, selfId = null;

  ws.on('message', data => {
    let m; try { m = JSON.parse(data); } catch (e) { return; }

    /* часы: отвечаем как можно быстрее и без обработки */
    if (m.type === 'ping') {
      const p = room && room.peers.get(selfId);
      if (p && p.ws === ws) p.seen = Date.now();
      return send(ws, { type: 'pong', t0: m.t0, t1: Date.now() });
    }

    if (m.type === 'hello') {
      if (room && selfId) return;                       // второе приветствие по тому же сокету
      const r = getRoom(String(m.room || 'main').slice(0, 64));
      const key = String(m.key || '').slice(0, 64);
      const sid = String(m.sid || '').slice(0, 64);     // номер открытой страницы: живёт до её закрытия
      const name = String(m.name || 'Гость').slice(0, 40);
      let id = null, resumed = false;

      /* 1. Вернулась та же страница (сокет оборвался и поднялся заново). Номер
            участника прежний: собеседник не видит ни ухода, ни прихода, звонок
            между телефонами продолжает жить. */
      if (sid) for (const [pid, p] of r.peers) if (p.sid === sid && p.key === key) { id = pid; break; }
      if (id) {
        const p = r.peers.get(id), old = p.ws;
        clearTimeout(p.awayTimer); p.awayTimer = null;
        p.ws = ws; p.seen = Date.now(); p.awaySince = 0; p.name = name; p.pending = true;
        if (old && old !== ws) { try { old.terminate(); } catch (e) { } }   // прежний сокет — призрак
        resumed = true;
      } else {
        /* 2. То же устройство, но страница другая: её перезагрузили или открыли во
              второй вкладке. Прежняя запись уходит сразу, без минуты ожидания. */
        for (const [pid, p] of [...r.peers.entries()]) if (key && p.key === key) {
          const w = p.ws;
          send(w, { type: 'closed', reason: 'elsewhere' });
          clearTimeout(p.awayTimer); r.peers.delete(pid);
          if (r.masterId === pid) r.masterId = null;    // роль вернётся по ключу тремя строками ниже
          broadcast(r, { type: 'peer-left', id: pid });
          if (w) setTimeout(() => { try { w.close(); } catch (e) { } }, 200);
        }
        /* 3. Комната на двоих, и оба места заняты */
        if (r.peers.size >= MAX_PEERS) {
          send(ws, { type: 'full' });
          setTimeout(() => { try { ws.close(); } catch (e) { } }, 200);
          return;
        }
        id = crypto.randomBytes(6).toString('hex');
        r.peers.set(id, { ws, name, ready: null, speaking: false, key, sid, seen: Date.now(), awaySince: 0, awayTimer: null, pending: true });
      }
      room = r; selfId = id;

      /* Роль Мастера привязана к устройству, а не к соединению. Мастер отправляет
         приглашение, переключается в Сообщения — Safari рвёт соединение. Раньше
         роль в ту же секунду уходила первому оставшемуся. Теперь Мастер, вернувшись
         с тем же ключом, получает роль обратно, а без него она ждёт его GRACE. */
      if (key && room.masterKey === key) {
        room.masterId = selfId; room.masterLeftAt = 0;
      } else if (!room.masterId && (!room.masterKey || !room.masterLeftAt || Date.now() - room.masterLeftAt > GRACE)) {
        room.masterId = selfId; room.masterKey = key;  // первый вошёл — тот и Мастер
        if (m.style) room.state.style = m.style;       // и он же выбирает комнату
      }
      /* Мастер вернулся, а музыку останавливал сервер — она продолжится сама,
         как только Мастер доложит, что трек у него готов. */
      const st0 = room.state;
      if (room.masterId === selfId && st0.autoPaused) { st0.autoPaused = false; st0.paused = false; st0.firstReadyAt = 0; }

      const mine = room, myId = selfId;
      iceFor(2500).then(ice => {
        const p = mine.peers.get(myId);
        if (!p || p.ws !== ws) return;                  // пока ждали настройки связи, сокет сменился
        p.pending = false;
        send(ws, {
          type: 'welcome', selfId: myId, resumed, room: mine.id,
          masterId: mine.masterId, peers: peersInfo(mine),
          state: mine.state, tracks: listTracks(), chat: mine.chat.slice(-50), serverTime: Date.now(),
          iceServers: ice, hasTurn: hasTurn(ice)
        });
        broadcast(mine, { type: 'peers', peers: peersInfo(mine), masterId: mine.masterId }, myId);
        maybeStart(mine);
      });
      return;
    }

    if (!room || !selfId) return;
    const meNow = room.peers.get(selfId);
    if (!meNow || meNow.ws !== ws) return;              // сокет уже заменён новым — его сообщения не в счёт
    meNow.seen = Date.now();
    const isMaster = room.masterId === selfId;
    const st = room.state;

    switch (m.type) {
      /* обмен SDP и кандидатами — сервер только пересылает */
      case 'signal':
        broadcast(room, { type: 'signal', from: selfId, data: m.data }, selfId);
        break;

      case 'style':
        if (!isMaster) return;
        st.style = m.style;
        broadcast(room, { type: 'style', style: st.style }, selfId);
        break;

      /* свежие настройки связи: клиент просит их перед пересборкой звонка в долгой встрече */
      case 'ice':
        iceFor(2500).then(ice => send(ws, { type: 'ice', iceServers: ice, hasTurn: hasTurn(ice) }));
        break;

      case 'select':
        if (!isMaster) return;
        st.autoPaused = false;
        st.trackId = m.trackId; st.offset = 0; st.playing = false; st.paused = false; st.startAt = 0; st.firstReadyAt = 0;
        for (const p of room.peers.values()) p.ready = null;
        broadcast(room, { type: 'load', trackId: st.trackId, offset: 0 });
        break;

      case 'ended':
        if (!isMaster) return;
        st.autoPaused = false;
        st.playing = false; st.paused = true; st.offset = 0; st.startAt = 0;   // дослушали: само не начнётся
        break;

      case 'ready': {
        const me = room.peers.get(selfId);
        if (me) me.ready = m.trackId;
        broadcast(room, { type: 'readyState', id: selfId, trackId: m.trackId });
        maybeStart(room);
        break;
      }

      case 'pause':
        if (!isMaster) return;
        st.autoPaused = false;
        st.offset = Math.max(0, +m.offset || 0);
        st.playing = false; st.paused = true;
        broadcast(room, { type: 'paused', offset: st.offset });
        break;

      case 'resume':
        if (!isMaster) return;
        st.autoPaused = false;
        st.playing = false; st.paused = false;
        maybeStart(room);
        break;

      case 'seek': {
        if (!isMaster) return;
        st.autoPaused = false;
        st.offset = Math.max(0, +m.offset || 0);
        st.playing = false; st.paused = false;
        st.startAt = Date.now() + 250;
        st.playing = true;
        broadcast(room, { type: 'play', startAt: st.startAt, offset: st.offset, trackId: st.trackId });
        break;
      }

      case 'speaking': {
        const me = room.peers.get(selfId);
        if (me) me.speaking = !!m.on;
        broadcast(room, { type: 'speaking', id: selfId, on: !!m.on }, selfId);
        break;
      }

      case 'note': {
        const who = room.peers.get(selfId)?.name || '?';
        broadcast(room, { type: 'note', from: who, id: selfId, text: String(m.text || '').slice(0, 200) });
        break;
      }

      case 'chat': {
        const msg = { from: room.peers.get(selfId)?.name || '?', id: selfId, text: String(m.text || '').slice(0, 500), at: Date.now() };
        room.chat.push(msg); if (room.chat.length > 200) room.chat.shift();
        broadcast(room, { type: 'chat', msg });
        break;
      }

      case 'leave':
        // Мастер вышел сам: комната закрывается для всех сразу.
        // Гость вышел сам: место освобождается сразу, без ожидания возврата.
        if (isMaster) closeRoom(room, 'master-left'); else dropPeer(room, selfId);
        break;

      /* Страницу закрывают (вкладка, перезагрузка). Ждать возврата незачем:
         Мастер — музыка встаёт и идёт отсчёт GRACE, гость — просто уходит. */
      case 'bye':
        dropPeer(room, selfId);
        break;

      case 'transfer': {
        if (!isMaster) return;
        const other = [...room.peers.keys()].find(id => id !== selfId);
        if (other) {
          room.masterId = other; room.masterLeftAt = 0;
          room.masterKey = room.peers.get(other).key;   // иначе прежний Мастер по ключу забрал бы роль обратно
          broadcast(room, { type: 'peers', peers: peersInfo(room), masterId: room.masterId });
        }
        break;
      }
    }
  });

  /* Сокет закрылся. Если он всё ещё числится за участником — место держим HOLD;
     если его уже заменил новый сокет той же страницы, делать нечего. */
  ws.on('close', () => {
    if (!room || !selfId) return;
    const p = room.peers.get(selfId);
    if (p && p.ws === ws) markAway(room, selfId);
  });
  ws.on('error', () => { });
});

process.on('SIGTERM', () => {
  console.log('получен SIGTERM, закрываюсь');
  for (const room of rooms.values()) broadcast(room, { type: 'bye' });
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000);
});

server.listen(PORT, () => {
  console.log('Pyramid слушает http://localhost:' + PORT);
  const broken = listTracks().filter(t => t.bad);
  if (broken.length) console.log('ФАЙЛЫ НЕ ЯВЛЯЮТСЯ ЗВУКОМ:', broken.map(t => t.id + ' (' + t.bad + ')').join(', '));
  if (process.env.ICE_SERVERS && !parseIceText(process.env.ICE_SERVERS))
    console.log('ICE_SERVERS задан, но не разобрался — проверьте, что скопирован весь массив');
  if (!process.env.TURN_URL && !process.env.METERED_KEY && !process.env.METERED_URL && !process.env.CF_TURN_KEY_ID && !parseIceText(process.env.ICE_SERVERS))
    console.log('TURN не настроен: звонки между телефонами в разных сетях не соединятся. См. DEPLOY.md');
  else console.log('TURN настроен');
});
