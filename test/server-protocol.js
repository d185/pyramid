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
    G3.send({ type: 'signal', data: { hi: 1 } });
    ok('сигнал гостя дошёл до Мастера', await M.wait(() => M.log.some(m => m.type === 'signal' && m.from === gid && m.data.hi === 1)));

    /* ---- третий не входит ---- */
    const T = client('r1', 'kT', 'sT', 'Третий');
    ok('третьему — отказ «занято»', await T.wait(() => T.log.some(m => m.type === 'full')));
    ok('третий не получил приветствия', !T.welcome);
    ok('сокет третьего закрыт', await T.wait(() => T.closed, 2000));
    ok('у двоих ничего не изменилось', M.last('peers').peers.length === 2);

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
