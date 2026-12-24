'use strict';
/*
 * Встреча: кто в комнате, таймер музыки и память о разговоре.
 * Файл загружается последним и берёт готовое из music.js, voice.js и app.js.
 */

/* ---------- шторка снизу: одна на все случаи ---------- */
let sheetBack = null, sheetId = '';         // куда вернуть фокус и что открыто
function openSheet(id, title, build) {
  const body = $('#sheetBody');
  if (!$('#sheetBack').classList.contains('on')) sheetBack = document.activeElement;
  sheetId = id; body.textContent = '';
  $('#sheetTitle').textContent = title;
  build(body);
  $('#sheetBack').classList.add('on');
  const first = body.querySelector('button,input'); if (first) first.focus({ preventScroll: true });
}
function closeSheet() {
  if (!sheetId) return;
  sheetId = ''; $('#sheetBack').classList.remove('on');
  if (sheetBack && sheetBack.isConnected) sheetBack.focus({ preventScroll: true });
}
$('#sheetBack').onclick = e => { if (e.target === $('#sheetBack')) closeSheet(); };

const make = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };
function opt(parent, text, fn, cls) {
  const b = make('button', 'opt' + (cls ? ' ' + cls : ''), text); b.type = 'button'; b.onclick = fn; parent.appendChild(b); return b;
}
/* Esc закрывает верхнее открытое окно */
document.addEventListener('keydown', e => {
  if (e.key !== 'Escape') return;
  if (sheetId) return closeSheet();
  for (const id of ['#inviteBack', '#libSheet', '#stylePop', '#diagSheet']) if ($(id).classList.contains('on')) { $(id).classList.remove('on'); return; }
  document.querySelectorAll('.pop.on').forEach(p => p.classList.remove('on')); closeDrops();
});

/* ---------- кто в комнате ---------- */
/* Кнопка на каждого собеседника: кто это, слышно ли его, говорит ли он сейчас. */
function renderPeople() {
  const box = $('#people');
  for (const el of [...box.children]) if (!calls.has(el.dataset.id)) el.remove();
  for (const c of calls.values()) {
    let el = [...box.children].find(x => x.dataset.id === c.id);
    if (!el) {
      el = make('button', 'person'); el.type = 'button'; el.dataset.id = c.id;
      el.append(make('span', 'ava'), make('span', 'nm'), make('span', 'st'));
      el.onclick = () => personSheet(c.id);
      box.appendChild(el);
    }
    const state = c.state(), quiet = state === 'on' && c.muted;
    const note = state !== 'on' ? t('person.' + state) : quiet ? t('person.muted') : '';
    const cls = 'person ' + state + (c.id === masterId ? ' master' : '') + (quiet ? ' mute' : '') + (state === 'on' && (c.speaking || c.netLevel > 0.04) ? ' talk' : '');
    if (el.className !== cls) el.className = cls;
    const [ava, nm, st] = el.children;
    const letter = (c.name || '?').trim().slice(0, 1).toUpperCase();
    if (ava.textContent !== letter) ava.textContent = letter;
    if (nm.textContent !== c.name) nm.textContent = c.name;
    if (st.textContent !== note) st.textContent = note;
    const label = c.name + (c.id === masterId ? ', ' + t('person.master') : '') + ', ' + (note || t('person.on'));
    if (el.getAttribute('aria-label') !== label) el.setAttribute('aria-label', label);
  }
  $('#micOn').classList.toggle('talk', micOn && selfSpeaking);
}
setInterval(() => { if (calls.size || $('#people').children.length) renderPeople(); }, 500);

function personSheet(id) {
  const c = calls.get(id); if (!c) return;
  openSheet('person', c.name, body => {
    const state = c.state();
    body.appendChild(make('p', 'note', [c.id === masterId ? t('person.master') : '', state !== 'on' ? t('person.' + state) : c.muted ? t('person.muted') : t('person.on')].filter(Boolean).join(', ')));
    const l = make('label', 'lbl', t('person.volume')), r = make('input');
    r.type = 'range'; r.min = 0; r.max = 150; r.value = Math.round(c.volume * 100); r.id = 'personVol'; l.htmlFor = 'personVol';
    r.oninput = () => c.setVolume(+r.value / 100);
    body.append(l, r);
    if (isMaster) {
      opt(body, t('person.make'), () => { wsSend({ type: 'transfer', id }); closeSheet(); });
      let sure = false;
      const b = opt(body, t('person.remove'), () => {
        if (!sure) { sure = true; b.textContent = t('person.sure'); setTimeout(() => { sure = false; if (b.isConnected) b.textContent = t('person.remove'); }, 4000); return; }
        wsSend({ type: 'kick', id }); closeSheet();
      }, 'danger');
    }
    opt(body, t('person.close'), closeSheet, 'close');
  });
}
/* Гость один — роль переходит сразу. Гостей несколько — спрашиваем, кому. */
ui.transfer.onclick = () => {
  const list = [...calls.values()].filter(c => !c.away);
  if (list.length < 2) { wsSend({ type: 'transfer', id: list[0] && list[0].id }); return; }
  openSheet('transfer', t('person.pick'), body => {
    list.forEach(c => opt(body, c.name, () => { wsSend({ type: 'transfer', id: c.id }); closeSheet(); }));
    opt(body, t('person.close'), closeSheet, 'close');
  });
};

/* ---------- таймер музыки ---------- */
/* Время окончания одно на всех и считается по общим часам, поэтому музыка стихает
   у всех одновременно, даже если у кого-то в этот миг пропала связь. */
const FADE_OUT = 20000;
let sleepAt = 0, afterMode = 'stop';
function setSleep(at, done) {
  sleepAt = at || 0;
  if (done) toast(t('timer.done'));
  renderSleep();
  if (sheetId === 'timer') timerSheet();
}
function renderSleep() {
  const left = sleepAt ? Math.max(0, sleepAt - now()) : 0;
  const s = !left ? '' : t('timer.left', { t: left > 90000 ? t('timer.min', { n: Math.ceil(left / 60000) }) : fmt(left / 1000) });
  if ($('#sleep').textContent !== s) $('#sleep').textContent = s;
  $('#timerBtn').classList.toggle('on', !!left || afterMode !== 'stop');
  if (!fadeGain || !actx) return;
  /* Время вышло, а команда «пауза» ещё в пути или связи нет — встаём сами.
     Иначе после плавного угасания музыка вернулась бы на полную громкость. */
  if (sleepAt && !left && (playing || starting)) {
    const at = musicPos(); stopSource(); loadToken++;
    serverOffset = pos = roomPlay.offset = at; roomPlay.playing = false; setState('state.paused');
    return;
  }
  const goal = left && playing ? Math.min(1, left / FADE_OUT) : 1;
  // слух воспринимает громкость не прямо, а по кривой: квадрат даёт ровное угасание
  fadeGain.gain.setTargetAtTime(goal * goal, actx.currentTime, goal === 1 ? 0.05 : 0.25);
}
setInterval(renderSleep, 500);

function timerSheet() {
  openSheet('timer', t('timer.title'), body => {
    const picks = (items, current, pick) => {
      const box = make('div', 'picks'); box.setAttribute('role', 'group');
      items.forEach(([v, name]) => {
        const b = make('button', 'pick', name); b.type = 'button'; b.dataset.v = v;
        b.setAttribute('aria-pressed', String(v === current)); b.onclick = () => pick(v); box.appendChild(b);
      });
      body.appendChild(box);
    };
    body.appendChild(make('p', 'note', t('timer.note')));
    const left = sleepAt ? Math.ceil((sleepAt - now()) / 60000) : 0;
    const steps = [10, 20, 30, 45, 60];
    picks([[0, t('timer.off')], ...steps.map(n => [n, t('timer.min', { n })])], sleepAt ? steps.find(n => n >= left) : 0,
      v => { wsSend({ type: 'timer', minutes: v }); if (v) closeSheet(); });
    body.appendChild(make('span', 'lbl', t('after.title')));
    picks([['stop', t('after.stop')], ['next', t('after.next')], ['one', t('after.one')]], afterMode, v => wsSend({ type: 'after', mode: v }));
    opt(body, t('person.close'), closeSheet, 'close');
  });
}
$('#timerBtn').onclick = timerSheet;

/* ---------- память о встрече ---------- */
/* Пока идёт встреча, страница помнит, кто был, что звучало и что написали. На сервере
   этого нет. После выхода человек сам решает: отправить себе, сохранить или закрыть.
   Черновик лежит в памяти вкладки: телефон может перезагрузить страницу посреди встречи. */
let diary = null;
function diaryOpen() {
  let old = null; try { old = JSON.parse(sessionStorage.getItem('pyr-diary')); } catch (e) { }
  diary = old && old.room === roomId && Date.now() - old.start < 12 * 3600e3 ? old : { room: roomId, start: Date.now(), people: [], tracks: [], msgs: [] };
}
function diaryKeep() { try { sessionStorage.setItem('pyr-diary', JSON.stringify(diary)); } catch (e) { } }
function diaryPeople(names) { if (diary) { names.forEach(n => { if (!diary.people.includes(n)) diary.people.push(n); }); diaryKeep(); } }
function diaryTrack(title) {
  if (!diary || !title || (diary.tracks.length && diary.tracks[diary.tracks.length - 1].title === title)) return;
  diary.tracks.push({ at: Date.now(), title }); diaryKeep();
}
function diaryMsg(m) {
  if (!diary || m.sys || diary.msgs.some(x => x.at === m.at && x.text === m.text)) return;      // история приходит повторно при каждом возврате
  diary.msgs.push({ at: m.at || Date.now(), from: m.from, text: m.text }); if (diary.msgs.length > 500) diary.msgs.shift(); diaryKeep();
}
function diaryText(d, end) {
  const hm = x => new Date(x).toLocaleTimeString(lang, { hour: '2-digit', minute: '2-digit' });
  const out = ['Pyramid, ' + new Date(d.start).toLocaleDateString(lang, { day: 'numeric', month: 'long', year: 'numeric' }) + ', ' + hm(d.start) + '–' + hm(end)
    + ' (' + t('diary.min', { n: Math.max(1, Math.round((end - d.start) / 60000)) }) + ')'];
  const me = localStorage.getItem('pyr-name');
  if (d.people.length) out.push(t('diary.with') + ': ' + [me, ...d.people].filter(Boolean).join(', '));
  if (d.tracks.length) out.push('', t('diary.music') + ':', ...d.tracks.map(x => hm(x.at) + '  ' + x.title));
  if (d.msgs.length) out.push('', t('diary.chat') + ':', ...d.msgs.map(x => hm(x.at) + '  ' + x.from + ': ' + x.text));
  return out.join('\n');
}
function diaryClose(show) {
  const d = diary; diary = null;
  try { sessionStorage.removeItem('pyr-diary'); } catch (e) { }
  if (!d || !show || (!d.people.length && !d.msgs.length)) return;      // был один и молчал — вспоминать нечего
  const end = Date.now(), text = diaryText(d, end);
  openSheet('diary', t('diary.title'), body => {
    const box = make('div', 'dia');
    const [head, ...rest] = text.split('\n\n');
    box.appendChild(make('div', '', head));
    rest.forEach(part => {
      const [h, ...lines] = part.split('\n'), div = make('div');
      div.appendChild(make('b', '', h.replace(/:$/, '')));
      lines.forEach(l => div.appendChild(make('div', '', l))); box.appendChild(div);
    });
    body.append(box, make('p', 'note', t('diary.note')));
    const name = 'Pyramid ' + new Date(d.start - new Date(d.start).getTimezoneOffset() * 60000).toISOString().slice(0, 10) + '.txt';
    if (navigator.share) opt(body, t('diary.share'), () => navigator.share({ title: name, text }).catch(() => { }));
    const mail = make('a', 'opt', t('diary.mail'));
    // длинное письмо почтовая программа по ссылке не примет
    const short = text.length > 1500 ? text.slice(0, 1500) + '\n' + t('diary.cut') : text;
    mail.href = 'mailto:?subject=' + encodeURIComponent(name.replace('.txt', '')) + '&body=' + encodeURIComponent(short.replace(/\n/g, '\r\n'));
    body.appendChild(mail);
    opt(body, t('diary.save'), () => {
      const a = make('a'), u = URL.createObjectURL(new Blob(['\ufeff' + text.replace(/\n/g, '\r\n')], { type: 'text/plain;charset=utf-8' }));
      a.href = u; a.download = name; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(u), 10000);
      toast(t('diary.saved'));
    });
    opt(body, t('diary.close'), closeSheet, 'close');
  });
}
