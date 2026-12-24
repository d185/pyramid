"""Комната на четверых в настоящем Chromium с настоящим WebRTC: кто кого слышит, приход и
уход, передача роли, «убрать из комнаты», таймер, следующий трек, память о встрече, язык.

  CHROME=/путь/к/chromium TRACKS_FROM=./tracks/meditations python3 test/group.py
"""
import os, sys, time, json, shutil, subprocess, importlib.util, tempfile
from playwright.sync_api import sync_playwright

HERE = os.path.dirname(os.path.abspath(__file__))
sp = importlib.util.spec_from_file_location('rw', os.path.join(HERE, 'real-webrtc.py')); rw = importlib.util.module_from_spec(sp); sp.loader.exec_module(rw)
ok, wait, S = rw.ok, rw.wait, rw.S
PORT = int(os.environ.get('PORT', '8095')); BASE = 'http://localhost:%d' % PORT

# Свой голос у каждого — слоги своей высоты. Тестовый микрофон Chromium один на всех: четыре страницы
# «говорят» одно и то же, и эхоподавление честно вычитает этот звук как эхо из динамика.
VOICE = """
navigator.mediaDevices.getUserMedia = async () => {
  const c = new AudioContext(); await c.resume();
  const o = c.createOscillator(), g = c.createGain(), l = c.createOscillator(), lg = c.createGain(), d = c.createMediaStreamDestination();
  o.type = 'triangle'; o.frequency.value = HZ; l.frequency.value = 3; g.gain.value = 0.25; lg.gain.value = 0.22;
  l.connect(lg).connect(g.gain); o.connect(g).connect(d); o.start(); l.start(); return d.stream;
};"""
def person(br, name, url, locale='en-US', hz=300):
    # ждём опросом: правила страницы (CSP) запрещают чужой код, и отключать их в проверке незачем
    c = br.new_context(permissions=['microphone'], viewport={'width': 390, 'height': 780}, locale=locale, accept_downloads=True)
    p = c.new_page(); p.errs = []
    p.on('pageerror', lambda e: p.errs.append(str(e)[:200]))
    p.add_init_script(VOICE.replace('HZ', str(hz)))
    if name: p.add_init_script("localStorage.getItem('pyr-name') || localStorage.setItem('pyr-name', %s)" % json.dumps(name))
    p.goto(url); wait(lambda: p.evaluate('!!window.__pyr'), 15)
    return p

def all_up(p, n):
    st = S(p); return len(st['calls']) == n and all(c['iceState'] in ('connected', 'completed') and c['rxRate'] > 20 for c in st['calls'])
def call(p, name): return next(c for c in S(p)['calls'] if c['name'] == name)
def peak(p, name, sec=4):
    best = 0; end = time.time() + sec
    while time.time() < end: best = max(best, call(p, name)['remoteLevel'] or 0); time.sleep(.2)
    return best
def off(p): s = S(p); return (s['musicPos'] - s['expected']) * 1000

def main():
    srcdir = os.environ.get('TRACKS_FROM', ''); dst = os.path.join(rw.ROOT, 'tracks', 'meditations'); copied = []
    os.makedirs(dst, exist_ok=True)
    for f in os.listdir(srcdir) if srcdir else []:
        if f.endswith('.mp3') and not os.path.exists(os.path.join(dst, f)): shutil.copy(os.path.join(srcdir, f), dst); copied.append(os.path.join(dst, f))
    srv = subprocess.Popen(['node', 'server.js'], cwd=rw.ROOT, env=dict(os.environ, PORT=str(PORT), PEER_HOLD_MS='4000'), stdout=subprocess.DEVNULL)
    try:
        wait(lambda: subprocess.run(['curl', '-s', '-o', '/dev/null', '-w', '%{http_code}', BASE + '/healthz'], capture_output=True).stdout == b'200', 15)
        with sync_playwright() as pw:
            tone = os.path.join(tempfile.gettempdir(), 'pyr-tone-g.wav'); rw.make_tone(tone)
            br = pw.chromium.launch(executable_path=os.environ.get('CHROME') or None, args=['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream',
                '--use-file-for-fake-audio-capture=' + tone, '--autoplay-policy=no-user-gesture-required', '--no-sandbox', '--disable-3d-apis'])
            M = person(br, 'Дмитрий', BASE + '/', 'ru-RU')
            ok('язык по умолчанию английский, даже если телефон русский', S(M)['lang'] == 'en')
            M.select_option('#lang', 'ru'); M.click('#goRooms')
            wait(lambda: S(M)['isMaster'], 10); link = M.evaluate('window.__pyr.inviteLink()')
            ok('пригласивший передаёт свой язык в ссылке', link.endswith('&lang=ru'), link.split('?')[1][:4] + '…' + link[-8:])
            A = person(br, None, link, hz=430)
            ok('гость по ссылке видит приглашение на этом языке', S(A)['lang'] == 'ru' and 'пригласили' in A.inner_text('#gateLead').lower(), A.inner_text('#gateLead')[:40])
            A.fill('#name', 'Анна'); A.press('#name', 'Enter')
            ok('двое на связи', wait(lambda: all_up(M, 1) and all_up(A, 1), 25))
            ok('первый гость входит с открытым микрофоном', S(A)['micOn'] and not call(M, 'Анна')['micOff'])

            B = person(br, 'Борис', link, hz=560); B.click('#enter')
            ok('третий на связи со всеми', wait(lambda: all_up(M, 2) and all_up(A, 2) and all_up(B, 2), 25))
            ok('третий входит с закрытым микрофоном и видит, что делать', not S(B)['micOn'] and 'микрофон' in S(B)['hint'], S(B)['hint'][:50])
            ok('остальные видят, что микрофон закрыт', call(M, 'Борис')['micOff'] and wait(lambda: M.evaluate("[...document.querySelectorAll('.person.mute')].some(x => /Борис.*выключен/.test(x.getAttribute('aria-label')))"), 3))
            ok('закрытый микрофон никому не слышен', peak(M, 'Борис', 2) < 0.01)
            B.click('#hint')
            ok('нажал на подсказку — его слышат оба', S(B)['micOn'] and peak(M, 'Борис') > 0.02 and peak(A, 'Борис') > 0.02)
            ok('и он слышит обоих', peak(B, 'Дмитрий') > 0.02 and peak(B, 'Анна') > 0.02)

            C = person(br, 'Вера', link, hz=700); C.click('#enter')
            four = [M, A, B, C]
            ok('четверо: все шесть голосовых линий подняты', wait(lambda: all(all_up(p, 3) for p in four), 30), [len(S(p)['calls']) for p in four])
            ok('приглашать больше некуда — кнопка спрятана', M.evaluate("document.querySelector('#invite').hidden"))
            D = person(br, 'Пятый', link); D.click('#enter')
            ok('пятому вежливо отказано', wait(lambda: 'нет мест' in S(D)['hint'], 8), S(D)['hint'][:40]); D.context.close()
            ok('четверых это не задело', all(all_up(p, 3) and S(p)['rebuilds'] == 0 for p in four))

            tr = json.loads(M.evaluate("fetch('/api/tracks').then(r => r.text())")); long_ = next(t for t in tr if t['title'] == 'Long Track')
            M.evaluate("id => window.__pyr.send({ type: 'select', trackId: id })", long_['id'])
            ok('музыка у всех четверых', wait(lambda: all(S(p)['playing'] for p in four), 15)); time.sleep(3)
            o = [off(p) for p in four]
            ok('все четверо звучат вместе', max(o) - min(o) < 30, 'разброс %.1f мс' % (max(o) - min(o)))

            A.evaluate('window.__pyr.closeSocket()'); time.sleep(3)
            ok('у одного мигнула связь — никто ничего не заметил', all(all_up(p, 3) and S(p)['rebuilds'] == 0 and S(p)['playing'] for p in four))

            # своя громкость собеседника
            M.click('.person >> text=Анна'); M.evaluate("const r = document.querySelector('#personVol'); r.value = 30; r.oninput()")
            ok('громкость каждого голоса своя', abs(call(M, 'Анна')['volume'] - 0.3) < 0.01 and call(M, 'Борис')['volume'] == 1)
            M.keyboard.press('Escape'); ok('Esc закрывает окно', not M.evaluate("document.querySelector('#sheetBack').classList.contains('on')"))

            A.fill('#chatInput', 'Спасибо за вечер'); A.press('#chatInput', 'Enter'); time.sleep(.5)
            A.click('#exitBtn')
            text = wait(lambda: A.evaluate("document.querySelector('#sheetBack').classList.contains('on') && document.querySelector('#sheetBody').innerText"), 5) or ''
            ok('после выхода гость видит память о встрече', all(x in text for x in ('Анна', 'Дмитрий', 'Борис', 'Вера', 'Long Track', 'Спасибо за вечер')), text[:60].replace('\n', ' '))
            with A.expect_download() as dl: A.click('text=Сохранить файлом')
            saved = open(dl.value.path(), encoding='utf-8-sig').read()
            ok('и может сохранить её файлом', dl.value.suggested_filename.endswith('.txt') and 'Спасибо за вечер' in saved, dl.value.suggested_filename)
            ok('ушёл один — остальные продолжают', wait(lambda: all(all_up(p, 2) for p in (M, B, C)), 6) and all(S(p)['rebuilds'] == 0 for p in (M, B, C)))

            M.click('#transfer'); M.click('#sheetBody >> text=Борис')
            ok('роль передана выбранному', wait(lambda: S(B)['isMaster'] and not S(M)['isMaster'] and not S(C)['isMaster'], 5))
            B.click('.person >> text=Вера'); B.click('text=Убрать из комнаты')
            ok('одно нажатие ещё никого не убирает', S(C)['view'] == 'room')
            B.click('text=Нажмите ещё раз')
            ok('Мастер убрал участника', wait(lambda: S(C)['view'] == 'home', 5) and wait(lambda: len(S(M)['calls']) == 1, 5))
            C.goto(link); wait(lambda: C.evaluate('!!window.__pyr'), 10); C.click('#enter')
            ok('и по той же ссылке он не возвращается', wait(lambda: S(C)['view'] == 'home', 6)); C.context.close()

            # таймер: последние 20 секунд музыка стихает у всех одинаково, разговор остаётся
            B.evaluate("window.__pyr.send({ type: 'timer', minutes: 0.42 })")
            ok('таймер видят все', wait(lambda: 'музыка ещё' in M.inner_text('#sleep') and 'музыка ещё' in B.inner_text('#sleep'), 4), M.inner_text('#sleep'))
            t0 = time.time(); half = None
            while time.time() - t0 < 22 and not half:
                a, b = S(M)['fade'], S(B)['fade']
                if a < 0.35: half = (a, b)
                time.sleep(.3)
            ok('музыка стихает у обоих вместе', half and abs(half[0] - half[1]) < 0.12, half and '%.2f и %.2f' % half)
            ok('таймер кончился — музыка встала, голос остался', wait(lambda: not S(M)['playing'] and not S(B)['playing'], 20) and all_up(M, 1) and all_up(B, 1))
            B.click('#play'); wait(lambda: S(M)['playing'], 5); time.sleep(1.5)
            ok('снова «играть» — громкость полная', S(M)['fade'] > 0.95 and S(B)['fade'] > 0.95, '%.2f' % S(M)['fade'])

            # дослушали — следующий
            B.click('#timerBtn'); B.click('text=Включить следующий'); B.click('#sheetBody >> text=Закрыть')
            dur = B.evaluate('buffer.duration'); was = S(B)['trackId']
            B.evaluate("o => window.__pyr.send({ type: 'seek', offset: o })", dur - 4)
            ok('трек кончился — у обоих заиграл следующий', wait(lambda: S(M)['trackId'] != was and S(M)['playing'] and S(B)['playing'] and S(M)['trackId'] == S(B)['trackId'], 20), S(M)['trackId'])

            B.click('#exitBtn')
            ok('Мастер закрыл комнату — у гостя тоже итог встречи', wait(lambda: S(M)['view'] == 'home' and 'Борис' in M.evaluate("document.querySelector('#sheetBody').innerText"), 5))
            errs = sum((p.errs for p in (M, A, B)), [])
            ok('ошибок на страницах нет', not errs, errs[:3])
            br.close()
    finally:
        srv.terminate()
        for f in copied: os.remove(f)
    print('\nИТОГ: %d из %d' % (sum(rw.results), len(rw.results)))
    return 0 if all(rw.results) else 1

if __name__ == '__main__': sys.exit(main())
