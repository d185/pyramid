"""Живучесть: два настоящих Chromium, настоящий WebRTC, подставной микрофон.
Проверяются обрывы, из-за которых приложение «сбивалось»:

  — сеть сменилась молча (сокет-призрак): звонок жив, номер участника прежний;
  — сокет мигнул: музыка не прерывается и не перекачивается, чат не удваивается;
  — микрофон «кончился» (как после телефонного звонка): берётся заново, собеседник слышит;
  — соединение закрылось само: звонок собирается заново с любой стороны;
  — страницу перезагрузили: звонок поднимается сам;
  — вошёл без микрофона и без заглушки («только приём»), потом дал микрофон: его слышно;
  — Мастер пропал надолго и вернулся: музыка продолжается сама, голос возвращается;
  — лишний по той же ссылке получает отказ и никому не мешает (здесь мест два);
  — гость вышел кнопкой и вошёл снова.

  CHROME=/usr/bin/google-chrome TRACKS_FROM=папка_с_mp3 python3 test/resilience.py
Нужен Long Track.mp3 (test/make-long-mp3.mjs).
"""
import os, sys, time, json, shutil, subprocess, glob, tempfile, importlib.util
from playwright.sync_api import sync_playwright

HERE = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location('rw', os.path.join(HERE, 'real-webrtc.py'))
rw = importlib.util.module_from_spec(spec); spec.loader.exec_module(rw)
ROOT, BASE, S, wait, STATS = rw.ROOT, rw.BASE, rw.S, rw.wait, rw.STATS
ok = rw.ok
HOLD = 2500

def connected(p): return (S(p).get('iceState') in ('connected', 'completed'))
def both_connected(M, G, t=25): return wait(lambda: connected(M) and connected(G), t)

def voice(M, G, tag):
    """Голос в обе стороны: по счёту пакетов и по уровню на входе (путь значения не имеет)."""
    time.sleep(1.2)
    res = rw.listen_both(M, G, 4)
    for who, p, k in ((tag + ': гость слышит Мастера', G, 'G'), (tag + ': Мастер слышит гостя', M, 'M')):
        n, act, pin, pout, _ = res[k]; st = S(p)
        good = act / max(n, 1) >= 0.12 and pin > 0.02 and st['rxRate'] > 20      # слоги с паузами: «звучало» — не всё время
        ok(who, good, 'звучало %.0f%% замеров, пик %.2f, пакетов/с %.0f, путь %s' % (act / max(n, 1) * 100, pin, st['rxRate'], st['voiceRoute']))
        if not good: rw.dump(p, who)

def in_step(M, G):
    """Расхождение музыки между двумя устройствами, в секундах. Каждая сторона сама, одним
    замером, сравнивает свою позицию с часами комнаты; разница этих двух чисел и есть
    расхождение. Сравнивать позиции, снятые двумя отдельными запросами, нельзя: между
    запросами проходит до сотни миллисекунд."""
    a, b = S(M), S(G)
    if a['expected'] is None or b['expected'] is None: return 9.0
    return abs((a['musicPos'] - a['expected']) - (b['musicPos'] - b['expected']))

def start_music(M, G):
    t_ = rw.long_track(M)
    M.evaluate("id => window.__pyr.send({ type: 'select', trackId: id })", t_['id'])
    return wait(lambda: S(M)['playing'] and S(G)['playing'], 15)

def main():
    tdir = os.path.join(ROOT, 'tracks', 'meditations'); os.makedirs(tdir, exist_ok=True)
    copied = []
    for f in glob.glob(os.path.join(rw.FROM, '*.mp3')):
        dst = os.path.join(tdir, os.path.basename(f))
        if not os.path.exists(dst): shutil.copy(f, tdir); copied.append(dst)
    env = dict(os.environ, PORT=str(rw.PORT), MASTER_GRACE_MS='6000', PEER_HOLD_MS=str(HOLD), MAX_PEERS='2')
    srv = subprocess.Popen(['node', 'server.js'], cwd=ROOT, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    try:
        if not wait(lambda: subprocess.run(['curl', '-s', '-o', '/dev/null', '-w', '%{http_code}', BASE + '/'], capture_output=True).stdout == b'200', 15):
            print('сервер не поднялся'); return 1
        with sync_playwright() as pw:
            tone = os.path.join(tempfile.gettempdir(), 'pyr-tone.wav'); rw.make_tone(tone)
            br = pw.chromium.launch(executable_path=os.environ.get('CHROME') or None, args=[
                '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--use-file-for-fake-audio-capture=' + tone,
                '--autoplay-policy=no-user-gesture-required', '--no-sandbox'] + (['--disable-3d-apis'] if os.environ.get('NO3D') else []))

            # ================= 1. сеть сменилась молча: сокет-призрак =================
            c1, M, c2, G, room, both = rw.pair(br, tone)
            ok('пара соединилась', both)
            ok('музыка играет у обоих', start_music(M, G))
            for i, text in enumerate(('раз', 'два')): (M if i == 0 else G).evaluate("t => window.__pyr.send({ type: 'chat', text: t })", text)
            time.sleep(1)
            a0, b0 = S(M), S(G)
            G.evaluate('window.__pyr.freezeSocket()')            # сеть гостя «умерла»: сокет открыт, но немой
            seen_drop = False; t0 = time.time(); stopped = False
            while time.time() - t0 < 20:
                sm, sg = S(M), S(G)
                if not (connected(M) and connected(G)): seen_drop = True
                if not (sm['playing'] and sg['playing']): stopped = True
                time.sleep(0.5)
            a1, b1 = S(M), S(G)
            ok('призрак: гость сам заметил мёртвый сокет и переподключился', b1['sockDrops'] >= 1 and b1['sockOpen'], 'переподключений %d' % b1['sockDrops'])
            ok('призрак: номер гостя прежний', b1['selfId'] == b0['selfId'] and a1['otherId'] == a0['otherId'])
            ok('призрак: звонок ни разу не оборвался за 20 секунд', not seen_drop and a1['otherId'] and b1['otherId'],
               'Мастер %s / гость %s' % (a1['iceState'], b1['iceState']))
            ok('призрак: звонок не пересобирался', a1['callId'] == a0['callId'] and b1['callId'] == b0['callId'] and a1['rebuilds'] == 0 and b1['rebuilds'] == 0)
            ok('призрак: музыка не прерывалась', not stopped)
            ok('призрак: трек заново не качался', b1['loads'] == b0['loads'], 'загрузок %d → %d' % (b0['loads'], b1['loads']))
            ok('призрак: чат не удвоился', b1['chatCount'] == b0['chatCount'] == 2, '%d → %d' % (b0['chatCount'], b1['chatCount']))
            d = in_step(M, G)
            ok('призрак: музыка по-прежнему синхронна', d < 0.04, '%.0f мс' % (d * 1000))
            ok('призрак: надпись состояния вернулась к «играет»', S(G)['stateText'] in ('playing', 'играет'), S(G)['stateText'])
            voice(M, G, 'после призрака')

            # ================= 2. сокет Мастера мигнул =================
            a0 = S(M); b0 = S(G)
            M.evaluate('window.__pyr.closeSocket()')
            t0 = time.time(); stopped = False; dropped = False
            while time.time() - t0 < 6:
                if not (S(M)['playing'] and S(G)['playing']): stopped = True
                if not (connected(M) and connected(G)): dropped = True
                time.sleep(0.3)
            a1 = S(M); b1 = S(G)
            ok('сокет Мастера мигнул: он снова на связи и Мастер', a1['sockOpen'] and a1['isMaster'] and a1['selfId'] == a0['selfId'])
            ok('сокет Мастера мигнул: музыка у обоих не прерывалась', not stopped)
            ok('сокет Мастера мигнул: звонок не оборвался и не пересобирался', not dropped and a1['callId'] == a0['callId'] and b1['rebuilds'] == b0['rebuilds'], '%s, звонок %s → %s, пересборок %s → %s' % ('обрыв' if dropped else 'связь держалась', a0['callId'], a1['callId'], b0['rebuilds'], b1['rebuilds']))
            ok('сокет Мастера мигнул: гость не получал «Мастер пропал»', S(G)['view'] == 'room' and S(G)['playing'])

            # ================= 3. микрофон «кончился» =================
            r0 = S(G)['micRestarts']
            G.evaluate('window.__pyr.killMic()')
            ok('микрофон гостя кончился — взят заново сам', wait(lambda: S(G)['micRestarts'] > r0 and S(G)['micLive'], 8), 'перезахватов %d' % S(G)['micRestarts'])
            ok('микрофон вернулся без пересборки звонка', S(G)['callId'] == b1['callId'])
            voice(M, G, 'после потери микрофона')

            # ================= 4. соединение закрылось само =================
            for who, p in (('Мастера', M), ('гостя', G)):
                r0 = S(M)['rebuilds'] + S(G)['rebuilds']
                p.evaluate('primary().pc.close()')                     # браузер закрыл соединение за спиной приложения
                ok('соединение у %s закрылось — звонок поднят заново' % who, both_connected(M, G, 25) and S(M)['rebuilds'] + S(G)['rebuilds'] > r0,
                   'Мастер %s / гость %s' % (S(M)['iceState'], S(G)['iceState']))
                voice(M, G, 'после закрытия у ' + who)

            # ================= 5. гость перезагрузил страницу =================
            ok('музыка запущена заново (трек короткий)', start_music(M, G))
            old = S(G)['selfId']
            G.reload(); G.wait_for_function('window.__pyr'); G.click('#enter')
            ok('перезагрузка гостя: он снова в комнате под новым номером', wait(lambda: S(G)['view'] == 'room' and S(G)['selfId'] and S(G)['selfId'] != old, 10))
            ok('перезагрузка гостя: звонок поднялся сам', both_connected(M, G, 25))
            ok('перезагрузка гостя: музыка у него играет с нужного места', wait(lambda: S(G)['playing'] and in_step(M, G) < 0.04, 15), '%.0f мс' % (in_step(M, G) * 1000))
            voice(M, G, 'после перезагрузки')

            # ================= 6. гость вышел и вошёл снова =================
            G.click('#exitBtn')
            ok('гость вышел кнопкой — Мастер узнал сразу', wait(lambda: S(M)['otherId'] is None, 1.5), S(M)['otherId'])
            ok('Мастер остался в комнате, музыка играет', S(M)['view'] == 'room' and S(M)['playing'])
            G.goto(BASE + '/?room=' + room); G.wait_for_function('window.__pyr'); G.click('#enter')
            ok('гость вошёл снова — звонок есть', both_connected(M, G, 25))
            voice(M, G, 'после повторного входа')

            # ================= 7. третий лишний =================
            c3 = br.new_context(bypass_csp=True, permissions=['microphone'], viewport={'width': 420, 'height': 860})
            c3.add_init_script(rw.HOOK.replace('NAME', json.dumps('Третий'))); T = c3.new_page()
            T.goto(BASE + '/?room=' + room); T.wait_for_function('window.__pyr'); T.click('#enter')
            ok('третий по той же ссылке — отказ, он на главной', wait(lambda: S(T)['view'] == 'home', 45), S(T)['view'])
            time.sleep(1)
            ok('двое в комнате этого не заметили', connected(M) and connected(G) and S(M)['view'] == 'room' and S(G)['view'] == 'room' and S(M)['otherId'] == S(G)['selfId'])
            c3.close()

            # ================= 8. Мастер пропал надолго и вернулся =================
            ok('музыка запущена заново', start_music(M, G))
            time.sleep(2)
            M.evaluate('wantRoom = false; dropSocket()')         # телефон Мастера увели в другое приложение
            ok('Мастер пропал дольше ожидания — музыка у гостя встала', wait(lambda: not S(G)['playing'], HOLD / 1000 + 4))
            ok('гость ждёт в комнате', S(G)['view'] == 'room')
            M.evaluate('wantRoom = true; connect()')
            ok('Мастер вернулся и снова Мастер', wait(lambda: S(M)['sockOpen'] and S(M)['isMaster'], 8))
            ok('музыка продолжилась сама у обоих', wait(lambda: S(M)['playing'] and S(G)['playing'], 14))
            time.sleep(1.5)
            d = in_step(M, G)
            ok('после возврата музыка синхронна', d < 0.04, '%.0f мс' % (d * 1000))
            ok('музыка продолжилась с места остановки, а не с начала', S(M)['musicPos'] > 2.5, '%.1f с' % S(M)['musicPos'])
            ok('звонок после возврата поднялся', both_connected(M, G, 25))
            voice(M, G, 'после возврата Мастера')
            for n, p in (('Мастера', M), ('гостя', G)):
                errs = p.evaluate('window.__errs')
                ok('нет ошибок в консоли ' + n, not errs, errs[:2])
            c1.close(); c2.close()

            # ================= 9. вошёл без микрофона и без заглушки =================
            for attempt in range(2):
                cm = br.new_context(bypass_csp=True, permissions=['microphone'], viewport={'width': 420, 'height': 860})
                cm.add_init_script(rw.HOOK.replace('NAME', json.dumps('Мастер'))); M = cm.new_page()
                cg = br.new_context(bypass_csp=True, permissions=['microphone'], viewport={'width': 420, 'height': 860})
                cg.add_init_script(rw.HOOK.replace('NAME', json.dumps('Гость')))
                # первый запрос микрофона отклоняется, как если бы гость нажал «Не разрешать»
                cg.add_init_script("""(() => { const g = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices); let n = 0;
                    navigator.mediaDevices.getUserMedia = c => (++n === 1 ? Promise.reject(Object.assign(new Error('no'), { name: 'NotAllowedError' })) : g(c)); })();""")
                G = cg.new_page()
                M.goto(BASE + '/'); M.wait_for_function('window.__pyr'); M.click('[data-style="green"]')
                room = wait(lambda: M.evaluate("new URL(location).searchParams.get('room')"), 10)
                G.goto(BASE + '/?room=' + room); G.wait_for_function('window.__pyr')
                G.evaluate('silentTrack = () => null')           # и заглушку собрать не удалось
                G.click('#enter')
                ok('без микрофона и заглушки (%d): соединение собралось' % (attempt + 1), both_connected(M, G, 25),
                   'гость — %s' % ('вызывающий' if S(G)['selfId'] < (S(G)['otherId'] or '') else 'отвечающий'))
                ok('без микрофона (%d): плашка говорит, что его не слышно' % (attempt + 1), 'icro' in S(G)['hint'] or 'икрофон' in S(G)['hint'], S(G)['hint'])
                G.evaluate('window.__pyr.setMic(true)')
                time.sleep(2.5)
                voice(M, G, 'микрофон дали позже (%d)' % (attempt + 1))
                cm.close(); cg.close()
            br.close()
    finally:
        srv.terminate()
        for f in copied:                      # убираем только свои тестовые треки
            try: os.remove(f)
            except OSError: pass
    print('\nИТОГ: %d из %d' % (sum(rw.results), len(rw.results)))
    return 0 if all(rw.results) else 1

if __name__ == '__main__':
    sys.exit(main())
