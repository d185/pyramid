/* Проверка сервера без браузеров: настоящие сокеты, настоящий server.js.
   Что проверяется: возврат той же страницы под прежним номером, порядок
   «ушёл → список», отказ третьему, выход гостя, пропажа и возврат Мастера
   с автопродолжением музыки, закрытые пароли TURN.

     node test/server-protocol.js            (порт 8091, сервер запускается сам)
*/
const { spawn } = require('child_process');
const path = require('path');
const WS = require('../node_modules/ws');
const PORT = +process.argv[2] || 8091;
const URL_ = 'ws://localhost:' + PORT;
const HOLD = 700, GHOST = 900, GRACE = 1500;

const fs = require('fs'), net = require('net');
const ROOT = path.join(__dirname, '..'), HTTP = 'http://localhost:' + PORT;
const TRK = 'tracks/meditations/Protocol Test.mp3';      // свой файл: сервер включает только то, что есть в списке
const results = [];
const ok = (name, cond, note) => { results.push(!!cond); console.log((cond ? '✓ ' : '✗ ') + name + (note !== undefined ? ' — ' + note : '')); };
const sleep = ms => new Promise(r => setTimeout(r, ms));

function client(room, key, sid, name, opts) {
  opts = opts || {};
  const c = { log: [], ws: new WS(URL_), welcome: null, closed: false, pingT: null };
  c.ws.on('open', () => {
    c.ws.send(JSON.stringify(Object.assign({ type: 'hello', room, key, sid, name }, opts.hello)));
    if (!opts.silent) c.pingT = setInterval(() => { if (c.ws.readyState === 1) c.ws.send(JSON.stringify({ type: 'ping', t0: Date.now() })); }, 200);
  });
  c.ws.on('message', d => { const m = JSON.parse(d); if (m.type === 'pong') return; c.log.push(m); if (m.type === 'welcome') c.welcome = m; });
  c.ws.on('close', () => { c.closed = true; clearInterval(c.pingT); });
  c.ws.on('error', () => { });
  c.send = o => c.ws.send(JSON.stringify(o));
  c.types = () => c.log.map(m => m.type);
  c.last = type => [...c.log].reverse().find(m => m.type === type);
  c.wait = async (fn, ms) => { const t = Date.now(); while (Date.now() - t < (ms || 3000)) { const v = fn(); if (v) return v; await sleep(25); } return null; };
  c.stopPings = () => clearInterval(c.pingT);          // сокет открыт, но молчит — «призрак»
  c.kill = () => { clearInterval(c.pingT); c.ws.terminate(); };
  return c;
}

(async () => {
  const env = Object.assign({}, process.env, { PORT: String(PORT), PEER_HOLD_MS: String(HOLD), PEER_GHOST_MS: String(GHOST), MASTER_GRACE_MS: String(GRACE) });
  env.CF_TEST_SECRET = 'secret-in-env';
  const file = path.join(ROOT, TRK);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // 60 секунд настоящих кадров mp3 с тишиной: 128 кбит/с, 44100 Гц
  const frame = Buffer.alloc(417); frame.writeUInt32BE(0xFFFB9064, 0);
  fs.writeFileSync(file, Buffer.concat(Array(2300).fill(frame)));
  const start = () => spawn('node', ['server.js'], { cwd: ROOT, env, stdio: 'ignore' });
  let srv = start();
  await sleep(900);
  try {
    /* ---- бесконечные звучания: файла нет, зерно выбирает сервер ---- */
    {
      const A = client('gen', 'kA', 'sA', 'А'), B = client('gen', 'kB', 'sB', 'Б');
      await A.wait(() => A.welcome); await B.wait(() => B.welcome);
      ok('бесконечные звучания есть в списке', A.welcome.tracks.filter(x => x.group === 'gen' && /^[A-Z][a-z]+( [a-zA-Z]+)+$/.test(x.title)).length === 9);
      B.send({ type: 'select', trackId: 'gen:light' }); await sleep(150);
      ok('гость звучание не выбирает', !A.last('load'));
      A.send({ type: 'select', trackId: 'gen:light' });
      const la = await A.wait(() => A.last('load')), lb = await B.wait(() => B.last('load'));
      ok('зерно одно на всю комнату', la && lb && la.trackId === lb.trackId && /^gen:light:\d+$/.test(la.trackId), la && la.trackId);
      A.send({ type: 'ready', trackId: la.trackId }); B.send({ type: 'ready', trackId: la.trackId });
      ok('играет, когда готовы все', !!await B.wait(() => B.last('play')));
      const n = A.log.length; for (const bad of ['gen:nope', 'gen:light:12x', 'gen:../server', 'gen:light:123456789012']) A.send({ type: 'select', trackId: bad });
      await sleep(200); ok('выдуманных звучаний нет', !A.log.slice(n).some(m => m.type === 'load'));
      A.send({ type: 'select', trackId: 'gen:light' }); const l2 = await A.wait(() => { const m = A.last('load'); return m !== la && m; });
      ok('выбрали снова — новое зерно', l2 && l2.trackId !== la.trackId);
      A.kill(); B.kill();
      const R = client('gen2', 'kR', 'sR', 'Р', { hello: { music: { trackId: 'gen:bowls:77', offset: 1234, playing: true, at: Date.now() } } });
      const lr = await R.wait(() => R.last('load') || (R.welcome && R.welcome.state.trackId && { trackId: R.welcome.state.trackId, offset: R.welcome.state.offset }));
      ok('после перезапуска сервера — то же звучание с того же места', lr && lr.trackId === 'gen:bowls:77' && Math.abs(lr.offset - 1234) < 2, lr && lr.offset); R.kill();
    }

    /* ---- вход двоих ---- */
    const M = client('r1', 'kM', 'sM', 'Мастер'), G = client('r1', 'kG', 'sG', 'Гость');
    await M.wait(() => M.welcome); await G.wait(() => G.welcome);
    ok('оба получили приветствие', M.welcome && G.welcome);
    ok('в приветствии есть настройки связи', Array.isArray(G.welcome.iceServers) && G.welcome.iceServers.length > 0);
    ok('Мастер — первый вошедший', M.welcome.masterId === M.welcome.selfId && G.welcome.masterId === M.welcome.selfId);
    const mid = M.welcome.selfId, gid = G.welcome.selfId;

    /* ---- сокет гостя оборвался и поднялся: та же страница → тот же номер ---- */
    const before = M.log.length;
    G.kill();
    const G2 = client('r1', 'kG', 'sG', 'Гость');
    await G2.wait(() => G2.welcome);
    ok('вернувшаяся страница получила прежний номер', G2.welcome.selfId === gid, G2.welcome.selfId + ' / ' + gid);
    ok('приветствие помечено как возврат', G2.welcome.resumed === true);
    await sleep(HOLD + 400);
    const seen = M.log.slice(before);
    ok('Мастеру не пришло «гость ушёл»', !seen.some(m => m.type === 'peer-left'), seen.map(m => m.type).join(','));
    ok('в списке Мастера по-прежнему двое с теми же номерами',
      M.last('peers').peers.length === 2 && M.last('peers').peers.some(p => p.id === gid));

    /* ---- призрак: старый сокет открыт и молчит, та же страница открыла новый ---- */
    const b2 = M.log.length;
    G2.stopPings();
    const G3 = client('r1', 'kG', 'sG', 'Гость');
    await G3.wait(() => G3.welcome);
    await sleep(GHOST + HOLD + 600);
    const seen2 = M.log.slice(b2);
    ok('призрак: номер прежний', G3.welcome.selfId === gid);
    ok('призрак: Мастеру не пришло «гость ушёл»', !seen2.some(m => m.type === 'peer-left'), seen2.map(m => m.type).join(','));
    ok('призрак: новому сокету гостя тоже не пришло «ушёл»', !G3.log.some(m => m.type === 'peer-left'));
    ok('призрак: старый сокет закрыт сервером', await G2.wait(() => G2.closed, 2000));

    /* ---- сигналы ходят между двумя ---- */
    G3.send({ type: 'signal', to: mid, data: { hi: 1 } });
    ok('сигнал гостя дошёл до Мастера', await M.wait(() => M.log.some(m => m.type === 'signal' && m.from === gid && m.data.hi === 1)));

    G3.send({ type: 'signal', data: { old: 1 } });
    ok('сигнал страницы прежней версии (без адресата) тоже дошёл', await M.wait(() => M.log.some(m => m.type === 'signal' && m.data.old === 1)));
    /* ---- мест четыре, пятый не входит ---- */
    const P3 = client('r1', 'k3', 's3', 'Третий'); await P3.wait(() => P3.welcome);
    const P4 = client('r1', 'k4', 's4', 'Четвёртый', { hello: { mic: false } }); await P4.wait(() => P4.welcome);
    ok('четверо в комнате, про закрытый микрофон известно всем', P4.welcome && P4.welcome.peers.length === 4 && await M.wait(() => (M.last('peers').peers.find(p => p.name === 'Четвёртый') || {}).mic === false));
    const nS = M.log.length; P3.send({ type: 'signal', to: P4.welcome.selfId, data: { only: 4 } });
    ok('сигнал приходит только тому, кому послан', await P4.wait(() => P4.log.some(m => m.type === 'signal' && m.data.only === 4)) && !M.log.slice(nS).some(m => m.type === 'signal'));
    const T = client('r1', 'kT', 'sT', 'Пятый');
    ok('пятому — отказ «занято»', await T.wait(() => T.log.some(m => m.type === 'full')));
    ok('пятый не получил приветствия', !T.welcome);
    ok('сокет пятого закрыт', await T.wait(() => T.closed, 2000));
    ok('у четверых ничего не изменилось', M.last('peers').peers.length === 4);
    /* ---- Мастер убирает участника; гость этого не может ---- */
    P3.send({ type: 'kick', id: P4.welcome.selfId }); await sleep(150);
    ok('гость никого убрать не может', !P4.closed);
    M.send({ type: 'kick', id: P4.welcome.selfId });
    ok('Мастер убрал участника', await P4.wait(() => P4.closed && P4.last('closed').reason === 'kicked') && await M.wait(() => M.last('peers').peers.length === 3));
    const P4b = client('r1', 'k4', 's4-new', 'Четвёртый');
    ok('убранный по той же ссылке не возвращается', await P4b.wait(() => P4b.closed && !P4b.welcome));
    M.send({ type: 'kick', id: mid }); await sleep(100); ok('себя убрать нельзя', !M.closed);
    /* ---- таймер и «что после трека» ---- */
    P3.send({ type: 'timer', minutes: 1 }); await sleep(100); ok('гость таймер не ставит', !M.last('timer'));
    M.send({ type: 'timer', minutes: 0.005 });
    ok('таймер объявлен и сработал', await P3.wait(() => P3.log.some(m => m.type === 'timer' && m.at > Date.now() - 1000)) && await P3.wait(() => P3.last('timer').done));
    M.send({ type: 'after', mode: 'ерунда' }); M.send({ type: 'after', mode: 'one' });
    ok('повтор трека включён', await P3.wait(() => P3.last('after') && P3.last('after').mode === 'one'));
    M.send({ type: 'select', trackId: TRK }); await M.wait(() => M.last('load'));
    M.send({ type: 'ready', trackId: TRK }); P3.send({ type: 'ready', trackId: TRK }); G3.send({ type: 'ready', trackId: TRK }); await M.wait(() => M.last('play'));
    const nE = M.log.length; M.send({ type: 'ended' }); M.send({ type: 'ended' }); await sleep(250);
    ok('дослушали — трек поставлен снова, и только один раз', M.log.slice(nE).filter(m => m.type === 'load').length === 1);
    M.send({ type: 'after', mode: 'stop' }); M.send({ type: 'pause', offset: 0 });
    P3.send({ type: 'leave' }); await M.wait(() => M.last('peers').peers.length === 2);
    P3.kill();

    /* ---- гость пропал совсем: «ушёл» приходит раньше списка и с номером ---- */
    const b3 = M.log.length;
    G3.kill();
    await sleep(HOLD + 500);
    const seen3 = M.log.slice(b3).filter(m => m.type === 'peer-left' || m.type === 'peers');
    const iLeft = seen3.findIndex(m => m.type === 'peer-left');
    const lastPeers = [...seen3].reverse().find(m => m.type === 'peers');
    ok('гость не вернулся — Мастеру пришло «ушёл» с его номером', iLeft >= 0 && seen3[iLeft].id === gid);
    ok('последний список — один Мастер', lastPeers && lastPeers.peers.length === 1 && seen3.indexOf(lastPeers) > iLeft);

    /* ---- перезагрузка страницы гостя: новый sid → новый номер, старый уходит сразу ---- */
    const G4 = client('r1', 'kG', 'sG-first', 'Гость'); await G4.wait(() => G4.welcome);
    const first = G4.welcome.selfId, b4 = M.log.length;
    const G5 = client('r1', 'kG', 'sG-second', 'Гость'); await G5.wait(() => G5.welcome);
    ok('другая страница того же устройства — новый номер', G5.welcome.selfId !== first);
    ok('прежней странице пришло «открыто в другом месте»', await G4.wait(() => G4.log.some(m => m.type === 'closed' && m.reason === 'elsewhere')));
    ok('Мастеру: «ушёл» старый номер', await M.wait(() => M.log.slice(b4).some(m => m.type === 'peer-left' && m.id === first)));
    ok('место не занято дважды', M.last('peers').peers.length === 2);

    /* ---- гость вышел кнопкой: место освобождается сразу ---- */
    const b5 = M.log.length;
    G5.send({ type: 'leave' });
    ok('выход гостя — «ушёл» без ожидания', await M.wait(() => M.log.slice(b5).some(m => m.type === 'peer-left' && m.id === G5.welcome.selfId), 400));
    G5.kill();

    /* ---- музыка: Мастер пропал дольше HOLD — пауза; вернулся — играет сама ---- */
    const G6 = client('r1', 'kG', 'sG6', 'Гость'); await G6.wait(() => G6.welcome);
    M.send({ type: 'select', trackId: TRK });
    await G6.wait(() => G6.log.some(m => m.type === 'load'));
    M.send({ type: 'ready', trackId: TRK }); G6.send({ type: 'ready', trackId: TRK });
    ok('музыка пошла', await G6.wait(() => G6.log.some(m => m.type === 'play')));
    const b6 = G6.log.length;
    M.kill();
    await sleep(HOLD - 300);
    ok('короткий обрыв Мастера музыку не трогает', !G6.log.slice(b6).some(m => m.type === 'paused' || m.type === 'master-away'), G6.log.slice(b6).map(m => m.type).join(','));
    ok('пропал дольше — пауза и «Мастер пропал»', await G6.wait(() => G6.log.slice(b6).some(m => m.type === 'paused') && G6.log.slice(b6).some(m => m.type === 'master-away'), HOLD + 800));
    const b7 = G6.log.length;
    const M2 = client('r1', 'kM', 'sM', 'Мастер'); await M2.wait(() => M2.welcome);
    ok('Мастер вернулся и снова Мастер', M2.welcome.masterId === M2.welcome.selfId);
    ok('состояние: пауза снята сервером', M2.welcome.state.paused === false && M2.welcome.state.trackId === TRK);
    M2.send({ type: 'ready', trackId: TRK });
    const play = await G6.wait(() => G6.log.slice(b7).find(m => m.type === 'play'));
    ok('музыка продолжилась сама, с места остановки', play && play.offset >= 0, play && play.offset.toFixed(2));
    ok('комната не закрылась', !G6.log.some(m => m.type === 'closed'));

    /* ---- ручная пауза автопродолжением не снимается ---- */
    M2.send({ type: 'pause', offset: 3 });
    await G6.wait(() => G6.log.slice(b7).some(m => m.type === 'paused'));
    const b8 = G6.log.length;
    M2.kill(); await sleep(HOLD + 400);
    const M3 = client('r1', 'kM', 'sM', 'Мастер'); await M3.wait(() => M3.welcome);
    M3.send({ type: 'ready', trackId: TRK }); await sleep(400);
    ok('после ручной паузы музыка сама не запускается', M3.welcome.state.paused === true && !G6.log.slice(b8).some(m => m.type === 'play'));

    /* ---- Мастер не вернулся: комната закрывается ---- */
    M3.kill();
    ok('Мастер не вернулся — гостю «закрыто»', await G6.wait(() => G6.log.some(m => m.type === 'closed'), HOLD + GRACE + 1500));

    /* ---- пароли TURN по открытому адресу не раздаются ---- */
    const cfg = await (await fetch('http://localhost:' + PORT + '/api/config')).json();
    ok('/api/config не содержит паролей', cfg.iceServers.every(x => !x.credential && !x.username));

    /* ================= безопасность ================= */
    const raw = line => new Promise(r => { let b = ''; const c = net.connect(PORT, 'localhost', () => c.write(line + ' HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n')); c.on('data', d => b += d.toString('latin1')); c.on('close', () => r(b)); c.on('error', () => r(b)); });
    const leaks = [];
    for (const p of ['/tracks/..%2fserver.js', '/tracks/..%2f..%2f..%2f..%2f..%2f..%2fetc%2fpasswd', '/tracks/..%2f..%2f..%2f..%2f..%2f..%2fproc%2fself%2fenviron', '/..%2fserver.js', '/..%2f..%2fpackage.json', '/tracks/tracks/..%5c..%2fserver.js', '/tracks/tracks/%2e%2e/%2e%2e/server.js', '/%2e%2e%2fserver.js', '/tracks//etc/passwd'])
      { const a = await raw('GET ' + p); if (/use strict|root:|secret-in-env|"name"/.test(a) || !/ 40[04] /.test(a.split('\r\n')[0])) leaks.push(p); }
    ok('чужие файлы сервера наружу не выходят', !leaks.length, leaks.join(' '));
    for (const p of ['/%', '/%ff', '//', '/\\', '/tracks/%00.mp3', 'http://']) await raw('GET ' + p);
    const J = client('zz', 'kJ', 'sJ', 'Мусор'); await J.wait(() => J.welcome);
    for (const x of ['null', '1', '"a"', '[]', '{}', '{"type":null}', '{"type":"chat","text":{"a":1}}', '{"type":"seek","offset":"x"}', '{"type":"style","style":{"a":1}}', '{"type":"select","trackId":{"a":1}}', '{"type":"signal"}', '{"type":"hello"}']) J.ws.send(x);
    await sleep(200);
    ok('кривые запросы и сообщения сервер не роняют', (await fetch(HTTP + '/healthz')).status === 200 && !J.closed);
    const up = (name, body, h) => fetch(HTTP + '/api/upload?name=' + encodeURIComponent(name), { method: 'POST', body, headers: h || {} });
    const mp3 = Buffer.concat(Array(60).fill(frame)), mine = { 'X-Pyr-Key': 'kJ', 'X-Pyr-Room': 'zz' };
    ok('чужой, не из комнаты, загрузить файл не может', (await up('a.mp3', mp3)).status === 403 && (await up('a.mp3', mp3, { 'X-Pyr-Key': 'нет'.length + 'x', 'X-Pyr-Room': 'zz' })).status === 403);
    ok('веб-страницу под видом трека сервер не берёт', (await up('evil.html', '<script>1</script>', mine)).status === 415 && (await up('evil.mp3', '<html>', mine)).status === 415);
    const N = client('yy', 'kN', 'sN', 'Сосед'); await N.wait(() => N.welcome);
    const r1 = await up('Моя песня.mp3', mp3, mine), j1 = await r1.json();
    await J.wait(() => J.last('tracks'));
    const upFile = path.join(ROOT, j1.id);
    try {
      const seen_ = J.last('tracks').tracks.find(x => x.id === j1.id);
      ok('свой трек виден в своей комнате под тем же номером', !!seen_ && seen_.title === 'Моя песня', j1.id);
      ok('в чужой комнате и в общем списке его нет', !N.last('tracks') && !(await (await fetch(HTTP + '/api/tracks')).json()).some(x => x.id === j1.id));
      const g = await fetch(HTTP + seen_.url);
      ok('трек отдаётся как звук, тип не угадывается', g.headers.get('content-type') === 'audio/mpeg' && g.headers.get('x-content-type-options') === 'nosniff');
    } finally { fs.rmSync(upFile, { force: true }); }
    const get = u => fetch(HTTP + '/api/fetch?url=' + encodeURIComponent(u), { method: 'POST', headers: mine });
    const inner = [];
    for (const u of ['http://localhost/', 'http://127.0.0.1/', 'http://2130706433/', 'http://0x7f.1/', 'http://[::1]/', 'http://[::ffff:127.0.0.1]/', 'http://169.254.169.254/latest/meta-data/', 'http://10.0.0.1/', 'http://100.64.0.1/', 'file:///etc/passwd', 'http://example.com:22/']) { const r = await get(u); if (r.status !== 400) inner.push(u + ' ' + r.status); }
    ok('по ссылке сервер внутрь своей сети не ходит', !inner.length, inner.join(' '));
    J.kill(); N.kill();

    /* ================= хозяин и гость ================= */
    const A = client('own', 'kA', 'sA', 'Гость', { hello: { role: 'guest' } }); await A.wait(() => A.welcome);
    ok('гость, открывший ссылку первым, Мастером не становится', A.welcome.masterId === null);
    const B = client('own', 'kB', 'sB', 'Хозяин', { hello: { role: 'master' } }); await B.wait(() => B.welcome);
    ok('хозяин пришёл вторым — он Мастер', B.welcome.masterId === B.welcome.selfId && !!(await A.wait(() => A.last('peers') && A.last('peers').masterId === B.welcome.selfId)));
    const A2 = client('own2', 'kA', 'sA', 'Гость', { hello: { role: 'guest' } }); await A2.wait(() => A2.welcome);
    A2.send({ type: 'take' });
    ok('хозяин не пришёл — гость может вести комнату сам', await A2.wait(() => A2.last('peers') && A2.last('peers').masterId === A2.welcome.selfId));
    A2.kill();
    const oldP = client('old', 'kO', 'sO', 'Прежняя страница'); await oldP.wait(() => oldP.welcome);
    ok('страница прежней версии входит как раньше', oldP.welcome.masterId === oldP.welcome.selfId); oldP.kill();

    /* ================= перезапуск сервера посреди встречи ================= */
    B.send({ type: 'select', trackId: TRK }); await A.wait(() => A.last('load'));
    A.send({ type: 'ready', trackId: TRK }); B.send({ type: 'ready', trackId: TRK });
    await A.wait(() => A.last('play'));
    const ids = [A.welcome.selfId, B.welcome.selfId], boot = A.welcome.boot;
    srv.kill('SIGTERM'); const tk = Date.now();
    ok('уходящий сервер отпускает страницы сразу', await A.wait(() => A.closed && B.closed, 1500), (Date.now() - tk) + ' мс');
    await sleep(300); srv = start(); await sleep(900);
    const Ar = client('own', 'kA', 'sA', 'Гость', { hello: { role: 'guest' } }); await Ar.wait(() => Ar.welcome);   // гость успел раньше
    const Br = client('own', 'kB', 'sB', 'Хозяин', { hello: { role: 'master', music: { trackId: TRK, offset: 20, playing: true, at: Date.now() - 1000 } } }); await Br.wait(() => Br.welcome);
    ok('после перезапуска номера у обоих прежние', Ar.welcome.selfId === ids[0] && Br.welcome.selfId === ids[1] && Ar.welcome.boot !== boot);
    ok('после перезапуска роли не перепутались', Ar.welcome.masterId === null && Br.welcome.masterId === ids[1]);
    await Ar.wait(() => Ar.last('load'));
    Ar.send({ type: 'ready', trackId: TRK }); Br.send({ type: 'ready', trackId: TRK });
    const pl = await Ar.wait(() => Ar.last('play'));
    ok('после перезапуска музыка продолжается с того же места', pl && pl.offset > 20.5 && pl.offset < 25, pl && pl.offset);
    Ar.kill(); Br.kill();

    /* ================= таймер и отлучка Мастера, запреты, частота ================= */
    const m1 = client('tm', 'kX', 'sX', 'Мастер', { hello: { role: 'master' } }); await m1.wait(() => m1.welcome);
    const g1 = client('tm', 'kY', 'sY', 'Гость', { hello: { role: 'guest' } }); await g1.wait(() => g1.welcome);
    m1.send({ type: 'select', trackId: TRK }); await g1.wait(() => g1.last('load'));
    m1.send({ type: 'ready', trackId: TRK }); g1.send({ type: 'ready', trackId: TRK }); await g1.wait(() => g1.last('play'));
    m1.send({ type: 'timer', minutes: 0.025 }); await sleep(100); m1.kill();       // таймер сработает, пока Мастера нет
    await g1.wait(() => (g1.last('timer') || {}).done, 3000);
    const plays = g1.log.filter(m => m.type === 'play').length;
    const m2 = client('tm', 'kX', 'sX', 'Мастер', { hello: { role: 'master' } }); await m2.wait(() => m2.welcome);
    m2.send({ type: 'ready', trackId: TRK }); await sleep(900);
    ok('таймер вышел без Мастера — его возвращение музыку не запускает', g1.log.filter(m => m.type === 'play').length === plays && m2.welcome.state.paused);
    m2.send({ type: 'kick', id: g1.welcome.selfId }); await g1.wait(() => g1.closed); m2.send({ type: 'leave' }); await sleep(300);
    const m3 = client('tm', 'kX', 'sX2', 'Мастер', { hello: { role: 'master' } }); await m3.wait(() => m3.welcome);
    const g2 = client('tm', 'kY', 'sY2', 'Гость', { hello: { role: 'guest' } });
    ok('убранный не войдёт и в заново открытую комнату', await g2.wait(() => g2.closed && !g2.welcome)); m3.kill();

    /* ================= файл с испорченными таблицами не вешает сервер ================= */
    const box = (t, ...c) => { const d = Buffer.concat(c.map(x => Buffer.isBuffer(x) ? x : Buffer.from(x))); const h = Buffer.alloc(8); h.writeUInt32BE(d.length + 8); h.write(t, 4, 'latin1'); return Buffer.concat([h, d]); };
    const u32 = (...n) => { const b = Buffer.alloc(n.length * 4); n.forEach((x, i) => b.writeUInt32BE(x, i * 4)); return b; };
    const esds = box('esds', u32(0), [3, 22, 0, 0, 0, 4, 17, 0x40, 0x15, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 5, 2, 0x12, 0x10]);
    const RUNS = 60000, sc = Buffer.alloc(8 + RUNS * 12); sc.writeUInt32BE(RUNS, 4);
    for (let i = 0; i < RUNS; i++) sc.writeUInt32BE(i % 2 ? 100000 : 1, 8 + i * 12);        // номера скачут, кадров в группе ноль
    const evil = Buffer.concat([box('ftyp', 'M4A '), box('moov', box('trak', box('mdia', box('hdlr', u32(0, 0), 'soun', Buffer.alloc(12)),
      box('minf', box('stbl', box('stsd', u32(0, 1), box('mp4a', Buffer.alloc(28), esds)), box('stsz', u32(0, 100, 1000)), box('stsc', sc), box('stco', u32(0, 100000), Buffer.alloc(400000)))))))]);
    const bad = path.join(ROOT, 'tracks', 'meditations', 'Protocol Evil.m4a'); fs.writeFileSync(bad, evil);
    const t9 = Date.now(); const ans = await fetch(HTTP + '/tracks/tracks/meditations/' + encodeURIComponent('Protocol Evil.m4a') + '?meta=1').then(r => r.text());
    fs.rmSync(bad, { force: true });
    ok('m4a с испорченными таблицами разбирается мгновенно', Date.now() - t9 < 800, (Date.now() - t9) + ' мс');

    /* ================= куски и сжатие ================= */
    const U = HTTP + '/tracks/' + TRK.split('/').map(encodeURIComponent).join('/');
    const meta = await (await fetch(U + '?meta=1')).json();
    ok('оглавление трека', meta.kind === 'mp3' && Math.abs(meta.duration - 2300 * 1152 / 44100) < 0.1 && meta.plan.length === 4, meta.duration + ' с, кусков ' + (meta.plan || []).length);
    const c2 = await (await fetch(U + '?k=2')).arrayBuffer();
    ok('кусок — ровно свои кадры', c2.byteLength === (meta.plan[2][1] - meta.plan[2][0]) * 417, c2.byteLength);
    ok('лишнего куска нет', (await fetch(U + '?k=99')).status === 404 && (await fetch(U + '?k=-1')).status === 404 && (await fetch(U + '?k=abc')).status === 404);
    const sz = u => new Promise(r => require('http').get(HTTP + u, { headers: { 'accept-encoding': 'gzip' } }, x => { let n = 0; x.on('data', d => n += d.length); x.on('end', () => r({ n, tag: x.headers.etag, enc: x.headers['content-encoding'] })); }));
    const z = await sz('/app.js');
    ok('код отдаётся сжатым', z.enc === 'gzip' && z.n < fs.statSync(path.join(ROOT, 'public/app.js')).size / 2, z.n);
    ok('повторный вход: «не изменилось»', (await fetch(HTTP + '/app.js', { headers: { 'if-none-match': z.tag }, cache: 'no-store' })).status === 304);
  } finally {
    srv.kill();
    fs.rmSync(file, { force: true });
  }
  const good = results.filter(Boolean).length;
  console.log('\nИТОГ: ' + good + ' из ' + results.length);
  process.exit(good === results.length ? 0 : 1);
})();
