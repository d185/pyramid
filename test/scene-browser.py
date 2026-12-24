"""Комната в настоящем Chromium: графические контексты, потеря контекста, оба способа шума.

  CHROME=/usr/bin/google-chrome python3 test/scene-browser.py [папка_для_снимков]

Проверяется:
  — за 12 секунд в комнате не создаётся новых графических контекстов (раньше — по одному
    в секунду, и Chrome на Android отбирал контекст у комнаты);
  — потеря контекста: комната собирается заново, вместо чёрного экрана — застывший кадр;
  — третья потеря за минуту: комната остаётся застывшим кадром и больше не дёргается;
  — шум «решёткой» (?stone=new) и формулой (?stone=old) дают живую, не чёрную картинку.
Снимки обоих вариантов кладутся в папку — их стоит сравнить глазами.
"""
import os, sys, time, json, subprocess
from playwright.sync_api import sync_playwright

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..'))
PORT = int(os.environ.get('PORT', '8072'))
BASE = 'http://localhost:%d' % PORT
OUT = sys.argv[1] if len(sys.argv) > 1 else '/tmp'
results = []

def ok(name, cond, note=''):
    results.append(bool(cond))
    print(('✓ ' if cond else '✗ ') + name + (' — ' + str(note) if note != '' else ''), flush=True)

def wait(fn, timeout=20, step=0.25):
    t = time.time()
    while time.time() - t < timeout:
        try:
            v = fn()
            if v: return v
        except Exception:
            pass
        time.sleep(step)
    return None

HOOK = """
(() => {
  window.__ctx = 0; window.__gl = [];
  const G = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (type, ...a) {
    const c = G.call(this, type, ...a);
    if (c && /webgl/.test(String(type)) && !this.__counted) { this.__counted = true; window.__ctx++; if (this.id === 'gl') window.__gl.push(c); }
    return c;
  };
  window.__errs = [];
  addEventListener('error', e => window.__errs.push(String(e.message)));
  localStorage.setItem('pyr-name', 'Проба');
})();
"""

BRIGHT = """() => new Promise(res => {
  const c = document.querySelector('#gl'); requestAnimationFrame(() => {
    const t = document.createElement('canvas'); t.width = 64; t.height = 64;
    const x = t.getContext('2d'); x.drawImage(c, 0, 0, 64, 64);
    const d = x.getImageData(0, 0, 64, 64).data; let s = 0, g = 0, r = 0;
    for (let i = 0; i < d.length; i += 4) { s += d[i] + d[i + 1] + d[i + 2]; g += d[i + 1]; r += d[i]; }
    res({ mean: s / (d.length / 4) / 3, green: g / (d.length / 4), red: r / (d.length / 4) });
  });
})"""

def enter(br, query=''):
    c = br.new_context(bypass_csp=True, permissions=['microphone'], viewport={'width': 412, 'height': 880}, device_scale_factor=2)
    c.add_init_script(HOOK)
    p = c.new_page()
    p.goto(BASE + '/' + query); p.wait_for_function('window.__pyr')
    p.click('[data-style="green"]')
    wait(lambda: p.evaluate("window.__pyr.state().view") == 'room', 10)
    wait(lambda: p.evaluate("window.Scene.stats().builds") >= 1, 20)
    time.sleep(2.5)
    return c, p

def main():
    env = dict(os.environ, PORT=str(PORT))
    srv = subprocess.Popen(['node', 'server.js'], cwd=ROOT, env=env, stdout=subprocess.DEVNULL, stderr=subprocess.STDOUT)
    try:
        wait(lambda: subprocess.run(['curl', '-s', '-o', '/dev/null', '-w', '%{http_code}', BASE + '/'], capture_output=True).stdout == b'200', 15)
        with sync_playwright() as pw:
            br = pw.chromium.launch(executable_path=os.environ.get('CHROME') or None, args=[
                '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required',
                '--no-sandbox', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'])

            # ---- контексты ----
            c, p = enter(br)
            ok('трёхмерная комната поднялась', p.evaluate("window.Scene.supported() && window.Scene.stats().builds >= 1"), p.evaluate("JSON.stringify(window.Scene.stats())"))
            n0 = p.evaluate('window.__ctx')
            p.click('#diagBtn')                       # панель открыта — самый тяжёлый случай
            time.sleep(12)
            n1 = p.evaluate('window.__ctx')
            ok('за 12 секунд с открытой панелью новых контекстов нет', n1 == n0, 'было %d, стало %d' % (n0, n1))
            ok('всего контекстов на странице не больше трёх', n1 <= 3, n1)
            ok('контекст комнаты ни разу не терялся', p.evaluate("window.Scene.stats().lost") == 0)
            ok('в диагностике есть строка о комнате', p.evaluate("document.querySelector('#diag').textContent.length > 50"))
            p.click('#diagBtn')

            # ---- потеря контекста ----
            b0 = p.evaluate("window.Scene.stats().builds")
            ok('снимок последнего кадра готов', wait(lambda: p.evaluate("!!document.querySelector('#glStill').getAttribute('src')"), 8))
            p.evaluate("window.__ext = window.__gl[0].getExtension('WEBGL_lose_context'); window.__ext.loseContext()")
            ok('контекст потерян — показан застывший кадр, а не чёрный экран',
               wait(lambda: p.evaluate("document.querySelector('#glStill').classList.contains('on')"), 3))
            p.evaluate("window.__ext.restoreContext()")
            ok('комната собралась заново', wait(lambda: p.evaluate("window.Scene.stats().builds") > b0, 15),
               p.evaluate("JSON.stringify(window.Scene.stats())"))
            ok('застывший кадр убран, идёт живая картинка',
               wait(lambda: not p.evaluate("document.querySelector('#glStill').classList.contains('on')"), 8))
            time.sleep(1)
            b = p.evaluate(BRIGHT)
            ok('после возврата картинка не чёрная', b['mean'] > 6, 'средняя яркость %.1f' % b['mean'])
            for i in range(2):
                p.evaluate("window.__ext.loseContext()"); time.sleep(0.4)
                p.evaluate("window.__ext.restoreContext()"); time.sleep(1.5 if i == 0 else 0.6)
            st = json.loads(p.evaluate("JSON.stringify(window.Scene.stats())"))
            ok('три потери за минуту — комната остаётся застывшим кадром', st['frozen'] and p.evaluate("document.querySelector('#glStill').classList.contains('on')"), st)
            ok('ошибок на странице нет', not p.evaluate('window.__errs'), p.evaluate('window.__errs')[:2])
            p.click('#exitBtn'); time.sleep(0.5)
            ok('после выхода застывший кадр убран', not p.evaluate("document.querySelector('#glStill').classList.contains('on')"))
            c.close()

            # ---- два способа шума ----
            for mode in ('old', 'new'):
                c, p = enter(br, '?stone=' + mode)
                st = json.loads(p.evaluate("JSON.stringify(window.Scene.stats())"))
                b = p.evaluate(BRIGHT)
                ok('камень «%s»: комната нарисована (решётка: %s)' % (mode, st['lattice']),
                   st['lattice'] == (mode == 'new') and b['mean'] > 6 and b['green'] > b['red'] * 0.9,
                   'яркость %.1f, зелёный %.1f, красный %.1f' % (b['mean'], b['green'], b['red']))
                p.screenshot(path=os.path.join(OUT, 'room-%s.png' % mode))
                # сам камень, без комнаты: так виднее разница рисунка
                p.evaluate("""() => { const c = window.Scene.image('green', 512, 512); c.id = 'probe';
                    c.style.cssText = 'position:fixed;left:0;top:0;z-index:9999;width:412px;height:412px'; document.body.appendChild(c); }""")
                p.locator('#probe').screenshot(path=os.path.join(OUT, 'stone-%s.png' % mode))
                ok('камень «%s»: ошибок нет' % mode, not p.evaluate('window.__errs'), p.evaluate('window.__errs')[:2])
                c.close()
            br.close()
    finally:
        srv.terminate()
    print('\nИТОГ: %d из %d' % (sum(results), len(results)))
    return 0 if all(results) else 1

if __name__ == '__main__':
    sys.exit(main())
