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
const zlib = require('zlib');
const { pipeline } = require('stream');
const { WebSocketServer } = require('ws');
const { download } = require('./safe-fetch');
const trackIndex = require('./track-index');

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
    else if (txt.startsWith('caff')) res.kind = 'caf';
    else if (txt.startsWith('#!AMR')) res.kind = 'amr';
    else if (b.length > 3 && b.readUInt32BE(0) === 0x1A45DFA3) res.kind = 'webm';
    else if (b.length > 3 && b.readUInt32BE(0) === 0x3026B275) res.kind = 'wma';
    else res.bad = 'unknown';
    if (!res.bad && st.size < 4096) res.bad = 'tiny';
  }
  sniffCache.set(key, res);
  return res;
}

/* Присланный файл принадлежит устройству, которое его прислало: метка владельца
   стоит в имени (u-метка-номер-название). Раньше любую загрузку видели и могли
   слушать во всех комнатах сразу. Теперь её видит только своя комната, а сам
   адрес файла нельзя угадать. Файлы, положенные в tracks руками, — общие. */
const ownerTag = key => crypto.createHash('sha256').update('pyramid-upload:' + key).digest('hex').slice(0, 12);
const UPLOAD_RE = /^u-([0-9a-f]{12})-([0-9a-z]+-[0-9a-f]{16})-(.*)$/;

/* Бесконечные звучания: файлов у них нет, звук считают сами телефоны (public/ambient.js).
   Номер встречи — зерно — выбирает сервер, поэтому у всех в комнате звучит одно и то же. */
const GENS = Object.entries({
  light: 'Warm Light', bowls: 'Singing Bowls', ocean: 'Night Ocean', stars: 'Starry Sky', stone: 'Voice of Stone', rain: 'Quiet Rain',
  space: 'Deep Space', stream: 'Mountain Stream', breath: 'Calm Breath'
}).map(([k, title]) => ({ id: 'gen:' + k, title, url: '', group: 'gen', size: 0, bad: null }));   // названия одни на всех языках
const GEN_RE = new RegExp('^gen:(' + GENS.map(g => g.id.slice(4)).join('|') + '):[0-9]{1,10}$');
const freshSeed = id => /^gen:[a-z]+$/.test(id) ? id + ':' + crypto.randomInt(1, 2 ** 31) : id;
function knownTrack(room, id) { return GEN_RE.test(id) || listTracks(room).some(x => x.id === id && !x.bad); }

function listTracks(room) {
  const out = [...GENS];
  for (const base of TRACK_DIRS) {
    const rel = path.basename(base);
    let entries = [];
    try { entries = fs.readdirSync(base, { withFileTypes: true }); } catch (e) { continue; }
    for (const e of entries) {
      if (e.name.startsWith('.')) continue;
      if (e.isDirectory()) {
        let files = [];
        try { files = fs.readdirSync(path.join(base, e.name)); } catch (err) { continue; }
        files.filter(f => AUDIO_RE.test(f) && !f.startsWith('.')).forEach(f => {
          const info = sniff(path.join(base, e.name, f));
          out.push({
            id: rel + '/' + e.name + '/' + f,
            title: f.replace(/\.[^.]+$/, '').replace(/[-_]/g, ' '),
            url: '/tracks/' + encodeURIComponent(rel) + '/' + encodeURIComponent(e.name) + '/' + encodeURIComponent(f),
            group: e.name, size: info.size || 0, bad: info.bad || null
          });
        });
      } else if (AUDIO_RE.test(e.name)) {
        const up = UPLOAD_RE.exec(e.name);
        if (up && !(room && room.owners.has(up[1]))) continue;      // чужая загрузка
        const info = sniff(path.join(base, e.name));
        out.push({
          id: rel + '/' + e.name,
          title: (up ? up[3] : e.name.replace(/^[a-z0-9]{7,12}-/, '')).replace(/\.[^.]+$/, ''),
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
const MAX_FILE = 80e6;
const OWNER_QUOTA = +process.env.UPLOAD_OWNER_MB * 1e6 || 300e6;     // на одно устройство
const TOTAL_QUOTA = +process.env.UPLOAD_TOTAL_MB * 1e6 || 1000e6;    // на всех

function uploads() {
  let names = [];
  try { names = fs.readdirSync(UPLOAD_DIR); } catch (e) { }
  return names.map(name => {
    const m = UPLOAD_RE.exec(name); if (!m) return null;
    try { const st = fs.statSync(path.join(UPLOAD_DIR, name)); return { name, tag: m[1], size: st.size, at: st.mtimeMs }; } catch (e) { return null; }
  }).filter(Boolean);
}
/* Место для нового файла: старые загрузки того же человека уступают новой,
   кроме той, что сейчас звучит в какой-нибудь комнате. */
function makeRoomFor(tag, size) {
  const list = uploads().sort((a, b) => a.at - b.at);
  const inUse = new Set([...rooms.values()].map(r => r.state.trackId));
  let mine = list.filter(x => x.tag === tag).reduce((a, x) => a + x.size, 0);
  let all = list.reduce((a, x) => a + x.size, 0);
  const drop = x => { try { fs.unlinkSync(path.join(UPLOAD_DIR, x.name)); all -= x.size; if (x.tag === tag) mine -= x.size; x.gone = true; } catch (e) { } };
  for (const x of list) {
    if (mine + size <= OWNER_QUOTA) break;
    if (x.tag !== tag || inUse.has('tracks/' + x.name)) continue;
    drop(x);
  }
  // места нет на всех: уступают самые старые загрузки, чьи бы они ни были, но не моложе часа
  for (const x of list) {
    if (all + size <= TOTAL_QUOTA) break;
    if (!x.gone && !inUse.has('tracks/' + x.name) && Date.now() - x.at > 3600e3) drop(x);
  }
  return mine + size <= OWNER_QUOTA && all + size <= TOTAL_QUOTA;
}

/* Прислать трек может только тот, кто сейчас в комнате. Раньше — кто угодно,
   кто знал адрес сайта, и сколько угодно: диск сервера кончался. */
function uploader(req) {
  const room = rooms.get(String(req.headers['x-pyr-room'] || '')), key = String(req.headers['x-pyr-key'] || '');
  if (!room || !key) return null;
  for (const p of room.peers.values()) if (p.key === key && p.ws) return { room, tag: ownerTag(key) };
  return null;
}
/* Недокачанные файлы тоже занимают диск: с одного устройства — одна загрузка
   сразу, на весь сервер — шесть. */
const incoming = new Set();
function takeSlot(who, res) {
  if (incoming.has(who.tag) || incoming.size >= 6) return false;
  incoming.add(who.tag);
  res.on('close', () => incoming.delete(who.tag));
  return true;
}
const plain = (res, code, text) => {
  if (res.headersSent || res.destroyed) return;
  res.writeHead(code, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end(text);
};

/* Файл пришёл целиком (по загрузке или по ссылке): проверить, назвать, показать комнате */
function acceptFile(who, tmp, base, ext, res) {
  const drop = (code, text) => { fs.rm(tmp, { force: true }, () => { }); plain(res, code, text); };
  const info = sniff(tmp); sniffCache.clear();
  if (info.bad === 'empty' || info.bad === 'missing') return drop(400, 'пустой файл');
  if (info.bad === 'html') return drop(415, 'это веб-страница, а не звук — нужна прямая ссылка на файл');
  if (info.bad && info.bad !== 'tiny') return drop(415, 'это не звуковой файл');
  if (!makeRoomFor(who.tag, info.size)) return drop(507, 'на сервере нет места');
  base = base.replace(/[^\wА-Яа-яЁё .\-]/g, '_').trim().slice(0, 80) || 'трек';
  if (!AUDIO_RE.test('x' + ext)) ext = '.' + (info.kind || 'mp3');
  const name = 'u-' + who.tag + '-' + Date.now().toString(36) + '-' + crypto.randomBytes(8).toString('hex') + '-' + base + ext;
  try { fs.renameSync(tmp, path.join(UPLOAD_DIR, name)); } catch (e) { return drop(500, 'не смог сохранить'); }
  who.room.owners.add(who.tag);
  broadcast(who.room, { type: 'tracks', tracks: listTracks(who.room) });
  res.writeHead(200, { 'Content-Type': MIME['.json'] });
  // номер — тот же, что в списке: с другим номером присланный трек сам не включался
  res.end(JSON.stringify({ id: 'tracks/' + name, title: base }));
}
const tmpName = () => path.join(UPLOAD_DIR, '.part-' + crypto.randomBytes(8).toString('hex'));
const splitName = given => {
  const ext = (given.match(/\.[A-Za-z0-9]{1,5}$/) || [''])[0];
  return { base: given.slice(0, given.length - ext.length), ext: ext.toLowerCase() };
};
// обрывки загрузок от прошлого запуска
try { fs.readdirSync(UPLOAD_DIR).filter(f => f.startsWith('.part-')).forEach(f => fs.rmSync(path.join(UPLOAD_DIR, f), { force: true })); } catch (e) { }

/* ---------- статика ---------- */
const MIME = {
  '.woff2': 'font/woff2', '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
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
/* Текст (страница, код) отдаём сжатым и с меткой версии. Раньше при каждом
   открытии заново качалось всё: 227 КБ текста и 600 КБ графики, без сжатия.
   Теперь первый вход в несколько раз легче, а повторный — почти пустой ответ
   «не изменилось». Сжимаем один раз и держим в памяти. */
const packed = new Map();
function serveText(res, file, st, req, type, cache) {
  const ver = st.size + ':' + st.mtimeMs;
  let e = packed.get(file);
  if (!e || e.ver !== ver) {
    e = { ver, p: fs.promises.readFile(file).then(raw => new Promise((ok, no) => zlib.gzip(raw, { level: 9 }, (er, gz) => er ? no(er) : ok({
      raw, gz, tag: crypto.createHash('sha1').update(raw).digest('base64url').slice(0, 20)
    })))) };
    packed.set(file, e);
  }
  e.p.then(({ raw, gz, tag }) => {
    const zip = /\bgzip\b/.test(req.headers['accept-encoding'] || '');
    const h = { 'Content-Type': type, 'Cache-Control': cache, ETag: 'W/"' + tag + '"', Vary: 'Accept-Encoding' };
    const known = String(req.headers['if-none-match'] || '').split(',').map(x => x.trim().replace(/^W\//, ''));
    if (known.includes('"' + tag + '"')) { res.writeHead(304, h); return res.end(); }
    const body = zip ? gz : raw;
    if (zip) h['Content-Encoding'] = 'gzip';
    h['Content-Length'] = body.length;
    res.writeHead(200, h);
    res.end(req.method === 'HEAD' ? undefined : body);
  }).catch(() => { packed.delete(file); plain(res, 500, 'ошибка чтения'); });
}
/* Файл — в ответ. Чтение закрывается вместе с соединением: телефон часто бросает
   закачку на середине, и раньше открытый файл оставался висеть. */
const stream = (res, file, range) => pipeline(fs.createReadStream(file, range), res, () => { });

/* ?meta=1 — оглавление трека, ?k=N — готовый кусок N */
async function serveChunk(res, file, q) {
  try {
    let st; try { st = await fs.promises.stat(file); } catch (e) { return plain(res, 404, 'нет файла'); }
    const ix = await trackIndex.indexOf(file, st);
    if (q.has('meta')) {
      res.writeHead(200, { 'Content-Type': MIME['.json'], 'Cache-Control': 'no-cache' });
      return res.end(JSON.stringify(Object.assign(trackIndex.meta(ix), { size: st.size, ver: Math.round(st.mtimeMs).toString(36) + st.size.toString(36) })));
    }
    const b = ix && await trackIndex.chunk(file, ix, q.get('k'));
    if (!b) return plain(res, 404, 'нет такого куска');
    res.writeHead(200, { 'Content-Type': ix.kind === 'mp3' ? 'audio/mpeg' : 'audio/aac', 'Content-Length': b.length, 'Cache-Control': 'public, max-age=86400' });
    res.end(b);
  } catch (e) { console.log('кусок не отдан:', e.message); plain(res, 500, 'ошибка чтения'); }
}

function serveFile(res, file, req) {
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) return plain(res, 404, 'нет такого файла');
    const type = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
    const isMedia = /^audio\//.test(type);
    // библиотека трёхмерной графики не меняется никогда — пусть лежит в памяти браузера
    const cache = isMedia ? 'public, max-age=86400'
      : path.basename(file) === 'three.min.js' ? 'public, max-age=31536000, immutable' : 'no-cache';
    if (/^(text|application\/json)/.test(type)) return serveText(res, file, st, req, type, cache);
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
      return stream(res, file, { start, end });
    }

    res.writeHead(200, {
      'Content-Type': type, 'Content-Length': st.size,
      'Accept-Ranges': isMedia ? 'bytes' : 'none', 'Cache-Control': cache
    });
    if (head) return res.end();
    stream(res, file);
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
  res.setHeader('Access-Control-Allow-Headers', 'Range, Content-Type, X-Pyr-Key, X-Pyr-Room');
  res.setHeader('Access-Control-Expose-Headers', 'Content-Range, Accept-Ranges, Content-Length');
  res.setHeader('Access-Control-Max-Age', '86400');
}

/* Правила для браузера: код — только наш, страницу нельзя вставить в чужую
   (иначе чужой сайт мог бы выманить нажатие на микрофон), тип файла не угадывать. */
const CSP = ["default-src 'self'", "script-src 'self'", "style-src 'self' 'unsafe-inline'",
  "font-src 'self'", "img-src 'self' data: blob:", "media-src 'self' blob: mediastream:",
  "connect-src 'self' ws: wss: https://ipapi.co https://api.open-meteo.com", "object-src 'none'", "base-uri 'none'",
  "form-action 'self'", "frame-ancestors 'self'"].join('; ');

/* Папка + путь из адреса → файл внутри этой папки или ничего. Раньше адрес
   вида /tracks/..%2fserver.js выводил наружу любой файл сервера. */
function inside(base, rel) {
  const full = path.resolve(base, '.' + path.sep + rel);
  return full.startsWith(base + path.sep) && !full.slice(base.length).split(path.sep).some(x => x.startsWith('.')) ? full : null;
}

/* Один кривой запрос не должен ронять сервер вместе со всеми комнатами:
   раньше это делал адрес «/%». */
const server = http.createServer((req, res) => {
  try { handle(req, res); }
  catch (e) { console.log('запрос не разобран:', e.message); plain(res, 400, 'непонятный запрос'); }
});

function handle(req, res) {
  cors(req, res);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', CSP);
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  const url = new URL(req.url, 'http://x');
  const p = decodeURIComponent(url.pathname);
  if (p.includes('\0')) return plain(res, 400, 'непонятный запрос');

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
    const who = uploader(req);
    if (!who) { plain(res, 403, 'сначала войдите в комнату (или обновите страницу)'); return req.resume(); }
    if (+(req.headers['content-length'] || 0) > MAX_FILE) { plain(res, 413, 'файл больше 80 МБ'); return req.resume(); }
    if (!takeSlot(who, res)) { plain(res, 429, 'предыдущий файл ещё загружается'); return req.resume(); }
    const { base, ext } = splitName(String(url.searchParams.get('name') || 'трек').slice(-90));
    const tmp = tmpName();
    let size = 0, tooBig = false;
    req.on('data', c => { size += c.length; if (size > MAX_FILE && !tooBig) { tooBig = true; plain(res, 413, 'файл больше 80 МБ'); req.destroy(); } });
    pipeline(req, fs.createWriteStream(tmp), err => {
      if (err || tooBig) { fs.rm(tmp, { force: true }, () => { }); return plain(res, 500, 'не смог сохранить'); }
      acceptFile(who, tmp, base, ext, res);
    });
    return;
  }

  if (p === '/api/fetch' && req.method === 'POST') {
    req.resume();
    const who = uploader(req);
    if (!who) return plain(res, 403, 'сначала войдите в комнату (или обновите страницу)');
    if (who.room.fetching || !takeSlot(who, res)) return plain(res, 429, 'предыдущая ссылка ещё скачивается');
    who.room.fetching = true;
    const tmp = tmpName();
    download(url.searchParams.get('url') || '', tmp, { max: MAX_FILE }).then(r => {
      let last = r.url.pathname.split('/').pop() || 'track';
      try { last = decodeURIComponent(last); } catch (e) { }
      const n = splitName(last.slice(-90));
      if (!AUDIO_RE.test('x' + n.ext)) n.ext = Object.keys(MIME).find(k => MIME[k] === r.type && AUDIO_RE.test('x' + k)) || '';
      acceptFile(who, tmp, n.base, n.ext, res);
    }).catch(e => plain(res, e.code >= 400 ? e.code : 502, e.code >= 400 ? e.message : 'не смог забрать файл'))
      .finally(() => { who.room.fetching = false; });
    return;
  }

  if (p.startsWith('/tracks/')) {
    const parts = p.slice(8).split('/').filter(Boolean);
    const base = parts[0] === 'track' || parts[0] === 'tracks' ? path.join(ROOT, parts.shift()) : path.join(ROOT, 'tracks');
    const f = parts.length && inside(base, parts.join('/'));
    if (!f || !AUDIO_RE.test(f)) return plain(res, 404, 'нет файла');   // отсюда отдаём только звук
    if (url.searchParams.has('meta') || url.searchParams.has('k')) return serveChunk(res, f, url.searchParams);
    return serveFile(res, f, req);
  }

  const file = p === '/' ? path.join(PUBLIC, 'index.html') : inside(PUBLIC, p);
  if (!file) return plain(res, 404, 'нет такого файла');
  serveFile(res, file, req);
}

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
/* Сообщения комнаты маленькие; самое большое — описание звонка, несколько килобайт */
const BOOT = crypto.randomBytes(4).toString('hex');       // какой запуск сервера: страница по нему видит перезапуск
const wss = new WebSocketServer({ server, maxPayload: 128 * 1024 });
const rooms = new Map();

/* Мастер и до трёх гостей. Каждый связан с каждым напрямую: у четверых это по три
   голосовых потока на телефон, любой мобильный интернет это тянет. Больше — уже
   нужен медиасервер. Лишний получает вежливый отказ. */
const MAX_PEERS = +process.env.MAX_PEERS || 4;
/* Сколько сервер держит место за участником, у которого пропал сокет. Сокет на
   телефоне рвётся постоянно — сменилась сеть, экран погас, пришло сообщение, — а
   голос идёт напрямую и от сокета не зависит. Раньше каждый такой обрыв выглядел
   как «ушёл и пришёл новый»: звонок рвался, музыка вставала. Теперь собеседник
   этого не замечает, если участник вернулся за это время. */
const HOLD = +process.env.PEER_HOLD_MS || 15000;
/* Сколько тишины от участника считать потерей связи (он шлёт часы каждые 2 с) */
const GHOST = +process.env.PEER_GHOST_MS || 10000;

/* Кого Мастер убрал, помним и после того, как он закрыл комнату и открыл её снова
   по той же ссылке. */
const bans = new Map();
function bansOf(id) {
  if (!bans.has(id)) { if (bans.size > 5000) bans.delete(bans.keys().next().value); bans.set(id, new Set()); }
  return bans.get(id);
}
function getRoom(id) {
  if (!rooms.has(id)) {
    rooms.set(id, {
      id, peers: new Map(), masterId: null, masterKey: '', masterLeftAt: 0,
      owners: new Set(), emptyAt: Date.now(), fetching: false, banned: bansOf(id), timer: null, sleepAt: 0, after: 'stop',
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

function peersInfo(room) {
  return [...room.peers.entries()].map(([id, p]) => ({
    id, name: p.name, role: id === room.masterId ? 'master' : 'guest', away: !p.ws,
    mic: p.mic !== false, speaking: !!p.speaking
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
  clearTimeout(room.timer);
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

/* Таймер встречи: к назначенной минуте музыка плавно стихает у всех (это делают
   страницы, по общим часам) и встаёт на паузу. Разговор продолжается. */
function setTimer(room, minutes) {
  clearTimeout(room.timer); room.timer = null;
  room.sleepAt = minutes > 0 ? Date.now() + minutes * 60000 : 0;
  if (room.sleepAt) room.timer = setTimeout(() => {
    room.timer = null; room.sleepAt = 0;
    room.state.autoPaused = false;                         // Мастер вернётся позже — музыка сама уже не начнётся
    if (room.state.trackId && !room.state.paused) pauseRoom(room, false);      // и между треками тоже: следующий не заиграет
    broadcast(room, { type: 'timer', at: 0, done: true });
  }, minutes * 60000);
  broadcast(room, { type: 'timer', at: room.sleepAt });
}

function selectTrack(room, id) {
  const st = room.state;
  Object.assign(st, { trackId: id, offset: 0, playing: false, paused: false, startAt: 0, firstReadyAt: 0, autoPaused: false });
  for (const p of room.peers.values()) p.ready = null;
  broadcast(room, { type: 'load', trackId: id, offset: 0 });
}
/* следующий трек из той же папки; после последнего — снова первый */
function nextTrack(room) {
  const all = listTracks(room).filter(x => !x.bad), cur = all.find(x => x.id === String(room.state.trackId).replace(/^(gen:[a-z]+):\d+$/, '$1'));
  if (!cur) return null;
  const same = all.filter(x => x.group === cur.group);
  return same[(same.indexOf(cur) + 1) % same.length].id;
}

/* Участник ушёл насовсем. Мастер пропал — ждём его возвращения GRACE, потом закрываем комнату */
function dropPeer(room, id) {
  const gone = room.peers.get(id);
  if (!gone) return;
  clearTimeout(gone.awayTimer);
  room.peers.delete(id);
  if (room.masterId === id) {
    room.masterId = null; room.masterLeftAt = Date.now();
    pauseRoom(room, true);
    if (room.peers.size) {
      broadcast(room, { type: 'master-away', graceMs: GRACE });
      setTimeout(() => {
        if (rooms.get(room.id) === room && !room.masterId && room.peers.size &&
            Date.now() - room.masterLeftAt >= GRACE - 50) closeRoom(room, 'master-gone');
      }, GRACE + 100);
    }
  }
  if (!room.peers.size) { room.emptyAt = Date.now(); return; }          // пустую комнату уберёт общая чистка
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
/* Сколько пустая комната помнит Мастера, музыку и чат. Было две минуты: Мастер
   отправлял приглашение, задерживался в переписке, комната стиралась — и гость,
   открыв ссылку, сам становился Мастером. */
const EMPTY_TTL = +process.env.EMPTY_ROOM_MS || 6 * 3600e3;
setInterval(() => {
  const now = Date.now();
  for (const room of [...rooms.values()]) if (!room.peers.size && now - room.emptyAt > (room.state.trackId || room.chat.length ? EMPTY_TTL : 600e3)) { clearTimeout(room.timer); rooms.delete(room.id); }
  for (const room of rooms.values())
    for (const [id, p] of [...room.peers.entries()])
      if (p.ws && now - (p.seen || 0) > GHOST) { const w = p.ws; markAway(room, id); try { w.terminate(); } catch (e) { } }
}, 2500);

const READY_WAIT = 4000;
function becomeMaster(room, id) {
  const p = room.peers.get(id);
  room.masterId = id; room.masterKey = p.key; room.masterLeftAt = 0;
  if (p.key) room.owners.add(ownerTag(p.key));      // свои прежние загрузки Мастер видит в любой комнате
}

function maybeStart(room) {
  const st = room.state;
  if (!st.trackId || st.playing || st.paused || !room.masterId) return;   // на паузе и без Мастера музыку не запускаем
  const peers = [...room.peers.values()].filter(p => p.ws);               // тех, кто без связи, не ждём
  if (!peers.length) return;
  const ready = peers.filter(p => p.ready === st.trackId);
  if (!ready.length) return;
  // ждём всех, но недолго: опоздавший сразу подключится с нужного места
  if (ready.length < peers.length) {
    if (!st.firstReadyAt) { st.firstReadyAt = Date.now(); setTimeout(() => maybeStart(room), READY_WAIT + 100); }
    if (Date.now() - st.firstReadyAt < READY_WAIT) return;
  }
  st.firstReadyAt = 0;
  st.startAt = Date.now() + 500;      // запас на доставку команды
  st.playing = true;
  broadcast(room, { type: 'play', startAt: st.startAt, offset: st.offset, trackId: st.trackId });
}

/* Предел входов с одного адреса. С каждым входом уходят пароли ретранслятора,
   а его трафик платный сверх бесплатного объёма. Обычному человеку, даже с плохой
   связью, шестидесяти входов в минуту хватает с запасом. */
const helloLog = new Map();
const HELLO_MAX = +process.env.HELLO_PER_MIN || 60;
function tooManyHellos(ip) {
  const now = Date.now(), h = helloLog.get(ip);
  if (!h || now - h.at > 60000) { helloLog.set(ip, { at: now, n: 1 }); return false; }
  return ++h.n > HELLO_MAX;
}
setInterval(() => { const now = Date.now(); for (const [ip, h] of helloLog) if (now - h.at > 60000) helloLog.delete(ip); }, 60000);

const STYLE_RE = /^[a-z]{1,16}$/;

wss.on('connection', (ws, req) => {
  let room = null, selfId = null, tick = 0, burst = 0;
  /* Адрес из заголовков пишет кто угодно; верим им, только когда перед нами площадка
     Render — её входной узел (Cloudflare) этот заголовок ставит сам поверх чужого. */
  const ip = String((process.env.RENDER && (req.headers['cf-connecting-ip'] || (req.headers['x-forwarded-for'] || '').split(',')[0].trim())) || req.socket.remoteAddress);
  // сокет, который не представился, держать незачем
  const mute = setTimeout(() => { if (!selfId) ws.terminate(); }, 15000);

  ws.on('message', data => {
    // поток мусора: дальше двухсот сообщений в секунду не слушаем
    const sec = Math.floor(Date.now() / 1000);
    if (sec !== tick) { tick = sec; burst = 0; }
    if (++burst > 200) { if (burst > 2000) ws.terminate(); return; }
    let m; try { m = JSON.parse(data); } catch (e) { return; }
    if (!m || typeof m !== 'object') return;          // «null» раньше ронял весь сервер
    try { onMessage(m); } catch (e) { console.log('сообщение не разобрано:', m.type, e.message); }
  });

  function onMessage(m) {

    /* часы: отвечаем как можно быстрее и без обработки */
    if (m.type === 'ping') {
      const p = room && room.peers.get(selfId);
      if (p && p.ws === ws) p.seen = Date.now();
      return send(ws, { type: 'pong', t0: m.t0, t1: Date.now() });
    }

    if (m.type === 'hello') {
      if (room && selfId) return;                       // второе приветствие по тому же сокету
      if (tooManyHellos(ip)) { ws.close(1013, 'слишком часто'); return; }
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
        p.ws = ws; p.seen = Date.now(); p.awaySince = 0; p.name = name; p.mic = m.mic !== false; p.pending = true;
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
        if (key && r.banned.has(key)) { send(ws, { type: 'closed', reason: 'kicked' }); setTimeout(() => { try { ws.close(); } catch (e) { } }, 200); return; }
        /* 3. Все места заняты */
        if (r.peers.size >= MAX_PEERS) {
          send(ws, { type: 'full' });
          setTimeout(() => { try { ws.close(); } catch (e) { } }, 200);
          return;
        }
        /* Номер выводится из номера страницы, а не из случая: после перезапуска
           сервера (выкладка, сбой) та же страница получает тот же номер, и звонок
           между телефонами перезапуска не замечает. */
        id = sid && key ? crypto.createHash('sha256').update(r.id + '|' + key + '|' + sid).digest('hex').slice(0, 12)
          : crypto.randomBytes(6).toString('hex');
        r.peers.set(id, { ws, name, ready: null, speaking: false, mic: m.mic !== false, key, sid, seen: Date.now(), awaySince: 0, awayTimer: null, pending: true });
      }
      room = r; selfId = id;

      /* Роль Мастера привязана к устройству, а не к соединению. Мастер отправляет
         приглашение, переключается в Сообщения — Safari рвёт соединение. Раньше
         роль в ту же секунду уходила первому оставшемуся. Теперь Мастер, вернувшись
         с тем же ключом, получает роль обратно, а без него она ждёт его GRACE. */
      /* Страница сама говорит, кем вошла: хозяином комнаты (master) или гостем по
         ссылке (guest). Гость первым вошедшим Мастером больше не становится — он
         ждёт хозяина. Страницы прежней версии роль не шлют — для них всё как было. */
      const vacant = !room.masterId && (!room.masterKey || !room.masterLeftAt || Date.now() - room.masterLeftAt > GRACE);
      if (key && room.masterKey === key) becomeMaster(room, selfId);
      else if (vacant && m.role !== 'guest') {
        becomeMaster(room, selfId);
        if (STYLE_RE.test(m.style)) room.state.style = m.style;       // он же выбирает комнату
      }
      /* Сервер перезапускался и забыл, что играло, а Мастер помнит — продолжаем с того же места */
      const had = m.music;
      if (room.masterId === selfId && !room.state.trackId && had && typeof had === 'object' &&
          knownTrack(room, String(had.trackId))) {
        const gone = had.playing ? Math.min(60, Math.max(0, (Date.now() - (+had.at || Date.now())) / 1000)) : 0;
        Object.assign(room.state, { trackId: had.trackId, offset: Math.max(0, (+had.offset || 0) + gone), playing: false, paused: !had.playing, startAt: 0, firstReadyAt: 0 });
        for (const x of room.peers.values()) x.ready = null;
        broadcast(room, { type: 'load', trackId: had.trackId, offset: room.state.offset });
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
          type: 'welcome', selfId: myId, resumed, boot: BOOT, room: mine.id,
          masterId: mine.masterId, peers: peersInfo(mine),
          state: mine.state, timer: mine.sleepAt, after: mine.after, max: MAX_PEERS, tracks: listTracks(mine), chat: mine.chat.slice(-50), serverTime: Date.now(),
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
      /* обмен SDP и кандидатами — сервер только пересылает, и только адресату */
      case 'signal': {
        // страница прежней версии адресата не называет: вдвоём он и так один
        const to = m.to ? room.peers.get(String(m.to)) : room.peers.size === 2 ? [...room.peers.values()].find(p => p !== meNow) : null;
        if (to && to !== meNow && !to.pending) send(to.ws, { type: 'signal', from: selfId, data: m.data });
        break;
      }

      case 'mic':
        meNow.mic = !!m.on;
        broadcast(room, { type: 'peers', peers: peersInfo(room), masterId: room.masterId });
        break;

      /* Мастер убирает лишнего: место освобождается, по этой ссылке он больше не войдёт */
      case 'kick': {
        const who = room.peers.get(String(m.id));
        if (!isMaster || !who || who === meNow) return;
        if (who.key) room.banned.add(who.key);
        const w = who.ws; send(w, { type: 'closed', reason: 'kicked' });
        dropPeer(room, String(m.id));
        if (w) setTimeout(() => { try { w.close(); } catch (e) { } }, 200);
        break;
      }

      case 'timer':
        if (isMaster) setTimer(room, Math.max(0, Math.min(240, +m.minutes || 0)));
        break;

      case 'after':
        if (!isMaster || !['stop', 'next', 'one'].includes(m.mode)) return;
        room.after = m.mode;
        broadcast(room, { type: 'after', mode: room.after });
        break;

      case 'style':
        if (!isMaster) return;
        if (!STYLE_RE.test(m.style)) return;
        st.style = m.style;
        broadcast(room, { type: 'style', style: st.style }, selfId);
        break;

      /* свежие настройки связи: клиент просит их перед пересборкой звонка в долгой встрече */
      case 'ice':
        iceFor(2500).then(ice => send(ws, { type: 'ice', iceServers: ice, hasTurn: hasTurn(ice) }));
        break;

      case 'select':
        if (!isMaster || !listTracks(room).some(x => x.id === m.trackId)) return;   // такого трека нет
        selectTrack(room, freshSeed(m.trackId));
        break;

      case 'ended':
        if (!isMaster) return;
        st.autoPaused = false;
        if (!st.playing) return;                                               // второе «дослушали» подряд
        st.playing = false; st.paused = true; st.offset = 0; st.startAt = 0;   // дослушали: само не начнётся
        if (room.after !== 'stop') selectTrack(room, room.after === 'one' ? st.trackId : nextTrack(room) || st.trackId);
        break;

      case 'ready': {
        const me = room.peers.get(selfId);
        if (me) me.ready = String(m.trackId);
        broadcast(room, { type: 'readyState', id: selfId, trackId: String(m.trackId) });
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
        const other = room.peers.has(m.id) && m.id !== selfId ? m.id : [...room.peers.keys()].find(id => id !== selfId && room.peers.get(id).ws);
        if (other) {
          becomeMaster(room, other);                    // вместе с ключом: иначе прежний Мастер забрал бы роль обратно
          broadcast(room, { type: 'peers', peers: peersInfo(room), masterId: room.masterId });
        }
        break;
      }

      /* Гость ждёт хозяина, а тот не пришёл: ведёт комнату сам — только по своему
         нажатию и только пока Мастера нет и его никто не ждёт. */
      case 'take':
        if (room.masterId) return;
        if (room.masterKey && Date.now() - room.masterLeftAt <= GRACE) return send(ws, { type: 'wait-host' });
        becomeMaster(room, selfId);
        broadcast(room, { type: 'peers', peers: peersInfo(room), masterId: room.masterId });
        broadcast(room, { type: 'tracks', tracks: listTracks(room) });
        maybeStart(room);
        break;
    }
  }

  /* Сокет закрылся. Если он всё ещё числится за участником — место держим HOLD;
     если его уже заменил новый сокет той же страницы, делать нечего. */
  ws.on('close', () => {
    clearTimeout(mute);
    if (!room || !selfId) return;
    const p = room.peers.get(selfId);
    if (p && p.ws === ws) markAway(room, selfId);
  });
  ws.on('error', () => { });
});

process.on('SIGTERM', () => {
  console.log('получен SIGTERM, закрываюсь');
  /* Сокеты закрываем сразу: страницы за полсекунды перейдут на новую версию
     сервера. Раньше они ещё пять секунд висели на уходящей. */
  wss.clients.forEach(w => { try { w.close(1012, 'перезапуск'); } catch (e) { } });
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000);
});

server.listen(PORT, () => {
  console.log('Pyramid слушает http://localhost:' + PORT);
  // сжать страницу и код заранее, чтобы первый гость не ждал
  for (const f of fs.readdirSync(PUBLIC)) http.get({ port: server.address().port, path: '/' + f, headers: { 'accept-encoding': 'gzip' } }, r => r.resume()).on('error', () => { });
  // и заранее разобрать фонотеку, по одному файлу, чтобы не занимать сервер подряд
  (async () => {
    for (const x of listTracks()) if (!x.bad && x.group !== 'gen') {
      const f = path.join(ROOT, ...x.id.split('/'));
      try { await trackIndex.indexOf(f, fs.statSync(f)); } catch (e) { }
      await new Promise(r => setTimeout(r, 300));
    }
  })();
  const broken = listTracks().filter(t => t.bad);
  if (broken.length) console.log('ФАЙЛЫ НЕ ЯВЛЯЮТСЯ ЗВУКОМ:', broken.map(t => t.id + ' (' + t.bad + ')').join(', '));
  if (process.env.ICE_SERVERS && !parseIceText(process.env.ICE_SERVERS))
    console.log('ICE_SERVERS задан, но не разобрался — проверьте, что скопирован весь массив');
  if (!process.env.TURN_URL && !process.env.METERED_KEY && !process.env.METERED_URL && !process.env.CF_TURN_KEY_ID && !parseIceText(process.env.ICE_SERVERS))
    console.log('TURN не настроен: звонки между телефонами в разных сетях не соединятся. См. DEPLOY.md');
  else console.log('TURN настроен');
});
