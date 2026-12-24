'use strict';
/*
 * Клиент Pyramid.
 * Три независимых механизма:
 *   1) часы — общее время с сервером, точность порядка единиц миллисекунд;
 *   2) музыка — свой файл у каждого, заводится по общему времени, дрейф правится темпом;
 *   3) голос — WebRTC напрямую между устройствами, через <audio>, а не через Web Audio.
 * Музыка НИКОГДА не идёт через микрофон: в микрофон она только просачивается,
 * и эту утечку давит эхоподавление.
 */

const $ = s => document.querySelector(s);
/* Внутри родного приложения страница живёт не на сервере, а в оболочке, поэтому
   к серверу обращается по полному адресу. В браузере адрес пустой — всё как было. */
const SERVER = (window.PYRAMID_SERVER || '').replace(/\/$/, '');
const api = p => SERVER + p;
const webOrigin = () => SERVER || location.origin;
/* ключ устройства: по нему сервер возвращает роль Мастера после обрыва связи */
const randId = n => {
  const a = crypto.getRandomValues(new Uint8Array(n));
  return Array.from(a, x => 'abcdefghijkmnpqrstuvwxyz23456789'[x & 31]).join('');
};
const clientKey = (() => {
  let k = localStorage.getItem('pyr-key');
  if (!k) { k = randId(24); localStorage.setItem('pyr-key', k); }
  return k;
})();
/* Какие комнаты открыл я сам. По этой записи страница говорит серверу, кто она:
   хозяин комнаты или гость по ссылке. Раньше Мастером становился первый
   вошедший, и гость, открывший ссылку раньше хозяина, забирал его роль. */
const ownRooms = {
  all() { try { return JSON.parse(localStorage.getItem('pyr-own')) || {}; } catch (e) { return {}; } },
  has(id) { return !!this.all()[id]; },
  set(id, mine) {
    if (!id) return;
    const o = this.all(); if (!!o[id] === !!mine) return;
    if (mine) o[id] = Date.now(); else delete o[id];
    Object.keys(o).sort((a, b) => o[b] - o[a]).slice(30).forEach(k => delete o[k]);
    try { localStorage.setItem('pyr-own', JSON.stringify(o)); } catch (e) { }
  }
};
const esc = x => String(x).replace(/[&<>"']/g, c => '&#' + c.charCodeAt(0) + ';');

/* Одна невидимая ошибка однажды убила половину приложения.
   Теперь любая всплывает на экран, а не прячется в журнале. */
const errLog = [];
function noteError(msg) {
  msg = String(msg || 'ошибка').slice(0, 160);
  if (errLog[errLog.length - 1] !== msg) errLog.push(msg);
  if (errLog.length > 5) errLog.shift();
  const box = document.querySelector('#toast');
  if (!box) return;
  box.textContent = '⚠ ' + msg;
  box.classList.add('on');
  setTimeout(() => box.classList.remove('on'), 6000);
}
window.addEventListener('error', e => noteError(e.message));
// ошибки в асинхронном коде (загрузка трека, расшифровка) раньше терялись
window.addEventListener('unhandledrejection', e => {
  const r = e.reason;
  noteError(r && r.message ? r.message : (typeof r === 'string' ? r : 'async: ' + (r && r.name || 'ошибка')));
});
const fmt = s => (s < 0 ? '0:00' : Math.floor(s / 60) + ':' + String(Math.floor(s % 60)).padStart(2, '0'));

const ui = {
  title: $('#title'), state: $('#state'), seek: $('#seek'), cur: $('#cur'), rem: $('#rem'),
  play: $('#play'), pause: $('#pause'), stop: $('#stop'), back15: $('#back15'), fwd15: $('#fwd15'),
  chat: $('#chat'), chatInput: $('#chatInput'),
  music: $('#music'), voice: $('#voice'), duck: $('#duck'), diag: $('#diag'), invite: $('#invite'),
  transfer: $('#transfer'), upload: $('#upload'), lang: $('#lang'),
  hpSpk: $('#hpSpk'), hpHp: $('#hpHp'),
  toRooms: $('#toRooms'), goRooms: $('#goRooms'),
  chatBox: $('#chatBox'), rbRole: $('#rbRole'), rbDot: $('#rbDot'),
  libMenu: $('#libMenu'), libLbl: $('#libLbl'), addLbl: $('#addLbl'),
  exit: $('#exitBtn')
};

var roomStyle = 'green';   // какая комната открыта у обоих

/* ---------------- язык ---------------- */
/* Язык: выбранный вручную, а в первый раз — язык телефона. Раньше гость по
   ссылке всегда видел английский. */
let lang = localStorage.getItem('pyr-lang')
  || (navigator.languages || [navigator.language || 'en']).map(x => String(x).slice(0, 2).toLowerCase()).find(x => window.I18N[x]) || 'en';
if (!window.I18N[lang]) lang = 'en';

function t(key, vars) {
  let s = (window.I18N[lang] && window.I18N[lang][key]) || window.I18N.en[key] || key;
  if (vars) for (const k in vars) s = s.split('{' + k + '}').join(vars[k]);
  return s;
}

function applyLang() {
  document.documentElement.lang = lang;
  $('#gateLead').textContent = roomId ? t(ownRooms.has(roomId) ? 'gate.lead' : 'gate.invited', { room: roomId }) : t('gate.leadnew');
  $('#name').placeholder = t('gate.name');
  $('#enter').textContent = t('gate.enter');
  $('#gateMic').textContent = t('gate.mic');
  ui.libLbl.textContent = t('lib.btn');
  $('#libTitle').textContent = t('lib.btn');
  ui.addLbl.textContent = t('add.btn');
  $('#miFile').textContent = t('add.file');
  $('#miUrl').textContent = t('add.url');
  ui.chatInput.placeholder = t('chat.placeholder');
  $('#invLbl').textContent = t('btn.invite');
  $('#trfLbl').textContent = t('btn.transfer');
  ui.invite.title = t('btn.invite');
  ui.transfer.title = t('btn.transfer');
  ui.toRooms.title = t('room.change');
  $('#diagBtn').title = t('diag.title');
  $('#rmLbl').textContent = t('btn.room');
  requestAnimationFrame(fitBar);
  $('#exitLbl').textContent = t('btn.exit');
  ui.hpSpk.title = t('mode.speaker');
  ui.hpHp.title = t('mode.headphones');
  $('#musicBtn').title = t('vol.music');
  $('#voiceBtn').title = t('vol.voice');
  $('#micOn').title = t('mic.live');
  $('#micOff').title = t('mic.muted');
  ui.chatInput.placeholder = t('chat.placeholder');
  $('#musicBtn').title = t('vol.music');
  $('#voiceBtn').title = t('vol.voice');
  ui.back15.title = t('tr.back15'); ui.play.title = t('tr.play');
  ui.pause.title = t('tr.pause'); ui.stop.title = t('tr.stop'); ui.fwd15.title = t('tr.fwd15');
  ui.duck.textContent = t('duck.badge');
  $('#diagTitle').textContent = t('diag.title');
  $('#diagHint').textContent = t('diag.hint');
  $('#inviteTitle').textContent = t('invite.title');
  $('#inviteNote').textContent = t('invite.note');
  $('#optSms').lastElementChild.textContent = t('invite.sms');
  $('#optMail').lastElementChild.textContent = t('invite.email');
  $('#optWa').lastElementChild.textContent = t('invite.whatsapp');
  $('#optShare').lastElementChild.textContent = t('invite.share');
  $('#optCopy').lastElementChild.textContent = t('invite.copy');
  $('#optClose').textContent = t('invite.close');
  $('#homeTag').textContent = t('home.tagline');
  $('#homeLead').textContent = t('home.lead');
  $('#goRooms').textContent = t('home.enter');
  $('#enterTop').textContent = t('home.signin');
  $('#roomsTitle').textContent = t('home.rooms');
  $('#goRooms').textContent = t('home.enter');
  $('#enterTop').textContent = t('home.signin');
  $('#roomsHint').textContent = t('home.roomshint');
  $('#tHolTitle').textContent = t('home.holidays');
  $('#tQuotesTitle').textContent = t('home.quotes');
  [['Pyr', 'green'], ['Gld', 'gold'], ['Slv', 'silver']].forEach(function (p) {
    $('#rn' + p[0]).textContent = t('room.' + p[1]);
    $('#rd' + p[0]).textContent = t('room.' + p[1] + '.d');
  });
  $('#perks').innerHTML = ['perk.sync', 'perk.voice', 'perk.link', 'perk.walls']
    .map(function (k, i) { return '<div class="perk" data-n="' + (i + 1) + '">' + t(k) + '</div>'; }).join('');
  $('#roomsH').textContent = t('home.roomsH');
  renderToday();
  renderMode();
  if (!currentTrack) ui.title.textContent = t('player.none');
  if (lastState) ui.state.textContent = t(lastState);
  renderTracks();
}

function renderToday() {
  var d = new Date();
  $('#tDate').textContent = d.toLocaleDateString(lang, { weekday: 'long', day: 'numeric', month: 'long' });
  $('#tHol').innerHTML = window.DAYS.pick(d, lang).map(function (x) {
    return '<div><span class="dot">◆</span><span>' + x.text + '</span></div>';
  }).join('');
  $('#tQuotes').innerHTML = window.DAYS.twoQuotes(d, lang).map(function (q) {
    return '<figure class="quote"><q>' + q.text + '</q><cite>' + q.who + '</cite></figure>';
  }).join('');
  if (weatherText) $('#tMeta').textContent = weatherText;
}

/* Погода по адресу: две открытые службы без ключей.
   Если не отвечают — блок просто молчит, ломать из-за этого нечего. */
var weatherText = '';
function loadWeather() {
  fetch('https://ipapi.co/json/').then(function (r) { return r.json(); }).then(function (p) {
    if (!p || !p.latitude) throw 0;
    return fetch('https://api.open-meteo.com/v1/forecast?latitude=' + p.latitude +
      '&longitude=' + p.longitude + '&current=temperature_2m').then(function (r) { return r.json(); })
      .then(function (w) {
        var c = w && w.current ? Math.round(w.current.temperature_2m) : null;
        weatherText = p.city ? (p.city + (c === null ? '' : ' · ' + (c > 0 ? '+' : '') + c + '°')) : '';
        $('#tMeta').textContent = weatherText;
      });
  }).catch(function () { $('#tMeta').textContent = t('home.weatherfail'); });
}

let lastState = '';
function setState(key) { lastState = key; ui.state.textContent = t(key); }

/* ---------------- состояние ---------------- */
let ws, selfId = null, masterId = null, roomId = null, isMaster = false;
let cfg = { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] }, cfgAt = 0;
let tracks = [], currentTrack = null;
/* Номер открытой страницы: живёт, пока страницу не закрыли. По нему сервер
   узнаёт, что после обрыва сокета вернулась та же страница, и отдаёт ей прежний
   номер участника — звонок между телефонами при этом не рвётся. */
const pageId = Math.random().toString(36).slice(2) + Date.now().toString(36);

/* Отправка серверу. Раньше ws.send стоял где попало: в секунду переподключения
   это была ошибка на экране и потерянные сигналы звонка. Теперь сообщение либо
   уходит, либо (keep) ждёт в очереди, пока сокет поднимется. */
let outbox = [];
function wsSend(obj, keep) {
  if (ws && ws.readyState === 1) {
    try { ws.send(JSON.stringify(obj)); return true; } catch (e) { }
  }
  if (keep) { outbox.push(obj); if (outbox.length > 60) outbox.shift(); }
  return false;
}

/* ---------------- 1. часы ---------------- */
const clock = { offset: 0, rtt: 0, samples: [], odd: 0 };
const now = () => Date.now() + clock.offset;
let lastPong = 0;                  // когда сервер отвечал в последний раз: по этому виден мёртвый сокет

function ping() {
  if (!ws || ws.readyState !== 1) return;
  const t0 = Date.now();
  pending.set(t0, true);
  // ответы на давние запросы уже не придут — не копим их
  if (pending.size > 24) pending.delete(pending.keys().next().value);
  wsSend({ type: 'ping', t0 });
}
const pending = new Map();

function onPong(m) {
  const t2 = Date.now(), rtt = t2 - m.t0;
  lastPong = t2;
  if (!pending.delete(m.t0)) return;
  // предполагаем симметричную задержку: смещение = серверное время минус середина запроса
  const offset = m.t1 - (m.t0 + t2) / 2;
  /* Часы на устройстве перевели (или они сильно ушли): три замера подряд не
     сходятся с оценкой сильнее, чем это может объяснить задержка сети. Тогда
     старые замеры выбрасываем — иначе самый «быстрый» из них держал бы неверное
     время до конца окна. */
  if (clock.samples.length > 3 && Math.abs(offset - clock.offset) > (rtt + clock.rtt) / 2 + 40) {
    if (++clock.odd >= 3) { clock.samples = clock.samples.slice(-2); clock.odd = 0; }
  } else clock.odd = 0;
  clock.samples.push({ rtt, offset, at: t2 });
  /* Замеры живут 45 секунд. Раньше хранились последние 12 — на мобильной сети
     хороший замер выпадал из окна через 24 секунды, оценка времени прыгала на
     десятки миллисекунд, и музыка на стыке кусков прыгала вместе с ней. */
  while (clock.samples.length > 40 || (clock.samples.length > 1 && t2 - clock.samples[0].at > 45000)) clock.samples.shift();
  // берём выборку с наименьшим кругом: она наименее искажена
  const best = clock.samples.reduce((a, b) => (b.rtt <= a.rtt ? b : a));
  clock.rtt = best.rtt;
  /* Оценку двигаем плавно, не больше 2 мс за замер, чтобы музыка не дёргалась.
     Первые замеры и большие расхождения принимаем сразу. */
  const diff = best.offset - clock.offset;
  if (clock.samples.length <= 10 || Math.abs(diff) > 150) clock.offset = best.offset;
  else clock.offset += Math.max(-2, Math.min(2, diff));
}

/* ---------------- 2. музыка ---------------- */
/* Раньше трек целиком расшифровывался в память: 8 минут — это 180 МБ,
   получас — больше 600. Айфон на этом отказывался открывать файл
   («нужен другой формат») или Safari убивал вкладку и перезагружал её.
   Теперь музыка идёт потоком через обычный звуковой элемент: в памяти
   держится лишь несколько секунд, длина трека значения не имеет. */
let actx = null, musicGain = null, duckGain = null, voiceGain = null, actxAfterMic = false;
/* Голосу нужен звуковой движок, созданный ПОСЛЕ включения микрофона: на айфоне
   движок, созданный раньше, получает голоса пустыми. Обычно это тот же движок,
   что у музыки. Но если микрофон дали позже — например, гость сначала отказал, —
   для голоса заводится отдельный, свежий движок. */
let vctx = null, vctxAfterMic = false;
function ensureVoiceCtx(force) {
  if (vctx && !force) return;
  if (vctx && vctx !== actx) { try { vctx.close(); } catch (e) { } }   // лишние движки закрываем: айфон даёт их мало
  if (actx && actxAfterMic) vctx = actx;
  else { try { vctx = new (window.AudioContext || window.webkitAudioContext)(); } catch (e) { vctx = actx; } }
  if (!vctx) return;
  vctxAfterMic = !!localStream;
  voiceGain = vctx.createGain();
  voiceGain.gain.value = Math.pow(+ui.voice.value / 100, 1.5);
  voiceGain.connect(vctx.destination);
  outAn = vctx.createAnalyser(); outAn.fftSize = 512;
  voiceGain.connect(outAn);
  if (vctx !== actx) vctx.onstatechange = () => { if (vctx.state !== 'running') wakeAudio(); };
  if (vctx.state !== 'running') { try { vctx.resume().catch(() => { }); } catch (e) { } }
  voiceNode = null; remoteAn = null;
  if (remoteStream && connectedNow()) probeVoice(remoteStream);
}
/* ---------- музыка: расшифровка по кускам и игра буферами ----------
   Раньше музыка шла через звуковой элемент, пропущенный в движок способом
   createMediaElementSource. На айфоне это давняя ошибка WebKit: звук трещит
   и прерывается, особенно при подстройке скорости (отчёты 211394, 215314,
   221553 и жалобы проигрывателя wavesurfer.js). А звук, выведенный буферами
   прямо в движок, на айфоне идёт в громкий динамик даже в режиме звонка.
   Целиком трек в память не помещается, поэтому — куски по 20 секунд со
   склейкой по совпадению звука (модуль chunker.js), в памяти три куска. */
const CHUNK_SEC = 20, PRE = 40, FADE = 0.015;
let musicBlocked = false, stalls = 0;
let buffer = null;                 // признак «трек готов»: { duration }
let playing = false, serverStartAt = 0, serverOffset = 0, pos = 0, rate = 1;
let drift = 0, corrections = 0, hardResyncs = 0, loadToken = 0;
let track = null;                  // { parsed, plan, chunks: Map, spfCtx, delta, whole }
let sched = [];                    // запущенные куски: { k, src, gain, from, to }
let anchorCtx = 0, anchorTrack = 0; // в момент anchorCtx звучит секунда anchorTrack

function blessMusic() { }          // звукового элемента для музыки больше нет — разрешать нечего
let wakeTimer = null;
function wakeAudio() {
  if (!document.body.classList.contains('in-room')) return;
  const tryNow = () => {
    if (!document.body.classList.contains('in-room')) { clearInterval(wakeTimer); wakeTimer = null; return; }   // вышли — не будим
    let ok = true;
    [actx, vctx].forEach(c => { if (c && c.state !== 'running') { ok = false; c.resume().catch(() => { }); } });
    if (ok) { clearInterval(wakeTimer); wakeTimer = null; musicBlocked = false; }
  };
  tryNow();
  if (!wakeTimer) wakeTimer = setInterval(tryNow, 1000);
}
function retryMusic() {
  if (actx && actx.state !== 'running') actx.resume().then(() => { if (actx.state === 'running') musicBlocked = false; }).catch(() => { });
  if (vctx && vctx !== actx && vctx.state !== 'running') vctx.resume().catch(() => { });
}
['touchend', 'click', 'keydown'].forEach(ev => document.addEventListener(ev, retryMusic, { passive: true }));

let keepAlive = null;
function silenceStream(ctx) {
  const osc = ctx.createOscillator(), dst = ctx.createMediaStreamDestination();
  osc.connect(dst); osc.start();
  const tr = dst.stream.getAudioTracks()[0];
  if (tr) tr.enabled = false;
  return dst.stream;
}
function initAudio() {
  if (actx) return;
  try {
    actx = new (window.AudioContext || window.webkitAudioContext)();
  } catch (e) { noteError(t('toast.noaudio')); return; }
  musicGain = actx.createGain();
  duckGain = actx.createGain();
  musicGain.gain.value = musicGainFor(+ui.music.value);
  duckGain.gain.value = 1;
  musicGain.connect(duckGain).connect(actx.destination);
  actxAfterMic = !!localStream;
  /* Айфон может прервать движок, когда начинается звонок. Пока микрофон включён,
     будить его можно без касания — пробуем сразу и повторяем каждую секунду. */
  actx.onstatechange = () => { if (actx.state !== 'running') wakeAudio(); };
  /* Как у веб-Телеграма: звуковой элемент всё время играет беззвучный поток —
     так звук страницы остаётся «разогретым» и не засыпает между касаниями. */
  try {
    keepAlive = new Audio();
    keepAlive.setAttribute('playsinline', 'true');
    keepAlive.srcObject = silenceStream(actx);
    const p = keepAlive.play(); if (p && p.catch) p.catch(() => { });
  } catch (e) { }
}

function decodeAB(ab) {
  return new Promise((res, rej) => {
    try { const r = actx.decodeAudioData(ab, res, rej); if (r && r.then) r.then(res, rej); }
    catch (e) { rej(e); }
  });
}
function monoOf(ab) {
  const ch = []; for (let i = 0; i < Math.min(2, ab.numberOfChannels); i++) ch.push(ab.getChannelData(i));
  return MP3Chunker.mono(ch);
}

/* Байты куска k: сервер отдаёт его готовым маленьким файлом */
function chunkBytes(T, k) {
  if (T.bytes.has(k)) return T.bytes.get(k);
  const p = (async () => {
    for (let n = 0; ; n++) {
      if (T !== track && T !== loadingTrack) throw new Error('cancelled');
      try {
        const r = await fetch(T.src + '?k=' + k + '&v=' + T.ver);
        if (r.ok) { const b = await r.arrayBuffer(); T.gotChunks++; return b; }
        if (r.status === 404) throw Object.assign(new Error('missing'), { final: true });
      } catch (e) { if (e.final) throw e; }
      await sleep(Math.min(5000, 700 * (n + 1)));      // сеть пропала — пробуем, пока трек нужен
    }
  })();
  T.bytes.set(k, p);
  p.catch(() => T.bytes.delete(k));
  return p;
}
/* Запас вперёд. Пока играет один кусок, следующие докачиваются в фоне, не быстрее
   RATE: голосу нужен свободный канал. Через минуту-другую у каждого лежит весь
   остаток трека, и пропажа сети музыку не прерывает. */
async function fillAhead(T, from) {
  const turn = T.fill = {};
  for (let k = from; k < T.plan.length; k++) {
    if (T.bytes.has(k)) continue;
    const t0 = performance.now();
    let b; try { b = await chunkBytes(T, k); } catch (e) { return; }
    if (T.fill !== turn || T !== track) return;        // перемотали или сменили трек
    // первые два куска вперёд — без задержки: это запас на ближайшие сорок секунд
    if (k >= from + 2) await sleep(Math.max(0, b.byteLength / (RATE * rateScale) * 1000 - (performance.now() - t0)));
    if (T.fill !== turn || T !== track) return;
  }
}

/* Поправка этого браузера. Начало файла расшифровщики обрабатывают по-своему и
   обрезают на десятки миллисекунд, середину — нет. Кто начал слушать с середины,
   этой разницы не знал и звучал сдвинутым относительно собеседника. Меряем её на
   двух коротких отрывках из первых секунд трека. */
function calibrate(T) {
  if (T.cal) return T.cal;
  return T.cal = (async () => {
    try {
      const FROM = 80, TO = 240;
      const get = async r => decodeAB(await (await fetch(T.src + '?k=' + r + '&v=' + T.ver)).arrayBuffer());
      const [a, b] = await Promise.all([get('0-' + TO), get(FROM + '-' + TO)]);
      const expect = Math.round(FROM * T.spfCtx);
      const r = MP3Chunker.align(monoOf(a), monoOf(b), Math.round(60 * T.spfCtx), expect, Math.round(3000 * actx.sampleRate / 44100));
      T.calScore = r.score;
      if (r.score > 0.6) { T.delta = r.lag - expect; return; }
      // в начале тишина — сравнивать нечего; меряем на стыке первых двух кусков
      if (track === T && T.plan.length > 1) { await getChunk(0); await getChunk(1); }
    } catch (e) { }
  })();
}

/* Расшифровать кусок k и найти, с какого отсчёта трека он начинается */
async function getChunk(k) {
  const T = track;
  if (!T) return null;
  if (T.whole) return T.chunks.get(0);
  const had = T.chunks.get(k);
  if (had) return had.ab ? had : had.p;
  const c = T.plan[k];
  if (!c) return null;
  const p = (async () => {
    const raw = await chunkBytes(T, k);
    if (track !== T) throw new Error('cancelled');
    const ab = await decodeAB(raw.slice(0));           // расшифровщик забирает память себе — отдаём копию
    let start;
    if (k === 0) start = 0;
    else {
      // по совпадению звука с предыдущим куском, если он под рукой
      const prevEntry = T.chunks.get(k - 1);
      const prev = prevEntry && prevEntry.ab ? prevEntry : (prevEntry && await prevEntry.p);
      if (prev && prev.ab) {
        const expect = Math.round((c.from - T.plan[k - 1].from) * T.spfCtx);
        const r = MP3Chunker.align(monoOf(prev.ab), monoOf(ab), Math.round((PRE - 20) * T.spfCtx), expect,
          Math.round(3000 * actx.sampleRate / 44100));
        start = prev.start + (r.score > 0.6 ? r.lag : expect);
        T.lastScore = r.score;
        if (r.score > 0.6) { T.delta = start - c.from * T.spfCtx; T.cal = Promise.resolve(); }   // запомнить задержку этого браузера
      } else {
        await calibrate(T);
        start = Math.round(c.from * T.spfCtx + (T.delta || 0));   // перемотка в середину: по счёту кадров
      }
    }
    const e = { k, ab, start, p: null };
    if (track === T) T.chunks.set(k, e);
    return e;
  })();
  T.chunks.set(k, { k, p });
  try { return await p; } catch (e) { T.chunks.delete(k); throw e; }
}
/* с какого отсчёта трека играет кусок k (у первого — с нуля, у остальных — после разгона) */
function playFrom(e) { return e.k === 0 ? 0 : e.start + Math.round((PRE - 8) * track.spfCtx); }
function chunkOfSample(sample) {
  if (!track || track.whole) return 0;
  const f = sample / track.spfCtx;
  return Math.max(0, Math.min(track.plan.length - 1, Math.floor(f / track.plan[0].to)));
}

/* моменты движка ↔ общие часы сервера */
function outLatency() { return actx ? (actx.outputLatency || actx.baseLatency || 0) : 0; }
function ctxForServer(ts) { return actx.currentTime + (ts - now()) / 1000 - outLatency(); }
function expectedPos() { return serverOffset + (now() - serverStartAt) / 1000; }
function musicPos() {
  if (!playing || !actx) return serverOffset;
  return anchorTrack + (actx.currentTime - anchorCtx);
}

/* Запустить кусок e так, чтобы он вступил ровно с отсчёта трека fromSample */
function launch(e, fromSample, fadeIn) {
  const sr = actx.sampleRate;
  // привязка заново к общим часам при каждом куске — так расхождение не накапливается
  anchorCtx = ctxForServer(serverStartAt);
  anchorTrack = serverOffset;
  const whenTrack = fromSample / sr;
  let when = anchorCtx + (whenTrack - anchorTrack);
  let offset = (fromSample - e.start) / sr;
  const late = actx.currentTime + 0.02 - when;
  if (late > 0) { when += late; offset += late; fromSample += Math.round(late * sr); }
  if (offset >= e.ab.duration) return null;
  const src = actx.createBufferSource(), g = actx.createGain();
  src.buffer = e.ab;
  src.connect(g).connect(musicGain);
  if (fadeIn) { g.gain.setValueAtTime(0, when); g.gain.linearRampToValueAtTime(1, when + FADE); }
  src.start(when, Math.max(0, offset));
  const item = { k: e.k, src, gain: g, from: fromSample, startCtx: when };
  src.onended = () => { sched = sched.filter(x => x !== item); };
  sched.push(item);
  return item;
}

/* Подготовить следующий кусок заранее и вклеить его в нужный момент */
let scheduling = false;
async function scheduleAhead() {
  if (scheduling || !playing || !track || track.whole || !actx) return;
  const last = sched[sched.length - 1];
  /* Играем, а в очереди пусто: сеть не успела или кусок опоздал. Раньше так и
     оставалась тишина с надписью «играет». Берём то место, где комната сейчас. */
  if (!last) { startAt(serverStartAt, serverOffset); return; }
  const k = last.k + 1;
  if (k >= track.plan.length || sched.some(x => x.k === k)) return;
  const lastEntry = track.chunks.get(last.k);
  if (!lastEntry || !lastEntry.ab) return;
  const secLeft = (lastEntry.start + lastEntry.ab.length) / actx.sampleRate - musicPos();
  if (secLeft > 8) return;                       // рано — память бережём
  scheduling = true;
  try {
    const tok = loadToken;
    const e = await getChunk(k);
    if (!e || tok !== loadToken || !playing) return;
    fillAhead(track, k + 1);
    const from = playFrom(e);
    const cur = sched.find(x => x.k === k - 1);
    const item = launch(e, from, true);
    if (item && cur) {                           // старый кусок гаснет там же, где вступает новый
      cur.gain.gain.setValueAtTime(1, item.startCtx);
      cur.gain.gain.linearRampToValueAtTime(0, item.startCtx + FADE);
      try { cur.src.stop(item.startCtx + FADE + 0.01); } catch (er) { }
    } else if (!item) stalls++;
    // память: держим только соседние куски
    for (const key of [...track.chunks.keys()]) if (key < k - 1) track.chunks.delete(key);
  } catch (er) { stalls++; }
  finally { scheduling = false; }
}

function stopSource() {
  sched.forEach(x => { try { x.src.onended = null; x.src.stop(); } catch (e) { } });
  sched = [];
  playing = false;
}

let starting = null;
async function startAt(startAtServer, offset) {
  if (!buffer || !track) return;
  if (starting && starting.at === startAtServer && starting.offset === offset && starting.T === track) return;   // это место уже готовится
  stopSource();
  serverStartAt = startAtServer; serverOffset = offset;
  const me = starting = { at: startAtServer, offset, T: track };
  const tok = ++loadToken;
  try {
    /* Без касания телефон движок не запустит, и ожидание может не кончиться
       никогда — ждём недолго и показываем подсказку «коснитесь экрана». */
    if (actx.state !== 'running') await Promise.race([actx.resume().catch(() => { }), sleep(500)]);
    if (tok !== loadToken) return;
    if (actx.state !== 'running') { musicBlocked = true; toast(t('toast.tapmusic')); }
    const T = track, sr = actx.sampleRate;
    if (expectedPos() >= buffer.duration) { serverOffset = 0; setState('state.ended'); if (isMaster) wsSend({ type: 'ended' }); return; }
    let e, k;
    for (;;) {
      k = chunkOfSample(Math.max(0, Math.round(expectedPos() * sr)));
      const slow = setTimeout(() => { if (tok === loadToken) setState('state.loading'); }, 600);
      try { e = await getChunk(k); }
      catch (er) { if (tok === loadToken) reportTrack(currentTrack, er.message === 'missing' ? 'network' : 'badformat'); return; }
      finally { clearTimeout(slow); }
      if (tok !== loadToken) return;
      if (chunkOfSample(Math.max(0, Math.round(expectedPos() * sr))) === k) break;   // пока качали, комната ушла в следующий кусок
    }
    playing = true;
    // если перемотали глубже начала куска — стартуем с нужного места внутри него
    launch(e, Math.max(playFrom(e), Math.round(expectedPos() * sr)), k > 0);
    if (!T.whole) {
      for (const key of [...T.chunks.keys()]) if (Math.abs(key - k) > 1) T.chunks.delete(key);   // память: только соседние куски
      fillAhead(T, k + 1);
    }
    setState('state.playing');
  } finally { if (starting === me) starting = null; }
}

/* Загрузка трека. Сервер присылает оглавление и отдаёт трек кусками по 20 секунд —
   с любого места сразу. Скорость фоновой докачки ограничена: частые пакеты голоса
   не любят длинной очереди перед собой. 120 КБ/с — это в 5–7 раз быстрее, чем нужно
   для звука. Если голос проседает, скорость падает ещё вдвое с лишним (rateScale). */
const RATE = 120 * 1024;
let rateScale = 1;
const sleep = ms => new Promise(r => setTimeout(r, ms));
/* файл целиком — для форматов, которые по кускам не режутся (wav, flac, ogg…) */
async function downloadWhole(T, onStep) {
  for (let n = 0; ; n++) {
    try {
      const r = await fetch(T.src);
      if (!r.ok) throw Object.assign(new Error('http'), { status: r.status, final: r.status < 500 });
      const total = +r.headers.get('Content-Length') || T.size, rd = r.body.getReader(), parts = [];
      let got = 0;
      for (;;) {
        const { done, value } = await rd.read(); if (done) break;
        if (T !== loadingTrack) { rd.cancel().catch(() => { }); throw Object.assign(new Error('cancelled'), { final: true }); }
        parts.push(value); got += value.length; onStep(got / total);
      }
      return await new Blob(parts).arrayBuffer();
    } catch (e) { if (e.final || n >= 4) throw e; await sleep(1500); }
  }
}
function reportTrack(tr, reason) {
  setState(reason === 'badformat' ? 'state.badformat' : 'state.loadfail');
  const text = t('bad.' + reason, { title: tr ? tr.title : '' });
  toast(text);
  if (ws && ws.readyState === 1) wsSend({ type: 'note', text });
}

/* Что сейчас происходит в комнате — по последнему слову сервера. Пока трек
   грузится, комната может встать на паузу или уйти вперёд; раньше загрузка
   доигрывала старую команду, и у гостя звучало то, что у Мастера уже стоит. */
let roomPlay = { trackId: null, playing: false, startAt: 0, offset: 0 };
function followRoom() {
  if (!buffer || !track || !currentTrack || currentTrack.id !== roomPlay.trackId) return;
  if (roomPlay.playing) {
    const inStep = playing && serverStartAt === roomPlay.startAt && Math.abs(serverOffset - roomPlay.offset) < 0.01;
    if (!inStep) startAt(roomPlay.startAt, roomPlay.offset); else setState('state.playing');
  } else {
    if (playing || starting) { stopSource(); loadToken++; }
    serverOffset = roomPlay.offset; pos = roomPlay.offset;
  }
}

/* Один трек — одна загрузка. Раньше команда «играть», пришедшая до конца
   загрузки, начинала её сначала: на медленной сети гость не догонял никогда. */
let loadingTrack = null, loading = null;
function loadTrack(trackId) {
  if (loading && loading.id === trackId) return loading.p;
  if (currentTrack && currentTrack.id === trackId && buffer && track) {   // уже загружен: качать нечего
    stopSource(); loadToken++;
    setState('state.ready');
    wsSend({ type: 'ready', trackId });
    return Promise.resolve();
  }
  const me = loading = { id: trackId, p: null };
  me.p = doLoad(trackId).finally(() => { if (loading === me) loading = null; });
  return me.p;
}
/* Сколько минут телефон выдержит трек, расшифрованный целиком: минута — это
   23 МБ памяти. Дальше Safari закрывает страницу, и человек вылетает из комнаты. */
const WHOLE_MAX_MIN = /iPhone|iPad|iPod|Android/i.test(navigator.userAgent) || (navigator.maxTouchPoints > 1 && /Mac/.test(navigator.platform || '')) ? 15 : 60;

async function doLoad(trackId) {
  const tr = tracks.find(x => x.id === trackId);
  if (!tr) return;
  const token = ++loadToken;
  currentTrack = tr;
  ui.title.textContent = tr.title;
  setState('state.loading');
  stopSource();
  buffer = null; track = null;
  if (tr.bad) { reportTrack(tr, tr.bad); return; }
  initAudio();
  if (!actx) return;
  const T = loadingTrack = { src: api(tr.url), ver: '', chunks: new Map(), bytes: new Map(), plan: [], gotChunks: 0, delta: 0, whole: false, spfCtx: 1, fill: null };
  const stale = () => loadingTrack !== T;
  try {
    let m = null;
    for (let n = 0; !m; n++) {
      if (stale()) return;
      try {
        const r = await fetch(T.src + '?meta=1');
        if (r.status === 404) throw Object.assign(new Error('missing'), { status: 404 });
        // сервер прежней версии (минута во время выкладки) оглавления не знает и шлёт сам файл
        if (r.ok) { if (/json/.test(r.headers.get('Content-Type') || '')) m = await r.json(); else { r.body && r.body.cancel(); throw new Error('old server'); } }
        else throw new Error('http');
      } catch (e) { if (e.status === 404 || n >= 5) throw e; await sleep(1500); }
    }
    if (stale()) return;
    T.ver = m.ver; T.size = m.size;
    if (!m.whole) {
      T.spfCtx = m.spf * actx.sampleRate / m.sampleRate;
      T.plan = m.plan.map(([from, to], k) => ({ k, from, to }));
      T.duration = m.duration;
      track = T;
      // сразу тот кусок, который сейчас звучит в комнате: гость, вошедший посреди трека, начала не ждёт
      const here = roomPlay.trackId !== trackId ? 0 : roomPlay.playing ? roomPlay.offset + (now() - roomPlay.startAt) / 1000 : roomPlay.offset;
      await getChunk(chunkOfSample(Math.max(0, Math.min(here, m.duration - 1)) * actx.sampleRate));
    } else {
      const raw = await downloadWhole(T, x => { if (!stale()) ui.state.textContent = t('state.loading') + ' ' + Math.round(x * 100) + '%'; });
      if (stale()) return;
      const min = await lengthOf(new Blob([raw])) / 60;
      if (stale()) return;
      if (min > WHOLE_MAX_MIN) { reportTrack(tr, 'toolong'); return; }
      const ab = await decodeAB(raw);
      if (stale()) return;
      T.whole = true; T.plan = [{ k: 0, from: 0, to: 0 }]; T.duration = ab.duration;
      T.chunks.set(0, { k: 0, ab, start: 0 });
      track = T;
    }
  } catch (e) {
    if (!stale()) reportTrack(tr, e.status === 404 ? 'missing' : /http|fetch|network|missing|old server|load failed/i.test(e.message || '') ? 'network' : 'badformat');
    return;
  }
  if (stale()) return;
  buffer = { duration: T.duration };
  setState('state.ready');
  wsSend({ type: 'ready', trackId });
}
/* длина записи без расшифровки — чтобы не взяться за непосильную */
function lengthOf(blob) {
  return new Promise(res => {
    const a = document.createElement('audio'), u = URL.createObjectURL(blob);
    const end = v => { clearTimeout(tm); URL.revokeObjectURL(u); a.removeAttribute('src'); res(isFinite(v) ? v : 0); };
    const tm = setTimeout(() => end(0), 4000);
    a.preload = 'metadata'; a.onloadedmetadata = () => end(a.duration); a.onerror = () => end(0); a.src = u;
  });
}

/* каждые 300 мс: подготовить следующий кусок, проверить конец и общие часы */
setInterval(() => {
  if (!playing || !buffer || !actx) return;
  if (actx.state !== 'running') { musicBlocked = true; return; }
  scheduleAhead();
  pos = musicPos();
  drift = pos - expectedPos() - outLatency();
  if (pos >= buffer.duration - 0.05) { playing = false; setState('state.ended'); if (isMaster && ws && ws.readyState === 1) wsSend({ type: 'ended' }); }
  // сильно разошлись (телефон уснул, вкладка была в фоне) — перезапуск с нужного места
  if (playing && Math.abs(drift) > 0.25) { hardResyncs++; startAt(serverStartAt, serverOffset); }
}, 300);

/* полоса прокрутки и время */
setInterval(() => {
  var c = $('#tClock');
  if (c) c.textContent = new Date().toLocaleTimeString(lang, { hour: '2-digit', minute: '2-digit' });
  if (!buffer || !buffer.duration) return;
  const p = musicPos();
  if (!seeking) ui.seek.value = Math.min(100, (p / buffer.duration) * 100);
  ui.cur.textContent = fmt(Math.max(0, p));
  ui.rem.textContent = '−' + fmt(Math.max(0, buffer.duration - p));
}, 200);

/* ---------------- 3. голос ---------------- */
/* На айфоне громкость звукового элемента заблокирована Apple: ставишь 0,5,
   читаешь — там снова 1. Поэтому ползунок голоса ни на что не влиял.
   Проверяем это при запуске и на таких устройствах пускаем голос через
   собственный регулятор громкости в Web Audio. */
const VOLUME_LOCKED = (() => {
  try { const a = document.createElement('audio'); a.volume = 0.5; return Math.abs(a.volume - 0.5) > 0.01; }
  catch (e) { return false; }
})();
let voiceNode = null, remoteAn = null, voiceFallback = false, remoteLevel = 0, outLevel = 0, outAn = null;
let voiceRoute = 'element', statsRemote = 0, statsSelf = 0, deafSince = 0, remoteStream = null;
/* Голос собеседника ВСЕГДА начинает звучать обычным звуковым элементом — так
   он слышен на любом устройстве. Рядом тот же поток слушает звуковой движок
   (только слушает, наружу не звучит). Как только движок услышал живой звук,
   голос переводится на его регулятор громкости: ползунок работает ровно,
   а на айфоне — вообще только так. Если движок молчит — остаёмся на элементе
   и голос не пропадает. А если мы уже на регуляторе и он оглох, хотя пакеты
   идут и собеседник говорит, — возврат на элемент. */
function lvl(an) {
  const a = new Uint8Array(an.fftSize); an.getByteTimeDomainData(a);
  let s = 0; for (let i = 0; i < a.length; i++) { const v = (a[i] - 128) / 128; s += v * v; }
  return Math.sqrt(s / a.length);
}
function connectedNow() { return !!pc && (pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed'); }
let liveHits = 0, rxRate = 0, rxPrev = 0, rxPrevAt = 0;
function probeVoice(stream) {
  if (!vctx) ensureVoiceCtx();
  if (!vctx || !voiceGain) return;
  if (voiceNode && voiceNode.mediaStream === stream) return;
  try {
    if (voiceNode) voiceNode.disconnect();
    voiceNode = vctx.createMediaStreamSource(stream);
    remoteAn = vctx.createAnalyser(); remoteAn.fftSize = 512;
    voiceNode.connect(remoteAn);           // только слушает: звук пока идёт элементом
    voiceRoute = 'element'; liveHits = 0; deafSince = 0;
    remoteAudio.muted = false; playRemote();
    if (vctx.state !== 'running') vctx.resume().catch(() => { });
  } catch (e) { voiceNode = null; remoteAn = null; voiceRoute = 'element'; remoteAudio.muted = false; }
}
function promoteVoice() {
  if (!voiceNode || voiceRoute !== 'element' || voiceFallback) return;
  try { voiceNode.connect(voiceGain); } catch (e) { return; }
  voiceRoute = 'gain'; deafSince = 0;
  remoteAudio.muted = true;                // элемент только «потребляет» поток
}
function useElementRoute(stuck) {
  if (voiceNode && voiceRoute === 'gain') { try { voiceNode.disconnect(voiceGain); } catch (e) { } }
  voiceRoute = 'element';
  if (stuck) voiceFallback = true;
  remoteAudio.muted = false;
  playRemote();
}
setInterval(() => {
  if (outAn) outLevel = lvl(outAn);
  if (!remoteAn) return;
  remoteLevel = lvl(remoteAn);
  if (voiceRoute === 'element' && !voiceFallback) {
    if (remoteLevel > 0.008 && ++liveHits >= 4) promoteVoice();
  } else if (voiceRoute === 'gain') {
    /* Оглох ли регулятор: пакеты идут (≥20 в секунду), собеседник говорит
       (по его же сообщению или по статистике), а на входе движка тишина. */
    const flowing = connectedNow() && rxRate >= 20;
    const talking = peerSpeaking || statsRemote > 0.02;
    if (flowing && talking && remoteLevel < 0.002) {
      if (!deafSince) deafSince = performance.now();
      else if (performance.now() - deafSince > 3000) useElementRoute(true);
    } else deafSince = 0;
  }
}, 200);
setInterval(() => { if (duckGain) applyDuck(); }, 300);
/* уровни прямо из соединения: работают на любом телефоне, без звукового движка */
setInterval(async () => {
  if (!pc || pc.iceConnectionState === 'closed') return;
  try {
    const st = await pc.getStats();
    st.forEach(r => {
      if (r.kind !== 'audio') return;
      if (r.type === 'inbound-rtp') {
        if (typeof r.audioLevel === 'number') statsRemote = r.audioLevel;
        if (typeof r.packetsReceived === 'number') {
          const now = performance.now();
          if (rxPrevAt && now > rxPrevAt) rxRate = Math.max(0, (r.packetsReceived - rxPrev) / ((now - rxPrevAt) / 1000));
          rxPrev = r.packetsReceived; rxPrevAt = now;
        }
      }
      if (r.type === 'media-source' && typeof r.audioLevel === 'number') statsSelf = r.audioLevel;
    });
  } catch (e) { }
}, 400);
/* Айфон не даёт звучать входящему голосу без касания пользователя.
   Поэтому пробуем сразу, а если отказали — повторяем при первом же касании. */
let remoteBlocked = false;
function playRemote() {
  const a = document.querySelector('#remoteAudio');
  if (!a || !a.srcObject) return;
  // на своём регуляторе элемент молчит, но играет: иначе Chrome не отдаёт звук
  a.muted = voiceRoute === 'gain';
  const p = a.play();
  if (p && p.catch) p.then(() => { remoteBlocked = false; }).catch(() => { remoteBlocked = true; });
}
['touchend', 'click', 'keydown'].forEach(ev =>
  document.addEventListener(ev, () => { if (remoteBlocked) playRemote(); }, { passive: true }));
let pc = null, localStream = null, remoteAudio = $('#remoteAudio');
let makingOffer = false, polite = true, isInitiator = false;
let otherId = null, queuedSignals = [], gotRemote = false, stalled = 0;
let pendingCandidates = [], iceSent = 0, iceGot = 0, iceDropped = 0;
/* Номер звонка. Его назначает вызывающая сторона при каждой сборке соединения и
   ставит на каждый сигнал. По нему отсекаются кандидаты и ответы от прошлой
   сборки, а отвечающая сторона понимает, что собеседник собрал звонок заново. */
let callId = null, peerAway = false;
let badSince = 0, lastKick = 0, kicks = 0, lastRebuild = 0, rebuilds = 0, sockDrops = 0;
/* Сообщения по сети приходят пачкой, и каждое обрабатывается само по себе.
   Кандидат мог обогнать предложение — тогда браузер его отвергал, и связь
   оставалась без единой пары адресов. Поэтому обрабатываем строго по очереди. */
let signalChain = Promise.resolve();
function enqueueSignal(m) {
  signalChain = signalChain.then(() => onSignal(m)).catch(e => console.warn('сигнал', e));
  return signalChain;
}
let micOn = true, headphones = false, micError = null, selfLevel = 0;
/* Беззвучная дорожка-заглушка. Если микрофон не дали, соединение всё равно
   строится с ней, а когда доступ появится — она просто заменяется настоящей,
   без перезвона. Раньше без микрофона соединение собиралось кривым. */
function silentTrack() {
  try {
    if (!actx) initAudio();
    const dst = actx.createMediaStreamDestination();
    const osc = actx.createOscillator(), g = actx.createGain();
    g.gain.value = 0; osc.connect(g).connect(dst); osc.start();
    return dst.stream.getAudioTracks()[0];
  } catch (e) { return null; }
}
let selfSpeaking = false, peerSpeaking = false;
let stats = { rtt: 0, loss: 0, jitter: 0 };

/* Живая ли дорожка микрофона. После телефонного звонка, смены наушников или
   захвата микрофона другим приложением дорожка «кончается» и дальше молчит,
   хотя переключатель показывает «включён». */
function micTrack() {
  const tr = localStream && localStream.getAudioTracks()[0];
  return tr && tr.readyState !== 'ended' ? tr : null;
}

/* Куда в звонке подставлять свою дорожку. Обычно это отправитель с дорожкой
   (настоящей или заглушкой). Но если соединение собралось вовсе без неё, такого
   отправителя нет — раньше микрофон в этом случае не попадал в звонок никогда:
   один слышит, второго не слышно. Тогда берём сам аудиоканал и открываем его
   в обе стороны. */
function audioSender() {
  if (!pc) return null;
  const s = pc.getSenders().find(x => x.track && x.track.kind === 'audio');
  if (s) return { sender: s, tr: null };
  const tr = pc.getTransceivers
    ? pc.getTransceivers().find(x => !x.stopped && x.receiver && x.receiver.track && x.receiver.track.kind === 'audio') : null;
  return tr ? { sender: tr.sender, tr } : null;
}
async function putTrack(track) {
  const a = audioSender();
  if (!a) return;
  await a.sender.replaceTrack(track);
  if (a.tr && a.tr.direction !== 'sendrecv') {
    try { a.tr.direction = 'sendrecv'; } catch (e) { }
    if (!isInitiator) sendSignal({ needOffer: true });   // вызывающая сторона узнаёт об этом сама
  }
}

let micMutedAt = 0, micBusy = false, micRetryAt = 0, micWait = 2000, micRestarts = 0;
async function getMic() {
  const constraints = {
    audio: {
      // в наушниках эхоподавление только вредит голосу, без него звук шире
      // портит голос именно эхоподавление, поэтому в наушниках снимаем его
      // и автогромкость, а подавление шума оставляем — оно полезно всегда
      echoCancellation: !headphones,
      noiseSuppression: true,
      autoGainControl: !headphones,
      channelCount: 1
    }, video: false
  };
  const s = await navigator.mediaDevices.getUserMedia(constraints);
  micError = null;
  const track = s.getAudioTracks()[0];
  if (!track) throw Object.assign(new Error('no audio track'), { name: 'NoTrack' });
  track.enabled = micOn;
  micMutedAt = track.muted ? Date.now() : 0;
  track.onended = () => { if (localStream === s) checkMic(true); };
  track.onmute = () => { if (localStream === s) micMutedAt = Date.now(); };
  track.onunmute = () => { if (localStream === s) { micMutedAt = 0; micWait = 2000; } };
  // дорожка в соединении уже есть (настоящая или беззвучная заглушка) — меняем её
  if (pc) await putTrack(track);
  if (localStream) localStream.getTracks().forEach(t => { t.onended = null; t.stop(); });
  localStream = s;
  watchLevel(s);
  if (vctx && !vctxAfterMic) ensureVoiceCtx(true);
  return s;
}

/* Проверка микрофона: дорожка кончилась или молчит дольше четырёх секунд —
   берём микрофон заново и подставляем в идущий звонок, без перезвона. Попытки
   редеют (2, 4, 8… до 30 секунд): пока идёт телефонный разговор, микрофон
   всё равно не отдадут. */
async function checkMic(atOnce) {
  if (!wantRoom || micBusy || !localStream) return;    // микрофона не было вовсе — это отказ, а не потеря
  const tr = localStream.getAudioTracks()[0];
  const dead = !tr || tr.readyState === 'ended';
  const mute = !!tr && tr.muted === true && micMutedAt > 0 && Date.now() - micMutedAt > 4000;
  if (!dead && !mute) return;
  if (!atOnce && Date.now() < micRetryAt) return;
  micBusy = true;
  let ok = false;
  try { await getMic(); micRestarts++; const nt = micTrack(); ok = !!nt && nt.muted !== true; }
  catch (e) { if (dead) micError = (e && e.name) || 'error'; }
  finally { micBusy = false; micWait = ok ? 2000 : Math.min(30000, micWait * 2); micRetryAt = Date.now() + micWait; }
}
setInterval(() => { if (!document.hidden) checkMic(false); }, 2000);

/* Первое предложение делает ровно один из двоих — тот, у кого меньше
   идентификатор. Так не бывает встречных предложений, а значит и тупика.
   Роль Мастера тут ни при чём: её можно передавать, не трогая связь.

   Список участников — единственный источник правды о том, нужен ли звонок.
   Собеседника нет — звонка нет. Собеседник тот же — звонок не трогаем, что бы
   ни происходило с сокетами. Собеседник другой — звонок собирается заново.
   Раньше звонок создавался только «если его ещё нет», а закрывался по любому
   сообщению «кто-то ушёл»: после смены сети оба оставались в комнате без звонка,
   и поднять его можно было только перезагрузкой страницы. */
function syncPeer(peers) {
  const other = peers.find(p => p.id !== selfId);
  if (!other) {
    /* Сервер только что перезапустился, и собеседник ещё не успел к нему вернуться.
       Голос идёт напрямую и жив — не рвём, даём собеседнику двадцать секунд. */
    if (restartAt && Date.now() - restartAt < 20000 && pc && connectedNow()) {
      peerAway = true;
      setTimeout(() => { if (restartAt && peerAway && Date.now() - restartAt >= 20000) { restartAt = 0; dropCall(); } }, 20100);
      return;
    }
    if (otherId || pc) dropCall();
    return;
  }
  restartAt = 0;
  peerAway = !!other.away;
  if (other.id !== otherId) { if (pc) closePeer(); otherId = other.id; }
  isInitiator = selfId < otherId;
  polite = !isInitiator;
  if (!pc) makePeer();
}

/* закрыть соединение, оставив собеседника: за этим обычно следует сборка заново */
function closePeer() {
  if (pc) { try { pc.close(); } catch (e) { } }
  pc = null; callId = null; queuedSignals = []; pendingCandidates = [];
  if (voiceNode) { try { voiceNode.disconnect(); } catch (e) { } voiceNode = null; }
  remoteAn = null; voiceRoute = 'element'; gotRemote = false; deafSince = 0; badSince = 0;
}
/* собеседника больше нет */
function dropCall() {
  closePeer();
  remoteAudio.srcObject = null; remoteStream = null;
  voiceFallback = false; statsRemote = 0; otherId = null; peerAway = false; kicks = 0;
  peerSpeaking = false; applyDuck();
}

function flushSignals() {
  const q = queuedSignals; queuedSignals = [];
  for (const m of q) enqueueSignal(m);
}

const newCallId = () => Math.random().toString(36).slice(2, 10);
/* сигнал звонка: с номером звонка и адресатом; при обрыве сокета ждёт в очереди */
function sendSignal(data) {
  if (callId) data.call = callId;
  wsSend({ type: 'signal', to: otherId, data }, true);
}

function makePeer() {
  pc = new RTCPeerConnection({ iceServers: cfg.iceServers, bundlePolicy: 'max-bundle' });
  const mine = pc;
  callId = isInitiator ? newCallId() : null;       // отвечающая сторона узнаёт номер из предложения
  gotRemote = false; stalled = 0; pendingCandidates = []; iceSent = iceGot = iceDropped = 0;
  rxPrev = 0; rxPrevAt = 0; rxRate = 0; liveHits = 0; badSince = 0;

  /* Своя дорожка есть всегда: живой микрофон, а без него — беззвучная заглушка.
     Нет и её (звуковой движок не поднялся) — вызывающая сторона всё равно
     открывает аудиоканал в обе стороны, чтобы микрофон можно было подставить позже. */
  const live = micTrack();
  const myTrack = live || silentTrack();
  if (myTrack) pc.addTrack(myTrack, live ? localStream : new MediaStream([myTrack]));
  else if (isInitiator && pc.addTransceiver) { try { pc.addTransceiver('audio', { direction: 'sendrecv' }); } catch (e) { } }
  if (localStream && !live) checkMic(true);        // микрофон был, но дорожка кончилась — берём заново

  /* Приём голоса собеседника — так, как это сделано в веб-версии Телеграма:
     поток в звуковой элемент, звук включён, playsinline, сразу play().
     Дорожка сначала приходит «немой» и оживает, когда реально пошли пакеты;
     в этот момент поток подключается к элементу заново и снова play() —
     это обход известной ошибки Safari, когда собеседника не слышно,
     хотя дорожка «живая» (отчёт WebKit 198545). К звуковому движку поток
     подключаем только после установки соединения: если раньше, узел
     навсегда выдаёт тишину. */
  pc.ontrack = e => {
    if (pc !== mine) return;
    gotRemote = true;
    const stream = e.streams[0] || new MediaStream([e.track]);
    remoteStream = stream;
    if (voiceNode && voiceRoute === 'gain') { try { voiceNode.disconnect(voiceGain); } catch (er) { } }
    voiceRoute = 'element'; liveHits = 0; deafSince = 0;
    remoteAudio.srcObject = stream;
    remoteAudio.muted = false;
    remoteAudio.setAttribute('playsinline', 'true');
    remoteAudio.volume = Math.pow(+ui.voice.value / 100, 1.5);
    playRemote();
    e.track.onunmute = () => {
      if (pc !== mine) return;
      if (voiceRoute !== 'gain') { remoteAudio.srcObject = stream; remoteAudio.muted = false; }
      playRemote();
      if (connectedNow()) probeVoice(stream);
    };
    if (connectedNow()) probeVoice(stream);
  };
  pc.onicecandidate = e => {
    if (pc !== mine || !e.candidate) return;
    iceSent++;
    sendSignal({ candidate: e.candidate });
  };
  pc.onnegotiationneeded = () => { if (pc === mine && isInitiator) offerNow(false); };   // отвечающая сторона предложений не шлёт
  pc.oniceconnectionstatechange = () => {
    if (pc !== mine) return;
    const s = pc.iceConnectionState;
    if (connectedNow()) {
      badSince = 0; kicks = 0;
      if (remoteStream && !voiceNode) probeVoice(remoteStream);
      adaptBitrate(true);
      return;
    }
    if ((s === 'failed' || s === 'disconnected') && !badSince) badSince = Date.now();
    if (s === 'failed') { toast(t('toast.icefail')); kickCall(); }
  };

  flushSignals();

  // ограничиваем голос: моно, немного, но стабильно
  setTimeout(async () => {
    if (!pc || pc !== mine) return;       // за полсекунды соединение могло закрыться
    const sender = pc.getSenders().find(s => s.track && s.track.kind === 'audio');
    if (!sender) return;
    const p = sender.getParameters();
    p.encodings = [{ maxBitrate: 40000, networkPriority: 'high', priority: 'high' }];
    try { await sender.setParameters(p); } catch (e) { }
  }, 500);
}

/* Настройка кодека в описании соединения: встроенное восстановление потерянных
   пакетов (FEC) — голос переживает потери до 10–20%; моно; умеренный битрейт.
   Так делают в примерах webrtc.github.io/samples и во всех звонилках. */
function tuneSdp(sdp) {
  if (!sdp) return sdp;
  const m = sdp.match(/a=rtpmap:(\d+) opus\/48000/i);
  if (!m) return sdp;
  const pt = m[1], extra = 'minptime=10;useinbandfec=1;stereo=0;sprop-stereo=0;maxaveragebitrate=32000;cbr=0;usedtx=0';
  const re = new RegExp('a=fmtp:' + pt + ' ([^\\r\\n]*)');
  if (re.test(sdp)) sdp = sdp.replace(re, (all, p) => 'a=fmtp:' + pt + ' ' + p.replace(/;?(useinbandfec|minptime|stereo|sprop-stereo|maxaveragebitrate|cbr|usedtx)=[^;]*/g, '').replace(/^;+|;+$/g, '') + (p.replace(/;?(useinbandfec|minptime|stereo|sprop-stereo|maxaveragebitrate|cbr|usedtx)=[^;]*/g, '').replace(/^;+|;+$/g, '') ? ';' : '') + extra);
  else sdp = sdp.replace(new RegExp('(a=rtpmap:' + pt + ' opus\\/48000[^\\r\\n]*\\r?\\n)'), '$1a=fmtp:' + pt + ' ' + extra + '\r\n');
  return sdp;
}
async function setLocalTuned(init) {
  const d = init || await (pc.remoteDescription && pc.remoteDescription.type === 'offer' ? pc.createAnswer() : pc.createOffer());
  d.sdp = tuneSdp(d.sdp);
  await pc.setLocalDescription(d);
}

/* Пересборка звонка с нуля — когда перезапуск путей не помог. Собирает всегда
   вызывающая сторона: номер звонка назначает она, а отвечающая, получив
   предложение с новым номером, сама собирает своё соединение заново. Раньше
   стороны договаривались о пересборке отдельным сообщением; если оно терялось,
   новое предложение приходило в старое соединение, и звонок не поднимался. */
function rebuildPeer() {
  lastRebuild = Date.now(); rebuilds++;
  closePeer();
  voiceFallback = false;
  if (otherId) makePeer();
}
function requestRebuild() {
  // в долгой встрече пароли ретранслятора могли состариться — просим свежие
  if (Date.now() - cfgAt > 30 * 60000) wsSend({ type: 'ice' });
  if (isInitiator) rebuildPeer();
  else { lastRebuild = Date.now(); sendSignal({ rebuild: true }); }
}

/* Голос важнее всего: при потерях и большой задержке снижаем свой битрейт,
   при хорошей сети возвращаем. Музыка канал не занимает — она уже на устройстве. */
let lastLost = 0, lastSent = 0, lowBitrate = false;
async function adaptBitrate(reset) {
  if (!pc) return;
  if (reset) { lastLost = 0; lastSent = 0; return; }
  try {
    const st = await pc.getStats();
    let lost = 0, sent = 0, rtt = 0;
    st.forEach(r => {
      if (r.type === 'remote-inbound-rtp' && r.kind === 'audio') { lost = r.packetsLost || 0; if (r.roundTripTime) rtt = r.roundTripTime; }
      if (r.type === 'outbound-rtp' && r.kind === 'audio') sent = r.packetsSent || 0;
    });
    const dl = lost - lastLost, ds = sent - lastSent;
    lastLost = lost; lastSent = sent;
    if (ds < 20) return;
    const lossPct = dl / ds * 100;
    const bad = lossPct > 5 || rtt > 0.35, good = lossPct < 1 && rtt < 0.2;
    if ((bad && !lowBitrate) || (good && lowBitrate)) {
      lowBitrate = bad && !good;
      rateScale = lowBitrate ? 0.4 : 1;      // голос важнее: загрузка музыки отходит в тень
      const sender = pc.getSenders().find(x => x.track && x.track.kind === 'audio');
      if (!sender) return;
      const p = sender.getParameters(); if (!p.encodings || !p.encodings.length) p.encodings = [{}];
      p.encodings[0].maxBitrate = lowBitrate ? 16000 : 40000;
      try { await sender.setParameters(p); } catch (e) { }
    }
  } catch (e) { }
}
setInterval(() => adaptBitrate(false), 2000);

/* Предложение соединения. restart — с перезапуском путей (новые адреса, тот же звонок). */
async function offerNow(restart) {
  if (!pc || !isInitiator || makingOffer) return;
  const mine = pc;
  try {
    makingOffer = true;
    const o = await mine.createOffer(restart ? { iceRestart: true } : undefined);
    if (pc !== mine) return;
    await setLocalTuned(o);
    if (pc === mine) sendSignal({ description: pc.localDescription });
  } catch (e) { console.warn('предложение', e); } finally { makingOffer = false; }
}

async function onSignal(m) {
  const d = m.data || {};
  if (m.from && otherId && m.from !== otherId) return;    // сигнал от прежнего собеседника или его призрака
  if (!pc) { queuedSignals.push(m); if (queuedSignals.length > 40) queuedSignals.shift(); return; }
  if (d.rebuild) {                                  // отвечающая сторона просит собрать звонок заново
    if (isInitiator && Date.now() - lastRebuild > 3000) rebuildPeer();
    return;
  }
  if (d.needOffer) { if (isInitiator) offerNow(true); return; }   // собеседник просит повторить
  /* Номер звонка. Вызывающая сторона принимает только сигналы своей текущей
     сборки. Отвечающая, увидев предложение с новым номером, собирает своё
     соединение заново; всё остальное от чужой сборки пропускает мимо. */
  if (d.call !== undefined) {
    if (isInitiator) { if (d.call !== callId) return; }
    else if (d.call !== callId) {
      if (!(d.description && d.description.type === 'offer')) return;
      if (callId !== null || (pc.remoteDescription && pc.remoteDescription.type)) { rebuilds++; closePeer(); makePeer(); }
      callId = d.call;
    }
  }
  const mine = pc;
  try {
    if (d.description) {
      const type = d.description.type;
      const collision = type === 'offer' && (makingOffer || pc.signalingState !== 'stable');
      if (collision) {
        if (!polite) return;                        // невежливая сторона своё предложение не бросает
        try { await pc.setLocalDescription({ type: 'rollback' }); } catch (e) { }
      }
      if (type === 'answer' && pc.signalingState !== 'have-local-offer') return;   // ответ на предложение, которого уже нет
      await pc.setRemoteDescription(d.description);
      if (pc !== mine) return;
      // описание есть — теперь придержанные кандидаты можно отдать браузеру
      const held = pendingCandidates; pendingCandidates = [];
      for (const c of held) {
        try { await pc.addIceCandidate(c); iceGot++; } catch (e) { iceDropped++; }
      }
      if (type === 'offer') {
        // канал без своей дорожки отвечал бы «только слушаю» — открываем в обе стороны
        const a = audioSender();
        if (a && a.tr && a.tr.direction !== 'sendrecv') { try { a.tr.direction = 'sendrecv'; } catch (e) { } }
        await setLocalTuned();
        if (pc === mine) sendSignal({ description: pc.localDescription });
      }
    } else if (d.candidate) {
      if (!pc.remoteDescription || !pc.remoteDescription.type) { pendingCandidates.push(d.candidate); return; }
      try { await pc.addIceCandidate(d.candidate); iceGot++; } catch (e) { iceDropped++; }
    }
  } catch (e) { console.warn('сигналинг', e); }
}

/* Подтолкнуть звонок: первые два раза — перезапуск путей, дальше — сборка заново */
function kickCall() {
  if (!pc || !otherId || connectedNow()) return;
  if (!ws || ws.readyState !== 1) return;           // договариваться не через что — ждём сокет
  lastKick = Date.now(); kicks++;
  if (kicks > 2 && Date.now() - lastRebuild > 12000) { kicks = 0; requestRebuild(); return; }
  if (isInitiator) offerNow(true);
  else sendSignal({ needOffer: true });
}

/* Сторож звонка. Смотрит на одно — есть ли связь. Раньше он успокаивался, как
   только приходила дорожка собеседника, а она приходит ещё до установки связи:
   если связь потом не поднималась, никто ничего не перезапускал. И действовал
   только с вызывающей стороны. Теперь: собеседник есть, а звонка нет — собрать;
   связи нет дольше шести секунд — подтолкнуть, с любой стороны. */
setInterval(() => {
  if (!wantRoom || !otherId) { badSince = 0; return; }
  if (!pc) { makePeer(); return; }
  if (connectedNow()) { badSince = 0; kicks = 0; return; }
  if (peerAway) { badSince = 0; return; }          // у собеседника нет связи с сервером: сигналы до него не дойдут
  // соединение закрыто (браузер или система закрыли его сами) — подталкивать нечего, собираем заново
  if (pc.signalingState === 'closed' || pc.iceConnectionState === 'closed') {
    if (Date.now() - lastRebuild < 3000) return;
    if (isInitiator) rebuildPeer();
    else { lastRebuild = Date.now(); closePeer(); makePeer(); sendSignal({ rebuild: true }); }
    return;
  }
  if (!badSince) badSince = Date.now();
  if (Date.now() - badSince > 6000 && Date.now() - lastKick > 5000) kickCall();
}, 1000);

/* Звонок выглядит живым, а собеседника не слышно. Он говорит — об этом его
   приложение сообщает по сокету, независимо от звонка, — а пакеты голоса к нам
   не приходят. Четыре секунды такой тишины — звонок собирается заново.
   Заодно: звуковой элемент встал на паузу (так бывает после телефонного звонка
   и смены наушников) — запускаем снова. */
let deafCall = 0;
setInterval(() => {
  if (!pc || !connectedNow()) { deafCall = 0; return; }
  if (remoteAudio.srcObject && remoteAudio.paused && !remoteBlocked) playRemote();
  if (!peerSpeaking || rxRate >= 5) { deafCall = 0; return; }
  if (!deafCall) { deafCall = Date.now(); return; }
  if (Date.now() - deafCall > 4000 && Date.now() - lastRebuild > 20000) { deafCall = 0; requestRebuild(); }
}, 1000);

/* определяем, что человек говорит — по своему микрофону, а не по чужому потоку */
let levelTimer = null, levelSrc = null;
function watchLevel(stream) {
  initAudio();
  if (levelTimer) clearInterval(levelTimer);
  if (levelSrc) { try { levelSrc.disconnect(); } catch (e) { } }
  const src = levelSrc = actx.createMediaStreamSource(stream);
  const an = actx.createAnalyser();
  an.fftSize = 512;
  src.connect(an);
  const data = new Uint8Array(an.fftSize);
  let above = 0, below = 0;
  levelTimer = setInterval(() => {
    an.getByteTimeDomainData(data);
    let sum = 0;
    for (let i = 0; i < data.length; i++) { const v = (data[i] - 128) / 128; sum += v * v; }
    const rms = Math.max(Math.sqrt(sum / data.length), statsSelf);
    selfLevel = rms;
    const loud = micOn && rms > 0.045;
    if (loud) { above++; below = 0; } else { below++; above = 0; }
    if (above === 2 && !selfSpeaking) setSelfSpeaking(true);
    if (below === 12 && selfSpeaking) setSelfSpeaking(false);
  }, 50);
}

function setSelfSpeaking(on) {
  selfSpeaking = on;
  if (ws && ws.readyState === 1) wsSend({ type: 'speaking', on });
  applyDuck();
}

/* Насколько музыка отходит назад, когда кто-то говорит.
   0.72 — это примерно четверть громкости долой: слышно, но не провал. */
const DUCK = 0.72;

/* приглушение: когда кто-то говорит, музыка отходит на шаг назад */
function applyDuck() {
  const theyTalk = peerSpeaking || statsRemote > 0.04 || remoteLevel > 0.04;
  if (!duckGain) return;
  const on = selfSpeaking || theyTalk;
  duckGain.gain.setTargetAtTime(on ? DUCK : 1, actx.currentTime, on ? 0.06 : 0.25);
  ui.duck.classList.toggle('on', on);
}

/* ---------------- связь с сервером ---------------- */
let bootId = null, restartAt = 0, fullAt = 0, joined = false;
const FULL_WAIT = 32000;
let reconnectDelay = 500, wantRoom = false, reconnectTimer = null, sockDownAt = 0;

/* Бросить текущий сокет, не дожидаясь, пока он закроется сам: на мёртвой сети
   это тянется десятки секунд. */
function dropSocket() {
  if (!ws) return;
  const old = ws; ws = null;
  old.onopen = old.onmessage = old.onclose = old.onerror = null;
  try { old.close(); } catch (e) { }
}
function reconnectNow() {
  if (!wantRoom) return;
  clearTimeout(reconnectTimer); reconnectTimer = null;
  dropSocket(); sockDrops++;
  if (!sockDownAt) sockDownAt = Date.now();
  reconnectDelay = 500;
  connect();
}

/* Привести музыку к состоянию комнаты. Трек, который уже загружен, заново не
   качается и не расшифровывается: раньше это делалось при каждом обрыве сокета,
   и музыка каждый раз прерывалась. */
async function syncMusic(st) {
  if (!st || !st.trackId) { if (!currentTrack) { lastState = ''; ui.state.textContent = ''; } return; }
  roomPlay = { trackId: st.trackId, playing: st.playing, startAt: st.startAt, offset: st.offset };
  const same = currentTrack && currentTrack.id === st.trackId && buffer && track;
  if (!same) { await loadTrack(st.trackId); if (!wantRoom || roomPlay.trackId !== st.trackId) return; }
  else wsSend({ type: 'ready', trackId: st.trackId });   // сервер после нашего возврата ждёт «готов»
  followRoom();
  if (!roomPlay.playing && buffer) setState(!st.paused ? 'state.ready' : roomPlay.offset > 0.05 ? 'state.paused' : 'state.stopped');
}

function connect() {
  wantRoom = true;
  clearTimeout(reconnectTimer); reconnectTimer = null;
  if (ws && ws.readyState <= 1) return;             // уже соединены или соединяемся
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const sock = new WebSocket(SERVER ? SERVER.replace(/^http/, 'ws') : proto + '://' + location.host);
  ws = sock; sock.bornAt = Date.now();
  if (!sockDownAt) sockDownAt = Date.now();

  sock.onopen = () => {
    if (ws !== sock) return;
    lastPong = Date.now();
    wsSend({ type: 'hello', key: clientKey, sid: pageId, room: roomId, style: roomStyle, name: localStorage.getItem('pyr-name') || t('name.guest'),
      role: ownRooms.has(roomId) ? 'master' : 'guest',
      // сервер мог перезапуститься и забыть, что играло: Мастер напоминает
      music: isMaster && currentTrack && buffer ? { trackId: currentTrack.id, offset: playing ? musicPos() : serverOffset, playing, at: now() } : undefined });
    for (let i = 0; i < 8; i++) setTimeout(ping, i * 120);   // быстрая первичная настройка часов
  };

  sock.onmessage = async ev => {
    if (ws !== sock) return;                        // сообщение от сокета, который мы уже бросили
    let m; try { m = JSON.parse(ev.data); } catch (e) { return; }
    switch (m.type) {
      case 'pong': onPong(m); break;

      case 'welcome': {
        sockDownAt = 0;
        /* Номер прежний — вернулась та же страница, звонок трогать нельзя.
           Номер новый (первый вход или сервер нас уже забыл) — старый звонок недействителен. */
        const restarted = !!bootId && !!m.boot && bootId !== m.boot;
        const fresh = selfId !== m.selfId || (!m.resumed && !restarted);
        if (m.boot) bootId = m.boot;
        if (restarted) restartAt = Date.now();
        fullAt = 0; joined = true; reconnectDelay = 500;
        if (m.iceServers) { cfg = { iceServers: m.iceServers, hasTurn: !!m.hasTurn }; cfgAt = Date.now(); }
        else if (!cfgAt) {
          // сервер прежней версии настроек в приветствии не шлёт (так бывает минуту во время выкладки) — берём по-старому
          fetch(api('/api/config')).then(r => r.json()).then(j => { if (j && j.iceServers && !cfgAt) { cfg = j; cfgAt = Date.now(); } }).catch(() => { });
        }
        if (fresh && pc) closePeer();
        selfId = m.selfId; masterId = m.masterId; tracks = m.tracks;
        if (m.state.style && m.state.style !== roomStyle) {
          roomStyle = m.state.style;
          if (document.body.classList.contains('in-room') && window.Scene.supported())
            if (!window.Scene.restyle(roomStyle)) { try { window.Scene.enter(roomStyle, $('#gl')); } catch (e) { noteError('3D: ' + e.message); } }
        }
        renderTracks(); renderRole(m.peers);
        // история приходит целиком: без очистки она удваивалась при каждом возврате;
        // после перезапуска сервера она пуста — тогда оставляем свою
        if (m.chat.length || !restarted) { ui.chat.innerHTML = ''; m.chat.forEach(addChat); }
        // голос поднимаем ДО загрузки трека: иначе предложение собеседника
        // придёт, пока мы качаем файл, и потеряется
        syncPeer(m.peers);
        // сигналы звонка, накопленные за время обрыва
        const q = outbox; outbox = [];
        q.forEach(o => { if (o.type !== 'signal' || o.to === otherId) wsSend(o, true); });
        if (!fresh) setTimeout(() => { if (pc && !connectedNow()) kickCall(); }, 800);
        await syncMusic(m.state);
        break;
      }

      case 'peers':
        masterId = m.masterId;
        renderRole(m.peers);
        syncPeer(m.peers);
        break;

      case 'peer-left':
        // звонок закрываем, только если ушёл именно наш собеседник
        if (m.id && m.id !== otherId) break;
        restartAt = 0; dropCall();
        break;

      case 'ice':
        if (m.iceServers) { cfg = { iceServers: m.iceServers, hasTurn: !!m.hasTurn }; cfgAt = Date.now(); }
        break;

      case 'note': addChat({ from: m.from || '', id: m.id, text: m.text, sys: true }); break;

      case 'style':
        roomStyle = m.style;
        if (window.Scene.supported() && !window.Scene.restyle(roomStyle))
          try { window.Scene.enter(roomStyle, $('#gl')); } catch (e) { noteError('3D: ' + e.message); }
        break;

      case 'signal': enqueueSignal(m); break;
      case 'tracks': tracks = m.tracks; renderTracks(); break;
      case 'load':
        roomPlay = { trackId: m.trackId, playing: false, startAt: 0, offset: m.offset || 0 };
        await loadTrack(m.trackId);
        if (wantRoom) followRoom();
        break;
      case 'play':
        roomPlay = { trackId: m.trackId, playing: true, startAt: m.startAt, offset: m.offset };
        if (!buffer || currentTrack?.id !== m.trackId) await loadTrack(m.trackId);
        if (wantRoom) followRoom();
        break;
      case 'paused':
        roomPlay.playing = false; roomPlay.offset = m.offset;
        stopSource(); loadToken++; serverOffset = m.offset; pos = m.offset;
        if (buffer) setState(m.offset > 0.05 ? 'state.paused' : 'state.stopped');
        break;
      case 'wait-host': toast(t('toast.waithost')); break;
      case 'speaking': if (!m.id || !otherId || m.id === otherId) { peerSpeaking = m.on; applyDuck(); } break;
      case 'chat': addChat(m.msg); break;
      case 'readyState': break;
      /* В комнате уже двое. Часто второй — это я сам: открыл ссылку внутри
         мессенджера, потом в Safari, а прежняя страница ещё числится. Её место
         освободится через полминуты — пробуем, и только потом отказываем. */
      case 'full':
        if (!fullAt) fullAt = Date.now();
        if (Date.now() - fullAt > FULL_WAIT) leaveRoom('toast.full'); else reconnectDelay = 3000;
        break;
      case 'closed':                                            // Мастер вышел — гость тоже уходит сразу
        leaveRoom(m.reason === 'elsewhere' ? 'toast.elsewhere' : 'toast.roomclosed'); break;
      case 'master-away': toast(t('toast.masteraway')); break;  // музыку сервер уже поставил на паузу
    }
  };

  sock.onclose = () => {
    if (ws !== sock) return;
    ws = null;
    if (!wantRoom) return;                   // вышли сами или комнату закрыли — не возвращаемся
    if (!sockDownAt) sockDownAt = Date.now();
    const slow = reconnectDelay >= 3000;
    // короткий обрыв человеку показывать незачем: надпись появится, только если связь не вернулась
    setTimeout(() => { if (wantRoom && (!ws || ws.readyState !== 1)) setState(slow ? 'state.waking' : 'state.lost'); }, 1500);
    reconnectTimer = setTimeout(() => { if (wantRoom) connect(); }, reconnectDelay);
    reconnectDelay = Math.min(8000, reconnectDelay * 1.7);
  };
}
setInterval(ping, 2000);

/* Мёртвый сокет. На телефоне сеть меняется молча: сокет числится открытым, а
   ответов нет. Сервер отвечает на часы каждые две секунды; шесть секунд тишины —
   бросаем сокет и поднимаем новый. Раньше приложение могло минуту считать, что
   связь есть, а собеседник в это время видел, что мы пропали. */
setInterval(() => {
  if (!wantRoom || !ws) return;
  if (ws.readyState === 1 && lastPong && Date.now() - lastPong > 6000) reconnectNow();
  else if (ws.readyState === 0 && Date.now() - (ws.bornAt || 0) > 10000) reconnectNow();
}, 1000);

/* Экран не гаснет, пока человек в комнате. Для медитации это главное: телефон
   кладут и не трогают, через полминуты экран гас, страница засыпала — и музыка,
   и голос останавливались. Система сама отпускает удержание, когда приложение
   сворачивают; при возврате берём его снова. */
let wakeLock = null;
async function keepAwake() {
  if (!('wakeLock' in navigator) || wakeLock || document.hidden || !document.body.classList.contains('in-room')) return;
  try {
    const w = await navigator.wakeLock.request('screen');
    wakeLock = w;
    w.addEventListener('release', () => { if (wakeLock === w) wakeLock = null; });
  } catch (e) { }
}
document.addEventListener('click', () => keepAwake(), { passive: true });   // часть телефонов даёт удержание только по касанию
function letSleep() { const w = wakeLock; wakeLock = null; if (w) { try { w.release(); } catch (e) { } } }

/* «Я вернулся». Телефон звонил, экран гас, приложение сворачивали, сменилась
   сеть — раньше это чинилось по частям или не чинилось вовсе. Теперь один
   порядок действий: звук, сокет, микрофон, экран, звонок. Музыку по часам
   комнаты подтянет её собственный сторож, как только проснётся звуковой движок. */
let lastRecover = 0;
function recover() {
  if (!wantRoom || document.hidden || !document.body.classList.contains('in-room')) return;
  if (Date.now() - lastRecover < 800) return;
  lastRecover = Date.now();
  wakeAudio();
  if (remoteAudio.srcObject) playRemote();
  if (!ws || ws.readyState > 1) reconnectNow();
  else if (ws.readyState === 1) {
    for (let i = 0; i < 4; i++) setTimeout(ping, i * 150);
    setTimeout(() => { if (ws && ws.readyState === 1 && Date.now() - lastPong > 3000) reconnectNow(); }, 1500);
  }
  micWait = 2000; micRetryAt = 0; checkMic(false);
  keepAwake();
  setTimeout(() => { if (pc && !connectedNow()) kickCall(); }, 2000);
}
document.addEventListener('visibilitychange', () => { if (!document.hidden) recover(); });
addEventListener('pageshow', recover);
addEventListener('online', recover);
addEventListener('focus', recover);
try {
  if (navigator.audioSession && navigator.audioSession.addEventListener)
    navigator.audioSession.addEventListener('statechange', () => { if (navigator.audioSession.state === 'active') recover(); });
} catch (e) { }
try {
  if (navigator.mediaDevices && navigator.mediaDevices.addEventListener)
    navigator.mediaDevices.addEventListener('devicechange', () => setTimeout(() => checkMic(true), 600));
} catch (e) { }
/* Страницу закрывают или перезагружают: говорим серверу сразу, чтобы он не
   держал за нами место. (При сворачивании приложения это событие не приходит.) */
addEventListener('pagehide', e => { if (wantRoom && !e.persisted) wsSend({ type: 'bye' }); });

/* Плашка внизу экрана: что сейчас мешает и что с этим делать. Раньше об этом
   говорило уведомление на две секунды — его не успевали прочесть, «коснитесь
   экрана» оставалось тайной, а голос собеседника — неслышным. Плашка висит,
   пока причина не исчезнет. */
function hintText() {
  if (!wantRoom || !document.body.classList.contains('in-room')) return '';
  if (fullAt) return t('hint.full');
  if (sockDownAt && Date.now() - sockDownAt > 2500) return t(Date.now() - sockDownAt > 12000 ? 'state.waking' : 'state.lost');
  if (remoteBlocked || musicBlocked) return t('hint.tap');
  if (joined && !masterId) return t('hint.nohost');
  if (micError && micOn) return t(navigator.mediaDevices && navigator.mediaDevices.getUserMedia ? 'hint.nomic' : 'hint.badbrowser');        // микрофон хотят, а его нет; выключил сам — не напоминаем
  if (otherId && peerAway) return t('hint.peeraway');
  if (otherId && pc && !connectedNow() && badSince && Date.now() - badSince > 4000) return t('hint.voicewait');
  return '';
}
setInterval(() => {
  const el = document.querySelector('#hint');
  if (!el) return;
  const sheet = document.querySelector('#diagSheet');
  const s = sheet && sheet.classList.contains('on') ? '' : hintText();   // поверх открытой панели не висит
  if (el.textContent !== s && s) el.textContent = s;
  el.classList.toggle('on', !!s);
  el.classList.toggle('act', !!s && s === t('hint.nohost'));
}, 500);
document.querySelector('#hint').onclick = () => { if (joined && !masterId) wsSend({ type: 'take' }); };

/* ---------------- интерфейс ---------------- */
/* Левая кнопка: медитации, демо и загрузки. Файлы, положенные в
   tracks/meditations на сервере, попадают в первую группу. */
function renderTracks() {
  if (!ui.libMenu) return;
  /* Каждая папка в tracks на сервере — своя группа. Добавили папку —
     она появилась здесь сама, ничего править не надо. */
  const order = [], byGroup = {};
  tracks.forEach(x => {
    const g = x.group || 'upload';
    if (!byGroup[g]) { byGroup[g] = []; order.push(g); }
    byGroup[g].push(x);
  });
  order.sort((a, b) => (b === 'upload') - (a === 'upload') || a.localeCompare(b));
  let html = '';
  if (!order.length) html = '<div class="mi empty">' + t('lib.empty') + '</div>';
  order.forEach(g => {
    const name = g === 'upload' ? t('lib.uploads') : g.replace(/[-_]/g, ' ');
    html += '<div class="gh">' + esc(name) + '</div>';
    byGroup[g].forEach(x => {
      const cur = currentTrack && x.id === currentTrack.id ? ' aria-current="true"' : '';
      if (x.bad) {
        html += '<div class="mi broken" title="' + esc(t('bad.' + x.bad, { title: x.title })) + '">' + esc(x.title) +
          '<small>' + t('badshort.' + x.bad) + '</small></div>';
        return;
      }
      html += '<button class="mi" data-track="' + encodeURIComponent(x.id) + '"' + cur + '>' + esc(x.title) + '</button>';
    });
  });
  ui.libMenu.innerHTML = html;
  ui.libMenu.querySelectorAll('[data-track]').forEach(b => {
    b.onclick = () => {
      closeDrops(); closeLib();
      if (needMaster()) return;
      wsSend({ type: 'select', trackId: decodeURIComponent(b.dataset.track) });
    };
  });
  if (ui.libCount) ui.libCount.textContent = tracks.length ? String(tracks.length) : '';
}

/* ---------- выпадающие меню ---------- */
function closeDrops() {
  document.querySelectorAll('.drop').forEach(d => d.classList.remove('open'));
  const u = $('#urlBox'); if (u) u.classList.remove('on');
}
function toggleDrop(el) {
  const open = el.classList.contains('open');
  closeDrops();
  if (!open) el.classList.add('open');
}
document.addEventListener('click', e => {
  const trigger = e.target.closest('[data-drop]');
  if (trigger) {
    if (trigger.dataset.drop === 'dropLib') { openLib(); return; }
    toggleDrop($('#' + trigger.dataset.drop)); return;
  }
  if (!e.target.closest('.menu')) closeDrops();
});
/* Фонотека открывается шторкой снизу на всю ширину, как в музыкальных
   плеерах: всё помещается, прокручивается и ничего не перекрывает. */
function openLib() {
  closeDrops();
  renderTracks();
  $('#libSheet').classList.add('on');
}
function closeLib() { $('#libSheet').classList.remove('on'); }
$('#libSheet').onclick = e => { if (e.target === $('#libSheet')) closeLib(); };
$('#libClose').onclick = closeLib;

function renderRole(peers) {
  isMaster = !!selfId && selfId === masterId;
  if (masterId) ownRooms.set(roomId, isMaster);        // роль могла перейти
  ui.rbRole.textContent = (isMaster ? t('role.master') : t('role.guest'))
    + ' · ' + (peers.length > 1 ? t('peers.two') : t('peers.alone'));
  ui.rbDot.classList.toggle('solo', peers.length < 2);
  document.body.classList.toggle('guest', !isMaster);
  ui.seek.disabled = !isMaster;
  ui.seek.disabled = !isMaster;
  ui.transfer.hidden = !(isMaster && peers.length > 1);
  ui.toRooms.hidden = !isMaster;
  requestAnimationFrame(fitBar);
}

function addChat(msg) {
  const d = document.createElement('div');
  // своё сообщение узнаём по номеру участника, а не по имени: имена могут совпасть
  const mine = msg.id ? msg.id === selfId : msg.from === (localStorage.getItem('pyr-name') || '');
  if (msg.sys) {
    d.className = 'bub sys';
    d.textContent = (msg.from ? msg.from + ': ' : '') + msg.text;
  } else {
    d.className = 'bub ' + (mine ? 'me' : 'them');
    if (!mine && msg.from) {
      const n = document.createElement('span');
      n.className = 'who'; n.textContent = msg.from;
      d.appendChild(n);
    }
    const tx = document.createElement('span');
    tx.textContent = msg.text;
    d.appendChild(tx);
  }
  const atBottom = ui.chat.scrollHeight - ui.chat.scrollTop - ui.chat.clientHeight < 30;
  ui.chat.appendChild(d);
  if (atBottom || mine) ui.chat.scrollTop = ui.chat.scrollHeight;
}

let toastT;
function toast(t) {
  const e = $('#toast'); e.textContent = t; e.classList.add('on');
  clearTimeout(toastT); toastT = setTimeout(() => e.classList.remove('on'), 2200);
}

let seeking = false;
ui.seek.addEventListener('input', () => { seeking = true; });
ui.seek.addEventListener('change', () => {
  seeking = false;
  if (!isMaster || !buffer) return;
  wsSend({ type: 'seek', offset: (ui.seek.value / 100) * buffer.duration });
});

function needMaster() {
  if (isMaster) return false;
  toast(t('toast.masterleads'));
  return true;
}
/* Перемотка: если играет — двигаем и продолжаем, если стоит — просто
   переставляем метку, чтобы кнопка не заводила музыку исподтишка. */
function jump(sec) {
  if (needMaster() || !buffer) return;
  const from = musicPos();
  const to = Math.max(0, Math.min(buffer.duration - 0.2, from + sec));
  if (playing) wsSend({ type: 'seek', offset: to });
  else wsSend({ type: 'pause', offset: to });
}

ui.play.onclick = () => {
  if (needMaster()) return;
  if (playing) return;
  wsSend({ type: 'resume' });
};
ui.pause.onclick = () => {
  if (needMaster() || !playing) return;
  wsSend({ type: 'pause', offset: musicPos() });
};
ui.stop.onclick = () => {
  if (needMaster()) return;
  wsSend({ type: 'pause', offset: 0 });
};
ui.back15.onclick = () => jump(-15);
ui.fwd15.onclick = () => jump(15);

/* кнопки гаснут, когда нажимать нечего */
setInterval(() => {
  const can = isMaster && !!buffer;
  ui.play.disabled = !can || playing;
  ui.pause.disabled = !can || !playing;
  ui.stop.disabled = !can;
  ui.back15.disabled = !can;
  ui.fwd15.disabled = !can;
}, 300);

/* Ползунок музыки. Половина хода — тихая музыка: на 50% звук уже в четыре раза
   тише полного, на 25% — в тридцать, на 10% — едва слышен. Правая половина
   добирает громкость до полной. Так настраивается очень тихий фон. */
function musicGainFor(v) {
  v = Math.max(0, Math.min(100, +v || 0));
  return v <= 50 ? Math.pow(v / 50, 3) * 0.25 : 0.25 + Math.pow((v - 50) / 50, 1.5) * 0.75;
}
ui.music.oninput = () => {
  if (musicGain) musicGain.gain.value = musicGainFor(+ui.music.value);
  $('#musicVal').textContent = ui.music.value;
};
ui.voice.oninput = () => {
  const v = Math.pow(+ui.voice.value / 100, 1.5);
  remoteAudio.volume = v;
  if (voiceGain) voiceGain.gain.value = v;
  $('#voiceVal').textContent = ui.voice.value;
};

async function setMic(on) {
  if (on && (!localStream || micError)) {
    try { await getMic(); } catch (e) { micError = (e && e.name) || 'error'; toast(t('toast.micdenied')); return; }
  }
  if (micOn === on && !micError) { $('#micOn').classList.toggle('on', micOn); $('#micOff').classList.toggle('on', !micOn); return; }
  micOn = on;
  if (localStream) localStream.getAudioTracks().forEach(x => (x.enabled = micOn));
  $('#micOn').classList.toggle('on', micOn);
  $('#micOff').classList.toggle('on', !micOn);
  if (!micOn && selfSpeaking) setSelfSpeaking(false);
  toast(micOn ? t('toast.micon') : t('toast.micoff'));
}
$('#micOn').onclick = () => setMic(true);
$('#micOff').onclick = () => setMic(false);

/* громкость: нажатие раскрывает ползунок под строкой кнопок */
function toggleSlide(which) {
  const a = $('#' + which + 'Slide'), other = $(which === 'music' ? '#voiceSlide' : '#musicSlide');
  other.classList.remove('on');
  a.classList.toggle('on');
}
$('#musicBtn').onclick = e => { e.stopPropagation(); toggleSlide('music'); };
$('#voiceBtn').onclick = e => { e.stopPropagation(); toggleSlide('voice'); };
document.addEventListener('click', e => {
  if (e.target.closest('.pop') || e.target.closest('.vb')) return;
  document.querySelectorAll('.pop').forEach(p => p.classList.remove('on'));
});

function renderMode() {
  ui.hpSpk.classList.toggle('on', !headphones);
  ui.hpHp.classList.toggle('on', headphones);
}
async function setMode(hp) {
  if (headphones === hp) return;
  headphones = hp;
  renderMode();
  try { await getMic(); } catch (e) { }
  toast(headphones ? t('toast.headphones') : t('toast.speaker'));
}
ui.hpSpk.onclick = () => setMode(false);
ui.hpHp.onclick = () => setMode(true);

ui.lang.onchange = () => { lang = ui.lang.value; localStorage.setItem('pyr-lang', lang); applyLang(); };

$('#miFile').onclick = () => { closeDrops(); $('#upload').click(); };
$('#miUrl').onclick = e => { e.stopPropagation(); $('#urlBox').classList.toggle('on'); $('#urlInput').focus(); };
$('#urlGo').onclick = async () => {
  const u = $('#urlInput').value.trim();
  if (!u) return;
  closeDrops(); $('#urlInput').value = ''; toast(t('toast.fetching'));
  try {
    const r = await fetch(api('/api/fetch?url=' + encodeURIComponent(u)), { method: 'POST', headers: { 'X-Pyr-Key': clientKey, 'X-Pyr-Room': roomId } });
    const txt = await r.text();
    if (!r.ok) return toast(t('toast.uploadfail', { e: txt }));
    const j = JSON.parse(txt);
    toast(t('toast.uploaded'));
    if (isMaster) wsSend({ type: 'select', trackId: j.id });
  } catch (e) { toast(t('toast.uploaderr')); }
};

/* Полный выход: раньше глушилась только картинка, а музыка,
   микрофон и соединение с собеседником продолжали жить. Тем же путём
   гость уходит, когда Мастер закрыл комнату. */
function leaveRoom(why) {
  const guest = !isMaster;
  wantRoom = false; loadToken++; loadingTrack = null; loading = null; starting = null;
  roomPlay = { trackId: null, playing: false, startAt: 0, offset: 0 };
  stopSource();
  buffer = null; currentTrack = null; playing = false;
  track = null;
  if (remoteAudio) { remoteAudio.pause(); remoteAudio.srcObject = null; }
  if (localStream) { localStream.getTracks().forEach(x => x.stop()); localStream = null; }
  if (voiceNode) { try { voiceNode.disconnect(); } catch (e) { } voiceNode = null; }
  remoteAn = null; voiceRoute = 'element'; voiceFallback = false; peerSpeaking = false; selfSpeaking = false;
  if (pc) { try { pc.close(); } catch (e) { } pc = null; }
  clearTimeout(reconnectTimer); reconnectTimer = null;
  dropSocket();
  outbox = []; sockDownAt = 0; lastPong = 0;
  if (actx) { try { actx.suspend(); } catch (e) { } }
  analyser = null; gotRemote = false; otherId = null; queuedSignals = [];
  callId = null; peerAway = false; badSince = 0; kicks = 0; remoteStream = null;
  remoteBlocked = false; musicBlocked = false;
  selfId = null; masterId = null; isMaster = false;
  joined = false; fullAt = 0; restartAt = 0; bootId = null;
  /* Гость, вышедший из чужой комнаты, дальше открывает свою. Раньше кнопка
     «войти» на главной возвращала его в комнату Мастера. */
  if (guest) roomId = null;
  if (wakeTimer) { clearInterval(wakeTimer); wakeTimer = null; }
  try { if (navigator.audioSession) navigator.audioSession.type = 'auto'; } catch (e) { }   // вернуть айфону обычный режим звука
  letSleep();
  window.Scene.dispose();
  ui.chat.innerHTML = '';
  history.replaceState(null, '', '/');
  showView('home');
  loadWeather();
  if (why) toast(t(why));
}
ui.exit.onclick = () => {
  // Мастер выходит — сервер закрывает комнату и для гостя тоже.
  // Гость выходит — сервер сразу освобождает его место, не дожидаясь возврата.
  wsSend({ type: 'leave' });
  leaveRoom();
};

ui.transfer.onclick = () => wsSend({ type: 'transfer' });
$('#diagBtn').onclick = () => $('#diagSheet').classList.toggle('on');

function inviteLink() { return webOrigin() + '/?room=' + encodeURIComponent(roomId); }

ui.invite.onclick = () => {
  const link = inviteLink(), text = t('invite.text', { link });
  const isApple = /iPhone|iPad|iPod|Macintosh/.test(navigator.userAgent);
  // у Apple разделитель в ссылке sms другой, иначе текст просто не подставится
  $('#optSms').href = 'sms:' + (isApple ? '&' : '?') + 'body=' + encodeURIComponent(text);
  $('#optMail').href = 'mailto:?subject=' + encodeURIComponent(t('invite.subject')) + '&body=' + encodeURIComponent(text);
  $('#optWa').href = 'https://wa.me/?text=' + encodeURIComponent(text);
  $('#optShare').hidden = !navigator.share;
  $('#optShare').onclick = () => { $('#inviteBack').classList.remove('on'); navigator.share({ text: t('invite.text', { link }) }).catch(() => { }); };
  $('#inviteBack').classList.add('on');
};
$('#optCopy').onclick = async () => {
  const link = inviteLink();
  try { await navigator.clipboard.writeText(link); toast(t('toast.copied')); }
  catch (e) { prompt('', link); }
  $('#inviteBack').classList.remove('on');
};
$('#optClose').onclick = () => $('#inviteBack').classList.remove('on');
$('#inviteBack').onclick = e => { if (e.target === $('#inviteBack')) $('#inviteBack').classList.remove('on'); };
['#optSms', '#optMail', '#optWa'].forEach(id => {
  $(id).addEventListener('click', () => setTimeout(() => $('#inviteBack').classList.remove('on'), 300));
});

$('#chatSend').onclick = e => {
  e.stopPropagation();
  if (!ui.chatInput.value.trim()) return;
  wsSend({ type: 'chat', text: ui.chatInput.value.trim() });
  ui.chatInput.value = '';
};
ui.chatInput.addEventListener('keydown', e => {
  if (e.key === 'Enter') $('#chatSend').click();
});

ui.upload.onchange = () => {
  const f = ui.upload.files[0];
  if (!f) return;
  if (f.size > 80e6) return toast(t('toast.uploadbig'));
  // XHR, а не fetch: только он показывает ход загрузки на телефоне
  const x = new XMLHttpRequest();
  x.open('POST', api('/api/upload?name=' + encodeURIComponent(f.name)));
  x.setRequestHeader('X-Pyr-Key', clientKey); x.setRequestHeader('X-Pyr-Room', roomId);
  x.upload.onprogress = e => {
    if (e.lengthComputable) toast(t('toast.uploading', { p: Math.round(e.loaded / e.total * 100) }));
  };
  x.onload = () => {
    if (x.status !== 200) return toast(t('toast.uploadfail', { e: x.responseText || x.status }));
    let j; try { j = JSON.parse(x.responseText); } catch (e) { return toast(t('toast.oddanswer')); }
    toast(t('toast.uploaded'));
    if (isMaster) wsSend({ type: 'select', trackId: j.id });
  };
  x.onerror = () => toast(t('toast.uploaderr'));
  x.send(f);
  ui.upload.value = '';
};

/* ---------------- диагностика ---------------- */
/* трёхмерная комната: сколько раз терялся графический контекст, сколько раз
   комната собиралась, какая видеокарта — по этой строке видно, почему чернеет экран */
function sceneLine() {
  if (!window.Scene.supported()) return t('diag.no3d');
  const s = window.Scene.stats();
  return t('diag.lost') + ' ' + s.lost + ', ' + t('diag.builds') + ' ' + s.builds + (s.frozen ? ', ' + t('diag.frozen') : '') + (s.gpu ? ' · ' + s.gpu : '');
}
let checkingSince = 0;
function voiceVerdict() {
  if (!pc) return '—';
  const st = pc.iceConnectionState;
  if (st === 'checking') { if (!checkingSince) checkingSince = Date.now(); }
  else checkingSince = 0;
  if (st === 'connected' || st === 'completed')
    return remoteBlocked ? t('diag.v_tap') : t('diag.v_ok');
  if (st === 'failed' || (checkingSince && Date.now() - checkingSince > 12000))
    return !cfg.hasTurn ? t('diag.v_needturn') : (gotRemote ? t('diag.v_lostnet') : t('diag.v_failturn'));
  return t('diag.v_wait');
}
setInterval(async () => {
  /* Панель считается, только пока открыта. Раньше она пересчитывалась каждую
     секунду всегда — вместе с проверкой трёхмерной графики, которая каждый раз
     заводила новый графический контекст и этим выбивала картинку комнаты. */
  const sheet = document.querySelector('#diagSheet');
  if (!sheet || !sheet.classList.contains('on')) return;
  if (pc) {
    try {
      const s = await pc.getStats();
      s.forEach(r => {
        if (r.type === 'candidate-pair' && r.state === 'succeeded' && r.currentRoundTripTime != null)
          stats.rtt = Math.round(r.currentRoundTripTime * 1000);
        if (r.type === 'inbound-rtp' && r.kind === 'audio') {
          stats.jitter = Math.round((r.jitter || 0) * 1000);
          stats.loss = r.packetsLost || 0;
        }
      });
    } catch (e) { }
  }
  const rows = [
    [t('diag.clock'), (clock.offset >= 0 ? '+' : '') + Math.round(clock.offset) + ' ms, ' + t('diag.round') + ' ' + clock.rtt + ' ms'],
    [t('diag.drift'), (drift * 1000).toFixed(1) + ' ms'],
    [t('diag.corr'), corrections + ', ' + t('diag.resets') + ' ' + hardResyncs],
    [t('diag.voice'), pc ? (pc.iceConnectionState + ', ' + t('diag.round') + ' ' + stats.rtt + ' ms, ' + t('diag.jitter') + ' ' + stats.jitter + ' ms, ' + t('diag.loss') + ' ' + stats.loss) : t('diag.nopeer')],
    [t('diag.relay'), cfg.hasTurn ? t('diag.relayon') : t('diag.relayoff')],
    [t('diag.verdict'), voiceVerdict()],
    [t('diag.ice'), !pc ? '—' : (t('diag.sent') + ' ' + iceSent + ', ' + t('diag.got') + ' ' + iceGot
        + (iceDropped ? ', ' + t('diag.rejected') + ' ' + iceDropped : '')
        + (pendingCandidates.length ? ', ' + t('diag.holding') + ' ' + pendingCandidates.length : ''))],
    [t('diag.stream'), !pc ? '—' : (gotRemote ? (remoteAudio.paused ? t('diag.streamsilent') : t('diag.streamplays')) : t('diag.streamnone'))],
    [t('diag.me'), pc ? (isInitiator ? t('diag.calling') : t('diag.answering')) : '—'],
    [t('diag.aec'), headphones ? t('diag.aecoff') : t('diag.aecon')],
    [t('diag.mymic'), micError ? t('diag.mic_denied') : !localStream ? '—' : !micOn ? t('diag.mic_off') : t('diag.mic_level') + ' ' + Math.round(selfLevel * 300) + '%'],
    [t('diag.musicstate'), !buffer ? '—' : musicBlocked ? t('diag.m_blocked') : (!playing ? t('diag.m_paused') : t('diag.m_playing')) +
      (track && !track.whole && sched[0] ? ', ' + t('diag.chunk') + ' ' + (sched[sched.length - 1].k + 1) + '/' + track.plan.length : '') + ', ' + t('diag.stalls') + ' ' + stalls + (track && !track.whole && track.gotChunks < track.plan.length ? ', ' + t('diag.download') + ' ' + Math.round(track.gotChunks / track.plan.length * 100) + '%' : '')],
    [t('diag.voicepath'), !gotRemote ? '—' : voiceRoute === 'gain'
      ? t('diag.vp_gain') + ': ' + t('diag.vp_in') + ' ' + Math.round(remoteLevel * 300) + '%, ' + t('diag.vp_out') + ' ' + Math.round(outLevel * 300) + '%'
      : t('diag.vp_el') + ', ' + t('diag.vp_net') + ' ' + Math.round(statsRemote * 300) + '%'],
    [t('diag.level'), Math.round(lastLevel * 100) + '%' + (window.Scene.supported() ? ', ' + window.Scene.fps() + ' fps' : '')],
    [t('diag.socket'), (ws && ws.readyState === 1 ? t('diag.sock_up') : t('diag.sock_down')) + ', ' + t('diag.sock_drops') + ' ' + sockDrops],
    [t('diag.heal'), t('diag.rebuilds') + ' ' + rebuilds + ', ' + t('diag.micrestarts') + ' ' + micRestarts + ', ' + t('diag.awake') + ' ' + (wakeLock ? t('diag.yes') : t('diag.no'))],
    [t('diag.scene'), sceneLine()],
    [t('diag.errors'), errLog.length ? errLog.slice(-3).join(' · ') : '—']
  ];
  ui.diag.innerHTML = rows.map(r => '<div><span>' + esc(r[0]) + '</span><b>' + esc(r[1]) + '</b></div>').join('');
}, 1000);

/* Фон главной — настоящий мрамор, тем же генератором, что и стены комнат.
   Рисуется один раз, лежит картинкой и медленно плывёт. */
/* Фон главной и грани логотипа — тот же камень, испечённый видеокартой.
   Считается один раз за доли секунды, картинок не скачивается. */
/* Картинку камня для логотипа печёт видеокарта. Айфон при самом первом
   обращении к ней иногда отдаёт пустую, почти чёрную картинку — отсюда
   чёрный логотип на миг при первом входе. Теперь картинка проверяется,
   и если она тёмная — ставится зелёная заглушка и через полсекунды повтор. */
function looksEmpty(cv) {
  try {
    const d = cv.getContext('2d').getImageData(0, 0, cv.width, cv.height).data;
    let sum = 0, n = 0;
    for (let i = 0; i < d.length; i += 64) { sum += d[i] + d[i + 1] + d[i + 2]; n++; }
    return sum / n < 12;
  } catch (e) { return false; }
}
function goodImage(kind, w, h) {
  const c = window.Scene.image(kind, w, h);
  return c && !looksEmpty(c) ? c : null;
}
let artTries = 0;
function paintMarbleArt() {
  if (!window.Scene || !window.Scene.supported()) return;
  const probe = goodImage('green', 32, 32);
  if (!probe) { if (++artTries < 4) setTimeout(paintMarbleArt, 600); return; }
  const hero = $('#heroMarble');
  const img = goodImage('green', 512, 384);
  if (hero && img) {
    hero.width = 512; hero.height = 384;
    hero.getContext('2d').drawImage(img, 0, 0);
  }
  const small = goodImage('green', 128, 200);
  if (small) {
    const url = small.toDataURL();
    document.querySelectorAll('.pyr .face').forEach(f => {
      f.style.backgroundImage = 'url(' + url + ')';
      f.style.backgroundSize = 'cover';
    });
  }
  [['bgPyr', 'green'], ['bgGld', 'gold'], ['bgSlv', 'silver']].forEach(p => {
    const el = $('#' + p[0]);
    const c = goodImage(p[1], 256, 240);
    if (el && c) { el.style.backgroundImage = 'url(' + c.toDataURL() + ')'; el.style.backgroundSize = 'cover'; }
  });
}

/* блоки появляются при прокрутке */
function watchReveal() {
  const items = document.querySelectorAll('.reveal');
  if (!('IntersectionObserver' in window)) {
    items.forEach(i => i.classList.add('seen'));
    return;
  }
  const io = new IntersectionObserver(es => {
    es.forEach(e => { if (e.isIntersecting) { e.target.classList.add('seen'); io.unobserve(e.target); } });
  }, { threshold: .15 });
  items.forEach(i => io.observe(i));
}

/* логотип слегка ведёт за курсором */
(function () {
  const L = $('#heroLogo');
  if (!L) return;
  addEventListener('pointermove', e => {
    if (document.body.classList.contains('in-room')) return;
    const x = (e.clientX / innerWidth - .5) * 16, y = (e.clientY / innerHeight - .5) * 10;
    L.style.transform = 'translate3d(' + x.toFixed(1) + 'px,' + y.toFixed(1) + 'px,0)';
  });
})();

/* Верхняя строка всегда в одну линию. Если подписи не влезают, они
   превращаются в значки по одной: передача роли, приглашение, комната, выход. */
function fitBar() {
  const bar = document.querySelector('#roomBar');
  if (!bar || !document.body.classList.contains('in-room')) return;
  bar.classList.remove('c0', 'c1', 'c2', 'c3');
  const steps = ['c0', 'c1', 'c2', 'c3'];
  for (let i = 0; i < steps.length && bar.scrollWidth > bar.clientWidth + 1; i++) bar.classList.add(steps[i]);
}
addEventListener('resize', () => requestAnimationFrame(fitBar));

/* ---------------- экраны ---------------- */
function showView(name) {
  ['Home', 'Room'].forEach(function (v) {
    $('#view' + v).classList.toggle('on', v.toLowerCase() === name);
  });
  const inRoom = name === 'room';
  document.body.classList.toggle('in-room', inRoom);
  ui.toRooms.hidden = !(inRoom && isMaster);
  ui.invite.hidden = !inRoom;
  ui.transfer.hidden = true;
  if (!inRoom) window.Scene.dispose();
  else requestAnimationFrame(fitBar);
  window.scrollTo(0, 0);
}

/* Анализатор висит на выходе музыки: стены разгораются от того же звука,
   который слышит человек, а не от выдуманного ритма. */
let analyser = null, levelData = null, lastLevel = 0;
function attachAnalyser() {
  if (!actx || analyser) return;
  analyser = actx.createAnalyser();
  analyser.fftSize = 512;
  analyser.smoothingTimeConstant = .75;
  duckGain.connect(analyser);          // ветка только на замер, в динамики не идёт
  levelData = new Uint8Array(analyser.fftSize);
}
setInterval(() => {
  if (!analyser || !window.Scene) return;
  analyser.getByteTimeDomainData(levelData);
  let sum = 0;
  for (let i = 0; i < levelData.length; i++) { const v = (levelData[i] - 128) / 128; sum += v * v; }
  const rms = Math.sqrt(sum / levelData.length);
  lastLevel = Math.min(1, rms * 3.6);
  window.Scene.setLevel(lastLevel);
  window.Scene.setPlaying(playing);
}, 60);

async function enterRoom(style) {
  roomStyle = style || roomStyle;
  if (!roomId) { roomId = randId(10); ownRooms.set(roomId, true); }
  history.replaceState(null, '', '/?room=' + roomId);
  showView('room');
  // графика не должна тянуть за собой звук: если 3D не поднялось, комната работает без неё
  if (window.Scene.supported()) {
    try { if (!window.Scene.enter(roomStyle, $('#gl'))) noteError(t('toast.no3d')); }
    catch (e) { noteError('3D: ' + e.message); }
  }
  attachAnalyser();
  keepAwake();                         // экран не гаснет, пока человек в комнате
  if (ws && ws.readyState === 1) {
    if (isMaster) wsSend({ type: 'style', style: roomStyle });
  } else if (!ws) {
    connect();
  }
}

/* Из комнаты «другая комната» ведёт на главную, к тем же трём пирамидам */
/* Смена камня на лету: сцена не разбирается, музыка играет,
   гость остаётся на месте — меняются только стены. */
function renderStylePop() {
  const grid = $('#spGrid');
  if (!grid || !window.Scene.supported()) return;
  grid.innerHTML = '';
  window.Scene.list().forEach(k => {
    const b = document.createElement('button');
    b.className = 'sp-item';
    b.dataset.pick = k;
    if (k === roomStyle) b.setAttribute('aria-current', 'true');
    const img = window.Scene.image(k, 96, 92);
    b.innerHTML = '<span class="sp-tri"' + (img ? ' style="background-image:url(' + img.toDataURL() + ')"' : '') +
      '></span><span>' + t('room.' + k) + '</span>';
    b.onclick = () => {
      $('#stylePop').classList.remove('on');
      if (k === roomStyle) return;
      roomStyle = k;
      window.Scene.restyle(k);
      if (isMaster && ws && ws.readyState === 1) wsSend({ type: 'style', style: k });
      renderStylePop();
    };
    grid.appendChild(b);
  });
}
ui.toRooms.onclick = () => {
  if (!isMaster) return;
  renderStylePop();
  $('#spTitle').textContent = t('home.rooms');
  $('#stylePop').classList.add('on');
};
$('#stylePop').onclick = e => { if (e.target === $('#stylePop')) $('#stylePop').classList.remove('on'); };

let pendingStyle = 'green';
async function startRoom(style) {
  pendingStyle = style || pendingStyle || 'green';
  if (localStorage.getItem('pyr-name')) { await unlock(); enterRoom(pendingStyle); }
  else { $('#gate').classList.remove('gone'); $('#name').focus(); }
}
document.querySelectorAll('[data-style]').forEach(b => { b.onclick = () => startRoom(b.dataset.style); });
$('#enterTop').onclick = () => startRoom('green');
ui.goRooms.onclick = e => { e.preventDefault(); startRoom('green'); };

/* ---------------- вход ---------------- */
/* Порядок важен. Айфон при включении микрофона перестраивает весь звук
   телефона под режим звонка. Звуковой движок, созданный ДО этого, потом
   получает голоса пустыми (микрофон 0%, голос 0%) и выводит музыку
   с перебоями. Поэтому сначала микрофон, и только потом движок.
   Пока микрофон включён, айфон разрешает звуку играть и без нового касания. */
async function unlock() {
  /* На iOS 17+ можно прямо сказать Safari, что это звонок, — иначе он угадывает
     режим сам и может увести звук в разговорный динамик у уха. */
  try { if (navigator.audioSession) navigator.audioSession.type = 'play-and-record'; } catch (e) { }
  blessMusic();                       // разрешение музыкального элемента — сразу, в касании
  try { const a = document.querySelector('#remoteAudio'); a.muted = true; a.play().catch(() => { }); } catch (e) { }
  const name = $('#name').value.trim() || t('name.guest');
  localStorage.setItem('pyr-name', name);
  try { await getMic(); }
  catch (e) { micError = (e && e.name) || 'error'; toast(t('gate.nomic')); }
  initAudio();                        // если движок уже создан замером микрофона — ничего не делает
  try { await actx.resume(); } catch (e) { }
  if (musicGain) musicGain.gain.value = musicGainFor(+ui.music.value);
  if (localStream && !levelTimer) watchLevel(localStream);
  ensureVoiceCtx();
  attachAnalyser();
  // настройки связи (ретранслятор) теперь приходят в приветствии сервера, вместе с комнатой
}

$('#enter').onclick = async () => {
  $('#gate').classList.add('gone');
  await unlock();
  // выбор пирамиды всегда главнее: раньше застрявший в адресе номер комнаты
  // заставлял открывать гамму по умолчанию
  enterRoom(pendingStyle);
};

const askedRoom = new URL(location).searchParams.get('room');
const invitedDirectly = !!askedRoom;
roomId = askedRoom || null;
if (invitedDirectly) pendingStyle = roomStyle;

window.LANGS.forEach(l => {
  const o = document.createElement('option');
  o.value = l.code; o.textContent = l.name;
  if (l.code === lang) o.selected = true;
  ui.lang.appendChild(o);
});
$('#name').value = localStorage.getItem('pyr-name') || '';
applyLang();
setTimeout(paintMarbleArt, 250);
watchReveal();
addEventListener('scroll', () => {
  const top = document.querySelector('.top');
  if (top) top.classList.toggle('solid', scrollY > 24);
}, { passive: true });
loadWeather();
// ворота в разметке спрятаны; показываем их только пришедшему по ссылке-приглашению
$('#gate').classList.toggle('gone', !invitedDirectly);
setInterval(renderToday, 60000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) renderToday(); });

/* Окошко для самопроверки: только чтение состояния и отправка команды.
   Им пользуется автоматический тест, на работу приложения не влияет. */
window.__pyr = {
  state: () => ({
    voiceGain: voiceGain ? voiceGain.gain.value : null,
    voiceFallback, selfId, micOn, micError: micError || null, voiceRoute, selfLevel,
    actxState: actx ? actx.state : null, vctxState: vctx ? vctx.state : null, ownVoiceCtx: !!vctx && vctx !== actx, muted: remoteAudio.muted, stalls,
    musicPos: musicPos(), expected: playing ? expectedPos() : null,
    download: track && !track.whole ? Math.round(track.gotChunks / track.plan.length * 100) : 100, chunks: track && track.chunks ? track.chunks.size : 0, sched: sched.length,
    schedInfo: sched.map(x => ({ k: x.k, from: x.from, start: x.startCtx })), lastScore: track ? track.lastScore : null,
    sr: actx ? actx.sampleRate : null, playing, drift, hardResyncs, audioSession: navigator.audioSession ? navigator.audioSession.type : null,
    remoteLevel, outLevel, statsRemote, hasVoiceNode: !!voiceNode, iceState: pc ? pc.iceConnectionState : null, gotRemote, otherId, masterId, isMaster,
    view: document.querySelector('#viewRoom').classList.contains('on') ? 'room' : 'home',
    callId, rebuilds, sockDrops, micRestarts, peerAway, rxRate, sockOpen: !!ws && ws.readyState === 1,
    micLive: !!micTrack(), awake: !!wakeLock, hint: hintText(), stateText: ui.state.textContent, chatCount: ui.chat.children.length,
    trackId: currentTrack ? currentTrack.id : null, loads: loadToken, musicLevel: lastLevel, roomId, role: ownRooms.has(roomId) ? 'master' : 'guest'
  }),
  send: m => { if (ws && ws.readyState === 1) wsSend(m); },
  setPeerSpeaking: v => { peerSpeaking = v; },
  setMic: on => setMic(on),
  inviteLink: () => inviteLink(),
  closeSocket: () => { if (ws) ws.close(); },
  /* сеть пропала молча: сокет числится открытым, но ничего не проходит ни туда, ни обратно */
  freezeSocket: () => { if (ws) { ws.onmessage = null; ws.send = () => { }; } },
  killMic: () => { if (localStream) localStream.getAudioTracks().forEach(x => x.stop()); },   // дорожка «кончилась», как после звонка
  recover: () => recover(),
  breakEngine: () => { if (voiceNode) voiceNode.disconnect(); }   // для проверки возврата на элемент
};
