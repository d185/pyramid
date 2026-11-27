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

const results = [];
const ok = (name, cond, note) => { results.push(!!cond); console.log((cond ? '✓ ' : '✗ ') + name + (note !== undefined ? ' — ' + note : '')); };
const sleep = ms => new Promise(r => setTimeout(r, ms));

function client(room, key, sid, name, opts) {
  opts = opts || {};
  const c = { log: [], ws: new WS(URL_), welcome: null, closed: false, pingT: null };
  c.ws.on('open', () => {
    c.ws.send(JSON.stringify({ type: 'hello', room, key, sid, name }));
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
  const srv = spawn('node', ['server.js'], { cwd: path.join(__dirname, '..'), env, stdio: 'ignore' });
  await sleep(700);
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
    M.send({ type: 'select', trackId: 'x.mp3' });
    await G6.wait(() => G6.log.some(m => m.type === 'load'));
    M.send({ type: 'ready', trackId: 'x.mp3' }); G6.send({ type: 'ready', trackId: 'x.mp3' });
    ok('музыка пошла', await G6.wait(() => G6.log.some(m => m.type === 'play')));
    const b6 = G6.log.length;
    M.kill();
    await sleep(HOLD - 300);
    ok('короткий обрыв Мастера музыку не трогает', !G6.log.slice(b6).some(m => m.type === 'paused' || m.type === 'master-away'), G6.log.slice(b6).map(m => m.type).join(','));
    ok('пропал дольше — пауза и «Мастер пропал»', await G6.wait(() => G6.log.slice(b6).some(m => m.type === 'paused') && G6.log.slice(b6).some(m => m.type === 'master-away'), HOLD + 800));
    const b7 = G6.log.length;
    const M2 = client('r1', 'kM', 'sM', 'Мастер'); await M2.wait(() => M2.welcome);
    ok('Мастер вернулся и снова Мастер', M2.welcome.masterId === M2.welcome.selfId);
    ok('состояние: пауза снята сервером', M2.welcome.state.paused === false && M2.welcome.state.trackId === 'x.mp3');
    M2.send({ type: 'ready', trackId: 'x.mp3' });
    const play = await G6.wait(() => G6.log.slice(b7).find(m => m.type === 'play'));
    ok('музыка продолжилась сама, с места остановки', play && play.offset >= 0, play && play.offset.toFixed(2));
    ok('комната не закрылась', !G6.log.some(m => m.type === 'closed'));

    /* ---- ручная пауза автопродолжением не снимается ---- */
    M2.send({ type: 'pause', offset: 3 });
    await G6.wait(() => G6.log.slice(b7).some(m => m.type === 'paused'));
    const b8 = G6.log.length;
    M2.kill(); await sleep(HOLD + 400);
    const M3 = client('r1', 'kM', 'sM', 'Мастер'); await M3.wait(() => M3.welcome);
    M3.send({ type: 'ready', trackId: 'x.mp3' }); await sleep(400);
    ok('после ручной паузы музыка сама не запускается', M3.welcome.state.paused === true && !G6.log.slice(b8).some(m => m.type === 'play'));

    /* ---- Мастер не вернулся: комната закрывается ---- */
    M3.kill();
    ok('Мастер не вернулся — гостю «закрыто»', await G6.wait(() => G6.log.some(m => m.type === 'closed'), HOLD + GRACE + 1500));

    /* ---- пароли TURN по открытому адресу не раздаются ---- */
    const cfg = await (await fetch('http://localhost:' + PORT + '/api/config')).json();
    ok('/api/config не содержит паролей', cfg.iceServers.every(x => !x.credential && !x.username));
  } finally {
    srv.kill();
  }
  const good = results.filter(Boolean).length;
  console.log('\nИТОГ: ' + good + ' из ' + results.length);
  process.exit(good === results.length ? 0 : 1);
})();
