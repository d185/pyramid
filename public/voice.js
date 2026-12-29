'use strict';
/*
 * Голос Pyramid.
 * Каждый связан с каждым напрямую: у комнаты на четверых — по три звонка у каждого.
 * Один звонок — один объект Call; он сам следит за своей связью, сам себя чинит
 * и ничего не знает о соседних звонках. Поэтому обрыв у одного собеседника
 * не трогает остальных.
 *
 * Файл загружается раньше app.js и берёт оттуда: cfg, wsSend, selfId, ui, t, toast.
 */

/* На айфоне громкость звукового элемента заблокирована Apple: ставишь 0,5,
   читаешь — там снова 1. Поэтому голос идёт через собственный регулятор в
   Web Audio, а элемент — запасной путь. */
const calls = new Map();                 // номер участника → Call
let micOn = true, headphones = false, micError = null, selfLevel = 0, statsSelf = 0;
let localStream = null, selfSpeaking = false;
let vctx = null, vctxAfterMic = false, voiceGain = null, outAn = null, outLevel = 0;
const voiceVolume = () => Math.pow(+ui.voice.value / 100, 1.5);

/* Голосу нужен звуковой движок, созданный ПОСЛЕ включения микрофона: на айфоне
   движок, созданный раньше, получает голоса пустыми. Обычно это тот же движок,
   что у музыки. Но если микрофон дали позже — например, гость сначала отказал, —
   для голоса заводится отдельный, свежий движок. */
function ensureVoiceCtx(force) {
  if (vctx && !force) return;
  if (vctx && vctx !== actx) { try { vctx.close(); } catch (e) { } }   // лишние движки закрываем: айфон даёт их мало
  if (actx && actxAfterMic) vctx = actx;
  else { try { vctx = new (window.AudioContext || window.webkitAudioContext)(); } catch (e) { vctx = actx; } }
  if (!vctx) return;
  vctxAfterMic = !!localStream;
  voiceGain = vctx.createGain();
  voiceGain.gain.value = voiceVolume();
  voiceGain.connect(vctx.destination);
  outAn = vctx.createAnalyser(); outAn.fftSize = 512;
  voiceGain.connect(outAn);
  if (vctx !== actx) vctx.onstatechange = () => { if (vctx.state !== 'running') wakeAudio(); };
  if (vctx.state !== 'running') { try { vctx.resume().catch(() => { }); } catch (e) { } }
  for (const c of calls.values()) { c.unplug(); if (c.stream && c.up()) c.listen(); }
}

function lvl(an) {
  const a = new Uint8Array(an.fftSize); an.getByteTimeDomainData(a);
  let s = 0; for (let i = 0; i < a.length; i++) { const v = (a[i] - 128) / 128; s += v * v; }
  return Math.sqrt(s / a.length);
}

/* Звуковые элементы для голосов стоят в разметке: айфон разрешает звучать тем,
   кого «благословили» касанием при входе, а созданным позже — не всегда. */
const voiceEls = () => [...document.querySelectorAll('audio.voice')];
function freeEl() {
  const busy = new Set([...calls.values()].map(c => c.el));
  return voiceEls().find(e => !busy.has(e)) || (() => {
    const a = document.createElement('audio'); a.className = 'voice'; a.autoplay = true; a.setAttribute('playsinline', 'true');
    document.body.appendChild(a); return a;
  })();
}

/* Беззвучная дорожка-заглушка. Если микрофон не дали, соединение всё равно
   строится с ней, а когда доступ появится — она просто заменяется настоящей,
   без перезвона. */
function silentTrack() {
  try {
    if (!actx) initAudio();
    const dst = actx.createMediaStreamDestination();
    const osc = actx.createOscillator(), g = actx.createGain();
    g.gain.value = 0; osc.connect(g).connect(dst); osc.start();
    return dst.stream.getAudioTracks()[0];
  } catch (e) { return null; }
}
/* Живая ли дорожка микрофона. После телефонного звонка, смены наушников или
   захвата микрофона другим приложением дорожка «кончается» и дальше молчит. */
function micTrack() {
  const tr = localStream && localStream.getAudioTracks()[0];
  return tr && tr.readyState !== 'ended' ? tr : null;
}

const newCallId = () => randId(8);
let rebuildsTotal = 0;

class Call {
  constructor(peer) {
    this.id = peer.id;
    this.name = peer.name; this.away = !!peer.away; this.muted = peer.mic === false; this.speaking = !!peer.speaking;
    this.volume = 1;                     // своя громкость этого собеседника, поверх общей
    this.el = freeEl();
    this.initiator = selfId < this.id;   // первое предложение делает ровно один — у кого меньше номер
    this.pc = null; this.callId = null;
    this.queue = [];                     // сигналы, пришедшие раньше соединения
    this.chain = Promise.resolve();
    this.rebuilds = 0; this.lastRebuild = 0; this.lastKick = 0; this.kicks = 0; this.badSince = 0;
    this.fallback = false; this.blocked = false;
    this.reset();
    this.make();
  }
  reset() {
    this.stream = null; this.gotRemote = false; this.pending = []; this.iceSent = this.iceGot = this.iceDropped = 0;
    this.node = null; this.an = null; this.out = null; this.route = 'element'; this.liveHits = 0; this.deafSince = 0; this.noRxSince = 0;
    this.level = 0; this.netLevel = 0; this.rxRate = 0; this.rxPrev = 0; this.rxAt = 0;
    this.lost = 0; this.sent = 0; this.low = false; this.offering = false; this.offerNo = 0; this.offeredAt = 0;
    this.rtt = 0; this.jitter = 0; this.loss = 0; this.concealed = 0; this.codec = '';
  }
  up() { return !!this.pc && (this.pc.iceConnectionState === 'connected' || this.pc.iceConnectionState === 'completed'); }

  /* ---------- соединение ---------- */
  make() {
    const pc = this.pc = new RTCPeerConnection({ iceServers: cfg.iceServers, bundlePolicy: 'max-bundle' });
    this.callId = this.initiator ? newCallId() : null;       // отвечающая сторона узнаёт номер из предложения
    /* Своя дорожка есть всегда: живой микрофон, а без него — беззвучная заглушка.
       Нет и её — вызывающая сторона всё равно открывает канал в обе стороны,
       чтобы микрофон можно было подставить позже. */
    const live = micTrack(), mine = live || silentTrack();
    if (mine) pc.addTrack(mine, live ? localStream : new MediaStream([mine]));
    else if (this.initiator && pc.addTransceiver) { try { pc.addTransceiver('audio', { direction: 'sendrecv' }); } catch (e) { } }
    if (localStream && !live) checkMic(true);
    this.preferRed();

    /* Приём голоса — так, как в веб-версии Телеграма: поток в элемент, playsinline,
       сразу play(). Когда дорожка «оживает», поток подключается заново: это обход
       ошибки Safari, когда собеседника не слышно, хотя дорожка живая (WebKit 198545).
       К звуковому движку подключаем только после установки соединения: если
       раньше, узел навсегда выдаёт тишину. */
    pc.ontrack = e => {
      if (this.pc !== pc) return;
      this.gotRemote = true;
      const stream = this.stream = e.streams[0] || new MediaStream([e.track]);
      this.unplug();
      this.el.srcObject = stream; this.el.volume = voiceVolume() * this.volume; this.play();
      e.track.onunmute = () => {
        if (this.pc !== pc) return;
        if (this.route !== 'gain') this.el.srcObject = stream;
        this.play();
        if (this.up()) this.listen();
      };
      if (this.up()) this.listen();
    };
    pc.onicecandidate = e => { if (this.pc === pc && e.candidate) { this.iceSent++; this.signal({ candidate: e.candidate }); } };
    pc.onnegotiationneeded = () => { if (this.pc === pc && this.initiator) this.offer(false); };
    pc.oniceconnectionstatechange = () => {
      if (this.pc !== pc) return;
      if (this.up()) { this.badSince = 0; this.kicks = 0; if (this.stream && !this.node) this.listen(); renderPeople(); return; }
      const s = pc.iceConnectionState;
      if ((s === 'failed' || s === 'disconnected') && !this.badSince) this.badSince = Date.now();
      if (s === 'failed') this.kick();
      renderPeople();
    };
    // голос важнее всего остального, что уходит с телефона
    setTimeout(() => { if (this.pc === pc) this.bitrate(40000); }, 500);
    const q = this.queue; this.queue = [];
    for (const d of q) this.onSignal(d);
  }
  /* Каждый пакет несёт и копию предыдущего (RED). Потерялся один — звук берётся из
     следующего. Вместе со встроенным FEC это держит речь при потерях, на которых
     раньше она рассыпалась. Кто не умеет (часть Safari) — работает как прежде. */
  preferRed() {
    try {
      const list = RTCRtpReceiver.getCapabilities('audio').codecs, red = list.filter(c => /\/red$/i.test(c.mimeType));
      if (!red.length || !this.pc.getTransceivers) return;
      const opus = list.filter(c => /\/opus$/i.test(c.mimeType)), rest = list.filter(c => !red.includes(c) && !opus.includes(c));
      this.pc.getTransceivers().forEach(tr => { if (tr.setCodecPreferences) tr.setCodecPreferences([...red, ...opus, ...rest]); });
    } catch (e) { }
  }
  shut() {
    this.unplug();
    if (this.pc) { try { this.pc.close(); } catch (e) { } }
    this.pc = null; this.callId = null; this.queue = []; this.badSince = 0;
    this.reset(); musicRate();
  }
  /* собеседника больше нет */
  drop() { this.shut(); try { this.el.pause(); } catch (e) { } this.el.srcObject = null; calls.delete(this.id); applyDuck(); }

  async bitrate(max) {
    const s = this.pc && this.pc.getSenders().find(x => x.track && x.track.kind === 'audio');
    if (!s) return;
    const p = s.getParameters(); if (!p.encodings || !p.encodings.length) p.encodings = [{}];
    Object.assign(p.encodings[0], { maxBitrate: max, networkPriority: 'high', priority: 'high' });
    try { await s.setParameters(p); } catch (e) { }
  }

  /* ---------- своя дорожка ---------- */
  /* Обычно это отправитель с дорожкой (настоящей или заглушкой). Но если соединение
     собралось вовсе без неё, берём сам аудиоканал и открываем его в обе стороны. */
  sender() {
    if (!this.pc) return null;
    const s = this.pc.getSenders().find(x => x.track && x.track.kind === 'audio');
    if (s) return { sender: s, tr: null };
    const tr = this.pc.getTransceivers
      ? this.pc.getTransceivers().find(x => !x.stopped && x.receiver && x.receiver.track && x.receiver.track.kind === 'audio') : null;
    return tr ? { sender: tr.sender, tr } : null;
  }
  async put(track) {
    const a = this.sender(); if (!a) return;
    await a.sender.replaceTrack(track);
    if (a.tr && a.tr.direction !== 'sendrecv') {
      try { a.tr.direction = 'sendrecv'; } catch (e) { }
      if (!this.initiator) this.signal({ needOffer: true });
    }
  }

  /* ---------- сигналы ---------- */
  signal(data) {
    if (this.callId) data.call = this.callId;                 // по номеру звонка отсекаются сигналы прошлой сборки
    wsSend({ type: 'signal', to: this.id, data }, true);
  }
  /* Сообщения приходят пачкой; кандидат мог обогнать предложение, и браузер его
     отвергал. Поэтому обрабатываем строго по очереди. */
  onSignal(d) { return this.chain = this.chain.then(() => this.take(d || {})).catch(e => console.warn('сигнал', e)); }

  async local(init) {
    const pc = this.pc, d = init || await (pc.remoteDescription && pc.remoteDescription.type === 'offer' ? pc.createAnswer() : pc.createOffer());
    await pc.setLocalDescription({ type: d.type, sdp: tuneSdp(d.sdp) });
  }
  async offer(restart) {
    const pc = this.pc;
    if (!pc || !this.initiator || this.offering) return;
    this.offering = true;
    try {
      const o = await pc.createOffer(restart ? { iceRestart: true } : undefined);
      if (this.pc !== pc) return;
      await this.local(o);
      if (this.pc === pc) { this.offeredAt = Date.now(); this.signal({ description: pc.localDescription, no: ++this.offerNo }); }
    } catch (e) { console.warn('предложение', e); } finally { if (this.pc === pc) this.offering = false; }
  }
  async take(d) {
    if (!this.pc) { this.queue.push(d); if (this.queue.length > 40) this.queue.shift(); return; }
    if (d.rebuild) { if (this.initiator && Date.now() - this.lastRebuild > 3000) this.rebuild(); return; }
    // своё предложение уже в пути — второе поверх него только сбило бы обоих
    if (d.needOffer) { if (this.initiator && !(this.pc.signalingState !== 'stable' && Date.now() - this.offeredAt < 3000)) this.offer(true); return; }
    if (d.call !== undefined && d.call !== this.callId) {
      if (this.initiator || !(d.description && d.description.type === 'offer')) return;
      // собеседник собрал звонок заново — собираем и мы
      if (this.callId !== null || (this.pc.remoteDescription && this.pc.remoteDescription.type)) { this.count(); this.shut(); this.make(); }
      this.callId = d.call;
    }
    const pc = this.pc;
    if (d.description) {
      const type = d.description.type;
      if (type === 'offer' && (this.offering || pc.signalingState !== 'stable')) {
        if (this.initiator) return;                           // своё предложение вызывающая сторона не бросает
        try { await pc.setLocalDescription({ type: 'rollback' }); } catch (e) { }
      }
      if (type === 'answer' && (pc.signalingState !== 'have-local-offer' || (d.no && d.no !== this.offerNo))) return;   // ответ на прошлое предложение
      await pc.setRemoteDescription(d.description);
      if (this.pc !== pc) return;
      const held = this.pending; this.pending = [];
      for (const c of held) { try { await pc.addIceCandidate(c); this.iceGot++; } catch (e) { this.iceDropped++; } }
      if (type === 'offer') {
        const a = this.sender();
        if (a && a.tr && a.tr.direction !== 'sendrecv') { try { a.tr.direction = 'sendrecv'; } catch (e) { } }
        this.preferRed();
        await this.local();
        if (this.pc === pc) this.signal({ description: pc.localDescription, no: d.no });
      }
    } else if (d.candidate) {
      if (!pc.remoteDescription || !pc.remoteDescription.type) { this.pending.push(d.candidate); return; }
      try { await pc.addIceCandidate(d.candidate); this.iceGot++; } catch (e) { this.iceDropped++; }
    }
  }

  /* ---------- самопочинка ---------- */
  count() { this.rebuilds++; rebuildsTotal++; }
  /* Собирает заново всегда вызывающая сторона: номер звонка назначает она, а
     отвечающая, увидев новый номер, пересобирает своё соединение сама. */
  rebuild() { this.lastRebuild = Date.now(); this.count(); this.shut(); this.fallback = false; this.make(); }
  askRebuild() {
    if (Date.now() - cfgAt > 30 * 60000) wsSend({ type: 'ice' });     // в долгой встрече пароли ретранслятора могли состариться
    if (this.initiator) this.rebuild(); else { this.lastRebuild = Date.now(); this.signal({ rebuild: true }); }
  }
  /* первые два раза — перезапуск путей, дальше — сборка заново */
  kick() {
    if (!this.pc || this.up() || !ws || ws.readyState !== 1) return;
    this.lastKick = Date.now(); this.kicks++;
    if (this.kicks > 2 && Date.now() - this.lastRebuild > 12000) { this.kicks = 0; this.askRebuild(); return; }
    if (this.initiator) this.offer(true); else this.signal({ needOffer: true });
  }
  /* Раз в секунду. Связи нет дольше шести секунд — подтолкнуть, с любой стороны.
     Связь есть, собеседник говорит (об этом его приложение сообщает по сокету), а
     пакетов нет четыре секунды — собрать заново. */
  guard() {
    const now = Date.now();
    if (!this.pc) { this.make(); return; }
    if (this.up()) {
      this.badSince = 0; this.kicks = 0;
      if (this.el.srcObject && this.el.paused && !this.blocked) this.play();   // после телефонного звонка элемент встаёт на паузу
      if (!this.speaking || this.rxRate >= 5) { this.noRxSince = 0; return; }
      if (!this.noRxSince) this.noRxSince = now;
      else if (now - this.noRxSince > 4000 && now - this.lastRebuild > 20000) { this.noRxSince = 0; this.askRebuild(); }
      return;
    }
    this.noRxSince = 0;
    if (this.away) { this.badSince = 0; return; }             // у собеседника нет связи с сервером: сигналы не дойдут
    if (this.pc.signalingState === 'closed' || this.pc.iceConnectionState === 'closed') {
      if (now - this.lastRebuild < 3000) return;
      if (this.initiator) this.rebuild();
      else { this.lastRebuild = now; this.shut(); this.make(); this.signal({ rebuild: true }); }
      return;
    }
    if (!this.badSince) this.badSince = now;
    if (now - this.badSince > 6000 && now - this.lastKick > 5000) this.kick();
  }

  /* ---------- звук ---------- */
  /* Голос ВСЕГДА начинает звучать обычным элементом — так он слышен на любом
     устройстве. Рядом поток слушает звуковой движок. Как только движок услышал
     живой звук, голос переводится на его регулятор: ползунок работает ровно, а на
     айфоне — вообще только так. Оглох регулятор — возвращаемся на элемент. */
  play() {
    const a = this.el; if (!a.srcObject) return;
    a.muted = this.route === 'gain';                          // на регуляторе элемент молчит, но играет: иначе Chrome не отдаёт звук
    const p = a.play();
    if (p && p.catch) p.then(() => { this.blocked = false; }).catch(e => { if (!e || e.name !== 'AbortError') this.blocked = true; });
  }
  unplug() {
    if (this.node) { try { this.node.disconnect(); } catch (e) { } }
    if (this.out) { try { this.out.disconnect(); } catch (e) { } }
    this.node = this.an = this.out = null; this.route = 'element'; this.liveHits = 0; this.deafSince = 0;
  }
  listen() {
    if (!vctx) ensureVoiceCtx();
    if (!vctx || !voiceGain || !this.stream || (this.node && this.node.mediaStream === this.stream)) return;
    this.unplug();
    try {
      this.node = vctx.createMediaStreamSource(this.stream);
      this.an = vctx.createAnalyser(); this.an.fftSize = 512;
      this.node.connect(this.an);                             // только слушает: звук пока идёт элементом
      if (vctx.state !== 'running') vctx.resume().catch(() => { });
    } catch (e) { this.node = null; this.an = null; }
    this.play();
  }
  toGain() {
    if (!this.node || this.route !== 'element' || this.fallback) return;
    try { this.out = vctx.createGain(); this.out.gain.value = this.volume; this.node.connect(this.out); this.out.connect(voiceGain); } catch (e) { return; }
    this.route = 'gain'; this.deafSince = 0; this.el.muted = true;
  }
  toElement() {
    if (this.out) { try { this.out.disconnect(); this.node && this.node.disconnect(this.out); } catch (e) { } this.out = null; }
    this.route = 'element'; this.fallback = true; this.play();
  }
  setVolume(v) { this.volume = v; if (this.out) this.out.gain.value = v; this.applyVolume(); }
  applyVolume() { this.el.volume = Math.min(1, voiceVolume() * this.volume); }
  hear() {
    if (!this.an) return;
    this.level = lvl(this.an);
    if (this.route === 'element') {
      if (this.fallback) return;
      if (this.level > 0.008) { if (++this.liveHits >= 4) this.toGain(); return; }
      /* Элемент звучит, а движок не слышит: узел иногда рождается глухим. Сам он не
         оживёт — ставим новый, не чаще раза в три секунды. Голос всё это время слышен. */
      if (this.up() && this.netLevel > 0.03 && this.level < 0.002) {
        if (!this.deafSince) this.deafSince = performance.now();
        else if (performance.now() - this.deafSince > 3000) { this.unplug(); this.listen(); }
      } else if (this.netLevel < 0.01) this.deafSince = 0;
      return;
    }
    // пакеты идут, собеседник говорит, а на входе движка тишина — регулятор оглох
    if (this.up() && this.rxRate >= 20 && (this.speaking || this.netLevel > 0.02) && this.level < 0.002) {
      if (!this.deafSince) this.deafSince = performance.now();
      else if (performance.now() - this.deafSince > 3000) this.toElement();
    } else this.deafSince = 0;
  }

  /* ---------- замеры: один опрос на всё ---------- */
  async sample(full) {
    const pc = this.pc; if (!pc || pc.iceConnectionState === 'closed') return;
    let st; try { st = await pc.getStats(); } catch (e) { return; }
    if (this.pc !== pc) return;
    let lost = 0, sent = 0, rtt = 0, codecId = null; const codecs = {};
    st.forEach(r => {
      if (r.type === 'candidate-pair' && r.state === 'succeeded' && r.nominated && r.currentRoundTripTime != null) this.rtt = Math.round(r.currentRoundTripTime * 1000);
      if (r.type === 'codec') codecs[r.id] = r.mimeType;
      if (r.type === 'media-source' && typeof r.audioLevel === 'number') statsSelf = r.audioLevel;
      if (r.kind !== 'audio') return;
      if (r.type === 'inbound-rtp') {
        if (typeof r.audioLevel === 'number') this.netLevel = r.audioLevel;
        const at = performance.now();
        if (typeof r.packetsReceived === 'number') {
          if (this.rxAt && at > this.rxAt) this.rxRate = Math.max(0, (r.packetsReceived - this.rxPrev) / ((at - this.rxAt) / 1000));
          this.rxPrev = r.packetsReceived; this.rxAt = at;
        }
        this.jitter = Math.round((r.jitter || 0) * 1000); this.loss = r.packetsLost || 0;
        if (r.totalSamplesReceived) this.concealed = (r.concealedSamples - (r.silentConcealedSamples || 0)) / r.totalSamplesReceived;
        codecId = r.codecId;
      }
      if (r.type === 'remote-inbound-rtp') { lost = r.packetsLost || 0; rtt = r.roundTripTime || 0; }
      if (r.type === 'outbound-rtp') sent = r.packetsSent || 0;
    });
    if (codecId && codecs[codecId]) this.codec = codecs[codecId].replace('audio/', '');
    if (full) this.adapt(lost, sent, rtt);
  }
  /* Голос важнее всего: при потерях и большой задержке снижаем свой битрейт, при
     хорошей сети возвращаем. Музыка уже на устройстве, её докачка отходит в тень. */
  adapt(lost, sent, rtt) {
    const dl = lost - this.lost, ds = sent - this.sent;
    this.lost = lost; this.sent = sent;
    if (ds < 20) return;
    const pct = dl / ds * 100, bad = pct > 5 || rtt > 0.35, good = pct < 1 && rtt < 0.2;
    if (bad === this.low || (!bad && !good)) return;
    this.low = bad; this.bitrate(bad ? 16000 : 40000);
    musicRate();
  }
  /* что с этим голосом сейчас, одним словом */
  state() { return this.up() ? 'on' : this.away ? 'away' : 'wait'; }
}

/* плохо хоть одному голосу — фоновая докачка музыки уступает ему канал */
function musicRate() { rateScale = [...calls.values()].some(c => c.low) ? 0.4 : 1; }

/* Настройка кодека: встроенное восстановление потерянных пакетов (FEC), моно,
   умеренный битрейт. */
function tuneSdp(sdp) {
  const m = sdp && sdp.match(/a=rtpmap:(\d+) opus\/48000/i);
  if (!m) return sdp;
  const extra = { minptime: 10, useinbandfec: 1, stereo: 0, 'sprop-stereo': 0, maxaveragebitrate: 32000, cbr: 0, usedtx: 0 };
  const line = new RegExp('a=fmtp:' + m[1] + ' ([^\\r\\n]*)');
  const old = line.test(sdp) ? sdp.match(line)[1].split(';').map(x => x.trim()).filter(x => x && !(x.split('=')[0] in extra)) : [];
  const text = 'a=fmtp:' + m[1] + ' ' + old.concat(Object.entries(extra).map(([k, v]) => k + '=' + v)).join(';');
  return line.test(sdp) ? sdp.replace(line, text) : sdp.replace(new RegExp('(a=rtpmap:' + m[1] + ' opus\\/48000[^\\r\\n]*\\r?\\n)'), '$1' + text + '\r\n');
}

/* ---------- кто в комнате ---------- */
/* Список участников — единственный источник правды о том, с кем нужен звонок.
   Собеседник тот же — звонок не трогаем, что бы ни происходило с сокетами. */
function syncPeers(peers) {
  const others = new Map(peers.filter(p => p.id !== selfId).map(p => [p.id, p]));
  for (const c of [...calls.values()]) {
    if (others.has(c.id)) continue;
    /* Сервер только что перезапустился, и собеседник ещё не успел к нему вернуться.
       Голос идёт напрямую и жив — не рвём, даём двадцать секунд. */
    if (restartAt && Date.now() - restartAt < 20000 && c.up()) { c.away = true; continue; }
    c.drop();
  }
  for (const p of others.values()) {
    const c = calls.get(p.id);
    if (!c) {
      const fresh = new Call(p); calls.set(p.id, fresh);
      const q = early.get(p.id) || []; early.delete(p.id); q.forEach(d => fresh.onSignal(d));
      continue;
    }
    c.name = p.name; c.away = !!p.away; c.muted = p.mic === false;
    if (p.away) c.speaking = false;
  }
  if (restartAt && [...calls.keys()].every(id => others.has(id))) restartAt = 0;
}
/* сигнал от того, о ком сервер ещё не успел рассказать: подождёт в очереди */
const early = new Map();
function callSignal(from, data) {
  const c = calls.get(from);
  if (c) c.onSignal(data);
  else { if (!early.has(from)) early.set(from, []); const q = early.get(from); q.push(data); if (q.length > 40) q.shift(); }
}
/* подтолкнуть всех, с кем связи сейчас нет */
function kickAll() { for (const c of calls.values()) if (!c.up() && !c.away) c.kick(); }
function dropCalls() { early.clear(); for (const c of [...calls.values()]) c.drop(); }
const primary = () => calls.values().next().value || null;

setInterval(() => {
  if (!wantRoom) return;
  if (restartAt && Date.now() - restartAt >= 20000) { restartAt = 0; for (const c of [...calls.values()]) if (c.away) c.drop(); renderPeople(); }
  for (const c of calls.values()) c.guard();
}, 1000);
setInterval(() => { if (outAn) outLevel = lvl(outAn); for (const c of calls.values()) c.hear(); }, 200);
let sampleTurn = 0;
setInterval(() => { sampleTurn++; for (const c of calls.values()) c.sample(sampleTurn % 4 === 0); }, 500);
['touchend', 'click', 'keydown'].forEach(ev =>
  document.addEventListener(ev, () => { for (const c of calls.values()) if (c.blocked) c.play(); }, { passive: true }));
const voiceBlocked = () => [...calls.values()].some(c => c.blocked);

/* ---------- свой микрофон ---------- */
let micMutedAt = 0, micBusy = false, micRetryAt = 0, micWait = 2000, micRestarts = 0;
/* Пока телефон отдаёт микрофон, человек мог выйти из комнаты. Тогда пришедшую
   дорожку сразу гасим: микрофон не должен остаться включённым на главной. */
let micTurn = 0;
const micFail = e => { if (!e || !e.gone) micError = (e && e.name) || 'error'; if ((!e || !e.gone) && !micTrack()) soundMode(false); tellMic(); };
/* сказать остальным, слышно ли нас; повторно одно и то же не шлём */
let micSaid = null;
function tellMic() { const on = micOn && !micError; if (joined && on !== micSaid && wsSend({ type: 'mic', on })) micSaid = on; }
async function getMic() {
  const turn = micTurn;
  soundMode(true);                                   // иначе айфон в режиме проигрывателя микрофон не отдаст
  const s = await navigator.mediaDevices.getUserMedia({
    // в наушниках эхоподавление только портит голос; подавление шума полезно всегда
    audio: { echoCancellation: !headphones, noiseSuppression: true, autoGainControl: !headphones, channelCount: 1 }, video: false
  });
  if (turn !== micTurn) { s.getTracks().forEach(x => x.stop()); throw Object.assign(new Error('вышли'), { gone: true }); }
  micError = null;
  const track = s.getAudioTracks()[0];
  if (!track) throw Object.assign(new Error('no audio track'), { name: 'NoTrack' });
  try { track.contentHint = 'speech'; } catch (e) { }
  track.enabled = micOn;
  micMutedAt = track.muted ? Date.now() : 0;
  track.onended = () => { if (localStream === s) checkMic(true); };
  track.onmute = () => { if (localStream === s) micMutedAt = Date.now(); };
  track.onunmute = () => { if (localStream === s) { micMutedAt = 0; micWait = 2000; } };
  // дорожка в соединениях уже есть (настоящая или заглушка) — меняем её
  await Promise.all([...calls.values()].map(c => c.put(track).catch(e => console.warn('дорожка', e))));
  if (localStream) localStream.getTracks().forEach(x => { x.onended = null; x.stop(); });
  localStream = s;
  watchLevel(s);
  if (vctx && !vctxAfterMic) ensureVoiceCtx(true);
  tellMic();
  return s;
}

/* Дорожка кончилась или молчит дольше четырёх секунд — берём микрофон заново и
   подставляем в идущие звонки. Попытки редеют (2, 4, 8… до 30 секунд): пока идёт
   телефонный разговор, микрофон всё равно не отдадут. */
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
  catch (e) { if (dead) micFail(e); }
  finally { micBusy = false; micWait = ok ? 2000 : Math.min(30000, micWait * 2); micRetryAt = Date.now() + micWait; }
}
setInterval(() => { if (!document.hidden) checkMic(false); }, 2000);

/* определяем, что человек говорит, — по своему микрофону, а не по чужому потоку */
let levelTimer = null, levelSrc = null;
function watchLevel(stream) {
  initAudio();
  if (!actx) return;
  if (levelTimer) clearInterval(levelTimer);
  if (levelSrc) { try { levelSrc.disconnect(); } catch (e) { } }
  const src = levelSrc = actx.createMediaStreamSource(stream);
  const an = actx.createAnalyser();
  an.fftSize = 512;
  src.connect(an);
  let above = 0, below = 0;
  levelTimer = setInterval(() => {
    const rms = selfLevel = Math.max(lvl(an), calls.size ? statsSelf : 0);
    if (micOn && rms > 0.045) { above++; below = 0; } else { below++; above = 0; }
    if (above === 2 && !selfSpeaking) setSelfSpeaking(true);
    if (below === 12 && selfSpeaking) setSelfSpeaking(false);
  }, 50);
}
function setSelfSpeaking(on) {
  selfSpeaking = on;
  wsSend({ type: 'speaking', on });
  applyDuck(); renderPeople();
}

/* Насколько музыка отходит назад, когда кто-то говорит. 0,72 — это примерно
   четверть громкости долой: слышно, но не провал. */
const DUCK = 0.72;
function applyDuck() {
  if (!duckGain) return;
  const on = selfSpeaking || [...calls.values()].some(c => c.speaking || c.netLevel > 0.04 || c.level > 0.04);
  duckGain.gain.setTargetAtTime(on ? DUCK : 1, actx.currentTime, on ? 0.06 : 0.25);
  ui.duck.classList.toggle('on', on && playing);         // без музыки отходить нечему
}
setInterval(applyDuck, 300);
