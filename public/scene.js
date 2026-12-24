/* Трёхмерные комнаты Pyramid.
   Камень больше не рисуется на процессоре и не хранится картинками.
   Его считает видеокарта по формуле: синусоида, изогнутая шумом, плюс
   двойное искажение области — приём Перлина и Килеза. Один раз при входе
   результат запекается в небольшую текстуру: цвет в трёх каналах,
   маска прожилок в четвёртом. Отсюда и свечение под музыку — светятся
   только прожилки, свет в комнате остаётся постоянным. */
window.Scene = (function () {
  'use strict';

  var renderer = null, scene = null, camera = null, raf = null, clock = null;
  var kind = null, level = 0, target = 0, playing = false;
  var mats = {}, lights = {}, dust = null, dustSpeed = null, disc = null;
  var tgt = { x: 0, y: 0 }, smooth = { x: 0, y: 0 }, fps = 0, frames = 0, acc = 0;
  var lost = 0, builds = 0, canvasEl = null, off = null;
  var canDo = null, gpu = '';                 // проверка поддержки делается один раз
  var lostAt = [], frozen = false, stillUrl = null, stillAt = 0, stillOn = false, shown = 0, firstAt = 0, ctxLost = false;

  function num(v, d) { return v === undefined || v === null ? d : v; }
  function hex(h) {
    return new THREE.Color(
      parseInt(h.slice(1, 3), 16) / 255,
      parseInt(h.slice(3, 5), 16) / 255,
      parseInt(h.slice(5, 7), 16) / 255);
  }

  /* ---------- гаммы камня ---------- */
  var MARBLE = {
    green: {
      ramp: ['#000704', '#010F09', '#032015', '#063422', '#0A4B33', '#116548', '#2C8A66'],
      vein: '#C9992F', veinHot: '#FFF3CE', speck: '#3A2410', amount: 2.2, seed: 0.0, off: [33, 210], floorK: 1.39, 
      fog: 0x02110A, bg: 0x010A06, ambient: 0x1A7350, amb: .5,
      key: 0xFFE6A8, accent: 0x7CF0C4, rim: 0x2FBF8E, warm: 0xE0A84A,
      veinColor: 0xE9C86E, shaft: 'rgba(255,236,180,', env: ['#F6E7B8', '#3E7A5E', '#02100A'],
      dustColor: 0xFFF4D8
    },
    gold: {
      ramp: ['#0E0800', '#231603', '#3E2A06', '#61430C', '#8A6317', '#B98A28', '#E0B85A'],
      vein: '#FFD98A', veinHot: '#FFF8DC', speck: '#4A2A0C', amount: 2.0, seed: 11.3, floorK: 0.94, 
      fog: 0x2A1B04, bg: 0x160D02, ambient: 0xC8913A, amb: .5,
      key: 0xFFF0C8, accent: 0xFFD98A, rim: 0xD8A340, warm: 0xFFE9B0,
      veinColor: 0xFFD98A, shaft: 'rgba(255,240,200,', env: ['#FFF6D8', '#C9992F', '#2A1B04'],
      dustColor: 0xFFF6E0
    },
    silver: {
      ramp: ['#050607', '#0C0F10', '#191E21', '#2A3134', '#3E474C', '#59646A', '#7D888F'],
      vein: '#C9D8DF', veinHot: '#FFFFFF', speck: '#3A2A1E', amount: 1.25, seed: 23.7, floorK: 0.99, 
      fog: 0x121618, bg: 0x080A0B, ambient: 0x7E97A3, amb: .46,
      key: 0xDCEAF2, accent: 0xBFD8E2, rim: 0x6E8A99, warm: 0xA8BCC6,
      veinColor: 0xCFE2EA, shaft: 'rgba(224,240,248,', env: ['#EAF4FA', '#5E727C', '#0A0C0D'],
      dustColor: 0xFFFFFF
    },
    blue: {
      ramp: ['#02030D', '#05081A', '#0A0F2B', '#11183D', '#1A2352', '#263168', '#3B4885'],
      vein: '#D8DEFA', veinHot: '#FFFFFF', speck: '#2A2238', amount: 1.3, seed: 41.2, floorK: 0.70, 
      fog: 0x05081A, bg: 0x02030D, ambient: 0x3A4A8C, amb: .46,
      key: 0xE8F1FF, accent: 0x7FA8F0, rim: 0x1F44A0, warm: 0x5E86D0,
      veinColor: 0xE2ECFA, shaft: 'rgba(226,238,255,', env: ['#EAF2FF', '#3E63A8', '#04070F'],
      dustColor: 0xFFFFFF
    },
    violet: {
      ramp: ['#0C0512', '#170A22', '#241235', '#351C4C', '#4A2966', '#623A84', '#8458A8'],
      vein: '#F2C9B8', veinHot: '#FFF1EA', speck: '#3A2226', amount: 1.35, seed: 57.9, floorK: 1.71, 
      fog: 0x170A22, bg: 0x0C0512, ambient: 0x7A5A98, amb: .48,
      key: 0xEFE2FA, accent: 0xB9A2D4, rim: 0x6A5086, warm: 0xA88CC4,
      veinColor: 0xF6ECFF, shaft: 'rgba(250,244,255,', env: ['#FDF8FF', '#9C8AB0', '#140E1C'],
      dustColor: 0xFFFFFF
    }
  };
  MARBLE.pyramid = MARBLE.green;

  /* ---------- шейдер камня ---------- */
  var MARBLE_GLSL = [
    'precision highp float;',
    'uniform vec3 uRamp[7];',
    'uniform vec3 uVein, uVeinHot, uSpeck;',
    'uniform float uSeed, uScale, uWarp, uFreq, uBend, uBend2, uSharp, uCut, uAmount;',
    'uniform float uDens0, uDens1, uGrain, uBandY, uDarkA, uBrownA, uDetail;',
    'varying vec2 vP;',
    /* Случайное число в узле решётки. Формула с синусом сверхчувствительна к
       последним битам аргумента: видеочипы телефонов на Android считают синус
       и порядок действий иначе, один и тот же узел получает разные значения в
       соседних ячейках, шум рвётся по границам ячеек — камень выходит
       «разрубленным на куски». Вариант LATTICE берёт число из маленькой
       текстуры, заполненной один раз на процессоре: от точности видеочипа
       результат не зависит, и считается он быстрее. */
    '#ifdef LATTICE',
    'uniform sampler2D uNoise; uniform vec2 uSeedOff;',
    'float hash(vec2 p){ vec4 t=texture2D(uNoise,(mod(p+uSeedOff,256.0)+0.5)/256.0); return t.r*0.99609375+t.g*0.00389099; }',
    '#else',
    'float hash(vec2 p){ return fract(sin(dot(p,vec2(127.1,311.7))+uSeed)*43758.5453123); }',
    '#endif',
    'float noise(vec2 p){',
    '  vec2 i=floor(p), f=fract(p); vec2 u=f*f*(3.0-2.0*f);',
    '  return mix(mix(hash(i),hash(i+vec2(1.0,0.0)),u.x),',
    '             mix(hash(i+vec2(0.0,1.0)),hash(i+vec2(1.0,1.0)),u.x), u.y);',
    '}',
    'float fbm(vec2 p, int oct){',
    '  float v=0.0, a=0.5; mat2 m=mat2(1.62,1.18,-1.18,1.62);',
    '  for(int i=0;i<6;i++){ if(i>=oct) break; v+=a*noise(p); p=m*p; a*=0.5; }',
    '  return v;',
    '}',
    'vec3 rampAt(float u){',
    '  u=clamp(u,0.0,0.999)*6.0; vec3 c=uRamp[0];',
    '  for(int i=0;i<6;i++){ float lo=float(i);',
    '    if(u>=lo && u<lo+1.0) c=mix(uRamp[i],uRamp[i+1],u-lo); }',
    '  return c;',
    '}',
    'float vn(float b,float k){ return pow(1.0-abs(sin(b)),k); }',
    'vec4 marble(vec2 uv){',
    '  vec2 p = uv*uScale;',
    '  float qx=fbm(p,4), qy=fbm(p+vec2(5.2,1.3),4);',
    '  float rx=fbm(p+uWarp*vec2(qx,qy)+vec2(1.7,9.2),4);',
    '  float ry=fbm(p+uWarp*vec2(qx,qy)+vec2(8.3,2.8),4);',
    '  float f=fbm(p+uWarp*vec2(rx,ry),5);',
    '  float m1=fbm(p*0.34+vec2(11.5,7.3),3);',
    '  float m2=fbm(p*0.90+vec2(-4.1,2.7),3);',
    '  float shade=0.40+1.05*m1+0.45*m2;',
    '  vec3 col=rampAt(pow(max(0.0,f*1.25*shade),1.2));',
    '  col=mix(col,rampAt(qx*qy*2.6),0.34);',
    '  col=mix(col,rampAt(ry*1.7),0.26);',
    '  col=mix(col,rampAt(m2*1.5),0.20);',
    '  float d1=(p.x*0.9+p.y*0.6)*uFreq*0.42+(qy-0.5)*uBend*1.3+1.1;',
    '  float d2=(p.x*0.3-p.y*1.0)*uFreq*0.66+(rx-0.5)*uBend*1.2+5.3;',
    '  float d3=(p.x*1.2+p.y*0.2)*uFreq*1.35+(f-0.5)*uBend*1.6+8.9;',
    '  float dk=max(pow(1.0-abs(sin(d1)),2.4)*0.55,max(pow(1.0-abs(sin(d2)),5.0)*0.65,pow(1.0-abs(sin(d3)),9.0)*0.75));',
    '  float dz=smoothstep(0.30,0.70,fbm(p*0.6+vec2(51.2,3.4),3));',
    '  col=mix(col,col*0.35,dk*dz*uDarkA);',
    '  float br=(p.x*0.7-p.y*0.5)*uFreq*0.9+(ry-0.5)*uBend*1.4+2.2;',
    '  float bv=pow(1.0-abs(sin(br)),7.0)*smoothstep(0.45,0.72,fbm(p*0.8+vec2(9.1,44.2),3));',
    '  col=mix(col,uSpeck,bv*uBrownA);',
    '  float k=uSharp, kd=6.0, kl=5.0;',
    '  if(uDetail>0.5){',
    '    float wv=smoothstep(0.22,0.78,fbm(p*0.55+vec2(13.1,71.9),3));',
    '    k=uSharp*(0.40+3.6*pow(wv,1.2));',
    '    kd=0.9+16.0*pow(smoothstep(0.2,0.8,fbm(p*0.7+vec2(83.1,11.7),3)),1.5);',
    '    kl=0.9+14.0*pow(smoothstep(0.2,0.8,fbm(p*0.6+vec2(27.9,95.3),3)),1.5);',
    '    float bd=(p.x*0.25+p.y*1.05)*uFreq*0.36+(qy-0.5)*uBend*1.8+(f-0.5)*uBend*0.9+17.3;',
    '    float dzv=smoothstep(0.34,0.66,fbm(p*0.42+vec2(29.4,64.8),3));',
    '    col=mix(col,col*0.22,vn(bd,kd)*dzv*0.95);',
    '    float bl=(p.x*1.05-p.y*0.3)*uFreq*0.31+(ry-0.5)*uBend*1.9+(rx-0.5)*uBend*0.8+23.9;',
    '    float lzv=smoothstep(0.36,0.66,fbm(p*0.46+vec2(74.2,38.6),3));',
    '    col=mix(col,mix(col,vec3(1.0),0.5),vn(bl,kl)*lzv*0.9);',
    '  }',
    '  float band=(p.x+p.y*uBandY)*uFreq+(f-0.5)*uBend+(rx-0.5)*uBend2;',
    '  float b2=(p.x*0.55-p.y*1.15)*uFreq*0.78+(ry-0.5)*uBend*1.1+3.7;',
    '  float v=pow(1.0-abs(sin(band)),k);',
    '  v=max(v,pow(1.0-abs(sin(band*0.37+2.1)),k*1.6)*0.55);',
    '  v=max(v,pow(1.0-abs(sin(b2)),k*1.9)*0.30);',
    '  v*= (0.55+0.45*noise(p*uGrain));',
    '  v=max(0.0,(v-uCut)/(1.0-uCut));',
    '  float hot=pow(v,3.0);',
    '  float dens=fbm(p*0.52+vec2(31.4,17.9),3);',
    '  float dm=clamp((dens-uDens0)/(uDens1-uDens0),0.0,1.0);',
    '  float amt=uAmount*(0.07+1.5*dm*dm);',
    '  col=mix(col,uVein,min(1.0,v*amt));',
    '  col=mix(col,uVeinHot,min(1.0,hot*amt*0.75));',
    '  return vec4(col, clamp(hot*amt*0.75,0.0,1.0));',
    '}'
  ].join('\n');

  /* ---------- решётка случайных чисел для шума ----------
     256×256 чисел по 16 бит (два канала), одна и та же последовательность на
     любом устройстве. Выборка без сглаживания, точно в центр ячейки. */
  var noiseTex = null;
  function lattice() {
    if (noiseTex) return noiseTex;
    var n = 256 * 256, data = new Uint8Array(n * 4), s = 0x2F6E2B1;
    for (var i = 0; i < n; i++) {
      s ^= s << 13; s ^= s >>> 17; s ^= s << 5; s >>>= 0;       // xorshift32
      data[i * 4] = s & 255; data[i * 4 + 1] = (s >>> 8) & 255; data[i * 4 + 2] = (s >>> 16) & 255; data[i * 4 + 3] = 255;
    }
    noiseTex = new THREE.DataTexture(data, 256, 256, THREE.RGBAFormat);
    noiseTex.magFilter = noiseTex.minFilter = THREE.NearestFilter;
    noiseTex.wrapS = noiseTex.wrapT = THREE.RepeatWrapping;
    noiseTex.generateMipmaps = false; noiseTex.flipY = false;
    noiseTex.needsUpdate = true;
    return noiseTex;
  }
  /* Каким способом считать шум. На Android — решёткой: там формула с синусом
     рвёт камень. На айфоне и компьютере формула работает, и рисунок прожилок,
     который уже подобран и принят, остаётся прежним. Решётка даёт тот же
     камень по характеру, но с другим расположением прожилок; посмотреть её на
     любом устройстве: адрес с ?stone=new (вернуть: ?stone=old, сбросить: ?stone=auto). */
  var stoneMode = (function () {
    var m = null;
    try {
      var q = new URL(location.href).searchParams.get('stone');
      if (q === 'new' || q === 'old') localStorage.setItem('pyr-stone', q);
      else if (q === 'auto') localStorage.removeItem('pyr-stone');
      m = localStorage.getItem('pyr-stone');
    } catch (e) { }
    if (m === 'new') return true;
    if (m === 'old') return false;
    return /Android/i.test(navigator.userAgent || '');
  })();
  function marbleShader(main) { return (stoneMode ? '#define LATTICE\n' : '') + MARBLE_GLSL + '\n' + main; }

  function marbleUniforms(P) {
    var seed = P.seed || 0;
    return {
      uNoise: { value: stoneMode ? lattice() : null },
      // сдвиг по решётке: у каждой гаммы свой узор; off в таблице гамм задаёт его явно
      uSeedOff: { value: P.off ? new THREE.Vector2(P.off[0], P.off[1]) : new THREE.Vector2(Math.floor(seed * 7) % 256, Math.floor(seed * 13) % 256) },
      uRamp: { value: P.ramp.map(hex) },
      uVein: { value: hex(P.vein) },
      uVeinHot: { value: hex(P.veinHot) },
      uSpeck: { value: hex(P.speck || '#0A0A0A') },
      uDarkA: { value: num(P.darkA, .85) },
      uBrownA: { value: num(P.brownA, .75) },
      uDetail: { value: 1.0 },
      uSeed: { value: P.seed || 0 },
      uScale: { value: 4.2 }, uWarp: { value: 4.0 },
      uFreq: { value: 15.0 }, uBend: { value: 14.0 }, uBend2: { value: 8.0 },
      uSharp: { value: 3.6 }, uCut: { value: 0.33 }, uAmount: { value: num(P.amount, 2.2) },
      uDens0: { value: 0.34 }, uDens1: { value: 0.60 },
      uGrain: { value: 24.0 }, uBandY: { value: 0.35 }
    };
  }

  /* Запекаем камень один раз в текстуру: цвет в RGB, прожилки в альфе.
     Одна текстура на комнату вместо трёх холстов — памяти в разы меньше,
     и процессор больше не замирает на полторы секунды. */
  function bake(P, size) {
    var u = marbleUniforms(P);
    var mat = new THREE.ShaderMaterial({
      uniforms: u,
      vertexShader: 'varying vec2 vP;\nvoid main(){ vP=uv; gl_Position=vec4(position.xy,0.0,1.0); }',
      fragmentShader: marbleShader('void main(){ gl_FragColor = marble(vP); }')
    });
    /* Размер 1536 — не степень двойки: повтор и мип-уровни для него есть только
       в WebGL2. На устройстве с WebGL1 такая текстура «неполная» и стены чёрные —
       там берём 1024. */
    if (size & (size - 1)) {
      var caps = renderer.capabilities;
      if (!caps.isWebGL2 || (caps.maxTextureSize || 0) < size) size = 1024;
    }
    var rt = new THREE.WebGLRenderTarget(size, size, {
      minFilter: THREE.LinearMipmapLinearFilter, magFilter: THREE.LinearFilter,
      wrapS: THREE.RepeatWrapping, wrapT: THREE.RepeatWrapping,
      format: THREE.RGBAFormat, generateMipmaps: true
    });
    rt.texture.encoding = THREE.sRGBEncoding;
    var s = new THREE.Scene();
    var c = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    var q = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), mat);
    s.add(q);
    var prev = renderer.getRenderTarget();
    renderer.setRenderTarget(rt);
    renderer.render(s, c);
    renderer.setRenderTarget(prev);
    q.geometry.dispose(); mat.dispose();
    rt.texture.anisotropy = renderer.capabilities.getMaxAnisotropy();
    return rt;
  }

  /* Камень как обычный материал, но свечение берётся из альфы —
     значит под музыку вспыхивают именно прожилки, а не вся комната. */
  function stone(tex, veinColor, opts) {
    opts = opts || {};
    var m = new THREE.MeshStandardMaterial({
      map: tex,
      color: 0xffffff,
      metalness: num(opts.metalness, .25),
      roughness: num(opts.roughness, .55),
      emissive: new THREE.Color(veinColor),
      emissiveIntensity: 1,
      side: opts.side || THREE.FrontSide
    });
    m.userData.glow = { value: 0.35 };
    m.onBeforeCompile = function (sh) {
      sh.uniforms.uGlow = m.userData.glow;
      sh.fragmentShader = 'uniform float uGlow;\n' + sh.fragmentShader
        .replace('#include <map_fragment>',
          '#include <map_fragment>\n  diffuseColor.a = 1.0;')
        .replace('#include <emissivemap_fragment>',
          '#include <emissivemap_fragment>\n  totalEmissiveRadiance *= texture2D(map, vUv).a * uGlow;');
    };
    return m;
  }

  function environment(c) {
    try {
      var cv = document.createElement('canvas'); cv.width = 512; cv.height = 256;
      var x = cv.getContext('2d');
      var g = x.createLinearGradient(0, 0, 0, 256);
      g.addColorStop(0, c[0]); g.addColorStop(.32, c[1]); g.addColorStop(1, c[2]);
      x.fillStyle = g; x.fillRect(0, 0, 512, 256);
      var t = new THREE.CanvasTexture(cv);
      t.mapping = THREE.EquirectangularReflectionMapping;
      var p = new THREE.PMREMGenerator(renderer);
      var old = scene.environment;
      scene.environment = p.fromEquirectangular(t).texture;
      // генератор и исходная картинка больше не нужны; раньше они копились при каждой сборке и смене камня
      try { p.dispose(); t.dispose(); if (old && old !== scene.environment) old.dispose(); } catch (e2) { }
    } catch (e) { }
  }

  /* белая пыль — теперь во всех комнатах */
  function particles(count, radius, height, size, color, opacity) {
    var c = document.createElement('canvas'); c.width = c.height = 64;
    var x = c.getContext('2d');
    var g = x.createRadialGradient(32, 32, 0, 32, 32, 32);
    g.addColorStop(0, 'rgba(255,255,255,1)');
    g.addColorStop(.35, 'rgba(255,255,255,.5)');
    g.addColorStop(1, 'rgba(255,255,255,0)');
    x.fillStyle = g; x.fillRect(0, 0, 64, 64);
    var pos = new Float32Array(count * 3);
    dustSpeed = new Float32Array(count);
    for (var i = 0; i < count; i++) {
      var a = Math.random() * 6.283, r = Math.random() * radius;
      pos[i * 3] = Math.cos(a) * r;
      pos[i * 3 + 1] = Math.random() * height;
      pos[i * 3 + 2] = Math.sin(a) * r;
      dustSpeed[i] = .06 + Math.random() * .2;
    }
    var geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    var p = new THREE.Points(geo, new THREE.PointsMaterial({
      size: size, map: new THREE.CanvasTexture(c), color: color,
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, opacity: opacity
    }));
    p.userData.height = height;
    scene.add(p);
    return p;
  }

  function shaft(rad, h, y, rgba) {
    var c = document.createElement('canvas'); c.width = 64; c.height = 256;
    var x = c.getContext('2d');
    var g = x.createLinearGradient(0, 0, 0, 256);
    g.addColorStop(0, rgba + '.85)'); g.addColorStop(.5, rgba + '.18)'); g.addColorStop(1, rgba + '0)');
    x.fillStyle = g; x.fillRect(0, 0, 64, 256);
    var m = new THREE.Mesh(new THREE.ConeGeometry(rad, h, 32, 1, true),
      new THREE.MeshBasicMaterial({
        map: new THREE.CanvasTexture(c), transparent: true, opacity: .16,
        blending: THREE.AdditiveBlending, side: THREE.DoubleSide, depthWrite: false
      }));
    m.position.y = y; scene.add(m); mats.shaft = m.material;
  }

  /* Пол не зависит от ламп. Замер показал: две лампы над центром светят на него
     так сильно, что картинка упирается в предел яркости, а под скользящим углом
     он ещё и отражает их, как мокрый асфальт. Стенам эти лампы нужны, полу нет. */
  function floorMat(tex, k) {
    var m = new THREE.MeshBasicMaterial({ map: tex, color: new THREE.Color(k, k, k) });
    m.userData.glow = { value: 0.1 };
    m.onBeforeCompile = function (sh) {
      sh.uniforms.uGlow = m.userData.glow;
      sh.fragmentShader = 'uniform float uGlow;\n' + sh.fragmentShader
        .replace('#include <map_fragment>', '#include <map_fragment>\n  diffuseColor.a = 1.0;')
        .replace('vec3 outgoingLight = reflectedLight.indirectDiffuse;',
          'vec3 outgoingLight = reflectedLight.indirectDiffuse;\n  outgoingLight += vec3(1.0, 0.965, 0.9) * texture2D(map, vUv).a * uGlow;');
    };
    return m;
  }

  /* мягкий блик на полу: тёплое пятно света, лежащее на камне */
  function glint(x, z, r, opacity) {
    var c = document.createElement('canvas'); c.width = c.height = 128;
    var g = c.getContext('2d'), gr = g.createRadialGradient(64, 64, 0, 64, 64, 64);
    gr.addColorStop(0, 'rgba(255,248,232,1)'); gr.addColorStop(.4, 'rgba(255,248,232,.35)');
    gr.addColorStop(1, 'rgba(255,248,232,0)');
    g.fillStyle = gr; g.fillRect(0, 0, 128, 128);
    var m = new THREE.Mesh(new THREE.CircleGeometry(r, 32), new THREE.MeshBasicMaterial({
      map: new THREE.CanvasTexture(c), transparent: true, opacity: opacity,
      blending: THREE.AdditiveBlending, depthWrite: false
    }));
    m.rotation.x = -Math.PI / 2; m.position.set(x, .01, z); scene.add(m);
  }

  function build(P) {
    builds++;
    var wallRT = bake(P, 1536);
    mats.wall = stone(wallRT.texture, 0xFFF6E6, { side: THREE.BackSide, metalness: .3, roughness: .5 });
    var pyr = new THREE.Mesh(new THREE.ConeGeometry(9, 12, 4, 24, true), mats.wall);
    pyr.rotation.y = Math.PI / 4; pyr.position.y = 6; scene.add(pyr);
    mats.wallRT = wallRT;

    var floorRT = bake(P, 1024);
    mats.floor = floorMat(floorRT.texture, P.floorK || 1);
    var floor = new THREE.Mesh(new THREE.CircleGeometry(14, 64), mats.floor);
    floor.rotation.x = -Math.PI / 2; scene.add(floor);
    mats.floorRT = floorRT;
    glint(-1.6, .9, 2.4, .07);
    glint(2.1, -1.8, 1.8, .05);

    lights.key = new THREE.PointLight(P.key, 15, 26, 2);
    lights.key.position.set(0, 8.4, 0); scene.add(lights.key);
    lights.accent = new THREE.PointLight(P.accent, 5, 10, 2);
    lights.accent.position.set(0, 1.9, .4); scene.add(lights.accent);
    var rim = new THREE.PointLight(P.rim, 6, 20, 2); rim.position.set(-6, 2.4, -5); scene.add(rim);
    var warm = new THREE.PointLight(P.warm, 5, 18, 2); warm.position.set(6, 3.2, -4); scene.add(warm);

    shaft(2.6, 8.4, 4.4, P.shaft);
    dust = particles(510, 8, 8, .055, P.dustColor, .75);
    environment(P.env);
    camera.position.set(0, 1.75, 4.6);
  }

  /* Не больше 60 кадров в секунду: айфон с частотой 120 тратил вдвое больше сил
     на картинку, и их не хватало звуку. */
  var lastFrame = 0;
  function loop(now) {
    raf = requestAnimationFrame(loop);
    if (document.hidden || ctxLost) return;      // контекст отобран — рисовать некуда, ждём возврата
    if (now && now - lastFrame < 15.5) return;
    lastFrame = now || 0;
    var dt = Math.min(clock.getDelta(), .05), t = clock.getElapsedTime();
    level += (target - level) * Math.min(1, dt * 9);
    var L = level;

    /* под музыку меняется только свечение прожилок */
    if (mats.wall) mats.wall.userData.glow.value = 0.55 + L * 3.6;
    if (mats.floor) mats.floor.userData.glow.value = 0.08 + L * 0.5;
    if (mats.shaft) mats.shaft.opacity = .035 + L * .2;
    if (disc && playing) disc.rotation.y += dt * 1.9;

    if (dust) {
      var p = dust.geometry.attributes.position.array, H = dust.userData.height;
      for (var j = 0; j < dustSpeed.length; j++) {
        p[j * 3 + 1] += dustSpeed[j] * dt * (.4 + L);
        p[j * 3] += Math.sin(t * .3 + j) * dt * .04;
        if (p[j * 3 + 1] > H) p[j * 3 + 1] = -.2;
      }
      dust.geometry.attributes.position.needsUpdate = true;
    }

    smooth.x += (tgt.x - smooth.x) * .05;
    smooth.y += (tgt.y - smooth.y) * .05;
    camera.position.x = smooth.x * -1.4 + Math.sin(t * .18) * .12;
    camera.position.y = 1.75 + smooth.y * -.6 + Math.sin(t * .24) * .06;
    camera.lookAt(0, 1.25, 0);

    renderer.render(scene, camera);
    frames++; acc += dt;
    if (acc > 1) { fps = Math.round(frames / acc); frames = 0; acc = 0; }
    if (++shown === 1) firstAt = now || 0;
    if (stillOn && shown > 3) showStill(false);          // живая картинка вернулась — застывший кадр убираем
    // снимок на случай потери контекста: через секунду после сборки и потом раз в минуту
    if (shown > 5 && (now || 0) - firstAt > 1000 && (!stillAt || (now || 0) - stillAt > 60000)) keepStill(now || 0);
  }

  /* Последний хороший кадр. Когда видеокарта отбирает контекст, холст чернеет до
     тех пор, пока комната не соберётся заново. Чтобы человек не видел чёрный
     экран, поверх холста на это время кладётся снимок последнего кадра. */
  function keepStill(now) {
    stillAt = now || 1;
    try {
      if (!canvasEl || !canvasEl.toBlob) return;
      canvasEl.toBlob(function (b) {
        if (!b) return;
        var img = document.getElementById('glStill');
        if (!img) return;
        var url = URL.createObjectURL(b);
        if (stillOn) { URL.revokeObjectURL(url); return; }   // снимок показывается — не подменяем его на ходу
        if (stillUrl) URL.revokeObjectURL(stillUrl);
        stillUrl = url; img.src = url;
      }, 'image/jpeg', 0.82);
    } catch (e) { }
  }
  function showStill(on) {
    var img = document.getElementById('glStill');
    stillOn = !!on && !!stillUrl;
    if (img) img.classList.toggle('on', stillOn);
  }

  function onMove(e) { tgt.x = e.clientX / innerWidth - .5; tgt.y = e.clientY / innerHeight - .5; }
  function onTilt(e) {
    if (e.gamma == null) return;
    tgt.x = Math.max(-1, Math.min(1, e.gamma / 45));
    tgt.y = Math.max(-1, Math.min(1, (e.beta - 45) / 50));
  }
  function onResize() {
    if (!renderer) return;
    camera.aspect = innerWidth / innerHeight;
    camera.updateProjectionMatrix();
    renderer.setSize(innerWidth, innerHeight, false);
  }
  /* Разобрать сцену, оставив рендерер и контекст */
  function teardown() {
    if (raf) cancelAnimationFrame(raf);
    raf = null;
    removeEventListener('resize', onResize);
    removeEventListener('pointermove', onMove);
    removeEventListener('deviceorientation', onTilt);
    if (mats.wallRT) mats.wallRT.dispose();
    if (mats.floorRT) mats.floorRT.dispose();
    if (scene) scene.traverse(function (o) {
      if (o.geometry) o.geometry.dispose();
      var m = o.material;
      if (!m) return;
      (Array.isArray(m) ? m : [m]).forEach(function (mm) {
        for (var k in mm) if (mm[k] && mm[k].isTexture) mm[k].dispose();
        mm.dispose();
      });
    });
    if (scene && scene.environment) { try { scene.environment.dispose(); } catch (e) { } }
    scene = null; camera = null; mats = {}; lights = {}; dust = null; disc = null;
  }
  function onLost(e) { e.preventDefault(); lost++; ctxLost = true; shown = 0; lostAt.push(Date.now()); showStill(true); }
  /* Контекст вернулся — пересобираем сцену на том же рендерере. Если он теряется
     третий раз за минуту, видеокарта с комнатой не справляется: оставляем
     застывший кадр и больше не дёргаем — музыка и голос от картинки не зависят. */
  function onRestored() {
    if (!kind || !canvasEl) return;
    var t = Date.now();
    lostAt = lostAt.filter(function (x) { return t - x < 60000; });
    if (lostAt.length >= 3) { frozen = true; teardown(); return; }
    setTimeout(function () { if (kind && canvasEl && !frozen) api.enter(kind, canvasEl, true); }, 50);
  }

  var api = {
    /* Проверка делается ОДИН раз за жизнь страницы. Раньше каждый вызов заводил
       новый холст и новый графический контекст и не освобождал его, а панель
       диагностики звала проверку каждую секунду. Chrome на Android держит не
       больше восьми контекстов: лишний вытесняет самый старый — контекст комнаты.
       Отсюда чёрный экран каждые десять секунд. */
    supported: function () {
      if (canDo !== null) return canDo;
      canDo = false;
      try {
        if (window.THREE) {
          var c = document.createElement('canvas');
          var g = c.getContext('webgl2') || c.getContext('webgl') || c.getContext('experimental-webgl');
          canDo = !!g;
          if (g) {
            try { var di = g.getExtension('WEBGL_debug_renderer_info'); if (di) gpu = String(g.getParameter(di.UNMASKED_RENDERER_WEBGL) || '').slice(0, 70); } catch (e1) { }
            try { var lc = g.getExtension('WEBGL_lose_context'); if (lc) lc.loseContext(); } catch (e2) { }   // пробный контекст сразу отпускаем
            c.width = c.height = 1;
          }
        }
      } catch (e) { canDo = false; }
      return canDo;
    },
    /* картинка камня для логотипа и главной страницы — печём тем же шейдером */
    /* Картинки камня печёт один общий рендерер. Раньше на каждую картинку
       создавался свой графический контекст и не освобождался; у айфона их
       мало, и когда они кончались, браузер отбирал самый старый — у комнаты.
       Так стены и чернели. */
    image: function (which, w, h) {
      var P = MARBLE[which] || MARBLE.green, own = false, r = renderer;
      try {
        if (!r) {
          if (!off) off = new THREE.WebGLRenderer({ antialias: false });
          r = off; own = true; renderer = r;
        }
        var u = marbleUniforms(P);
        u.uDetail.value = 0.0;           // маленьким картинкам детали ни к чему
        var mat = new THREE.ShaderMaterial({
          uniforms: u,
          vertexShader: 'varying vec2 vP;\nvoid main(){ vP=uv; gl_Position=vec4(position.xy,0.0,1.0); }',
          fragmentShader: marbleShader('void main(){ vec4 m=marble(vP); gl_FragColor=vec4(m.rgb,1.0); }')
        });
        var rt = new THREE.WebGLRenderTarget(w, h);
        var s = new THREE.Scene(), c = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
        var q = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), mat); s.add(q);
        r.setRenderTarget(rt); r.render(s, c); 
        var buf = new Uint8Array(w * h * 4);
        r.readRenderTargetPixels(rt, 0, 0, w, h, buf);
        r.setRenderTarget(null);
        var cv = document.createElement('canvas'); cv.width = w; cv.height = h;
        var ctx = cv.getContext('2d'), img = ctx.createImageData(w, h);
        // видеокарта отдаёт снизу вверх — переворачиваем
        for (var y = 0; y < h; y++) {
          var src = (h - 1 - y) * w * 4, dst = y * w * 4;
          for (var i = 0; i < w * 4; i++) img.data[dst + i] = buf[src + i];
        }
        ctx.putImageData(img, 0, 0);
        q.geometry.dispose(); mat.dispose(); rt.dispose();
        if (own) renderer = null;
        return cv;
      } catch (e) { if (own) renderer = null; return null; }
    },
    /* Графический контекст у комнаты один на всю жизнь страницы. Освобождать
       его насильно нельзя: после этого холст больше не даёт новый контекст —
       на айфоне рисование молча уходит в пустоту, в Chrome падает создание. */
    enter: function (which, canvas, again) {
      teardown();
      if (!window.THREE) return false;
      if (!again) { frozen = false; lostAt = []; }     // вход человеком — пробуем заново; пересборка после потери счёт не сбрасывает
      shown = 0; ctxLost = false;
      kind = MARBLE[which] ? which : 'green';
      var P = MARBLE[kind];
      if (!renderer || canvasEl !== canvas) {
        if (renderer) { try { renderer.dispose(); } catch (e) { } renderer = null; }
        try { renderer = new THREE.WebGLRenderer({ canvas: canvas, antialias: true }); }
        catch (e) { renderer = null; return false; }
        canvasEl = canvas;
        canvas.addEventListener('webglcontextlost', onLost);
        canvas.addEventListener('webglcontextrestored', onRestored);
      }
      var touch = ('ontouchstart' in window) || (navigator.maxTouchPoints > 0);
      renderer.setPixelRatio(Math.min(devicePixelRatio, touch ? 1.5 : 2));
      renderer.outputEncoding = THREE.sRGBEncoding;
      renderer.toneMapping = THREE.ACESFilmicToneMapping;
      renderer.toneMappingExposure = 1.0;

      scene = new THREE.Scene();
      scene.background = new THREE.Color(P.bg);
      scene.fog = new THREE.FogExp2(P.fog, .026);
      camera = new THREE.PerspectiveCamera(58, innerWidth / innerHeight, .1, 200);
      lights.amb = new THREE.AmbientLight(P.ambient, P.amb);
      scene.add(lights.amb);

      mats = {}; dust = null; disc = null;
      build(P);

      clock = new THREE.Clock();
      onResize();
      addEventListener('resize', onResize);
      addEventListener('pointermove', onMove);
      if (window.DeviceOrientationEvent) addEventListener('deviceorientation', onTilt);
      loop();
      return true;
    },
    /* Сменить камень, не разбирая комнату: музыка играет, гость на месте,
       меняются только текстуры стен, свет и туман. */
    restyle: function (which) {
      if (!renderer || !MARBLE[which]) return false;
      if (which === kind && scene) return true;   // уже эта гамма — делать нечего
      if (!scene || !mats.wall || !mats.floor) return false;   // сцена разобрана (контекст терялся) — пусть соберут заново
      var P = MARBLE[which];
      kind = which;
      var wallRT = bake(P, 1536), floorRT = bake(P, 1024);
      if (mats.wallRT) mats.wallRT.dispose();
      if (mats.floorRT) mats.floorRT.dispose();
      mats.wallRT = wallRT; mats.floorRT = floorRT;
      mats.wall.map = wallRT.texture;
      mats.wall.emissive = new THREE.Color(0xFFF6E6);
      mats.wall.needsUpdate = true;
      mats.floor.map = floorRT.texture;
      mats.floor.color.setScalar(P.floorK || 1);
      mats.floor.needsUpdate = true;
      scene.background = new THREE.Color(P.bg);
      scene.fog.color = new THREE.Color(P.fog);
      lights.key.color = new THREE.Color(P.key);
      lights.accent.color = new THREE.Color(P.accent);
      if (dust) dust.material.color = new THREE.Color(P.dustColor);
      if (lights.amb) lights.amb.color = new THREE.Color(P.ambient);
      environment(P.env);
      builds++;
      return true;
    },
    list: function () { return Object.keys(MARBLE).filter(function (k) { return k !== 'pyramid'; }); },
    setLevel: function (v) { target = Math.max(0, Math.min(1, v || 0)); },
    setPlaying: function (b) { playing = !!b; },
    level: function () { return level; },
    fps: function () { return fps; },
    kind: function () { return kind; },
    stats: function () { return { lost: lost, builds: builds, frozen: frozen, gpu: gpu, lattice: stoneMode }; },
    _debug: function () { return { scene: scene, mats: mats, lights: lights, renderer: renderer, marble: MARBLE }; },
    dispose: function () {
      teardown();
      kind = null; frozen = false; lostAt = [];
      showStill(false);
      if (stillUrl) { try { URL.revokeObjectURL(stillUrl); } catch (e) { } stillUrl = null; }
      stillAt = 0;
      var im = document.getElementById('glStill'); if (im) im.removeAttribute('src');
      if (renderer) { try { renderer.setRenderTarget(null); renderer.clear(); } catch (e) { } }
    }
  };
  return api;
})();
