'use strict';
/* Оглавление трека: где в файле начинается каждый кусок в 20 секунд.
   Раньше телефон строил его сам и для этого качал трек подряд с начала. Гость,
   вошедший на десятой минуте, и Мастер, перемотавший вперёд, получали надпись
   «играет» и тишину: нужного места ещё не было. Теперь сервер разбирает файл
   один раз и отдаёт сразу любой кусок — готовый маленький mp3 или aac.
   Заодно по кускам играет и m4a (записи с айфона, медитации): целиком получас
   занимал в памяти телефона около 700 МБ, и Safari закрывал страницу. */
const fs = require('fs');
const Chunker = require('./public/chunker.js');

const CHUNK_SEC = 20, PRE = 40;                 // те же числа, что в public/app.js

/* ---------- m4a: таблицы с размерами и местами кадров AAC ---------- */
function boxes(b, from, to) {
  const out = [];
  while (from + 8 <= to) {
    let size = b.readUInt32BE(from), head = 8;
    const type = b.toString('latin1', from + 4, from + 8);
    if (size === 1 && from + 16 <= to) { size = Number(b.readBigUInt64BE(from + 8)); head = 16; }
    else if (size === 0) size = to - from;
    if (size < head || from + size > to) break;
    out.push({ type, at: from + head, end: from + size });
    from += size;
  }
  return out;
}
const child = (b, box, type) => box && boxes(b, box.at, box.end).find(x => x.type === type);
const path_ = (b, box, ...names) => names.reduce((x, n) => child(b, x, n), box);

/* esds → настройки кодека (AudioSpecificConfig) */
function aacConfig(b, at, end) {
  let i = at + 4;                               // версия и флаги
  const len = () => { let n = 0, c; do { c = b[i++]; n = (n << 7) | (c & 127); } while (c & 128 && i < end); return n; };
  if (b[i++] !== 3) return null; len(); i += 2; const fl = b[i++];
  if (fl & 128) i += 2; if (fl & 64) i += b[i] + 1; if (fl & 32) i += 2;
  if (b[i++] !== 4) return null; len(); if (b[i] !== 0x40) return null; i += 13;
  if (b[i++] !== 5) return null; const n = len(); if (n < 2 || i + n > end) return null;
  const aot = b[i] >> 3, freq = ((b[i] & 7) << 1) | (b[i + 1] >> 7), ch = (b[i + 1] >> 3) & 15, short_ = (b[i + 1] >> 2) & 1;
  // только обычный AAC-LC с кадром 1024; остальное телефон расшифрует целиком сам
  if (aot !== 2 || freq > 12 || ch < 1 || ch > 2 || short_) return null;
  // SBR, объявленный хвостом (HE-AAC): кадр звучит вдвое длиннее — сюда не берём
  if (n >= 5 && ((b[i + 2] << 3) | (b[i + 3] >> 5)) === 0x2b7 && (b[i + 3] & 31) === 5 && (b[i + 4] & 128)) return null;
  return { freq, ch };
}
const RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];

function parseM4a(b) {
  const moov = boxes(b, 0, b.length).find(x => x.type === 'moov');
  if (!moov) return null;
  for (const trak of boxes(b, moov.at, moov.end).filter(x => x.type === 'trak')) {
    const mdia = child(b, trak, 'mdia'), hdlr = child(b, mdia, 'hdlr');
    if (!hdlr || b.toString('latin1', hdlr.at + 8, hdlr.at + 12) !== 'soun') continue;
    const stbl = path_(b, mdia, 'minf', 'stbl'), stsd = child(b, stbl, 'stsd');
    if (!stsd) return null;
    const mp4a = boxes(b, stsd.at + 8, stsd.end)[0];
    if (!mp4a || mp4a.type !== 'mp4a') return null;
    const ver = b.readUInt16BE(mp4a.at + 8), inner = { at: mp4a.at + 28 + (ver === 1 ? 16 : ver === 2 ? 36 : 0), end: mp4a.end };
    const esds = child(b, inner, 'esds') || path_(b, inner, 'wave', 'esds');
    const cfg = esds && aacConfig(b, esds.at, esds.end);
    const stsz = child(b, stbl, 'stsz'), stsc = child(b, stbl, 'stsc'), co = child(b, stbl, 'stco') || child(b, stbl, 'co64');
    if (!cfg || !stsz || !stsc || !co) return null;
    const fixed = b.readUInt32BE(stsz.at + 4), n = b.readUInt32BE(stsz.at + 8);
    if (!n || n > 5e6 || (!fixed && stsz.at + 12 + n * 4 > stsz.end)) return null;
    const offs = new Float64Array(n), sizes = new Uint32Array(n), wide = co.type === 'co64';
    const runs = b.readUInt32BE(stsc.at + 4), groups = b.readUInt32BE(co.at + 4);
    // числа в файле может написать кто угодно: таблицы не длиннее самого файла, номера групп только растут
    if (stsc.at + 8 + runs * 12 > stsc.end || co.at + 8 + groups * (wide ? 8 : 4) > co.end) return null;
    let s = 0;
    for (let r = 0; r < runs && s < n; r++) {
      const first = b.readUInt32BE(stsc.at + 8 + r * 12), per = b.readUInt32BE(stsc.at + 12 + r * 12);
      const next = r + 1 < runs ? b.readUInt32BE(stsc.at + 8 + (r + 1) * 12) : groups + 1;
      if (!per || first < 1 || next <= first || next > groups + 1) return null;
      for (let g = first; g < next && s < n; g++) {
        let o = wide ? Number(b.readBigUInt64BE(co.at + 8 + (g - 1) * 8)) : b.readUInt32BE(co.at + 8 + (g - 1) * 4);
        for (let k = 0; k < per && s < n; k++, s++) {
          const z = fixed || b.readUInt32BE(stsz.at + 12 + s * 4);
          offs[s] = o; sizes[s] = z; o += z;
          if (o > b.length || z > 8184) return null;
        }
      }
    }
    if (s < n) return null;
    return { kind: 'aac', frames: n, spf: 1024, sampleRate: RATES[cfg.freq], duration: n * 1024 / RATES[cfg.freq], offs, sizes, cfg };
  }
  return null;
}

/* кадры [from, to) с заголовками ADTS — такой кусок расшифрует любой браузер */
function adts(raw, base, ix, from, to) {
  let total = 0; for (let i = from; i < to; i++) total += ix.sizes[i] + 7;
  const out = Buffer.alloc(total), { freq, ch } = ix.cfg;
  let w = 0;
  for (let i = from; i < to; i++) {
    const len = ix.sizes[i] + 7, src = ix.offs[i] - base;
    out[w] = 0xFF; out[w + 1] = 0xF1; out[w + 2] = (1 << 6) | (freq << 2) | (ch >> 2);
    out[w + 3] = ((ch & 3) << 6) | (len >> 11); out[w + 4] = (len >> 3) & 255; out[w + 5] = ((len & 7) << 5) | 31; out[w + 6] = 0xFC;
    raw.copy(out, w + 7, src, src + ix.sizes[i]); w += len;
  }
  return out;
}

/* ---------- оглавления в памяти: разбираем файл один раз ---------- */
const cache = new Map();
function build(buf) {
  if (buf.toString('latin1', 4, 8) === 'ftyp') return parseM4a(buf);
  const p = Chunker.parse(buf);
  if (!p || p.frames <= 10) return null;
  return { kind: 'mp3', frames: p.frames, spf: p.spf, sampleRate: p.sampleRate, duration: p.duration, offs: Uint32Array.from(p.offs) };
}
function indexOf(file, st) {
  const ver = st.size + ':' + st.mtimeMs;
  let e = cache.get(file);
  if (e && e.ver === ver) return e.p;
  e = { ver, p: fs.promises.readFile(file).then(b => {
    let ix = null; try { ix = build(b); } catch (er) { console.log('трек не разобран:', file, er.message); }
    if (ix) ix.plan = Chunker.plan(ix, CHUNK_SEC, PRE);
    return ix;
  }) };
  e.p.catch(() => cache.delete(file));
  cache.set(file, e);
  if (cache.size > 300) cache.delete(cache.keys().next().value);
  return e.p;
}
const meta = ix => ix ? { v: 1, kind: ix.kind, frames: ix.frames, spf: ix.spf, sampleRate: ix.sampleRate, duration: ix.duration, plan: ix.plan.map(c => [c.from, c.to]) } : { v: 1, whole: true };

/* what: номер куска или «с-по» — короткий отрывок по кадрам, для калибровки */
async function chunk(file, ix, what) {
  let c = ix.plan[+what];
  const m = /^(\d{1,7})-(\d{1,7})$/.exec(what);
  if (m && +m[2] > +m[1] && +m[2] - m[1] <= 400) c = { from: +m[1], to: Math.min(+m[2], ix.frames) };
  if (!c || c.to <= c.from) return null;
  let a = ix.offs[c.from], z;
  if (ix.kind === 'mp3') z = ix.offs[c.to];
  else { a = Infinity; z = 0; for (let i = c.from; i < c.to; i++) { a = Math.min(a, ix.offs[i]); z = Math.max(z, ix.offs[i] + ix.sizes[i]); } }
  if (z - a > 32e6) return null;
  const fh = await fs.promises.open(file, 'r');
  try {
    const b = Buffer.alloc(z - a); await fh.read(b, 0, b.length, a);
    return ix.kind === 'mp3' ? b : adts(b, a, ix, c.from, c.to);
  } finally { await fh.close(); }
}
module.exports = { indexOf, meta, chunk, build, CHUNK_SEC, PRE };
