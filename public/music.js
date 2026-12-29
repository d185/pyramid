'use strict';
/*
 * Музыка Pyramid: у каждого своя копия трека, заводится по общим часам комнаты.
 * Файл загружается раньше app.js и берёт оттуда: api, now, ui, t, toast, setState, wsSend.
 */

/* ---------------- 2. музыка ---------------- */
let actx = null, musicGain = null, duckGain = null, fadeGain = null, actxAfterMic = false;
/* ---------- музыка: расшифровка по кускам и игра буферами ----------
   Раньше музыка шла через звуковой элемент, пропущенный в движок способом
   createMediaElementSource. На айфоне это давняя ошибка WebKit: звук трещит
   и прерывается, особенно при подстройке скорости (отчёты 211394, 215314,
   221553 и жалобы проигрывателя wavesurfer.js). А звук, выведенный буферами
   прямо в движок, на айфоне идёт в громкий динамик даже в режиме звонка.
   Целиком трек в память не помещается, поэтому — куски по 20 секунд со
   склейкой по совпадению звука (модуль chunker.js), в памяти три куска. */
const PRE = 40, FADE = 0.015;
let musicBlocked = false, stalls = 0;
let buffer = null;                 // признак «трек готов»: { duration }
let playing = false, serverStartAt = 0, serverOffset = 0, pos = 0;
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
  if (quietEl && quietEl.paused && !micTrack() && document.body.classList.contains('in-room')) quietEl.play().catch(() => { });   // после звонка
}
['touchend', 'click', 'keydown'].forEach(ev => document.addEventListener(ev, retryMusic, { passive: true }));

let keepAlive = null;
/* Беззвучный режим айфона глушит звуковой движок, если страница не держит микрофон.
   Два средства: сказать системе, что это проигрыватель (iOS 17 и новее), и держать
   включённым обычный звуковой элемент с тишиной (он к рычажку равнодушен).
   С микрофоном это не нужно: разговор звучит в любом режиме. */
const applePhone = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.maxTouchPoints > 1 && /Mac/.test(navigator.platform || ''));
let quietEl = null;
function quietWav() {
  const n = 3200, b = new Uint8Array(44 + n * 2), d = new DataView(b.buffer), put = (o, s) => { for (let i = 0; i < 4; i++) b[o + i] = s.charCodeAt(i); };
  put(0, 'RIFF'); d.setUint32(4, 36 + n * 2, true); put(8, 'WAVE'); put(12, 'fmt '); d.setUint32(16, 16, true); d.setUint16(20, 1, true); d.setUint16(22, 1, true);
  d.setUint32(24, 16000, true); d.setUint32(28, 32000, true); d.setUint16(32, 2, true); d.setUint16(34, 16, true); put(36, 'data'); d.setUint32(40, n * 2, true);
  return URL.createObjectURL(new Blob([b], { type: 'audio/wav' }));
}
function soundMode(mic) {                            // mic: true — разговор, false — только слушаем, null — вышли
  try { if (navigator.audioSession) navigator.audioSession.type = mic === null ? 'auto' : mic ? 'play-and-record' : 'playback'; } catch (e) { }
  if (quietEl && mic !== false) quietEl.pause();
  if (quietEl && mic === false) { const p = quietEl.play(); if (p && p.catch) p.catch(() => { }); }
}
function blessQuiet() {                              // в самом касании: потом айфон уже не разрешит
  if (!applePhone) return;
  if (!quietEl) { quietEl = new Audio(quietWav()); quietEl.loop = true; quietEl.setAttribute('playsinline', ''); }
  const p = quietEl.play(); if (p && p.catch) p.catch(() => { });
}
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
  fadeGain = actx.createGain();                      // угасание по таймеру встречи
  musicGain.connect(fadeGain).connect(duckGain).connect(actx.destination);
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

/* ---------- бесконечные звучания (ambient.js) ----------
   Файла нет: куски по 20 секунд считает сам телефон в фоновом потоке. Дальше они
   идут той же дорогой, что и куски mp3, поэтому общие часы, таймер, громкость,
   передача роли и возврат после звонка работают одинаково. */
const GEN_SEC = 0.02, GEN_CHUNK = 1000, GEN_HOURS = 24;       // «кадр» 20 мс, кусок 20 с
let genWorker = null, genKey = 0, genWait = new Map();
/* gen:bowls:123456 → звучание bowls, зерно 123456 (его выбирает сервер, одно на всю комнату) */
function genOf(id) { const m = /^gen:([a-z]+):(\d{1,10})$/.exec(id || ''); return m ? { kind: m[1], seed: +m[2] } : null; }
function trackOf(id) {
  const g = genOf(id), tr = tracks.find(x => x.id === (g ? 'gen:' + g.kind : id));
  return tr && g ? Object.assign({}, tr, { id, base: tr.id, gen: g }) : tr;
}
function titleOf(tr) { return tr ? tr.title : ''; }           // у звучаний названия даёт сервер, английские на всех языках
/* Поток не поднялся дважды или замолчал: считаем на самой странице, маленькими частями,
   с передышками. Комната остаётся живой, а музыка не пропадает. */
let genLocal = null, genFails = 0;
function genHere() {
  return genLocal = genLocal || new Promise((res, rej) => {
    const s = document.createElement('script');
    s.src = 'ambient.js'; s.onload = () => res(window.Ambient); s.onerror = () => { genLocal = null; s.remove(); rej(new Error('network')); };
    document.head.appendChild(s);
  });
}
function genDrop(gone) {
  const all = [...genWait.values()]; genWait.clear();
  try { genWorker && genWorker.terminate(); } catch (e) { }
  genWorker = null; genFails += gone ? 2 : 1;
  all.forEach(w => w.rej(new Error('network')));
}
async function genRender(T, from, n) {
  if (genFails >= 2) { const [l, r] = await (await genHere()).renderSliced(T.gen.kind, T.gen.seed, actx.sampleRate, from, n); return { l, r }; }
  return new Promise((res, rej) => {
    if (!genWorker) {
      try { genWorker = new Worker('ambient-worker.js'); } catch (e) { genFails = 2; rej(e); return; }
      genWorker.onmessage = e => {
        const w = genWait.get(e.data.n); if (!w) return;
        genWait.delete(e.data.n); genFails = 0; e.data.error ? w.rej(new Error(e.data.error)) : w.res(e.data);
      };
      // поток не поднялся (сеть моргнула в момент загрузки) — следующая просьба начнёт новый
      genWorker.onerror = () => genDrop(false);
    }
    const key = ++genKey;
    const late = setTimeout(() => { if (genWait.has(key)) genDrop(true); }, 15000);      // обычно кусок готов за секунду
    genWait.set(key, { res: x => { clearTimeout(late); res(x); }, rej: e => { clearTimeout(late); rej(e); } });
    genWorker.postMessage({ key, id: T.gen.kind, seed: T.gen.seed, sr: actx.sampleRate, from, n });
  });
}
async function genChunk(T, k) {
  const c = T.plan[k], start = Math.round(c.from * T.spfCtx), n = Math.round(c.to * T.spfCtx) - start;
  let x;
  for (let i = 0; ; i++) {
    try { x = await genRender(T, start, n); break; }
    catch (e) { if (i >= 3 || (T !== track && T !== loadingTrack)) throw e; await sleep(700 * (i + 1)); }
  }
  const ab = actx.createBuffer(2, n, actx.sampleRate);
  ab.copyToChannel(x.l, 0); ab.copyToChannel(x.r, 1);
  T.gotChunks++;
  return { ab, start };
}
/* Кусок ставится ровно в конец прежнего по часам движка: у долгих чистых тонов
   слышен даже сдвиг в миллисекунду. А с общими часами комнаты сходимся скоростью,
   не больше 0,2 % — это в разы меньше того, что различает слух. */
function launchGen(e, fromSample) {
  const sr = actx.sampleRate, prev = sched[sched.length - 1];
  let when = prev ? prev.startCtx + (fromSample - prev.from) / sr / prev.rate : 0;
  const joined = prev && when > actx.currentTime + 0.03;
  if (!joined) {
    when = ctxForServer(serverStartAt) + fromSample / sr - serverOffset;
    const late = actx.currentTime + 0.05 - when;
    if (late > 0) { when += late; fromSample += Math.round(late * sr); }
  }
  const offset = (fromSample - e.start) / sr;
  if (offset >= e.ab.duration) return null;
  const behind = serverOffset + when - ctxForServer(serverStartAt) - fromSample / sr;     // насколько комната впереди
  const rate = joined && Math.abs(behind) > 0.002 ? 1 + Math.max(-0.002, Math.min(0.002, behind / 15)) : 1;
  const src = actx.createBufferSource(), g = actx.createGain();
  src.buffer = e.ab; src.playbackRate.value = rate;
  src.connect(g).connect(musicGain);
  /* Ноль заранее: из-за округления источник порой вступает на отсчёт раньше, чем
     громкость, и этот единственный отсчёт слышен как щелчок. */
  g.gain.value = 0;
  g.gain.setValueAtTime(0, when); g.gain.linearRampToValueAtTime(1, when + (joined ? FADE : 1.2));
  src.start(when, Math.max(0, offset));
  if (rate !== 1) corrections++;
  const item = { k: e.k, src, gain: g, from: fromSample, startCtx: when, rate };
  src.onended = () => { sched = sched.filter(x => x !== item); };
  sched.push(item);
  return item;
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
    if (T.gen) {
      const x = await genChunk(T, k);
      if (track !== T) throw new Error('cancelled');
      const e = { k, ab: x.ab, start: x.start, p: null };
      T.chunks.set(k, e);
      return e;
    }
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
  if (track && track.gen && sched.length) {
    let a = sched[0];
    for (const x of sched) if (x.startCtx <= actx.currentTime) a = x;
    return a.from / actx.sampleRate + (actx.currentTime - a.startCtx) * a.rate;
  }
  return anchorTrack + (actx.currentTime - anchorCtx);
}

/* Запустить кусок e так, чтобы он вступил ровно с отсчёта трека fromSample */
function launch(e, fromSample, fadeIn) {
  if (track.gen) return launchGen(e, fromSample);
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
  if (fadeIn) { g.gain.value = 0; g.gain.setValueAtTime(0, when); g.gain.linearRampToValueAtTime(1, when + FADE); }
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
  if (secLeft > (track.gen ? 14 : 8)) return;    // рано — память бережём
  scheduling = true;
  try {
    const tok = loadToken;
    const e = await getChunk(k);
    if (!e || tok !== loadToken || !playing) return;
    if (!track.gen) fillAhead(track, k + 1);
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
  /* Не обрываем, а быстро гасим: обрыв на полуволне слышен как щелчок. */
  const soft = track && track.gen ? 0.12 : 0.008, at = actx ? actx.currentTime : 0;
  sched.forEach(x => {
    try {
      x.src.onended = null;
      if (x.startCtx > at) { x.src.stop(); return; }              // ещё не вступил
      const v = x.gain.gain.value;
      x.gain.gain.cancelScheduledValues(at); x.gain.gain.setValueAtTime(v, at); x.gain.gain.setTargetAtTime(0, at, soft);
      x.src.stop(at + soft * 7);
    } catch (e) { }
  });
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
    if (expectedPos() >= buffer.duration) { finished(); return; }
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
      if (!T.gen) fillAhead(T, k + 1);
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
  const text = t('bad.' + reason, { title: titleOf(tr) });
  toast(text);
  if (ws && ws.readyState === 1) wsSend({ type: 'note', text });
}

/* Что сейчас происходит в комнате — по последнему слову сервера. Пока трек
   грузится, комната может встать на паузу или уйти вперёд; раньше загрузка
   доигрывала старую команду, и у гостя звучало то, что у Мастера уже стоит. */
let roomPlay = { trackId: null, playing: false, startAt: 0, offset: 0 };
/* трек дослушан */
function finished() {
  serverOffset = 0; roomPlay.playing = false; roomPlay.offset = 0;
  setState('state.ended');
  if (isMaster) wsSend({ type: 'ended' });
}
/* Где сейчас комната — по её часам, а не по своему звуку: пока после перемотки
   подгружается кусок, своего звука ещё нет, а комната уже играет. */
function roomPos() { return roomPlay.playing ? Math.max(roomPlay.offset, roomPlay.offset + (now() - roomPlay.startAt) / 1000) : playing ? musicPos() : roomPlay.offset; }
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
  const tr = trackOf(trackId);
  if (!tr) return;
  ++loadToken;
  currentTrack = tr;
  ui.title.textContent = titleOf(tr);
  document.body.classList.toggle('endless', !!tr.gen);
  setState('state.loading');
  stopSource();
  buffer = null; track = null;
  if (tr.bad) { reportTrack(tr, tr.bad); return; }
  initAudio();
  if (!actx) return;
  const T = loadingTrack = { src: api(tr.url), ver: '', chunks: new Map(), bytes: new Map(), plan: [], gotChunks: 0, delta: 0, whole: false, spfCtx: 1, fill: null };
  const stale = () => loadingTrack !== T;
  if (tr.gen) {
    try {
      T.gen = tr.gen; T.spfCtx = Math.round(actx.sampleRate * GEN_SEC);
      const total = GEN_HOURS * 3600 / GEN_SEC;
      for (let k = 0; k * GEN_CHUNK < total; k++) T.plan.push({ k, from: Math.max(0, k * GEN_CHUNK - PRE), to: (k + 1) * GEN_CHUNK });
      T.duration = GEN_HOURS * 3600;
      track = T;
      await getChunk(chunkOfSample(Math.max(0, roomPlay.trackId === trackId ? roomPos() : 0) * actx.sampleRate));
    } catch (e) { if (!stale()) reportTrack(tr, 'network'); return; }
    if (stale()) return;
    buffer = { duration: T.duration };
    setState('state.ready');
    wsSend({ type: 'ready', trackId });
    return;
  }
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
  if (pos >= buffer.duration - 0.05) { playing = false; finished(); }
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
  ui.rem.textContent = track && track.gen ? '∞' : '−' + fmt(Math.max(0, buffer.duration - p));
}, 200);
