/* Фоновый поток: считает куски бесконечного звучания, чтобы страница и трёхмерная
   комната этого не замечали. */
'use strict';
importScripts('ambient.js');
self.onmessage = function (e) {
  var q = e.data;
  try {
    var x = Ambient.render(q.id, q.seed, q.sr, q.from, q.n);
    self.postMessage({ n: q.key, l: x[0], r: x[1] }, [x[0].buffer, x[1].buffer]);
  } catch (err) { self.postMessage({ n: q.key, error: String(err && err.message || err) }); }
};
