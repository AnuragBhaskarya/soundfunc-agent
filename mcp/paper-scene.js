// The paper world. Runs in a browser page, drawn one frame at a time.
// Everything is a pure function of the beat, so any moment can be drawn on its
// own and the last frame meets the first.
import * as T from 'three';

const SPEED = 3; // world units per beat. The graph's x axis moves one per beat too.
const DEPTH = 1.9, THICK = .07, FLOOR = .1;
const clamp = (v, a = 0, b = 1) => Math.min(b, Math.max(a, v));
const smooth = (v) => { v = clamp(v); return v * v * (3 - 2 * v); };
const out = (v) => 1 - (1 - clamp(v)) ** 3;
const spring = (s, w = 24, d = 14) => s <= 0 ? 0 : 1 - Math.exp(-d * s) * Math.cos(w * s);
const rand = (n) => { const v = Math.sin(n * 127.1 + 11.7) * 43758.5453; return v - Math.floor(v); };

export function makeScene({ width, height, bpm, solo, total, lead, bass, kick, snare, hat, colors, samples = 24 }) {
  const beat = 60 / bpm;
  const canvas = document.createElement('canvas');
  canvas.width = width; canvas.height = height;
  const gl = new T.WebGLRenderer({ canvas, antialias: false, preserveDrawingBuffer: true, powerPreference: 'high-performance' });
  gl.setSize(width, height, false);
  gl.shadowMap.enabled = true;
  gl.shadowMap.type = T.PCFShadowMap;
  const scene = new T.Scene();

  // ---- paper ---------------------------------------------------------------
  // Two colour worlds. A circle of the second sweeps out from the drop, and a
  // circle of the first sweeps back before the loop closes.
  const wipe = { uA: { value: new T.Vector3(0, 0, 0) }, uB: { value: new T.Vector3(0, 0, 0) } };
  const NOISE = `
    uniform vec3 uA, uB; varying vec3 vP; varying vec3 vW;
    float h3(vec3 p){p=fract(p*.3183099+.1);p*=17.;return fract(p.x*p.y*p.z*(p.x+p.y+p.z));}
    float n3(vec3 x){vec3 i=floor(x),f=fract(x);f=f*f*(3.-2.*f);
      return mix(mix(mix(h3(i),h3(i+vec3(1,0,0)),f.x),mix(h3(i+vec3(0,1,0)),h3(i+vec3(1,1,0)),f.x),f.y),
                 mix(mix(h3(i+vec3(0,0,1)),h3(i+vec3(1,0,1)),f.x),mix(h3(i+vec3(0,1,1)),h3(i+vec3(1,1,1)),f.x),f.y),f.z);}
    float grain(vec3 p){return n3(p*3.)*.35+n3(p*vec3(19.,17.,41.))*.35+n3(p*vec3(61.,47.,23.))*.3;}
    float world(){return step(length(vW.xz-uA.xy),uA.z)*(1.-step(length(vW.xz-uB.xy),uB.z));}`;
  function paper(a, b = a, { ground = false, side = T.FrontSide } = {}) {
    const m = new T.MeshLambertMaterial({ color: 0xffffff, side });
    const ca = { value: new T.Color(a) }, cb = { value: new T.Color(b) };
    const la = { value: new T.Color(colors.gridA) }, lb = { value: new T.Color(colors.gridB) };
    m.onBeforeCompile = (s) => {
      Object.assign(s.uniforms, wipe, { cA: ca, cB: cb, lA: la, lB: lb });
      s.vertexShader = s.vertexShader.replace('#include <common>', '#include <common>\nvarying vec3 vP; varying vec3 vW;')
        .replace('#include <begin_vertex>', '#include <begin_vertex>\nvP = position; vW = (modelMatrix * vec4(position, 1.)).xyz;');
      s.fragmentShader = s.fragmentShader.replace('#include <common>', `#include <common>\nuniform vec3 cA, cB, lA, lB;${NOISE}`)
        .replace('#include <color_fragment>', `float w = world(); vec3 tint = mix(cA, cB, w);
          ${ground ? `vec2 q = vW.xz / ${SPEED.toFixed(1)}; vec2 e = abs(fract(q + .5) - .5) * ${SPEED.toFixed(1)}, f = abs(fract(q * 4. + .5) - .5) * ${(SPEED / 4).toFixed(3)};
          float big = 1. - smoothstep(.014, .030, min(e.x, e.y)), small = 1. - smoothstep(.006, .018, min(f.x, f.y));
          tint = mix(tint, mix(lA, lB, w), max(big * .9, small * .38));
          float da = uA.z - length(vW.xz - uA.xy), db = uB.z - length(vW.xz - uB.xy);
          tint *= 1. - .34 * exp(da * 2.4) * step(da, 0.) * step(.01, uA.z) - .3 * exp(db * 2.4) * step(db, 0.) * step(.01, uB.z);` : ''}
          diffuseColor.rgb = tint * (.93 + .14 * grain(${ground ? 'vW' : 'vP'} * 1.15));`)
        .replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>
          normal = normalize(normal + .10 * (vec3(n3(vP * 23.), n3(vP * 23. + 7.), n3(vP * 23. + 19.)) - .5));`);
    };
    m.customProgramCacheKey = () => 'paper' + ground;
    return m;
  }
  const add = (geometry, material, parent = scene) => {
    const mesh = new T.Mesh(geometry, material);
    mesh.castShadow = mesh.receiveShadow = true;
    mesh.frustumCulled = false;
    parent.add(mesh);
    return mesh;
  };
  const cut = (shape, depth, bevel = .025, curve = 40) => new T.ExtrudeGeometry(shape, { depth, bevelEnabled: bevel > 0, bevelThickness: bevel, bevelSize: bevel, bevelSegments: 3, curveSegments: curve });

  const floor = add(new T.PlaneGeometry(90, 90), paper(colors.groundA, colors.groundB, { ground: true }));
  floor.rotation.x = -Math.PI / 2;
  floor.castShadow = false;

  // ---- light ---------------------------------------------------------------
  const lamp = (size, reach, intensity, color) => {
    const l = new T.DirectionalLight(color, intensity);
    l.castShadow = true;
    l.shadow.mapSize.set(size, size);
    Object.assign(l.shadow.camera, { left: -reach, right: reach, top: reach, bottom: -reach, near: 1, far: 90 });
    l.shadow.normalBias = .035; l.shadow.bias = -.0006;
    scene.add(l, l.target);
    return l;
  };
  const sun = lamp(2048, 14, 2.15, 0xfff0da), sky = lamp(1024, 15, 1.75, 0xe2ecff);
  scene.add(new T.AmbientLight(0xffeee2, .78));

  // ---- the song, on one line of beats ---------------------------------------
  // Each part keeps its own notes. Copies on both sides close the loop.
  const spread = (list, from) => list.map((n) => ({ ...n, at: n.at + from }));
  const copies = (list) => [-1, 0, 1].flatMap((k) => spread(list, k * total));
  const tune = copies([...lead.filter((n) => n.at < solo), ...spread(lead, solo)]).sort((a, b) => a.at - b.at);
  const lo = Math.min(...lead.map((n) => n.note)), hi = Math.max(...lead.map((n) => n.note));
  const level = (note) => .7 + (note - lo) / Math.max(1, hi - lo) * 3.5;
  tune.forEach((n, i) => { n.end = tune[i + 1]?.at ?? n.at + .25; n.h = level(n.note); });
  const played = (list) => copies(spread(list, solo));

  // A step rises just before its note, is at full height on it, then gives.
  const RISE = Math.PI / 24;
  const stepHeight = (n, b) => {
    const s = (b - n.at) * beat;
    const press = s > 0 ? .34 * Math.exp(-13 * s) * Math.sin(Math.min(s * 30, Math.PI)) : 0;
    return FLOOR + (n.h - FLOOR) * spring(s + RISE, 24, 15) - press;
  };

  // ---- the folded ribbon ---------------------------------------------------
  const MAXP = 1100;
  const ribbonGeo = new T.BufferGeometry();
  const rp = new Float32Array(MAXP * 8 * 3), rn = new Float32Array(MAXP * 8 * 3);
  ribbonGeo.setAttribute('position', new T.BufferAttribute(rp, 3));
  ribbonGeo.setAttribute('normal', new T.BufferAttribute(rn, 3));
  const faces = [], edges = [];
  for (let i = 0; i < MAXP - 1; i++) for (let s = 0; s < 4; s++) {
    const a = i * 8 + s * 2, c = a + 8;
    (s < 2 ? faces : edges).push(a, c, a + 1, a + 1, c, c + 1);
  }
  ribbonGeo.setIndex([...faces, ...edges]);
  const ribbon = add(ribbonGeo, [paper(colors.ribbonA, colors.ribbonB, { side: T.DoubleSide }), paper(colors.edgeA, colors.edgeB, { side: T.DoubleSide })]);
  function drawRibbon(b) {
    const near = tune.filter((n) => n.end > b - 5.2 && n.at < b + 8);
    const line = [], FOLD = .1;
    near.forEach((n, i) => {
      const y = stepHeight(n, b), x0 = n.at * SPEED, x1 = n.end * SPEED, before = i ? stepHeight(near[i - 1], b) : y;
      for (let k = 0; k <= 9; k++) { // a rounded crease between two steps
        const v = k / 9, r = v * v * (3 - 2 * v);
        line.push([x0 + FOLD * (v - .5), before + (y - before) * r]);
      }
      line.push([(x0 + x1) / 2, y]);
    });
    const n = Math.min(line.length, MAXP);
    for (let i = 0; i < n; i++) {
      const [x, y] = line[i], p = line[Math.max(0, i - 1)], q = line[Math.min(n - 1, i + 1)];
      let tx = q[0] - p[0], ty = q[1] - p[1]; const l = Math.hypot(tx, ty) || 1; tx /= l; ty /= l;
      const nx = -ty, ny = tx, o = i * 24, H = THICK / 2, Z = DEPTH / 2;
      const put = (j, px, py, pz, ax, ay, az) => { rp.set([px, py, pz], o + j * 3); rn.set([ax, ay, az], o + j * 3); };
      const ux = x + nx * H, uy = y + ny * H, dx = x - nx * H, dy = y - ny * H;
      put(0, ux, uy, Z, nx, ny, 0); put(1, ux, uy, -Z, nx, ny, 0);
      put(2, dx, dy, -Z, -nx, -ny, 0); put(3, dx, dy, Z, -nx, -ny, 0);
      put(4, dx, dy, Z, 0, 0, 1); put(5, ux, uy, Z, 0, 0, 1);
      put(6, ux, uy, -Z, 0, 0, -1); put(7, dx, dy, -Z, 0, 0, -1);
    }
    // Rows past the end would trail a face back to the origin.
    ribbonGeo.clearGroups();
    ribbonGeo.setIndex(ribbonGeo.index);
    for (let i = n; i < MAXP; i++) rp.copyWithin(i * 24, (n - 1) * 24, n * 24);
    ribbonGeo.addGroup(0, faces.length, 0); ribbonGeo.addGroup(faces.length, edges.length, 1);
    ribbonGeo.attributes.position.needsUpdate = ribbonGeo.attributes.normal.needsUpdate = true;
    return near;
  }

  // ---- printed numbers -----------------------------------------------------
  const ink = new Map();
  function print(text) {
    if (ink.has(text)) return ink.get(text);
    const c = document.createElement('canvas'); c.width = 256; c.height = 160;
    const g = c.getContext('2d');
    g.fillStyle = '#fff'; g.textAlign = 'center'; g.textBaseline = 'middle';
    g.font = '700 120px "STIX Two Math", "Liberation Sans", sans-serif';
    g.fillText(text, 128, 86);
    const t = new T.CanvasTexture(c); t.anisotropy = 8;
    ink.set(text, t);
    return t;
  }
  const pool = (count, size) => Array.from({ length: count }, () => {
    const m = new T.Mesh(new T.PlaneGeometry(size, size * .625), new T.MeshBasicMaterial({ transparent: true, depthWrite: false }));
    m.rotation.x = -Math.PI / 2; m.renderOrder = 2;
    scene.add(m);
    return m;
  });
  const noteInk = pool(56, .86), axisInk = pool(18, 1);
  const inkA = new T.Color(colors.inkA), inkB = new T.Color(colors.inkB), noteA = new T.Color(colors.noteA), noteB = new T.Color(colors.noteB);

  // ---- the hopping heart ---------------------------------------------------
  const heart = new T.Group(), body = new T.Group();
  scene.add(heart); heart.add(body);
  {
    const s = new T.Shape();
    s.moveTo(0, 0); s.bezierCurveTo(-.22, .2, -.74, .5, -.74, .92); s.bezierCurveTo(-.74, 1.34, -.2, 1.44, 0, 1.06);
    s.bezierCurveTo(.2, 1.44, .74, 1.34, .74, .92); s.bezierCurveTo(.74, .5, .22, .2, 0, 0);
    const g = cut(s, .26, .09); g.translate(0, .09, -.13);
    add(g, paper(colors.heart), body);
    const dark = new T.MeshLambertMaterial({ color: 0x2a1826 }), white = new T.MeshBasicMaterial({ color: 0xffffff });
    heart.eyes = [-.23, .23].map((x) => {
      const e = add(new T.SphereGeometry(.085, 20, 14), dark, body); e.position.set(x, .93, .23); e.scale.z = .35;
      const w = new T.Mesh(new T.SphereGeometry(.028, 10, 8), white); w.position.set(.028, .035, .075); e.add(w);
      return e;
    });
    const smile = add(new T.TorusGeometry(.105, .026, 8, 20, Math.PI), dark, body);
    smile.rotation.z = Math.PI; smile.position.set(0, .8, .235); smile.scale.z = .5;
    for (const x of [-.42, .42]) {
      const c = add(new T.CircleGeometry(.075, 20), new T.MeshLambertMaterial({ color: colors.blush }), body);
      c.position.set(x, .8, .226); c.castShadow = false;
    }
  }
  const GRAVITY = 112;
  // Land in the open: further along a step that sits below the one before it.
  tune.forEach((n, i) => { n.spot = i && tune[i - 1].h > n.h + .25 ? Math.min(.74, (n.end - n.at) * SPEED * .56) : .37; });
  function hop(b) {
    let i = tune.findIndex((n) => n.at > b) - 1;
    const n = tune[i], next = tune[i + 1], s = (b - n.at) * beat, gap = (next.at - n.at) * beat;
    const rest = Math.min(.05, gap * .3);
    const x = b * SPEED + n.spot + (next.spot - n.spot) * smooth((s - rest) / (gap - rest));
    const ground = stepHeight(n, b) + THICK / 2;
    let y = ground, v = 0, free = 0;
    if (s > rest) {
      const from = stepHeight(n, n.at + rest / beat), to = stepHeight(next, next.at), d = gap - rest, u = s - rest;
      free = Math.sin(Math.PI * clamp(u / d)); // upright whenever it touches the paper
      v = (to - from + GRAVITY * d * d / 2) / d - GRAVITY * u;
      y = from + THICK / 2 + (to - from + GRAVITY * d * d / 2) / d * u - GRAVITY * u * u / 2;
    }
    const land = Math.exp(-s * 17) * Math.sin(s * 40);
    const air = clamp(Math.abs(v) / 26) * .22 * free;
    const sy = 1 - .62 * land + air;
    heart.position.set(x, y, 0);
    body.scale.set(.82 / Math.sqrt(sy), .82 * sy, .82 / Math.sqrt(sy));
    body.rotation.z = -clamp(v / 50, -.24, .24) * free - .05;
    heart.rotation.y = -.36;
    const blink = b % 4 > 3.82 ? .12 : 1;
    for (const e of heart.eyes) e.scale.y = blink * (1 + air);
  }

  // ---- things that pop up on the drop --------------------------------------
  const FOLD = total - .85;
  const phase = (b) => ((b % total) + total) % total;
  // 0 lies flat, 1 stands. Everything folds away before the loop closes.
  function stand(at, b, lead = .075) {
    const up = spring((b - at) * beat + lead, 21, 9);
    if (!up) return 0;
    const close = Math.floor(at / total) * total + FOLD + (phase(at) - FOLD + 5) * .05;
    return up * (1 - smooth((b - close) / .38));
  }

  const ringShape = (r, w) => { const s = new T.Shape(); s.absarc(0, 0, r, 0, Math.PI); s.absarc(0, 0, r - w, Math.PI, 0, true); return s; };
  const bLo = Math.min(...bass.map((n) => n.note)), bHi = Math.max(...bass.map((n) => n.note));
  const arches = played(bass).map((n, i) => {
    const group = new T.Group(), big = 3.1 - .8 * (n.note - bLo) / Math.max(1, bHi - bLo);
    group.position.set(n.at * SPEED + 1.1, 0, -2.3 - (i % 2) * .75);
    colors.arch.forEach((c, k) => {
      const r = big * (1 - k * .235), hinge = add(cut(ringShape(r, big * .235 + (k === 2 ? 0 : .03)), .2, .03), paper(c), group);
      hinge.position.z = k * .16;
    });
    scene.add(group);
    return { ...n, group };
  });

  const PLEATS = 22;
  const fans = played(snare).flatMap((n) => [0, 1].map((k) => {
    const g = new T.BufferGeometry(), count = PLEATS * 2;
    const pos = new Float32Array(count * 9);
    g.setAttribute('position', new T.BufferAttribute(pos, 3));
    const mesh = add(g, paper(k ? colors.fanB : colors.fanA, undefined, { side: T.DoubleSide }));
    const hub = add(new T.CylinderGeometry(.24 - k * .04, .24 - k * .04, .16, 32), paper(k ? colors.fanA : colors.fanB), mesh);
    hub.rotation.x = Math.PI / 2; hub.position.z = .2;
    mesh.position.set(n.at * SPEED + (k ? 2.45 : .2), k ? 4.9 : 3.5, k ? -5.9 : -5.2);
    return { ...n, k, mesh, pos, hub, r: k ? 1.25 : 2.15, late: k * .06 };
  }));
  function openFan(f, b) {
    const s = (b - f.at) * beat - f.late + .05, v = stand(f.at, b - f.late / beat, .05);
    f.mesh.visible = v > .01;
    if (!f.mesh.visible) return;
    const open = clamp(out(s / .26)) * clamp(v * 1.2), n = PLEATS * 2, turn = Math.PI * 2 * open;
    const at = (i, r) => { const a = Math.PI / 2 - turn / 2 + turn * i / n; return [Math.cos(a) * r, Math.sin(a) * r, (i % 2 ? .24 : 0) * r / f.r]; };
    for (let i = 0; i < n; i++) f.pos.set([0, 0, .1, ...at(i, f.r), ...at(i + 1, f.r)], i * 9);
    f.mesh.geometry.attributes.position.needsUpdate = true;
    f.mesh.geometry.computeVertexNormals();
    f.mesh.scale.setScalar(Math.max(.01, v));
    f.mesh.rotation.z = -(b - f.at) * .22 - (1 - open) * 1.6;
  }

  const tent = (() => {
    const s = new T.Shape(); s.moveTo(-.34, 0); s.lineTo(0, .95); s.lineTo(.34, 0); s.closePath();
    const g = cut(s, .5, .012, 4); g.translate(0, 0, -.25); return g;
  })();
  const tents = played(hat).map((n, i) => {
    const mesh = add(tent, paper(colors.hat[i % colors.hat.length]));
    mesh.position.set(n.at * SPEED + .3, 0, 2.05); mesh.rotation.y = -.35;
    return { ...n, mesh, size: .75 + .55 * (n.velocity / 127) };
  });

  // Kick: rings of card that run out across the page.
  const TURN = 72;
  const rings = played(kick).flatMap((n) => [0, 1, 2].map((k) => {
    const g = new T.BufferGeometry(), pos = new Float32Array((TURN + 1) * 18);
    g.setAttribute('position', new T.BufferAttribute(pos, 3));
    const idx = [];
    for (let i = 0; i < TURN; i++) for (let s = 0; s < 3; s++) { const a = i * 6 + s * 2, c = a + 6; idx.push(a, a + 1, c, a + 1, c + 1, c); }
    g.setIndex(idx);
    const mesh = add(g, paper(colors.ring[k], undefined, { side: T.DoubleSide }));
    mesh.position.set(n.at * SPEED + .32, 0, 0);
    return { ...n, k, mesh, pos };
  }));
  function runRing(r, b) {
    const s = (b - r.at) * beat - r.k * .045, life = s / .62;
    r.mesh.visible = life > 0 && life < 1;
    if (!r.mesh.visible) return;
    const force = .55 + .45 * r.velocity / 127, R = .7 + 6.4 * force * out(life), w = .75 * (1 - life) ** 1.4 * force, y = .16 * (1 - life) + .012 + .004 * r.k;
    for (let i = 0; i <= TURN; i++) {
      const a = i / TURN * Math.PI * 2, c = Math.cos(a), d = Math.sin(a), I = R - w;
      r.pos.set([c * I, 0, d * I, c * I, y, d * I, c * I, y, d * I, c * R, y, d * R, c * R, y, d * R, c * R, 0, d * R], i * 18);
    }
    r.mesh.geometry.attributes.position.needsUpdate = true;
    r.mesh.geometry.computeVertexNormals();
  }

  // Confetti, thrown on the drop and again on every fourth bar line.
  const FLAKES = 74, flakeGeo = new T.BoxGeometry(.2, .012, .13);
  const flakeMats = colors.confetti.map((c) => paper(c));
  const bursts = [];
  for (let at = solo; at < total - 2; at += 8) bursts.push({ at, scale: 1 });
  const flakes = copies(bursts).flatMap((n, j) => Array.from({ length: FLAKES }, (_, i) => {
    const mesh = add(flakeGeo, flakeMats[i % flakeMats.length]), q = i + 1;
    const a = rand(q) * Math.PI * 2, v = 2 + 6.5 * rand(q + 200);
    return { ...n, mesh, a, v, up: 10 + 11 * rand(q + 400), x: n.at * SPEED + 1.2, spin: 6 + 12 * rand(q + 600), tilt: rand(q + 800) * 6 };
  }));
  function throwFlake(f, b) {
    const s = (b - f.at) * beat;
    f.mesh.visible = s > 0 && b - f.at < 6;
    if (!f.mesh.visible) return;
    const drag = (1 - Math.exp(-2.1 * s)) / 2.1, y = f.up * drag - 5.2 * s * s * .62 + 1.2, down = y < .03;
    const fade = 1 - smooth((b - f.at - 4.6) / 1);
    f.mesh.position.set(f.x + Math.cos(f.a) * f.v * drag + s * 2.4 * Math.exp(-s), Math.max(.03, y), Math.sin(f.a) * f.v * drag * .8);
    if (down) f.mesh.rotation.set(0, f.tilt, 0); else f.mesh.rotation.set(f.tilt + s * f.spin, f.tilt, s * f.spin * .7);
    f.mesh.scale.setScalar(Math.max(.001, fade));
  }

  // ---- camera and drawing --------------------------------------------------
  const camera = new T.PerspectiveCamera(22, width / height, 5, 160);
  const ease = (b) => smooth((phase(b) - solo + .06) / .7) * (1 - smooth((phase(b) - total + .95) / .95));
  function aim(b, jx, jy) {
    const p = phase(b), inDrop = ease(b), tighten = smooth((p - solo + 1.5) / 1.4) * (p < solo ? 1 : 1 - smooth((p - solo) / .25));
    let punch = 0;
    for (const n of thumps) { const s = (b - n.at) * beat; if (s > 0 && s < .5) punch = Math.max(punch, Math.exp(-s * 11) * (n.velocity / 127)); }
    const dist = 41 - tighten * 3.4 + inDrop * 14 - punch * 1.25;
    const target = new T.Vector3(b * SPEED + .9 + inDrop * .3, 1.75 + inDrop * .55, -inDrop * .7);
    const dir = new T.Vector3(-.46 + .05 * Math.sin(b / total * Math.PI * 2), .69, 1).normalize();
    camera.position.copy(target).addScaledVector(dir, dist);
    camera.lookAt(target);
    camera.setViewOffset(width, height, jx, height * .138 + jy, width, height);
  }
  const thumps = played(kick);

  const rt = () => new T.WebGLRenderTarget(width, height, { type: T.HalfFloatType, depthBuffer: true });
  const one = rt(), sum = new T.WebGLRenderTarget(width, height, { type: T.FloatType, depthBuffer: false });
  const quad = new T.Mesh(new T.PlaneGeometry(2, 2)), flat = new T.Scene(), flatCam = new T.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  quad.frustumCulled = false; flat.add(quad);
  const vert = 'varying vec2 u; void main(){u=uv;gl_Position=vec4(position.xy,0.,1.);}';
  const addMat = new T.ShaderMaterial({ uniforms: { t: { value: one.texture }, k: { value: 1 } }, vertexShader: vert,
    fragmentShader: 'varying vec2 u;uniform sampler2D t;uniform float k;void main(){gl_FragColor=vec4(min(texture2D(t,u).rgb,vec3(4.))*k,1.);}',
    blending: T.CustomBlending, blendSrc: T.OneFactor, blendDst: T.OneFactor, depthTest: false, depthWrite: false });
  const showMat = new T.ShaderMaterial({ uniforms: { t: { value: sum.texture } }, vertexShader: vert, depthTest: false, depthWrite: false,
    fragmentShader: `varying vec2 u;uniform sampler2D t;void main(){vec3 c=texture2D(t,u).rgb;
      vec2 v=(u-vec2(.5,.62))*vec2(.9,1.);c*=1.-.3*smoothstep(.3,.95,length(v)*1.35);
      c=c/(1.+max(vec3(0.),c-.82)*.7);
      c=mix(12.92*c,1.055*pow(max(c,vec3(0.)),vec3(1./2.4))-.055,step(.0031308,c));
      float n=fract(sin(dot(gl_FragCoord.xy,vec2(12.9898,78.233)))*43758.5453);
      gl_FragColor=vec4(c+(n-.5)/255.,1.);}` });

  function pose(b) {
    // Colours sweep out from the heart, slightly ahead of the beat.
    const p = phase(b), base = b - p;
    wipe.uA.value.set((base + solo) * SPEED + .32, 0, p >= solo ? 34 * smooth((p - solo) / 1.15) ** 1.1 + .02 + Math.max(0, p - solo - 1) * SPEED * 3 : 0);
    const back = total - .8;
    wipe.uB.value.set((base + back) * SPEED + .32, 0, p >= back ? 36 * smooth((p - back) / 1.05) ** 1.15 : 0);
    if (p < solo) wipe.uA.value.z = 0;
    floor.position.x = b * SPEED;
    const near = drawRibbon(b);
    const lit = (x, z) => Math.hypot(x - wipe.uA.value.x, z) < wipe.uA.value.z && Math.hypot(x - wipe.uB.value.x, z) >= wipe.uB.value.z;
    noteInk.forEach((m, i) => {
      const n = near[i];
      m.visible = !!n;
      if (!n) return;
      const on = b >= n.at && b < n.at + .25;
      m.material.map = print(String(n.note)); m.material.color.copy(lit(n.at * SPEED + .4, .5) ? noteB : noteA);
      m.material.opacity = b >= n.at - .1 ? 1 : .55;
      m.position.set(n.at * SPEED + .4, stepHeight(n, b) + THICK / 2 + .012, .5);
      m.scale.setScalar(on ? 1.12 : 1);
    });
    axisInk.forEach((m, i) => {
      const k = Math.floor(b) - 5 + i, q = ((k % total) + total) % total, v = q < solo ? q - 8 : (q - solo) % 16 - 8;
      m.material.map = print(String(v).replace('-', '−')); m.material.color.copy(lit(k * SPEED, 3.35) ? inkB : inkA); m.material.opacity = .8;
      m.position.set(k * SPEED + .05, .012, 3.35);
    });
    hop(b);
    for (const a of arches) {
      let any = false;
      a.group.children.forEach((c, k) => {
        const v = stand(a.at, b - k * .05);
        c.visible = v > .01; any ||= c.visible;
        c.rotation.x = -Math.PI / 2 * (1 - v) * .98;
        const s = clamp(v * 1.6, .01, 1), beatIn = (b - a.at) * beat;
        const wob = beatIn > 0 ? .055 * Math.exp(-beatIn * 5) * Math.sin(beatIn * 46 - k) : 0;
        c.scale.set(s * (1 + wob), s * (1 - wob), 1);
      });
      a.group.visible = any;
    }
    for (const f of fans) openFan(f, b);
    for (const t of tents) {
      const v = stand(t.at, b, .06);
      t.mesh.visible = v > .01;
      t.mesh.scale.set(t.size * (1.3 - .3 * v), t.size * Math.max(.01, v), t.size);
    }
    for (const r of rings) runRing(r, b);
    for (const f of flakes) throwFlake(f, b);
  }

  const G = 1.32471795724;
  return {
    canvas,
    /** Averages many moments, sun positions and patches of sky into one picture. */
    draw(time, shutter = 1 / 120, count = samples) {
      gl.setRenderTarget(sum); gl.setClearColor(0, 0); gl.clear();
      for (let i = 0; i < count; i++) {
        const r1 = (.5 + i / G) % 1, r2 = (.5 + i / (G * G)) % 1, r3 = (i + .5) / count, r4 = (.5 + i * .61803398875) % 1;
        const b = (time + (r3 - .5) * shutter) / beat;
        pose(b);
        aim(b, r1 - .5, r2 - .5);
        const cx = b * SPEED + 1.5, a = r1 * Math.PI * 2, r = Math.sqrt(r2) * 2.6;
        sun.target.position.set(cx, 0, -1);
        sun.position.set(cx - 15 + Math.cos(a) * r, 27, 11 + Math.sin(a) * r);
        const sa = r4 * Math.PI * 2, el = Math.sqrt(.04 + .92 * r1), side = Math.sqrt(1 - el * el);
        sky.target.position.set(cx, 0, -1);
        sky.position.set(cx + Math.cos(sa) * side * 38, el * 38, -1 + Math.sin(sa) * side * 38);
        gl.autoClear = true;
        gl.setRenderTarget(one); gl.render(scene, camera);
        gl.autoClear = false;
        addMat.uniforms.k.value = 1 / count; quad.material = addMat;
        gl.setRenderTarget(sum); gl.render(flat, flatCam);
      }
      quad.material = showMat; gl.setRenderTarget(null); gl.render(flat, flatCam);
    },
    frame(time, ...rest) { this.draw(time, ...rest); return canvas.toDataURL('image/jpeg', .97); },
  };
}
globalThis.PaperScene = makeScene;
