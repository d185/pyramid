"""Бесконечные звучания в настоящем Chromium: у всех одно и то же, вошедший посреди медитации и
вернувшийся после звонка попадают в то же место, таймер, роль, громкость. Звук снимается с выхода
страницы и сличается между участниками.

  CHROME=/путь/к/chromium python3 test/endless.py
  SOAK=3600 KIND=light python3 test/endless.py      # час подряд: щелчки, провалы, память
"""
import os, sys, time, json, base64, subprocess, importlib.util
import numpy as np
from playwright.sync_api import sync_playwright
HERE = os.path.dirname(os.path.abspath(__file__))
sp = importlib.util.spec_from_file_location('gr', os.path.join(HERE, 'group.py')); gr = importlib.util.module_from_spec(sp); sp.loader.exec_module(gr)
ok, wait, S, person, rw = gr.ok, gr.wait, gr.S, gr.person, gr.rw
PORT = int(os.environ.get('PORT', '8096')); BASE = 'http://localhost:%d' % PORT

# снять звук, уходящий в динамик, вместе с моментом по общим часам комнаты
TAP = """(() => { const c = AudioNode.prototype.connect; window.__rec = { on: false, parts: [], gaps: 0 };
AudioNode.prototype.connect = function (d, ...a) {
  if (d instanceof AudioDestinationNode && !(this instanceof AudioWorkletNode)) {
    const x = this.context, me = this;
    x.__tap = x.__tap || x.audioWorklet.addModule('/__tap.js').then(() => { const p = new AudioWorkletNode(x, 'tap'); let next = 0;
      p.port.onmessage = e => { const r = window.__rec; if (!r.on) { next = 0; return; }
        if (next && e.data.f !== next) r.gaps++; next = e.data.f + e.data.d.length;
        r.parts.push({ at: now() + (e.data.f / x.sampleRate - x.currentTime) * 1000, d: e.data.d }); };
      c.call(p, x.destination); return p; });
    x.__tap.then(p => c.call(me, p)); }
  return c.call(this, d, ...a); }; })();"""
TAP_JS = """registerProcessor('tap', class extends AudioWorkletProcessor {
  constructor() { super(); this.b = new Float32Array(16384); this.n = 0; this.f = 0; }
  process(i) { const x = i[0]; if (!this.n) this.f = currentFrame;
    for (let k = 0; k < 128; k++) this.b[this.n + k] = x.length ? (x[0][k] + (x[1] || x[0])[k]) / 2 : 0;
    this.n += 128; if (this.n === 16384) { this.port.postMessage({ f: this.f, d: this.b.slice() }); this.n = 0; } return true; } });"""
def rec(p, on): p.evaluate('on => { if (on) { __rec.parts = []; __rec.gaps = 0; } __rec.on = on; }', on)
def pull(p, clear=True):
    r = p.evaluate("""clear => { const q = __rec.parts, n = q.reduce((a, x) => a + x.d.length, 0), f = new Float32Array(n); let i = 0; q.forEach(x => { f.set(x.d, i); i += x.d.length; });
      const at = q.length ? q[0].at : 0; if (clear) __rec.parts = []; const u = new Uint8Array(f.buffer); let s = ''; for (let k = 0; k < u.length; k += 32768) s += String.fromCharCode.apply(0, u.subarray(k, k + 32768));
      return [at, __rec.gaps, btoa(s)]; }""", clear)
    return r[0], r[1], np.frombuffer(base64.b64decode(r[2]), np.float32)
def lag(a, b, sr):
    """на сколько мс b отстаёт от a, и насколько они похожи: по окнам в полсекунды, середина из них"""
    ta, _, x = a; tb, _, y = b; H, W = sr // 2, int(sr * .15); shift = int(round((tb - ta) * sr / 1000)); out = []
    for i in range(W + abs(shift), min(len(x), len(y)) - H - W - abs(shift), H):          # i — место в y
        s = y[i:i + H]; q = x[i + shift - W:i + shift + H + W]; N = 1 << int(np.ceil(np.log2(len(q) + H)))
        c = np.fft.irfft(np.fft.rfft(q, N) * np.conj(np.fft.rfft(s, N)), N)[:2 * W + 1]; e = np.concatenate([[0], np.cumsum(q.astype(float) ** 2)])
        c = c / np.sqrt((e[H:] - e[:-H])[:2 * W + 1] * (s.astype(float) ** 2).sum() + 1e-12); k = int(np.argmax(c)); out.append(((W - k) * 1000 / sr, float(c[k])))
    return float(np.median([o[0] for o in out])), float(np.median([o[1] for o in out]))
def clicks(x, sr):
    """щелчок — короткий всплеск на самом верху, выше ровного фона в десятки раз"""
    d = np.diff(x, 4); f = int(sr * .004); n = len(d) // f; e = np.sqrt((d[:n * f].reshape(n, f) ** 2).mean(1)); k = 126; m = n // k * k
    if not m: return []
    med = np.repeat(np.median(e[:m].reshape(-1, k), 1), k) + 1e-6; near = np.maximum(np.roll(e[:m], 4), np.roll(e[:m], -4))      # мягкое вступление ноты длится десятки мс, щелчок нет
    return [round(float(i * f / sr), 2) for i in np.nonzero((e[:m] > med * 12) & (e[:m] > near * 6))[0]]
def dropouts(x, sr):
    f = int(sr * .02); n = len(x) // f; e = np.sqrt((x[:n * f].reshape(n, f) ** 2).mean(1)); return int((e < 1e-5).sum())
def select(p, kind): p.evaluate("id => window.__pyr.send({ type: 'select', trackId: id })", 'gen:' + kind)
def off(p): s = S(p); return s['drift'] * 1000

def main():
    tap = os.path.join(rw.ROOT, 'public', '__tap.js'); open(tap, 'w').write(TAP_JS)       # записывающий узел: правила страницы пускают код только со своего сайта
    srv = subprocess.Popen(['node', 'server.js'], cwd=rw.ROOT, env=dict(os.environ, PORT=str(PORT), PEER_HOLD_MS='4000'), stdout=subprocess.DEVNULL)
    try:
        wait(lambda: subprocess.run(['curl', '-s', '-o', '/dev/null', '-w', '%{http_code}', BASE + '/healthz'], capture_output=True).stdout == b'200', 15)
        with sync_playwright() as pw:
            br = pw.chromium.launch(executable_path=os.environ.get('CHROME') or None, args=['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream',
                '--autoplay-policy=no-user-gesture-required', '--no-sandbox', '--enable-precise-memory-info'] + (['--disable-3d-apis'] if os.environ.get('NO3D', '1') == '1' else []))
            old = person.__globals__['VOICE']; person.__globals__['VOICE'] = TAP + old
            def join(name, url, **k): return person(br, name, url, **k)
            if os.environ.get('SOAK'): return soak(br, int(os.environ['SOAK']), os.environ.get('KIND', 'light'))
            M = join('Дмитрий', BASE + '/'); M.select_option('#lang', 'ru'); M.click('#goRooms'); wait(lambda: S(M)['isMaster'], 10); link = M.evaluate('window.__pyr.inviteLink()')
            A = join('Анна', link, hz=430); A.click('#enter'); wait(lambda: gr.all_up(M, 1) and gr.all_up(A, 1), 25)
            for p in (M, A): p.evaluate('window.__pyr.setMic(false)')                     # тишина в голосе: сличаем только музыку
            M.click('[data-drop=dropLib]'); time.sleep(.3)
            heads = M.evaluate("[...document.querySelectorAll('#libMenu .gh, #dropLib .gh, .gh')].map(x => x.textContent)")
            ok('бесконечные звучания стоят в фонотеке первыми', heads and heads[0] == 'Без конца и пауз', heads[:2])
            names = M.evaluate("[...document.querySelectorAll('#libMenu [data-track^=gen]')].map(x => x.textContent)")
            ok('девять звучаний, все названия английские', len(names) == 9 and all(n.isascii() for n in names), ', '.join(names))
            M.click('text=Singing Bowls')
            ok('звучит у обоих', wait(lambda: S(M)['playing'] and S(A)['playing'], 20)); ids = [S(p)['trackId'] for p in (M, A)]
            ok('у обоих одно зерно, его выбрал сервер', ids[0] == ids[1] and ids[0].startswith('gen:bowls:'), ids[0])
            ok('длины нет: ни полосы, ни остатка', wait(lambda: M.inner_text('#rem') == '∞', 2) and M.evaluate("getComputedStyle(document.querySelector('#seek')).visibility") == 'hidden', M.inner_text('#rem'))
            ok('название одно у всех, на любом языке', M.inner_text('#title') == A.inner_text('#title') == 'Singing Bowls', A.inner_text('#title'))
            time.sleep(8)
            def same(ps, note, sec=7):
                for p in ps: rec(p, True)
                time.sleep(sec); sr = S(ps[0])['sr']; got = [pull(p) for p in ps]
                for p in ps: rec(p, False)
                r = [lag(got[0], g, sr) for g in got[1:]]; ok(note, all(abs(a) < 30 and c > .97 for a, c in r), ', '.join('%.1f мс, сходство %.3f' % x for x in r)); return got
            same([M, A], 'на выходе двух страниц один и тот же звук')
            C = join('Вера', link, hz=700); C.click('#enter'); t0 = time.time()
            ok('вошедший посреди медитации слышит музыку', wait(lambda: S(C)['playing'], 20), 'через %.1f с' % (time.time() - t0)); C.evaluate('window.__pyr.setMic(false)'); time.sleep(3)
            same([M, C], 'и то же самое место, что у Мастера')
            # звонок: движок гостя стоял двадцать секунд
            A.evaluate("actx.onstatechange = null; clearInterval(wakeTimer); window.__r = actx.resume; actx.resume = () => Promise.resolve(); actx.suspend()"); time.sleep(20); A.evaluate("actx.resume = window.__r.bind(actx); actx.resume()")
            ok('после звонка вернулся в то же место', wait(lambda: S(A)['actxState'] == 'running' and abs(off(A)) < 30 and S(A)['playing'], 12), '%.1f мс' % off(A)); time.sleep(2)
            same([M, A], 'и звук снова совпадает')
            A.reload(); wait(lambda: A.evaluate('!!window.__pyr'), 15)
            if A.is_visible('#enter'): A.click('#enter')
            ok('перезагрузил страницу — то же звучание', wait(lambda: S(A)['playing'] and S(A)['trackId'] == ids[0], 20)); A.evaluate('window.__pyr.setMic(false)'); time.sleep(3)
            same([M, A], 'и то же место')
            M.evaluate("window.__pyr.send({ type: 'transfer', id: %s })" % json.dumps(S(A)['selfId']))
            ok('роль перешла, музыка не прервалась', wait(lambda: S(A)['isMaster'] and not S(M)['isMaster'], 5) and all(S(p)['playing'] and S(p)['hardResyncs'] == 0 for p in (M,)))
            A.click('#pause'); ok('новый Мастер ставит на паузу у всех', wait(lambda: not any(S(p)['playing'] for p in (M, A, C)), 5))
            at = S(M)['musicPos']; A.click('#play'); ok('и продолжает с того же места', wait(lambda: all(S(p)['playing'] for p in (M, A, C)), 8) and abs(S(M)['musicPos'] - at) < 4)
            v = M.evaluate("(() => { ui.music.value = 20; ui.music.dispatchEvent(new Event('input', { bubbles: true })); return musicGain.gain.value; })()"); time.sleep(.5)
            ok('громкость у каждого своя', M.evaluate('musicGain.gain.value') < A.evaluate('musicGain.gain.value'), '%.2f против %.2f' % (M.evaluate('musicGain.gain.value'), A.evaluate('musicGain.gain.value')))
            A.evaluate("window.__pyr.send({ type: 'timer', minutes: 0.5 })"); time.sleep(20); mid = S(C)['fade']
            ok('по таймеру плавно стихает', 0 < mid < .75, 'громкость на полпути %.2f' % mid); ok('и останавливается у всех', wait(lambda: not any(S(p)['playing'] for p in (M, A, C)), 15))
            for kind in ('light', 'ocean', 'stars', 'stone', 'rain', 'space', 'stream', 'breath'):
                select(A, kind); good = wait(lambda: all(S(p)['playing'] and S(p)['trackId'].startswith('gen:' + kind) for p in (M, A, C)), 20); time.sleep(8 if kind != 'rain' else 9)
                ok(kind + ': звучит у всех троих', good); same([A, C], kind + ': звук совпадает')
            # фоновый поток сломан: страница считает сама и звучит так же
            C.add_init_script("window.Worker = function () { throw new Error('нет потоков'); }"); C.reload(); wait(lambda: C.evaluate('!!window.__pyr'), 15)
            if C.is_visible('#enter'): C.click('#enter')
            ok('без фонового потока музыка всё равно идёт', wait(lambda: S(C)['playing'], 30) and C.evaluate('genFails') >= 2); C.evaluate('window.__pyr.setMic(false)'); time.sleep(5); same([A, C], 'и звук тот же')
            A.evaluate("genWorker.terminate(); genWorker = { postMessage() { }, terminate() { } }; genFails = 0")      # поток завис: молчит, но не падает
            select(A, 'space'); ok('поток завис: через 15 с считает страница', wait(lambda: all(S(p)['playing'] and S(p)['trackId'].startswith('gen:space') for p in (M, A, C)), 40)); time.sleep(4); same([M, A], 'и звук тот же')
            tr = [x for x in json.loads(M.evaluate("fetch('/api/tracks').then(r => r.text())")) if x['group'] != 'gen' and not x['bad']]
            if tr:
                A.evaluate("id => window.__pyr.send({ type: 'select', trackId: id })", tr[0]['id']); ok('обычный файл после этого играет как раньше', wait(lambda: all(S(p)['playing'] for p in (M, A, C)), 20) and M.inner_text('#rem') != '∞')
            cx = br.new_context(viewport={'width': 390, 'height': 844}, locale='ru-RU', has_touch=True, is_mobile=True, user_agent='Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1')
            cx.add_init_script("navigator.mediaDevices.getUserMedia = () => Promise.reject(new DOMException('', 'NotAllowedError')); Object.defineProperty(navigator, 'audioSession', { value: { type: 'auto' } });")
            D = cx.new_page(); D.goto(link); D.fill('#name', 'Глеб'); D.tap('#enter'); wait(lambda: S(D)['playing'], 25)
            ok('айфон без микрофона: режим проигрывателя и тихий звук', D.evaluate("navigator.audioSession.type") == 'playback' and not D.evaluate('quietEl.paused'), D.evaluate("navigator.audioSession.type"))
            D.evaluate("micOn = false; lateMic = 0"); ok('и подсказка про беззвучный режим', wait(lambda: 'беззвучный' in D.inner_text('#hint') and D.evaluate("document.querySelector('#hint').classList.contains('on')"), 9), D.inner_text('#hint')); D.screenshot(path='/tmp/silent.png')
            D.tap('#hint'); time.sleep(1.2); ok('касание её убирает', not D.evaluate("document.querySelector('#hint').classList.contains('on')")); D.close()
            ok('ошибок на страницах нет', not any(p.errs for p in (M, A, C)), [p.errs for p in (M, A, C)])
    finally: srv.kill(); os.remove(tap)

def own_rss():
    """память страниц именно этого браузера: на машине могут работать и другие проверки"""
    rows = [l.split(None, 3) for l in subprocess.run(['ps', '-eo', 'pid,ppid,rss,args'], capture_output=True, text=True).stdout.splitlines()[1:]]
    mine = {str(os.getpid())}
    for _ in range(12): mine |= {r[0] for r in rows if r[1] in mine}
    return sum(int(r[2]) for r in rows if r[0] in mine and '--type=renderer' in r[3]) / 1024

def soak(br, sec, kind):
    M = person(br, 'Дмитрий', BASE + '/'); M.click('#goRooms'); wait(lambda: S(M)['isMaster'], 10); M.evaluate('window.__pyr.setMic(false)')
    A = person(br, 'Анна', M.evaluate('window.__pyr.inviteLink()'), hz=430); A.click('#enter'); wait(lambda: S(A)['view'] == 'room', 15); A.evaluate('window.__pyr.setMic(false)')
    select(M, kind); ok('звучит', wait(lambda: S(M)['playing'] and S(A)['playing'], 25)); time.sleep(3)
    cd = M.context.new_cdp_session(M); cd.send('Performance.enable'); sr = S(M)['sr']
    for p in (M, A): rec(p, True)
    t0 = time.time(); nc = nd = gaps = 0; lv = []; mem = []; dr = []; tot = 0; tail = np.zeros(0, np.float32); where = []
    while time.time() - t0 < sec:
        time.sleep(30); _, gaps, x = pull(M); pull(A); x = np.concatenate([tail, x]); c = clicks(x, sr); nc += len(c); where += [round(time.time() - t0)] if c else []; nd += dropouts(x, sr); lv.append(20 * np.log10(np.sqrt((x ** 2).mean()) + 1e-9)); tot += len(x) - len(tail); tail = x[-256:]
        cd.send('HeapProfiler.collectGarbage'); m = {q['name']: q['value'] for q in cd.send('Performance.getMetrics')['metrics']}
        rss = own_rss()
        mem.append((m['JSHeapUsedSize'] / 1e6, m['Nodes'], rss)); dr.append((off(M), off(A)))
        if len(mem) % 10 == 0: print('  %4d с: щелчков %d, провалов %d, пропусков записи %d, память страницы %.1f МБ, обеих %.0f МБ, расхождение %.1f / %.1f мс' % (time.time() - t0, nc, nd, gaps, mem[-1][0], rss, *dr[-1]), flush=True)
    s = [S(p) for p in (M, A)]; h = len(mem) // 5 or 1
    print('  записано %.0f с звука, громкость %.1f … %.1f дБ, где всплески: %s' % (tot / sr, min(lv), max(lv), where[:10]))
    ok('щелчков нет', nc == 0, nc); ok('провалов нет', nd == 0, nd); ok('перезапусков и опозданий нет', all(x['hardResyncs'] == 0 and x['stalls'] == 0 for x in s), [(x['hardResyncs'], x['stalls']) for x in s])
    a, b = np.mean([x[0] for x in mem[:h]]), np.mean([x[0] for x in mem[-h:]]); ok('память страницы не растёт', b - a < 3, '%.1f → %.1f МБ' % (a, b))
    a, b = np.mean([x[2] for x in mem[h:2 * h]]), np.mean([x[2] for x in mem[-h:]]); ok('память процессов не растёт', b - a < 40, '%.0f → %.0f МБ' % (a, b))
    ok('в очереди не копится', all(x['chunks'] <= 4 and x['sched'] <= 3 for x in s), [(x['chunks'], x['sched']) for x in s])
    m = max(abs(v) for d in dr[2:] for v in d); ok('расхождение с общими часами', m < 30, 'не больше %.1f мс' % m)

if __name__ == '__main__':
    main(); r = rw.results if hasattr(rw, 'results') else []; bad = sum(1 for x in r if not x); print('ИТОГ: %d/%d' % (len(r) - bad, len(r))); sys.exit(1 if bad else 0)
