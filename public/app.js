'use strict';
/*
 * Клиент Pyramid.
 * Здесь: общие часы, связь с сервером, экраны и кнопки. Рядом лежат:
 *   music.js   — музыка: свой файл у каждого, звучит по общим часам;
 *   voice.js   — голос: прямая связь между устройствами, каждый с каждым;
 *   meeting.js — кто в комнате, таймер, память о встрече.
 * Музыка никогда не идёт через микрофон: в микрофон она только просачивается,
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
/* По умолчанию английский. Пригласивший передаёт свой язык в ссылке, поэтому гость
   сразу видит понятное; выбранный руками язык важнее всего. */
const linkLang = new URL(location).searchParams.get('lang');
let lang = localStorage.getItem('pyr-lang') || linkLang || 'en';
if (!window.I18N[lang]) lang = 'en';

function t(key, vars) {
  let s = (window.I18N[lang] && window.I18N[lang][key]) || window.I18N.en[key] || key;
  if (vars) for (const k in vars) s = s.split('{' + k + '}').join(vars[k]);
  return s;
}

/* подсказка мышью и имя кнопки для тех, кто слушает экран, — одно и то же */
function caption(el, key) { el = typeof el === 'string' ? $(el) : el; const s = t(key); el.title = s; el.setAttribute('aria-label', s); }
function applyLang() {
  document.documentElement.lang = lang;
  ui.lang.value = $('#gateLang').value = lang;
  $('#gateLead').textContent = roomId ? t(ownRooms.has(roomId) ? 'gate.lead' : 'gate.invited', { room: roomId }) : t('gate.leadnew');
  $('#name').placeholder = t('gate.name'); $('#name').setAttribute('aria-label', t('gate.name'));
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
  caption(ui.invite, 'btn.invite');
  caption(ui.transfer, 'btn.transfer');
  caption(ui.toRooms, 'room.change');
  caption($('#diagBtn'), 'diag.title');
  $('#rmLbl').textContent = t('btn.room');
  requestAnimationFrame(fitBar);
  $('#exitLbl').textContent = t('btn.exit');
  caption(ui.hpSpk, 'mode.speaker');
  caption(ui.hpHp, 'mode.headphones');
  caption($('#musicBtn'), 'vol.music');
  caption($('#voiceBtn'), 'vol.voice');
  caption($('#micOn'), 'mic.live');
  caption($('#micOff'), 'mic.muted');
  caption(ui.back15, 'tr.back15'); caption(ui.play, 'tr.play');
  caption(ui.pause, 'tr.pause'); caption(ui.stop, 'tr.stop'); caption(ui.fwd15, 'tr.fwd15');
  caption('#timerBtn', 'timer.btn'); caption('#chatSend', 'chat.send'); caption('#libClose', 'a.close');
  ui.chatInput.setAttribute('aria-label', t('chat.placeholder')); ui.seek.setAttribute('aria-label', t('tr.seek'));
  ui.music.setAttribute('aria-label', t('vol.music')); ui.voice.setAttribute('aria-label', t('vol.voice'));
  $('#hpSeg').setAttribute('role', 'group'); $('#hpSeg').setAttribute('aria-label', t('a.mode'));
  $('#micSeg').setAttribute('role', 'group'); $('#micSeg').setAttribute('aria-label', t('a.mic'));
  ui.lang.setAttribute('aria-label', t('a.lang')); $('#gateLang').setAttribute('aria-label', t('a.lang'));
  if (people.length) renderRole(people);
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
  ui.title.textContent = currentTrack ? titleOf(currentTrack) : t('player.none');
  if (lastState) ui.state.textContent = t(lastState);
  renderTracks();
}

function renderToday() {
  var d = new Date();
  window.DAYS.load(d, renderToday);
  $('#tDate').textContent = d.toLocaleDateString(lang, { weekday: 'long', day: 'numeric', month: 'long' });
  $('#tHol').innerHTML = window.DAYS.pick(d, lang).map(function (x) {
    return '<div><span class="dot" aria-hidden="true">◆</span><span>' + esc(x.text) + '</span></div>';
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

/* ---------------- связь с сервером ---------------- */
let bootId = null, restartAt = 0, fullAt = 0, joined = false;
const FULL_WAIT = 32000;
let reconnectDelay = 500, wantRoom = false, reconnectTimer = null, sockDownAt = 0, sockDrops = 0;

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
      role: ownRooms.has(roomId) ? 'master' : 'guest', mic: micOn && !micError,
      // сервер мог перезапуститься и забыть, что играло: Мастер напоминает
      music: isMaster && currentTrack && buffer ? { trackId: currentTrack.id, offset: roomPos(), playing: roomPlay.playing, at: now() } : undefined });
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
        if (fresh) dropCalls();                          // номер новый: собеседники для нас и мы для них — новые люди
        selfId = m.selfId; masterId = m.masterId; tracks = m.tracks;
        if (m.state.style && m.state.style !== roomStyle) {
          roomStyle = m.state.style;
          if (document.body.classList.contains('in-room') && window.Scene.supported())
            if (!window.Scene.restyle(roomStyle)) { try { window.Scene.enter(roomStyle, $('#gl')); } catch (e) { noteError('3D: ' + e.message); } }
        }
        roomMax = m.max || 2; afterMode = m.after || 'stop';
        if (!diary) diaryOpen();
        /* Двое говорят сразу, это и есть встреча. Третий и четвёртый входят с закрытым
           микрофоном: разговор уже идёт, и чужой шум ему ни к чему. */
        if (!micAsked && !isMasterOf(m) && m.peers.length > 2 && micOn) { setMicQuiet(false); lateMic = Date.now(); }
        micAsked = true;
        renderTracks(); renderRole(m.peers);
        // история приходит целиком: без очистки она удваивалась при каждом возврате;
        // после перезапуска сервера она пуста — тогда оставляем свою
        if (m.chat.length || !restarted) { ui.chat.innerHTML = ''; m.chat.forEach(addChat); }
        // голос поднимаем ДО загрузки трека: иначе предложение собеседника
        // придёт, пока мы качаем файл, и потеряется
        syncPeers(m.peers); renderPeople();
        // сигналы звонка, накопленные за время обрыва
        const q = outbox; outbox = [];
        q.forEach(o => { if (o.type !== 'signal' || calls.has(o.to)) wsSend(o, true); });
        if (!fresh) setTimeout(kickAll, 800);
        if (selfSpeaking) wsSend({ type: 'speaking', on: true });   // за время обрыва сервер это забыл
        // сервер перезапустился и таймер забыл — Мастер напоминает и о нём
        if (restarted && isMaster && sleepAt > now() + 1000 && !m.timer) wsSend({ type: 'timer', minutes: (sleepAt - now()) / 60000 });
        else setSleep(m.timer);
        micSaid = null; tellMic();
        await syncMusic(m.state);
        if (m.state.playing) diaryTrack(titleOf(currentTrack));     // вошёл посреди трека
        break;
      }

      case 'peers':
        masterId = m.masterId;
        renderRole(m.peers);
        syncPeers(m.peers); renderPeople();
        break;

      case 'peer-left':
        restartAt = 0;
        if (calls.has(m.id)) calls.get(m.id).drop();
        renderPeople();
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

      case 'signal': callSignal(m.from, m.data); break;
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
        diaryTrack(titleOf(currentTrack));
        break;
      case 'paused':
        roomPlay.playing = false; roomPlay.offset = m.offset;
        stopSource(); loadToken++; serverOffset = m.offset; pos = m.offset;
        if (buffer) setState(m.offset > 0.05 ? 'state.paused' : 'state.stopped');
        break;
      case 'timer': setSleep(m.at, m.done); break;
      case 'after': afterMode = m.mode; renderSleep(); if (sheetId === 'timer') timerSheet(); break;
      case 'wait-host': toast(t('toast.waithost')); break;
      case 'speaking': { const c = calls.get(m.id); if (c) { c.speaking = m.on; applyDuck(); renderPeople(); } break; }
      case 'chat': addChat(m.msg); break;
      case 'readyState': break;
      /* Мест нет. Часто лишний — это я сам: открыл ссылку внутри
         мессенджера, потом в Safari, а прежняя страница ещё числится. Её место
         освободится через полминуты — пробуем, и только потом отказываем. */
      case 'full':
        if (!fullAt) fullAt = Date.now();
        if (Date.now() - fullAt > FULL_WAIT) leaveRoom('toast.full'); else reconnectDelay = 3000;
        break;
      case 'closed':                                            // Мастер вышел — гость тоже уходит сразу
        leaveRoom(m.reason === 'elsewhere' ? 'toast.elsewhere' : m.reason === 'kicked' ? 'toast.kicked' : 'toast.roomclosed'); break;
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
  for (const c of calls.values()) c.play();
  if (!ws || ws.readyState > 1) reconnectNow();
  else if (ws.readyState === 1) {
    for (let i = 0; i < 4; i++) setTimeout(ping, i * 150);
    setTimeout(() => { if (ws && ws.readyState === 1 && Date.now() - lastPong > 3000) reconnectNow(); }, 1500);
  }
  micWait = 2000; micRetryAt = 0; checkMic(false);
  keepAwake();
  setTimeout(kickAll, 2000);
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
let silentFrom = 0;
function hintText() {
  if (!wantRoom || !document.body.classList.contains('in-room')) return '';
  if (fullAt) return t('hint.full');
  if (sockDownAt && Date.now() - sockDownAt > 2500) return t(Date.now() - sockDownAt > 12000 ? 'state.waking' : 'state.lost');
  if (voiceBlocked() || musicBlocked) return t('hint.tap');
  if (joined && !masterId) return t('hint.nohost');
  if (micError && micOn) return t(navigator.mediaDevices && navigator.mediaDevices.getUserMedia ? 'hint.nomic' : 'hint.badbrowser');        // микрофон хотят, а его нет; выключил сам — не напоминаем
  if (lateMic && !micOn && Date.now() - lateMic < 20000) return t('hint.micoff');
  const away = [...calls.values()].find(c => c.away);
  if (away) return t('hint.peeraway', { name: away.name });
  const bad = [...calls.values()].find(c => !c.up() && c.badSince && Date.now() - c.badSince > 4000);
  if (bad) return t('hint.voicewait', { name: bad.name });
  /* Включён ли беззвучный режим, странице не узнать. Поэтому на айфоне говорим о нём один раз
     за встречу, когда пошла музыка: коротко, если микрофон включён, и дольше, если его нет. */
  if (applePhone && playing && silentFrom >= 0) {
    if (!silentFrom) silentFrom = Date.now();
    const age = Date.now() - silentFrom;
    if (age < 4000) return '';                       // пусть сначала уйдут уведомления о входе
    if (age < (micTrack() ? 16000 : 49000)) return t('hint.silent');
    silentFrom = -1;
  }
  return '';
}
setInterval(() => {
  const el = document.querySelector('#hint');
  if (!el) return;
  const sheet = document.querySelector('#diagSheet');
  const s = sheet && sheet.classList.contains('on') ? '' : hintText();   // поверх открытой панели не висит
  if (el.textContent !== s && s) el.textContent = s;
  el.classList.toggle('on', !!s);
  el.classList.toggle('act', !!s && (s === t('hint.nohost') || s === t('hint.micoff') || s === t('hint.silent')));
  el.tabIndex = s ? 0 : -1;
}, 500);
document.querySelector('#hint').onclick = e => {
  if (e.currentTarget.textContent === t('hint.silent')) { silentFrom = -1; e.currentTarget.classList.remove('on'); return; }
  if (joined && !masterId) wsSend({ type: 'take' });
  else if (lateMic && !micOn) setMic(true);
};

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
  order.sort((a, b) => (b === 'gen') - (a === 'gen') || (b === 'upload') - (a === 'upload') || a.localeCompare(b));
  let html = '';
  if (!order.length) html = '<div class="mi empty">' + t('lib.empty') + '</div>';
  order.forEach(g => {
    const name = g === 'gen' ? t('lib.gen') : g === 'upload' ? t('lib.uploads') : g.replace(/[-_]/g, ' ');
    html += '<div class="gh">' + esc(name) + '</div>';
    byGroup[g].forEach(x => {
      const cur = currentTrack && x.id === (currentTrack.base || currentTrack.id) ? ' aria-current="true"' : '', title = titleOf(x);
      if (x.bad) {
        html += '<div class="mi broken" title="' + esc(t('bad.' + x.bad, { title: x.title })) + '">' + esc(x.title) +
          '<small>' + t('badshort.' + x.bad) + '</small></div>';
        return;
      }
      html += '<button class="mi" data-track="' + encodeURIComponent(x.id) + '"' + cur + (g === 'gen' ? ' lang="en"' : '') + '>' + esc(title) + '</button>';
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

let people = [], roomMax = 4, micAsked = false, lateMic = 0;
const isMasterOf = m => m.selfId === m.masterId;
function renderRole(peers) {
  people = peers;
  diaryPeople(peers.filter(p => p.id !== selfId).map(p => p.name));
  isMaster = !!selfId && selfId === masterId;
  if (masterId) ownRooms.set(roomId, isMaster);        // роль могла перейти
  ui.rbRole.textContent = (isMaster ? t('role.master') : t('role.guest'))
    + ' · ' + (peers.length > 1 ? t('people.n', { n: peers.length }) : t('peers.alone'));
  ui.rbDot.classList.toggle('solo', peers.length < 2);
  document.body.classList.toggle('guest', !isMaster);
  ui.seek.disabled = !isMaster;
  ui.transfer.hidden = !(isMaster && peers.length > 1);
  ui.toRooms.hidden = !isMaster;
  ui.invite.hidden = peers.length >= roomMax;
  requestAnimationFrame(fitBar);
}

function addChat(msg) {
  diaryMsg(msg);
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
  if (!isMaster || !buffer || (track && track.gen)) return;
  moveTo((ui.seek.value / 100) * buffer.duration);
});

function needMaster() {
  if (isMaster) return false;
  toast(t('toast.masterleads'));
  return true;
}
/* Перемотка: если играет — двигаем и продолжаем, если стоит — просто
   переставляем метку, чтобы кнопка не заводила музыку исподтишка. */
function moveTo(to) {
  to = Math.max(0, Math.min(buffer.duration - 0.2, to));
  if (!wsSend({ type: roomPlay.playing ? 'seek' : 'pause', offset: to })) return;
  // второе нажатие может прийти раньше ответа сервера — считаем от нового места
  roomPlay.offset = to; if (roomPlay.playing) roomPlay.startAt = now() + 250;
}
function jump(sec) { if (track && track.gen) return; if (!needMaster() && buffer) moveTo(roomPos() + sec); }

ui.play.onclick = () => {
  if (needMaster()) return;
  if (roomPlay.playing) return;
  wsSend({ type: 'resume' });
};
ui.pause.onclick = () => {
  if (needMaster() || !roomPlay.playing) return;
  const at = roomPos();
  if (wsSend({ type: 'pause', offset: at })) { roomPlay.playing = false; roomPlay.offset = at; }
};
ui.stop.onclick = () => {
  if (needMaster()) return;
  if (wsSend({ type: 'pause', offset: 0 })) { roomPlay.playing = false; roomPlay.offset = 0; }
};
ui.back15.onclick = () => jump(-15);
ui.fwd15.onclick = () => jump(15);

/* кнопки гаснут, когда нажимать нечего */
setInterval(() => {
  const can = isMaster && !!buffer;
  ui.play.disabled = !can || roomPlay.playing;
  ui.pause.disabled = !can || !roomPlay.playing;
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
  for (const c of calls.values()) c.applyVolume();
  if (voiceGain) voiceGain.gain.value = v;
  $('#voiceVal').textContent = ui.voice.value;
};

function setMicQuiet(on) {
  micOn = on;
  if (localStream) localStream.getAudioTracks().forEach(x => (x.enabled = micOn));
  for (const [id, me] of [['#micOn', true], ['#micOff', false]]) { $(id).classList.toggle('on', me === micOn); $(id).setAttribute('aria-pressed', String(me === micOn)); }
  if (!micOn && selfSpeaking) setSelfSpeaking(false);
  tellMic();
}
async function setMic(on) {
  if (on && (!localStream || micError)) {
    try { await getMic(); } catch (e) { micFail(e); toast(t('toast.micdenied')); return; }
  }
  if (micOn === on && !micError) { setMicQuiet(on); return; }
  setMicQuiet(on); lateMic = 0;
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
  ui.hpSpk.setAttribute('aria-pressed', String(!headphones)); ui.hpHp.setAttribute('aria-pressed', String(headphones));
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

[ui.lang, $('#gateLang')].forEach(el => { el.onchange = () => { lang = el.value; localStorage.setItem('pyr-lang', lang); applyLang(); }; });

/* Отказ сервера — на языке человека: сервер отвечает числом, слова подбираем здесь */
function refusal(status, text) {
  if (status === 413) return t('toast.uploadbig');
  const key = status === 415 ? (/страниц/.test(text) ? 'badshort.html' : 'badshort.unknown') : { 400: /пуст/.test(text) ? 'badshort.empty' : 'up.link', 403: 'up.room', 429: 'up.busy', 507: 'up.space', 502: 'up.link' }[status];
  return t('toast.uploadfail', { e: key ? t(key) : status });
}
$('#miFile').onclick = () => { closeDrops(); $('#upload').click(); };
$('#miUrl').onclick = e => { e.stopPropagation(); $('#urlBox').classList.toggle('on'); $('#urlInput').focus(); };
$('#urlGo').onclick = async () => {
  const u = $('#urlInput').value.trim();
  if (!u) return;
  closeDrops(); $('#urlInput').value = ''; toast(t('toast.fetching'));
  try {
    const r = await fetch(api('/api/fetch?url=' + encodeURIComponent(u)), { method: 'POST', headers: { 'X-Pyr-Key': clientKey, 'X-Pyr-Room': roomId } });
    const txt = await r.text();
    if (!r.ok) return toast(refusal(r.status, txt));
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
  closeSheet();
  ['#inviteBack', '#libSheet', '#stylePop', '#diagSheet'].forEach(id => $(id).classList.remove('on')); closeDrops();
  wantRoom = false; loadToken++; loadingTrack = null; loading = null; starting = null;
  roomPlay = { trackId: null, playing: false, startAt: 0, offset: 0 };
  stopSource();
  buffer = null; currentTrack = null; playing = false;
  track = null;
  dropCalls(); people = []; micAsked = false;
  micTurn++;
  if (localStream) { localStream.getTracks().forEach(x => x.stop()); localStream = null; }
  selfSpeaking = false; $('#people').textContent = ''; sleepAt = 0; afterMode = 'stop';
  if (lateMic) { lateMic = 0; setMicQuiet(true); }        // закрывали за человека — за него и открываем; выключил сам — так и останется
  clearTimeout(reconnectTimer); reconnectTimer = null;
  dropSocket();
  outbox = []; sockDownAt = 0; lastPong = 0;
  if (actx) { try { actx.suspend(); } catch (e) { } }
  analyser = null; musicBlocked = false;
  selfId = null; masterId = null; isMaster = false;
  lastState = ''; ui.state.textContent = '—'; ui.title.textContent = t('player.none'); ui.cur.textContent = ui.rem.textContent = '0:00'; ui.seek.value = 0;
  serverOffset = pos = 0;
  joined = false; fullAt = 0; restartAt = 0; bootId = null;
  /* Гость, вышедший из чужой комнаты, дальше открывает свою. Раньше кнопка
     «войти» на главной возвращала его в комнату Мастера. */
  if (guest) roomId = null;
  if (wakeTimer) { clearInterval(wakeTimer); wakeTimer = null; }
  soundMode(null); silentFrom = 0;    // вернуть айфону обычный режим звука
  letSleep();
  window.Scene.dispose();
  ui.chat.innerHTML = '';
  history.replaceState(null, '', '/');
  showView('home');
  loadWeather();
  if (why) toast(t(why));
  diaryClose(why !== 'toast.elsewhere' && why !== 'toast.kicked' && why !== 'toast.full');
}
ui.exit.onclick = () => {
  // Мастер выходит — сервер закрывает комнату и для гостя тоже.
  // Гость выходит — сервер сразу освобождает его место, не дожидаясь возврата.
  wsSend({ type: 'leave' });
  leaveRoom();
};

$('#diagBtn').onclick = () => $('#diagSheet').classList.toggle('on');

function inviteLink() { return webOrigin() + '/?room=' + encodeURIComponent(roomId) + (lang === 'en' ? '' : '&lang=' + lang); }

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
  wsSend({ type: 'chat', text: ui.chatInput.value.trim() }, true);     // связь мигнула — сообщение дождётся её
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
    if (x.status !== 200) return toast(refusal(x.status, x.responseText));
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
function voiceVerdict(c) {
  if (c.up()) return c.blocked ? t('diag.v_tap') : t('diag.v_ok');
  if (c.pc && (c.pc.iceConnectionState === 'failed' || (c.badSince && Date.now() - c.badSince > 12000)))
    return !cfg.hasTurn ? t('diag.v_needturn') : (c.gotRemote ? t('diag.v_lostnet') : t('diag.v_failturn'));
  return t('diag.v_wait');
}
/* строки о звонке с одним собеседником */
function callRows(c) {
  const many = calls.size > 1 ? c.name + ': ' : '';
  return [
    [many + t('diag.voice'), (c.pc ? c.pc.iceConnectionState : '—') + ', ' + t('diag.round') + ' ' + c.rtt + ' ms, ' + t('diag.jitter') + ' ' + c.jitter + ' ms, ' + t('diag.loss') + ' ' + c.loss + (c.codec ? ', ' + c.codec : '')],
    [many + t('diag.verdict'), voiceVerdict(c)],
    [many + t('diag.ice'), t('diag.sent') + ' ' + c.iceSent + ', ' + t('diag.got') + ' ' + c.iceGot + (c.iceDropped ? ', ' + t('diag.rejected') + ' ' + c.iceDropped : '') + (c.pending.length ? ', ' + t('diag.holding') + ' ' + c.pending.length : '')],
    [many + t('diag.stream'), c.gotRemote ? (c.el.paused ? t('diag.streamsilent') : t('diag.streamplays')) : t('diag.streamnone')],
    [many + t('diag.voicepath'), !c.gotRemote ? '—' : c.route === 'gain'
      ? t('diag.vp_gain') + ': ' + t('diag.vp_in') + ' ' + Math.round(c.level * 300) + '%, ' + t('diag.vp_out') + ' ' + Math.round(outLevel * 300) + '%'
      : t('diag.vp_el') + ', ' + t('diag.vp_net') + ' ' + Math.round(c.netLevel * 300) + '%']
  ];
}
setInterval(() => {
  /* Панель считается, только пока открыта. Раньше она пересчитывалась каждую
     секунду всегда — вместе с проверкой трёхмерной графики, которая каждый раз
     заводила новый графический контекст и этим выбивала картинку комнаты. */
  const sheet = document.querySelector('#diagSheet');
  if (!sheet || !sheet.classList.contains('on')) return;
  const rows = [
    [t('diag.clock'), (clock.offset >= 0 ? '+' : '') + Math.round(clock.offset) + ' ms, ' + t('diag.round') + ' ' + clock.rtt + ' ms'],
    [t('diag.drift'), (drift * 1000).toFixed(1) + ' ms'],
    [t('diag.corr'), corrections + ', ' + t('diag.resets') + ' ' + hardResyncs],
    ...(calls.size ? [...calls.values()].flatMap(callRows) : [[t('diag.voice'), t('diag.nopeer')]]),
    [t('diag.relay'), cfg.hasTurn ? t('diag.relayon') : t('diag.relayoff')],
    [t('diag.aec'), headphones ? t('diag.aecoff') : t('diag.aecon')],
    [t('diag.mymic'), micError ? t('diag.mic_denied') : !localStream ? '—' : !micOn ? t('diag.mic_off') : t('diag.mic_level') + ' ' + Math.round(selfLevel * 300) + '%'],
    [t('diag.musicstate'), !buffer ? '—' : musicBlocked ? t('diag.m_blocked') : (!playing ? t('diag.m_paused') : t('diag.m_playing')) +
      (track && !track.whole && sched[0] ? ', ' + t('diag.chunk') + ' ' + (sched[sched.length - 1].k + 1) + '/' + track.plan.length : '') + ', ' + t('diag.stalls') + ' ' + stalls + (track && !track.whole && !track.gen && track.gotChunks < track.plan.length ? ', ' + t('diag.download') + ' ' + Math.round(track.gotChunks / track.plan.length * 100) + '%' : '')],
    [t('diag.level'), Math.round(lastLevel * 100) + '%' + (window.Scene.supported() ? ', ' + window.Scene.fps() + ' fps' : '')],
    [t('diag.socket'), (ws && ws.readyState === 1 ? t('diag.sock_up') : t('diag.sock_down')) + ', ' + t('diag.sock_drops') + ' ' + sockDrops],
    [t('diag.heal'), t('diag.rebuilds') + ' ' + rebuildsTotal + ', ' + t('diag.micrestarts') + ' ' + micRestarts + ', ' + t('diag.awake') + ' ' + (wakeLock ? t('diag.yes') : t('diag.no'))],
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
/* пока открыты ворота, страница под ними не нажимается и не читается вслух */
function showGate(on) { $('#gate').classList.toggle('gone', !on); document.querySelector('.wrap').inert = on; }
async function startRoom(style) {
  pendingStyle = style || pendingStyle || 'green';
  if (localStorage.getItem('pyr-name')) { await unlock(); enterRoom(pendingStyle); }
  else { showGate(true); $('#name').focus(); }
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
  blessQuiet();
  soundMode(true);
  blessMusic();                       // разрешение музыкального элемента — сразу, в касании
  voiceEls().forEach(a => { try { a.muted = true; a.play().catch(() => { }); } catch (e) { } });
  localStorage.setItem('pyr-name', $('#name').value.trim() || t('name.guest'));
  try { await getMic(); }
  catch (e) { micFail(e); toast(t('gate.nomic')); }
  initAudio();                        // если движок уже создан замером микрофона — ничего не делает
  try { await actx.resume(); } catch (e) { }
  if (musicGain) musicGain.gain.value = musicGainFor(+ui.music.value);
  if (localStream && !levelTimer) watchLevel(localStream);
  ensureVoiceCtx();
  attachAnalyser();
  // настройки связи (ретранслятор) теперь приходят в приветствии сервера, вместе с комнатой
}

$('#name').addEventListener('keydown', e => { if (e.key === 'Enter') $('#enter').click(); });
$('#enter').onclick = async () => {
  showGate(false);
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
  $('#gateLang').appendChild(o.cloneNode(true)); ui.lang.appendChild(o);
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
showGate(invitedDirectly);
setInterval(renderToday, 60000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) renderToday(); });

/* Окошко для самопроверки: только чтение состояния и отправка команды.
   Им пользуется автоматический тест, на работу приложения не влияет. */
const peek = c => ({
  id: c.id, name: c.name, iceState: c.pc ? c.pc.iceConnectionState : null, callId: c.callId, rebuilds: c.rebuilds, voiceRoute: c.route, voiceFallback: c.fallback,
  remoteLevel: c.level, statsRemote: c.netLevel, rxRate: c.rxRate, gotRemote: c.gotRemote, hasVoiceNode: !!c.node, muted: c.el.muted, peerAway: c.away,
  micOff: c.muted, speaking: c.speaking, volume: c.volume, codec: c.codec, concealed: c.concealed
});
window.__pyr = {
  state: () => ({
    // поля первого собеседника лежат и сверху: в комнате на двоих он единственный
    ...(primary() ? peek(primary()) : { iceState: null, callId: null, remoteLevel: 0, statsRemote: 0, rxRate: 0, gotRemote: false, peerAway: false, voiceRoute: 'element' }),
    otherId: primary() ? primary().id : null, calls: [...calls.values()].map(peek), rebuilds: rebuildsTotal,
    voiceGain: voiceGain ? voiceGain.gain.value : null, fade: fadeGain ? fadeGain.gain.value : null, sleepAt, afterMode,
    selfId, micOn, micError: micError || null, selfLevel, lang, people: people.length,
    actxState: actx ? actx.state : null, vctxState: vctx ? vctx.state : null, ownVoiceCtx: !!vctx && vctx !== actx, stalls,
    musicPos: musicPos(), expected: playing ? expectedPos() : null,
    download: track && !track.whole ? Math.round(track.gotChunks / track.plan.length * 100) : 100, chunks: track && track.chunks ? track.chunks.size : 0, sched: sched.length,
    schedInfo: sched.map(x => ({ k: x.k, from: x.from, start: x.startCtx, rate: x.rate })), lastScore: track ? track.lastScore : null,
    sr: actx ? actx.sampleRate : null, playing, drift, hardResyncs, audioSession: navigator.audioSession ? navigator.audioSession.type : null,
    outLevel, masterId, isMaster,
    view: document.querySelector('#viewRoom').classList.contains('on') ? 'room' : 'home',
    sockDrops, micRestarts, sockOpen: !!ws && ws.readyState === 1,
    micLive: !!micTrack(), awake: !!wakeLock, hint: hintText(), stateText: ui.state.textContent, chatCount: ui.chat.children.length,
    trackId: currentTrack ? currentTrack.id : null, loads: loadToken, musicLevel: lastLevel, roomId, role: ownRooms.has(roomId) ? 'master' : 'guest'
  }),
  send: m => { if (ws && ws.readyState === 1) wsSend(m); },
  setPeerSpeaking: v => { for (const c of calls.values()) c.speaking = v; },
  setMic: on => setMic(on),
  inviteLink: () => inviteLink(),
  closeSocket: () => { if (ws) ws.close(); },
  /* сеть пропала молча: сокет числится открытым, но ничего не проходит ни туда, ни обратно */
  freezeSocket: () => { if (ws) { ws.onmessage = null; ws.send = () => { }; } },
  killMic: () => { if (localStream) localStream.getAudioTracks().forEach(x => x.stop()); },   // дорожка «кончилась», как после звонка
  recover: () => recover(),
  breakEngine: () => { for (const c of calls.values()) if (c.node) c.node.disconnect(); }   // для проверки возврата на элемент
};
