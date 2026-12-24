"""Проверки декабря 2026: два настоящих Chromium, настоящий WebRTC, политика CSP включена.

  restart  сервер перезапускается посреди разговора: голос не рвётся, роли и музыка на месте
  guest    гость открыл ссылку раньше хозяина; вышел из чужой комнаты и открыл свою
  middle   гость входит посреди длинного трека, Мастер перематывает далеко вперёд
  slow     медленная сеть: команда «играть» и «пауза» приходят, пока трек ещё грузится; обрыв сети посреди трека
  upload   загрузка m4a играет сама и видна только своей комнате
  edges    двойные нажатия, обрыв в неудобный момент, таймер без связи, выход посреди запроса микрофона
  seat     место занято своей же прежней страницей: вход со второй попытки сам

  CHROME=... python3 test/fresh-look.py [набор ...]     (нужен ffmpeg)
"""
import os, sys, time, json, subprocess, tempfile, shutil
from playwright.sync_api import sync_playwright
ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..'))
PORT = int(os.environ.get('PORT', '8095')); BASE = 'http://localhost:%d' % PORT
LONG = os.path.join(ROOT, 'tracks', 'cosmos', 'Fresh Long %d.mp3' % PORT); LONG_ID = 'tracks/cosmos/' + os.path.basename(LONG)
TMP = tempfile.mkdtemp()
results = []; errs = []
def ok(n, c, note=''):
    results.append(bool(c)); print(('✓ ' if c else '✗ ') + n + (' — ' + str(note) if note != '' else ''), flush=True)
def wait(fn, t=20, step=.15):
    e = time.time() + t
    while time.time() < e:
        try:
            v = fn()
            if v: return v
        except Exception: pass
        time.sleep(step)
    return None
SRC = "0.3*sin(2*PI*(220+60*sin(0.5*t))*t)*(0.6+0.4*sin(3.1*t))+0.1*sin(2*PI*523*t)|0.3*sin(2*PI*330*t)*(0.6+0.4*sin(2.3*t))"
def tone(path, sec, *a): subprocess.run(['ffmpeg', '-v', 'error', '-y', '-f', 'lavfi', '-i', "aevalsrc='%s':s=44100:d=%d" % (SRC, sec), *a, path], check=True)
srv = None
def start():
    global srv
    srv = subprocess.Popen(['node', 'server.js'], cwd=ROOT, env=dict(os.environ, PORT=str(PORT), MAX_PEERS=os.environ.get('SEATS', '4')), stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    wait(lambda: subprocess.run(['curl', '-sf', BASE + '/healthz'], capture_output=True).stdout == b'ok', 10)
ARGS = ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required', '--no-sandbox']
# трёхмерную комнату проверяет scene-browser.py; здесь она только отнимала бы процессор у звука
if os.environ.get('WITH_3D') != '1': ARGS.append('--disable-3d-apis')
def ev(p, x, a=None): return p.evaluate(x, a)
def S(p): return ev(p, 'window.__pyr.state()')
def page(br, name, url, locale='ru-RU', ctx=None, lang='ru'):
    c = ctx or br.new_context(permissions=['microphone'], viewport={'width': 420, 'height': 860}, locale=locale)
    if not ctx: c.add_init_script("localStorage.setItem('pyr-name', %s); if (!localStorage.getItem('pyr-lang')) localStorage.setItem('pyr-lang', '%s')" % (json.dumps(name), lang))
    p = c.new_page()
    p.on('pageerror', lambda e: errs.append(name + ': ' + str(e)[:160]))
    p.on('console', lambda m: errs.append(name + ' [CSP]: ' + m.text[:160]) if 'Content Security' in m.text else None)
    p.goto(url); wait(lambda: ev(p, '!!window.__pyr')); return p
def master(br, name='Мастер'):
    p = page(br, name, BASE + '/'); p.click('[data-style="green"]'); wait(lambda: S(p)['isMaster']); return p
def guest(br, room, name='Гость', **k):
    p = page(br, name, BASE + '/?room=' + room, **k); p.click('#enter'); wait(lambda: S(p)['view'] == 'room'); return p
def up(p): return S(p)['iceState'] in ('connected', 'completed')
def sounds(p): s = S(p); return s['playing'] and s['sched'] > 0 and s['musicLevel'] > 0.01
def select(p, i): ev(p, "id => window.__pyr.send({ type: 'select', trackId: id })", i)
def seek(p, s): ev(p, "s => window.__pyr.send({ type: 'seek', offset: s })", s)
def step(M, G):
    a, b = S(M), S(G); return abs((a['musicPos'] - a['expected']) - (b['musicPos'] - b['expected'])) * 1000

def t_restart(br):
    M = master(br); room = S(M)['roomId']; G = guest(br, room)
    ok('пара соединилась', wait(lambda: up(M) and up(G)))
    select(M, LONG_ID); ok('музыка у обоих', wait(lambda: sounds(M) and sounds(G)))
    ev(M, "window.__pyr.send({ type: 'chat', text: 'до перезапуска' })"); time.sleep(4)
    a, b = S(M), S(G); srv.terminate(); srv.wait(); time.sleep(1.5); start()
    broke = False; t0 = time.time(); back = None
    while time.time() - t0 < 14:
        x, y = S(M), S(G)
        if not (up(M) and up(G)): broke = True
        if back is None and x['sockOpen'] and y['sockOpen'] and x['isMaster'] and y['masterId'] and sounds(M) and sounds(G): back = time.time() - t0
        time.sleep(.3)
    x, y = S(M), S(G)
    ok('сервер перезапустился — голос не оборвался', not broke and x['callId'] == a['callId'] and y['callId'] == b['callId'], '%s / %s' % (x['iceState'], y['iceState']))
    ok('роли прежние', x['isMaster'] and not y['isMaster'])
    ok('музыка идёт с того же места у обоих', back is not None and x['musicPos'] > a['musicPos'] + 5, 'было %.0f, стало %.0f с' % (a['musicPos'], x['musicPos']))
    ok('синхронно', step(M, G) < 40, '%.0f мс' % step(M, G))
    ok('переписка осталась', x['chatCount'] >= 1, x['chatCount'])
    ev(M, "document.querySelector('#pause').onclick()"); ok('пауза после перезапуска работает', wait(lambda: not S(G)['playing'] and not S(M)['playing'], 5))
    ev(M, "document.querySelector('#play').onclick()"); ok('и «играть» тоже', wait(lambda: sounds(G) and sounds(M), 8))

def t_guest(br):
    M = master(br); room = S(M)['roomId']; ctx = M.context
    ev(M, "window.__pyr.send({ type: 'leave' })"); M.close(); time.sleep(.5)      # комнаты на сервере нет
    G = guest(br, room)
    ok('гость по ссылке раньше хозяина: он не Мастер', wait(lambda: 'озяин' in S(G)['hint'], 6) and not S(G)['isMaster'], S(G)['hint'])
    M = page(br, 'Мастер', BASE + '/?room=' + room, ctx=ctx); M.click('#enter')
    ok('хозяин открыл свою ссылку — он Мастер, гость гостем', wait(lambda: S(M)['isMaster'] and S(G)['masterId'] == S(M)['selfId'] and not S(G)['isMaster'], 10))
    ok('звонок поднялся', wait(lambda: up(M) and up(G)))
    ok('подсказка у гостя пропала', wait(lambda: S(G)['hint'] == '', 5), S(G)['hint'])
    G.click('#exitBtn'); wait(lambda: S(G)['view'] == 'home'); G.click('#sheetBody >> text=Готово'); G.click('[data-style="gold"]')
    ok('гость вышел и открыл свою комнату, а не вернулся в чужую', wait(lambda: S(G)['isMaster'], 8) and S(G)['roomId'] != room)
    ev(M, "document.querySelector('#transfer')")
    H = guest(br, room, 'Второй'); wait(lambda: up(H)); M.click('#transfer')
    ok('роль передана', wait(lambda: S(H)['isMaster'] and not S(M)['isMaster'], 5))
    M.reload(); wait(lambda: ev(M, '!!window.__pyr')); M.click('#enter')
    ok('прежний Мастер перезагрузил страницу — роль остаётся у нового', wait(lambda: S(M)['selfId'], 8) and not S(M)['isMaster'] and S(H)['isMaster'])

def t_middle(br):
    M = master(br); select(M, LONG_ID); ok('трек заиграл', wait(lambda: sounds(M)))
    t0 = time.time(); seek(M, 600); time.sleep(.6)
    ok('Мастер перемотал на 10-ю минуту — звук есть', wait(lambda: sounds(M) and S(M)['musicPos'] > 599, 12), '%.1f с' % (time.time() - t0))
    G = guest(br, S(M)['roomId']); t0 = time.time()
    ok('гость вошёл посреди трека — звук есть', wait(lambda: sounds(G) and S(G)['musicPos'] > 599, 15), '%.1f с' % (time.time() - t0))
    ok('синхронно', step(M, G) < 40, '%.0f мс' % step(M, G))
    d = (ev(M, 'track.delta'), ev(G, 'track.delta')); ok('поправка расшифровщика измерена у обоих одинаково', d[0] == d[1] and d[0] != 0, d)
    seek(M, 18); time.sleep(5); ok('перемотка назад и стык кусков', sounds(M) and sounds(G) and S(M)['hardResyncs'] == 0 and S(G)['hardResyncs'] == 0, 'рывков %d/%d' % (S(M)['hardResyncs'], S(G)['hardResyncs']))
    for i in range(6): seek(M, 100 + i * 90); time.sleep(.12)
    ok('шесть перемоток подряд — играет последнее место', wait(lambda: sounds(M) and sounds(G) and 549 < S(M)['musicPos'] < 570, 8), '%.0f' % S(M)['musicPos'])
    seek(M, 899); ok('конец трека', wait(lambda: ev(M, 'lastState') == 'state.ended' and ev(G, 'lastState') == 'state.ended', 10))
    M.click('#play'); ok('после конца «играть» начинает сначала', wait(lambda: sounds(M) and S(M)['musicPos'] < 20, 8), '%.0f' % S(M)['musicPos'])

def t_slow(br):
    M = master(br); G = guest(br, S(M)['roomId']); wait(lambda: up(G))
    cdp = G.context.new_cdp_session(G); cdp.send('Network.enable')
    net = lambda bps, off=False: cdp.send('Network.emulateNetworkConditions', {'offline': off, 'latency': 150, 'downloadThroughput': bps, 'uploadThroughput': 60000})
    net(25000)                                               # 200 кбит/с: первый кусок в 400 КБ идёт 16 секунд
    reqs = []; G.on('request', lambda r: reqs.append(r.url) if 'k=' in r.url else None)
    select(M, LONG_ID); t0 = time.time()
    ok('медленный гость: Мастер не ждёт его дольше 8 секунд', wait(lambda: sounds(M), 14), '%.1f с' % (time.time() - t0))
    ev(M, "document.querySelector('#pause').onclick()"); time.sleep(.5)
    net(-1); wait(lambda: ev(G, '!!buffer'), 15); time.sleep(1.5)
    ok('пауза пришла во время загрузки — гость не заиграл один', not S(G)['playing'] and not S(M)['playing'])
    ok('загрузка не начиналась заново', len([u for u in reqs if 'k=0&' in u]) == 1, 'запросов первого куска: %d' % len([u for u in reqs if 'k=0&' in u]))
    ev(M, "document.querySelector('#play').onclick()"); ok('дальше играют оба', wait(lambda: sounds(M) and sounds(G), 10))
    wait(lambda: ev(G, 'track.gotChunks') >= 3, 15)
    net(-1, True); gone = False; e = time.time() + 14
    while time.time() < e:
        if not sounds(G): gone = True
        time.sleep(.3)
    ok('сеть пропала на 14 секунд — музыка у гостя не прервалась', not gone)
    net(-1); ok('сеть вернулась — гость на связи', wait(lambda: S(G)['sockOpen'] and up(G), 25))

def t_upload(br):
    f = os.path.join(TMP, 'Запись с айфона.m4a'); tone(f, 70, '-c:a', 'aac', '-b:a', '96k')          # оглавление в конце файла, как у диктофона
    M = master(br); G = guest(br, S(M)['roomId']); N = master(br, 'Сосед'); wait(lambda: up(G))
    M.set_input_files('#upload', f)
    ok('присланный m4a включился сам у обоих', wait(lambda: sounds(M) and sounds(G), 20), S(M)['trackId'])
    ok('играет кусками, а не целиком', ev(M, 'track.plan.length') == 4 and not ev(M, 'track.whole'))
    seek(M, 45); ok('перемотка в m4a', wait(lambda: sounds(M) and sounds(G) and S(G)['musicPos'] > 45, 8)); ok('m4a синхронно', step(M, G) < 40, '%.0f мс' % step(M, G))
    time.sleep(16); s = S(G); ok('стык кусков m4a', sounds(G) and s['lastScore'] > .9 and s['hardResyncs'] == 0, s['lastScore'])
    ok('в соседней комнате загрузки нет', not ev(N, "tracks.some(x => x.group === 'upload')") and ev(G, "tracks.some(x => x.group === 'upload')"))
    real = ev(M, "(tracks.find(x => /m4a$/.test(x.id) && x.group !== 'upload') || {}).id")
    if real:
        select(M, real); t0 = time.time(); ok('медитация в m4a из фонотеки: звук', wait(lambda: sounds(M) and sounds(G), 12), '%.1f с' % (time.time() - t0))
        seek(M, 1100); ok('и с восемнадцатой минуты', wait(lambda: sounds(M) and sounds(G) and S(G)['musicPos'] > 1099, 10))
    w = os.path.join(TMP, 'x.wav'); tone(w, 8); M.set_input_files('#upload', w)
    ok('wav играет прежним путём', wait(lambda: sounds(M) and sounds(G) and ev(M, 'track.whole'), 15))
    M.set_input_files('#upload', {'name': 'page.mp3', 'mimeType': 'audio/mpeg', 'buffer': b'<html></html>'})
    ok('не звук — понятный отказ', wait(lambda: 'веб-страница' in ev(M, "document.querySelector('#toast').textContent"), 5))
    for x in os.listdir(os.path.join(ROOT, 'tracks')):
        if x.startswith('u-'): os.remove(os.path.join(ROOT, 'tracks', x))

def t_seat(br):
    M = master(br); room = S(M)['roomId']; G = guest(br, room, 'Внутри мессенджера'); wait(lambda: up(G))
    ev(G, 'window.__pyr.freezeSocket(); reconnectNow = () => {}; connect = () => {}')      # страница заснула в мессенджере
    H = guest(br, room, 'В Safari')
    ok('место ещё занято — подсказка вместо отказа', wait(lambda: 'нет мест' in S(H)['hint'], 5) and S(H)['view'] == 'room', S(H)['hint'])
    t0 = time.time(); ok('прежняя страница отпала — вошёл сам', wait(lambda: S(H)['selfId'] and up(H), 45), '%.0f с' % (time.time() - t0))

def t_edges(br):
    """мелкие неприятности: двойные нажатия, обрыв в неудобный момент, выход, пока телефон отдаёт микрофон"""
    M = master(br); room = S(M)['roomId']; G = guest(br, room); wait(lambda: up(M) and up(G))
    select(M, LONG_ID); wait(lambda: sounds(M) and sounds(G)); p0 = S(M)['musicPos']
    ev(M, "ui.fwd15.onclick(); ui.fwd15.onclick()"); time.sleep(.2); ev(M, "ui.fwd15.onclick()")
    ok('три быстрых «+15» — музыка впереди на 45 секунд и играет', wait(lambda: sounds(M) and sounds(G) and 43 < S(G)['musicPos'] - p0 < 52, 8), '%.0f с' % (S(G)['musicPos'] - p0))
    M.click('#pause'); wait(lambda: not S(G)['playing']); ev(M, "ui.seek.value = 50; ui.seek.dispatchEvent(new Event('change'))"); time.sleep(1.5)
    ok('ползунок на паузе только переставляет место', not S(M)['playing'] and not S(G)['playing'] and abs(S(G)['musicPos'] - 450) < 5, '%.0f' % S(G)['musicPos'])
    M.click('#play'); wait(lambda: sounds(M) and sounds(G))
    ev(G, 'window.__pyr.closeSocket()'); G.fill('#chatInput', 'в момент обрыва'); G.press('#chatInput', 'Enter')
    ok('сообщение, посланное в момент обрыва, дошло', wait(lambda: 'в момент обрыва' in M.inner_text('#chat'), 8))
    ev(G, "getMic = (g => async () => { micError = 'x'; tellMic(); return g(); })(getMic); window.__pyr.killMic()")
    ok('микрофон вернулся — у собеседника нет пометки «выключен»', wait(lambda: S(G)['micLive'] and not S(G)['micError'] and not S(M)['calls'][0]['micOff'], 12))
    ev(M, "window.__pyr.send({ type: 'timer', minutes: 0.05 })"); wait(lambda: S(G)['sleepAt'])
    ev(G, 'window.__pyr.freezeSocket(); reconnectNow = () => {}'); peak = 0; e = time.time() + 6
    while time.time() < e:
        s = S(G)
        if s['sleepAt'] and s['fade'] > peak and time.time() > e - 3: peak = s['fade'] if s['playing'] else peak
        time.sleep(.05)
    ok('таймер вышел, а связи нет — музыка всё равно встала и громче не стала', not S(G)['playing'] and peak < .3, 'громкость %.2f' % peak)
    ev(M, "navigator.mediaDevices.getUserMedia = (g => (...a) => new Promise(r => setTimeout(r, 900)).then(() => { const p = g(...a); p.then(s => window.__late = s); return p; }))(navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices)); setMode(true)")
    time.sleep(.2); M.click('#exitBtn'); wait(lambda: ev(M, '!!window.__late'), 5); time.sleep(.3)
    ok('вышел, пока телефон отдавал микрофон, — микрофон выключен', ev(M, "window.__late.getAudioTracks()[0].readyState === 'ended' && !localStream"))
    ok('на пульте не осталось прошлого трека', ev(M, "ui.title.textContent === t('player.none') && +ui.seek.value === 0"))

ALL = {'restart': t_restart, 'guest': t_guest, 'middle': t_middle, 'slow': t_slow, 'upload': t_upload, 'seat': t_seat, 'edges': t_edges}
def main():
    tone(LONG, 900, '-b:a', '160k'); start()
    try:
        with sync_playwright() as pw:
            for n in sys.argv[1:] or ALL:
                print('— ' + n)
                if n == 'seat': os.environ['SEATS'] = '2'; srv.terminate(); srv.wait(); start()
                br = pw.chromium.launch(executable_path=os.environ.get('CHROME') or None, args=ARGS)
                try: ALL[n](br)
                except Exception as e: ok(n + ': набор прошёл до конца', False, str(e)[:300])
                br.close()
    finally:
        srv.terminate(); os.remove(LONG); shutil.rmtree(TMP)
    ok('нет ошибок и нарушений CSP на страницах', not errs, errs[:3])
    print('\nИТОГ: %d из %d' % (sum(results), len(results))); return 0 if all(results) else 1
if __name__ == '__main__': sys.exit(main())
