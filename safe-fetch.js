'use strict';
/* Скачивание трека по чужой ссылке — без доступа внутрь.
   Прежняя проверка смотрела только на текст адреса. Её обходили имя, которое
   указывает на внутренний адрес, и перенаправление с внешнего сайта внутрь.
   Здесь проверяется настоящий IP, на который пойдёт соединение, и на каждом
   перенаправлении заново. Размер считается по ходу: файл не лежит в памяти. */
const http = require('http');
const https = require('https');
const dns = require('dns');
const net = require('net');
const fs = require('fs');

const blocked = new net.BlockList();
[['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
 ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
 ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4]].forEach(([a, n]) => blocked.addSubnet(a, n, 'ipv4'));
/* у IPv6 наружу смотрит только 2000::/3, всё остальное — служебное */
const world6 = new net.BlockList();
world6.addSubnet('2000::', 3, 'ipv6');
[['2001:db8::', 32], ['2002::', 16], ['2001::', 32]].forEach(([a, n]) => blocked.addSubnet(a, n, 'ipv6'));

function isPublicIp(ip) {
  const v = net.isIP(ip);
  if (v === 4) return !blocked.check(ip, 'ipv4');
  if (v === 6) return world6.check(ip, 'ipv6') && !blocked.check(ip, 'ipv6');
  return false;
}

const fail = (code, message) => Object.assign(new Error(message), { code });

/* Подключаемся ровно к тому адресу, который проверили */
function guardedLookup(resolve) {
  return (host, opts, cb) => resolve(host, { all: true }, (err, list) => {
    if (err) return cb(err);
    if (!list.length || !list.every(x => isPublicIp(x.address))) return cb(fail(400, 'такой адрес недоступен'));
    if (opts && opts.all) return cb(null, list);
    cb(null, list[0].address, list[0].family);
  });
}

function checkUrl(raw) {
  let u;
  try { u = new URL(raw); } catch (e) { throw fail(400, 'это не ссылка'); }
  if (!/^https?:$/.test(u.protocol)) throw fail(400, 'нужна ссылка http или https');
  if (u.port && !['80', '443'].includes(u.port)) throw fail(400, 'такой адрес недоступен');
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(host) && !isPublicIp(host)) throw fail(400, 'такой адрес недоступен');
  u.username = u.password = '';
  // ссылка «поделиться» из Dropbox открывает страницу, а не файл; dl=1 отдаёт сам файл
  if (/(^|\.)dropbox\.com$/.test(u.hostname)) u.searchParams.set('dl', '1');
  return u;
}

/* Скачать raw в файл dest. Вернёт { type, url }; ошибка несёт code для ответа. */
function download(raw, dest, opts) {
  const o = Object.assign({ max: 80e6, hops: 5, idleMs: 20000, totalMs: 180000, resolve: dns.lookup }, opts);
  return new Promise((done, bad) => {
    let req = null, out = null, over = false;
    const stop = e => { if (over) return; over = true; clearTimeout(timer); if (req) req.destroy(); if (out) out.destroy(); fs.rm(dest, { force: true }, () => bad(e)); };
    const timer = setTimeout(() => stop(fail(504, 'источник отвечает слишком долго')), o.totalMs);
    const go = (href, left) => {
      let u; try { u = checkUrl(href); } catch (e) { return stop(e); }
      const lib = u.protocol === 'https:' ? https : http;
      req = lib.get(u, { lookup: guardedLookup(o.resolve), headers: { 'User-Agent': 'Mozilla/5.0 (Pyramid)', Accept: 'audio/*,*/*;q=0.5' } }, r => {
        if (r.statusCode >= 300 && r.statusCode < 400 && r.headers.location) {
          r.resume();
          if (!left) return stop(fail(502, 'слишком много перенаправлений'));
          let next; try { next = new URL(r.headers.location, u).href; } catch (e) { return stop(fail(502, 'источник ответил непонятно')); }
          return go(next, left - 1);
        }
        if (r.statusCode !== 200) { r.resume(); return stop(fail(502, 'источник ответил ' + r.statusCode)); }
        if (+(r.headers['content-length'] || 0) > o.max) return stop(fail(413, 'файл больше ' + Math.round(o.max / 1e6) + ' МБ'));
        out = fs.createWriteStream(dest);
        let size = 0;
        r.on('data', c => { size += c.length; if (size > o.max) stop(fail(413, 'файл больше ' + Math.round(o.max / 1e6) + ' МБ')); });
        r.on('aborted', () => stop(fail(502, 'источник оборвал связь')));
        out.on('error', () => stop(fail(500, 'не смог сохранить')));
        out.on('finish', () => { if (over) return; over = true; clearTimeout(timer); done({ type: (r.headers['content-type'] || '').split(';')[0].trim(), url: u, size }); });
        r.pipe(out);
      });
      req.setTimeout(o.idleMs, () => stop(fail(504, 'источник не отвечает')));
      req.on('error', e => stop(e.code >= 400 ? e : fail(502, 'не смог забрать файл')));
    };
    go(raw, o.hops);
  });
}

module.exports = { download, isPublicIp, checkUrl };
