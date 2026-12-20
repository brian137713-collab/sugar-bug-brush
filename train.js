// Sugar Bug Brush: the toy-train cheer squad that rides along the bottom of the screen.
// ES module. Draws into a transparent full-screen canvas laid over the camera picture.
// API: createTrain(canvas) -> { resize, update, start, gem, sectionDone, finish, topY }
// It never plays sounds; the game owns all audio.
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

const MODELS = new URL('./models/', import.meta.url).href;
const TAU = Math.PI * 2;
const GEM_REST = 0.55;
const WHITE = new THREE.Color(1, 1, 1);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const smooth = k => k * k * (3 - 2 * k);
const lerp = (a, b, k) => a + (b - a) * k;

/* ---------- look ---------- */
const WAGON_COLORS = [0x3f86e0, 0xff7c5c, 0x9a55c9, 0xc39af0];     // blue, coral, plum, lilac: one wagon per dinosaur
const GEM_FILES = ['gem_cyan', 'gem_pink', 'gem_yellow', 'gem_green'];
const GEM_GLOW = [0x5fe8ff, 0xff7fc8, 0xffe066, 0x7dff8a];
const CHAR_DEFS = [
  { file: '01_amber_dinosaur', flier: false, scale: 1.4 },
  { file: '02_aqua_pterosaur', flier: true, scale: 1.25 },
  { file: '03_lime_pterosaur', flier: true, scale: 1.2 },
  { file: '04_mint_pterosaur', flier: true, scale: 1.45 },
];
const SEAT_Y = 1.45, SEAT_Z = -0.32;   // the kit's 'seat' marker (model Z 1.28, Y -0.32) in Y-up wagon space
const JOINTS = ['character_root', 'body', 'head', 'lower_jaw_or_beak', 'arm_L', 'arm_R', 'wing_L', 'wing_R', 'upper_leg_L', 'upper_leg_R', 'lower_leg_L', 'lower_leg_R', 'foot_L', 'foot_R', 'tail_segment_01', 'tail_segment_02', 'tail_segment_03'];

/* ---------- model baking: each model becomes a few vertex-coloured meshes (one per moving joint) ---------- */
const CONV = new THREE.Matrix4().makeRotationY(Math.PI).multiply(new THREE.Matrix4().makeRotationX(-Math.PI / 2)); // kit is Z-up facing +Y -> Y-up facing +Z
function prep(mesh, matrix, colorFn){
  const g = mesh.geometry.index ? mesh.geometry.toNonIndexed() : mesh.geometry.clone();
  for (const k of Object.keys(g.attributes)) if (k !== 'position' && k !== 'normal') g.deleteAttribute(k);
  g.applyMatrix4(matrix); if (!g.attributes.normal) g.computeVertexNormals();
  // the kit stores sRGB values in baseColorFactor, so convert them to linear here
  const c = (colorFn && colorFn(mesh.material.name)) || mesh.material.color.clone().convertSRGBToLinear();
  const n = g.attributes.position.count, arr = new Float32Array(n * 3);
  for (let i = 0; i < n; i++){ arr[i * 3] = c.r; arr[i * 3 + 1] = c.g; arr[i * 3 + 2] = c.b; }
  g.setAttribute('color', new THREE.BufferAttribute(arr, 3));
  return g;
}
function bakeStatic(root, o = {}){                    // -> one merged geometry in Y-up coordinates
  root.updateMatrixWorld(true); const list = [], m4 = new THREE.Matrix4();
  root.traverse(m => { if (m.isMesh && !(o.skip && o.skip(m.name))) list.push(prep(m, m4.copy(CONV).multiply(m.matrixWorld), o.color)); });
  return mergeGeometries(list);
}
const isPivot = n => !n.isMesh || /wheel_\d+$/.test(n.name);
function bakeRig(root, mat, o = {}){                  // keeps the joints, merges everything hanging off each joint
  root.updateMatrixWorld(true); const groups = new Map(), kill = [];
  root.traverse(m => {
    if (!m.isMesh) return;
    if (o.skip && o.skip(m.name)){ kill.push(m); return; }
    let p = m; while (!isPivot(p)) p = p.parent;
    const g = prep(m, new THREE.Matrix4().copy(p.matrixWorld).invert().multiply(m.matrixWorld), o.color);
    if (!groups.has(p)) groups.set(p, []); groups.get(p).push(g); if (p !== m) kill.push(m);
  });
  kill.forEach(m => m.parent && m.parent.remove(m));
  for (const [p, list] of groups){
    const geo = mergeGeometries(list);
    if (p.isMesh){ p.geometry = geo; p.material = mat; } else { const mm = new THREE.Mesh(geo, mat); p.add(mm); }
  }
  const wrap = new THREE.Group(); wrap.rotation.y = Math.PI; root.rotation.x = -Math.PI / 2; wrap.add(root);
  return wrap;
}

function starTexture(){
  const c = document.createElement('canvas'); c.width = c.height = 64; const x = c.getContext('2d');
  const g = x.createRadialGradient(32, 32, 0, 32, 32, 32);
  g.addColorStop(0, 'rgba(255,255,255,1)'); g.addColorStop(0.25, 'rgba(255,255,255,0.55)'); g.addColorStop(1, 'rgba(255,255,255,0)');
  x.fillStyle = g; x.fillRect(0, 0, 64, 64);
  x.fillStyle = 'rgba(255,255,255,0.95)'; x.beginPath();
  for (let i = 0; i < 8; i++){ const a = i * Math.PI / 4, r = i % 2 ? 7 : 31; x.lineTo(32 + Math.cos(a) * r, 32 + Math.sin(a) * r); }
  x.closePath(); x.fill();
  const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; return t;
}

export async function createTrain(canvas){
  const reduce = !!(window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches);
  const MOT = reduce ? 0.4 : 1;                       // scales every wiggle and bounce

  let renderer = null;
  try {
    renderer = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: true, powerPreference: 'low-power' });
    renderer.setClearColor(0x000000, 0);
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  } catch (e){ console.warn('train: WebGL unavailable', e); }

  const scene = new THREE.Scene();
  const cam = new THREE.PerspectiveCamera(16, 1, 0.5, 400);
  scene.add(new THREE.HemisphereLight(0xfff3e4, 0x6c5d8c, 2.1));
  const sun = new THREE.DirectionalLight(0xffffff, 2.0); sun.position.set(6, 10, 9); scene.add(sun);
  const fill = new THREE.DirectionalLight(0xbfd8ff, 0.6); fill.position.set(-8, 3, -4); scene.add(fill);

  const VC = new THREE.MeshPhongMaterial({ vertexColors: true, shininess: 38, specular: 0x262626 });   // glossy toy plastic
  const GEM_MAT = new THREE.MeshPhongMaterial({ vertexColors: true, shininess: 90, specular: 0x777777, emissive: 0x2a2a2a });
  const PUFF_MAT = new THREE.MeshLambertMaterial({ color: 0xffffff, emissive: 0xb4b4bc, transparent: true, depthWrite: false });

  const trainRoot = new THREE.Group(); scene.add(trainRoot);
  const cars = [], wheels = [], chars = [], puffs = [], flying = [], landed = [];
  let chimney = null, cargo = null, pile = null, engineGroup = null, trackMesh = null, trackGeo = null;
  let gemGeos = [], puffGeo = null, ready = false;
  const box = { minX: -30, maxX: 4, top: 5.8 };     // train extent in trainRoot space

  /* ---------- sparkles: one Points draw call for every twinkle ---------- */
  const SPARK_N = 90, sp = [], spPos = new Float32Array(SPARK_N * 3), spCol = new Float32Array(SPARK_N * 4);
  const spGeo = new THREE.BufferGeometry();
  spGeo.setAttribute('position', new THREE.BufferAttribute(spPos, 3)); spGeo.setAttribute('color', new THREE.BufferAttribute(spCol, 4));
  const spMat = new THREE.PointsMaterial({ size: 22, map: starTexture(), vertexColors: true, transparent: true, depthWrite: false, depthTest: false, sizeAttenuation: false });
  const sparks = new THREE.Points(spGeo, spMat); sparks.frustumCulled = false; sparks.renderOrder = 5; scene.add(sparks);
  for (let i = 0; i < SPARK_N; i++) sp.push({ life: 0, max: 1, p: new THREE.Vector3(), v: new THREE.Vector3(), c: new THREE.Color() });
  let spNext = 0;
  function spark(pos, color, spd = 1.5, life = 0.7){
    const s = sp[spNext]; spNext = (spNext + 1) % SPARK_N;
    s.p.copy(pos); s.v.set((Math.random() - 0.5) * spd, (Math.random() * 0.8 + 0.2) * spd, (Math.random() - 0.5) * spd);
    s.life = s.max = life * (0.7 + Math.random() * 0.6); s.c.set(color).lerp(WHITE, 0.35);
  }

  /* ---------- layout state ---------- */
  let W = 1, H = 1, bandTop = 0, contentTop = 0, xLeft = -40, xRight = 40;
  const camDir = new THREE.Vector3(), camTarget = new THREE.Vector3();

  /* ---------- game state ---------- */
  let mode = 'title', finishing = false, phase = 'party', phaseT = 0, posX = 0, vel = 0, brush = 0, chugT = 0, idlePuffT = 0;
  let gemCount = 0, tootT = 0, engineHop = 0, lastState = null, cheerAll = 0;

  /* ---------- loading ---------- */
  const loader = new GLTFLoader();
  const load = name => loader.loadAsync(MODELS + name + '.glb').then(g => g.scene);

  async function build(){
    const names = ['engine', 'wagon_passenger', 'wagon_cargo', 'gem_pile', 'track_straight', 'smoke_puff', ...GEM_FILES];
    const charNames = CHAR_DEFS.flatMap(d => [d.file, d.file + '_seated']);
    const all = await Promise.all([...names, ...charNames].map(load));
    const M = {}; [...names, ...charNames].forEach((n, i) => M[n] = all[i]);

    /* cars, chained along +X (front of the train points right) */
    const car = (root, o) => {
      const wrap = bakeRig(root, VC, o); wrap.updateMatrixWorld(true); const bb = new THREE.Box3().setFromObject(wrap);   // measured before it has a parent
      const g = new THREE.Group(); g.rotation.y = Math.PI / 2; g.add(wrap); trainRoot.add(g);
      root.traverse(n => { if (/wheel_\d+$/.test(n.name)) wheels.push({ n, r: n.name.startsWith('engine') ? 0.62 : 0.5 }); });
      g.userData.zmin = bb.min.z; g.userData.zmax = bb.max.z; g.userData.top = bb.max.y; cars.push(g); return g;
    };
    engineGroup = car(M.engine); chimney = M.engine.getObjectByName('chimney_top');
    const wagonRoots = [M.wagon_passenger, ...[1, 2, 3].map(() => M.wagon_passenger.clone(true))];   // clone before baking
    for (let i = 0; i < 4; i++){
      const col = new THREE.Color(WAGON_COLORS[i]).convertSRGBToLinear();
      const root = wagonRoots[i];
      car(root, { skip: n => n.includes('bench'), color: n => n === 'wagon_body' ? col : null });
    }
    cargo = car(M.wagon_cargo);
    // chain: each car's front (zmax) meets the previous car's back (zmin); couplers overlap a little
    let x = 0;
    cars.forEach((g, i) => {
      if (i === 0){ x = 0; }
      else { const prev = cars[i - 1]; x = prev.position.x + prev.userData.zmin - g.userData.zmax + 0.32; }
      g.position.set(x, 0.3, 0);
    });
    box.maxX = cars[0].userData.zmax; box.minX = cargo.position.x + cargo.userData.zmin;
    trainRoot.updateMatrixWorld(true);

    /* gems and the pile in the cargo wagon */
    gemGeos = GEM_FILES.map(n => { const g = bakeStatic(M[n]); g.computeBoundingBox(); const c = new THREE.Vector3(); g.boundingBox.getCenter(c); g.translate(-c.x, -c.y, -c.z); return g; });
    const pg = bakeStatic(M.gem_pile); pg.computeBoundingBox(); const pc = new THREE.Vector3(); pg.boundingBox.getCenter(pc); pg.translate(-pc.x, -pg.boundingBox.min.y, -pc.z);
    pile = new THREE.Mesh(pg, GEM_MAT); pile.position.set(0, 1.18, 0); pile.scale.setScalar(0.001); pile.visible = false; cargo.add(pile);

    /* steam */
    puffGeo = bakeStatic(M.smoke_puff); puffGeo.computeBoundingBox(); { const c = new THREE.Vector3(); puffGeo.boundingBox.getCenter(c); puffGeo.translate(-c.x, -c.y, -c.z); }
    for (let i = 0; i < 14; i++){ const m = new THREE.Mesh(puffGeo, PUFF_MAT.clone()); m.visible = false; m.userData = { life: 0, max: 1, big: 0, vx: 0 }; m.renderOrder = 3; scene.add(m); puffs.push(m); }

    /* track: built to cover the screen width on resize */
    trackGeo = bakeStatic(M.track_straight); trackGeo.rotateY(Math.PI / 2);

    /* dinosaurs */
    for (let i = 0; i < CHAR_DEFS.length; i++){
      const d = CHAR_DEFS[i], root = M[d.file], seated = M[d.file + '_seated'];
      const rig = new THREE.Group(); rig.rotation.order = 'YXZ'; rig.add(bakeRig(root, VC));
      const nodes = {}, base = {}, seat = {};
      for (const n of JOINTS){
        const o = root.getObjectByName(n); if (!o) continue; nodes[n] = o; base[n] = o.position.clone();
        const s = seated.getObjectByName(n); seat[n] = { q: s ? s.quaternion.clone() : null, t: s ? s.position.clone() : null };
      }
      const wagon = cars[1 + i];
      wagon.add(rig);
      chars.push({ ...d, i, rig, nodes, base, seat, wagon, home: new THREE.Vector3(0, SEAT_Y, SEAT_Z), mode: i === 0 ? 'ride' : 'hidden',
        fly: null, cheer: 0, hop: 0, ph: i * 1.7, yaw: 0, sit: 1, wave: 0 });
      rig.visible = i === 0; rig.scale.setScalar(d.scale);
    }
    ready = true;
    layout();
  }

  /* ---------- camera framing: the train fills the bottom band, never the face area ---------- */
  function layout(){
    if (!renderer) return;
    renderer.setSize(W, H, false);
    const portrait = H > W;
    const bandFrac = portrait ? (W / H < 0.6 ? 0.22 : 0.25) : 0.25;
    const Hb = Math.max(60, H * bandFrac);
    bandTop = H - Hb;
    const aspect = W / Hb;
    // narrower screens get a more three-quarter view so the long train still reads big
    const narrow = clamp((6 - aspect) / 4.2, 0, 1);            // 0 wide landscape band, 1 phone portrait
    const yaw = lerp(0.24, 0.72, narrow), pitch = lerp(0.12, 0.27, narrow);
    cam.fov = lerp(15, 20, narrow); cam.aspect = aspect; cam.clearViewOffset(); cam.updateProjectionMatrix();
    camDir.set(Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), Math.cos(yaw) * Math.cos(pitch));
    const pts = [];
    for (const x of [box.minX - 0.2, box.maxX + 0.2]) for (const y of [0.05, box.top]) for (const z of [-1.5, 1.5]) pts.push(new THREE.Vector3(x, y, z));
    const mxL = 0.03, mBot = 0.06, mTop = 0.02;              // NDC margins
    camTarget.set((box.minX + box.maxX) / 2, box.top / 2, 0);
    let D = 60; const v = new THREE.Vector3(), right = new THREE.Vector3(), up = new THREE.Vector3();
    for (let it = 0; it < 14; it++){
      cam.position.copy(camTarget).addScaledVector(camDir, D); cam.lookAt(camTarget); cam.updateMatrixWorld();
      let x0 = 1e9, x1 = -1e9, y0 = 1e9, y1 = -1e9;
      for (const p of pts){ v.copy(p).project(cam); x0 = Math.min(x0, v.x); x1 = Math.max(x1, v.x); y0 = Math.min(y0, v.y); y1 = Math.max(y1, v.y); }
      const s = Math.max((x1 - x0) / (2 - 2 * mxL), (y1 - y0) / (2 - mBot - mTop));
      const th = Math.tan(cam.fov * Math.PI / 360) * D;
      right.setFromMatrixColumn(cam.matrixWorld, 0); up.setFromMatrixColumn(cam.matrixWorld, 1);
      camTarget.addScaledVector(right, (x0 + x1) / 2 * th * aspect).addScaledVector(up, (y0 - (-1 + mBot)) * th * 0.9);
      D *= lerp(1, s, 0.8);
    }
    cam.position.copy(camTarget).addScaledVector(camDir, D); cam.lookAt(camTarget);
    // render the whole screen, with the band camera's frame sitting in the bottom band
    cam.aspect = aspect; cam.setViewOffset(W, Hb, 0, -(H - Hb), W, H); cam.updateProjectionMatrix(); cam.updateMatrixWorld();
    // where does the content actually reach?
    let topPx = H;
    for (const p of pts){ v.copy(p).project(cam); topPx = Math.min(topPx, (1 - v.y) / 2 * H); }
    contentTop = Math.max(bandTop, topPx - 6);
    // world X range of the screen along the track, for the track length and the finish loop
    const ray = new THREE.Raycaster(), plane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0), hit = new THREE.Vector3();
    xLeft = 1e9; xRight = -1e9;
    for (const [sx, sy] of [[0, H], [W, H], [0, bandTop - H * 0.1], [W, bandTop - H * 0.1]]){
      ray.setFromCamera(new THREE.Vector2(sx / W * 2 - 1, 1 - sy / H * 2), cam);
      if (ray.ray.intersectPlane(plane, hit)){ xLeft = Math.min(xLeft, hit.x); xRight = Math.max(xRight, hit.x); }
    }
    if (!isFinite(xLeft) || xRight - xLeft > 400){ xLeft = box.minX - 30; xRight = box.maxX + 30; }
    buildTrack();
  }
  function buildTrack(){
    if (!trackGeo) return;
    const a = Math.floor((xLeft - 6) / 4), b = Math.ceil((xRight + 6) / 4), list = [];
    for (let i = a; i <= b && list.length < 60; i++){ const g = trackGeo.clone(); g.translate(i * 4, 0, 0); list.push(g); }
    if (trackMesh){ scene.remove(trackMesh); trackMesh.geometry.dispose(); }
    trackMesh = new THREE.Mesh(mergeGeometries(list), VC); scene.add(trackMesh);
    list.forEach(g => g.dispose());
  }

  /* ---------- helpers ---------- */
  const tmp = new THREE.Vector3(), tmp2 = new THREE.Vector3();
  function screenToWorld(sx, sy, z, out){
    const ray = new THREE.Raycaster(); ray.setFromCamera(new THREE.Vector2(sx / W * 2 - 1, 1 - sy / H * 2), cam);
    const plane = new THREE.Plane(new THREE.Vector3(0, 0, 1), -z);
    if (!ray.ray.intersectPlane(plane, out)) out.copy(ray.ray.at(30, out));
    return out;
  }
  function puff(big = 0){
    if (!chimney) return;
    const p = puffs.find(p => p.userData.life <= 0) || puffs.reduce((a, b) => a.userData.life < b.userData.life ? a : b);
    chimney.getWorldPosition(p.position); p.position.y += 0.2;
    p.userData.life = p.userData.max = big ? 1.6 : 1.1; p.userData.big = big; p.userData.vx = -(0.6 + Math.random() * 0.6) - vel * 0.6;
    p.rotation.set(0, Math.random() * TAU, (Math.random() - 0.5) * 0.4); p.visible = true;
  }
  function seatWorld(c, out){ return c.wagon.localToWorld(out.copy(c.home)); }
  function cargoTop(out){ return cargo.localToWorld(out.set(0, 1.2 + pileHeight(), 0)); }
  const pileLevel = () => gemCount <= 0 ? 0 : clamp(0.4 + Math.sqrt(gemCount) * 0.2, 0, 2.1);   // grows quickly at first, then slowly
  const pileHeight = () => pileLevel() * 0.76;

  /* ---------- dinosaur arrival ---------- */
  function arrive(i, delay = 0){
    const c = chars[i]; if (!c || c.mode !== 'hidden') return;
    c.mode = 'fly'; c.rig.visible = false;
    const fromRight = i % 2 === 1;
    const sx = fromRight ? W + Math.max(80, W * 0.12) : -Math.max(80, W * 0.12), sy = bandTop - H * 0.16;
    const startW = screenToWorld(sx, sy, 0, new THREE.Vector3());
    const p0 = c.wagon.worldToLocal(startW.clone());
    const p3 = c.home.clone();
    const p2 = c.home.clone().add(new THREE.Vector3(0, 3.2, 0));
    const p1 = p0.clone().lerp(p2, 0.5).add(new THREE.Vector3(0, 2.5, 0));
    c.fly = { t: -delay, dur: reduce ? 1.6 : 2.3, p0, p1, p2, p3 };
  }
  function bezier(f, k, out){
    const u = 1 - k;
    return out.set(0, 0, 0).addScaledVector(f.p0, u * u * u).addScaledVector(f.p1, 3 * u * u * k).addScaledVector(f.p2, 3 * u * k * k).addScaledVector(f.p3, k * k * k);
  }

  /* ---------- posing ---------- */
  const IDQ = new THREE.Quaternion(), qa = new THREE.Quaternion(), ea = new THREE.Euler();
  function joint(c, name, sit, x = 0, y = 0, z = 0){
    const n = c.nodes[name]; if (!n) return; const s = c.seat[name];
    if (s.q) n.quaternion.copy(IDQ).slerp(s.q, sit); else n.quaternion.identity();
    if (s.t) n.position.lerpVectors(c.base[name], s.t, sit);
    if (x || y || z) n.quaternion.multiply(qa.setFromEuler(ea.set(x, y, z)));
  }
  function pose(c, t, o){
    const { sit, flap, cheer, wave, dance, bob } = o, m = MOT;
    const hype = Math.max(cheer, dance * (0.55 + 0.45 * Math.sin(t * 7 + c.ph)));
    joint(c, 'character_root', sit); joint(c, 'body', sit, -0.12 * hype * m);
    joint(c, 'head', sit, (0.32 * hype + Math.sin(t * 9 + c.ph) * 0.06 * bob) * m + Math.sin(t * 1.6 + c.ph) * 0.05 * m, 0, Math.sin(t * 0.9 + c.ph * 2) * 0.22 * m * (1 - flap));
    joint(c, 'lower_jaw_or_beak', sit, (c.flier ? -0.18 : -0.5) * Math.max(hype, wave * 0.6));
    if (c.flier){
      const f = flap * (0.9 + 0.6 * Math.sin(t * 15 + c.ph)) + hype * (0.7 + 0.5 * Math.sin(t * 13 + c.ph)) * m + 0.06 + 0.05 * Math.sin(t * 2 + c.ph) + bob * 0.1 * (1 + Math.sin(t * 6 + c.ph));
      joint(c, 'arm_L', sit, 0, f, 0); joint(c, 'arm_R', sit, 0, -f, 0);
      joint(c, 'wing_L', sit, 0, f * 0.4, 0); joint(c, 'wing_R', sit, 0, -f * 0.4, 0);
    } else {
      const wv = wave * (Math.sin(t * 8) * 0.45);
      const armUp = hype * (1.7 + 0.3 * Math.sin(t * 10 + c.ph)) * (0.6 + 0.4 * m);
      joint(c, 'arm_L', sit, armUp + bob * 0.3 * Math.sin(t * 6) * m + wave * 0.2);
      joint(c, 'arm_R', sit, Math.max(armUp, wave * 2.3), 0, wv);
    }
    const legBack = flap * -0.6;
    joint(c, 'upper_leg_L', sit, legBack * (1 - sit)); joint(c, 'upper_leg_R', sit, legBack * (1 - sit));
    joint(c, 'lower_leg_L', sit, flap * 0.3 * (1 - sit)); joint(c, 'lower_leg_R', sit, flap * 0.3 * (1 - sit));
    joint(c, 'foot_L', sit); joint(c, 'foot_R', sit);
    const wag = Math.sin(t * 5 + c.ph) * (0.12 + 0.25 * hype + 0.1 * bob) * m;
    joint(c, 'tail_segment_01', sit, 0, 0, wag); joint(c, 'tail_segment_02', sit, 0, 0, wag * 1.2); joint(c, 'tail_segment_03', sit, 0, 0, wag * 1.4);
  }

  /* ---------- per frame ---------- */
  const camYawLocal = () => Math.atan2(camDir.x, camDir.z) - Math.PI / 2;   // facing the camera, in a wagon's frame
  function updateChars(t, dt, st){
    const towardCam = camYawLocal();
    for (const c of chars){
      c.cheer = Math.max(0, c.cheer - dt); c.hop = Math.max(0, c.hop - dt);
      const cheerK = c.cheer > 0 ? Math.sin(Math.PI * Math.min(1, (1.4 - c.cheer) / 1.4)) : 0;
      const hopK = c.hop > 0 ? Math.sin(Math.PI * (1 - c.hop / 0.45)) : 0;
      const dance = (finishing ? 1 : 0) * (phase === 'party' ? 1 : 0.55);
      if (c.mode === 'hidden'){ c.rig.visible = false; continue; }
      if (c.mode === 'fly'){
        const f = c.fly; f.t += dt;
        if (f.t < 0){ c.rig.visible = false; continue; }
        c.rig.visible = true;
        const k = clamp(f.t / f.dur, 0, 1), e = k < 0.5 ? 2 * k * k : 1 - Math.pow(-2 * k + 2, 2) / 2;
        bezier(f, e, c.rig.position);
        bezier(f, Math.min(1, e + 0.02), tmp);
        const dx = tmp.x - c.rig.position.x, dz = tmp.z - c.rig.position.z;
        const travelYaw = Math.hypot(dx, dz) > 1e-4 ? Math.atan2(dx, dz) : c.yaw;
        const land = smooth(clamp((k - 0.72) / 0.28, 0, 1));
        c.yaw = lerp(travelYaw, towardCam * 0.6, land);
        c.rig.rotation.set(0.35 * (1 - land), c.yaw, Math.sin(t * 3) * 0.12 * (1 - land) * MOT);
        c.sit = land;
        // a little trail of sparkles while flying in
        if (Math.random() < dt * 14) spark(c.rig.getWorldPosition(tmp2).add(tmp.set(0, 1.4, 0)), 0xffffff, 1.0, 0.6);
        pose(c, t, { sit: c.sit, flap: 1 - land * 0.6, cheer: land, wave: 0, dance: 0, bob: 0 });
        if (k >= 1){
          c.mode = 'ride'; c.fly = null; c.cheer = 1.4; cheerAll = 1.4;
          chars.forEach(o => { if (o !== c && o.mode === 'ride') o.cheer = Math.max(o.cheer, 1.2); });
          const wp = c.rig.getWorldPosition(new THREE.Vector3()).add(new THREE.Vector3(0, 1.5, 0));
          for (let i = 0; i < 14; i++) spark(wp, GEM_GLOW[i % 4], 3.2, 0.9);
        }
        continue;
      }
      // riding
      c.rig.visible = true;
      const waving = st === 'title' && c.i === 0 ? 1 : 0;
      c.wave = lerp(c.wave, waving, clamp(dt * 4, 0, 1));
      c.sit = lerp(c.sit, 1 - 0.5 * waving, clamp(dt * 4, 0, 1));   // Amber stands up to wave hello
      const wantYaw = towardCam * (0.55 + 0.25 * c.wave + 0.2 * Math.max(cheerK, dance));
      c.yaw = lerp(c.yaw, wantYaw + (dance ? Math.sin(t * 3.4 + c.ph) * 0.45 * MOT : 0), clamp(dt * 5, 0, 1));
      const ride = Math.abs(Math.sin(t * 8 + c.ph)) * 0.08 * brush;
      const lift = (cheerK * 0.75 + hopK * 0.35 + dance * Math.abs(Math.sin(t * 6.5 + c.ph)) * 0.55) * MOT + ride * MOT + Math.sin(t * 1.8 + c.ph) * 0.02;
      c.rig.position.copy(c.home); c.rig.position.y += lift;
      c.rig.rotation.set(0, c.yaw, (dance ? Math.sin(t * 6.5 + c.ph) * 0.12 : 0) * MOT);
      pose(c, t, { sit: c.sit, flap: 0, cheer: Math.max(cheerK, hopK * 0.6), wave: c.wave, dance, bob: brush + vel / 6 });
    }
  }

  function updateGems(t, dt){
    for (let i = flying.length - 1; i >= 0; i--){
      const g = flying[i]; g.t += dt;
      const k = clamp(g.t / g.dur, 0, 1);
      cargoTop(tmp).add(g.off);
      const ctrl = tmp2.copy(g.from).lerp(tmp, 0.5); ctrl.y = Math.max(g.from.y, tmp.y) + g.arc;
      const u = 1 - k;
      g.mesh.position.set(0, 0, 0).addScaledVector(g.from, u * u).addScaledVector(ctrl, 2 * u * k).addScaledVector(tmp, k * k);
      g.mesh.rotation.y += dt * 7; g.mesh.rotation.z = Math.sin(t * 5 + i) * 0.4;
      g.mesh.scale.setScalar(lerp(g.s0, GEM_REST, k) * (1 + Math.sin(k * Math.PI) * 0.25));
      if (Math.random() < dt * 30) spark(g.mesh.position, GEM_GLOW[g.ci], 0.9, 0.55);
      if (k >= 1){
        flying.splice(i, 1);
        gemCount++;
        g.mesh.removeFromParent(); cargo.add(g.mesh);
        g.local = cargo.worldToLocal(g.mesh.position.clone());
        g.mesh.position.copy(g.local); g.mesh.scale.setScalar(GEM_REST); g.land = 0; g.mesh.rotation.set(0, Math.random() * TAU, 0);
        landed.push(g);
        for (let j = 0; j < 8; j++) spark(cargo.localToWorld(g.local.clone()), GEM_GLOW[g.ci], 2.2, 0.6);
        pile.visible = true;
        // the nearest dinosaur on board gives a little hop
        const riders = chars.filter(c => c.mode === 'ride');
        if (riders.length) riders[riders.length - 1].hop = 0.45;
        if (landed.length > 8){ const o = landed.shift(); o.fade = 0.0001; o.mesh.userData.fading = true; fading.push(o); }
      }
    }
    for (const g of landed){
      g.land += dt;
      const b = Math.max(0, Math.sin(g.land * 9) * Math.exp(-g.land * 4)) * 0.6 * MOT;
      const base = 1.2 + pileHeight() + 0.25;
      g.local.y = lerp(g.local.y, base, clamp(dt * 8, 0, 1));
      g.mesh.position.set(g.local.x, g.local.y + b, g.local.z);
      { const q = Math.max(0, 0.25 - g.land); g.mesh.scale.set(GEM_REST * (1 + q * 1.5), GEM_REST * (1 - q * 1.2), GEM_REST * (1 + q * 1.5)); }
      g.mesh.rotation.y += dt * 0.8;
    }
    for (let i = fading.length - 1; i >= 0; i--){
      const g = fading[i]; g.fade += dt * 2.5; g.mesh.scale.setScalar(GEM_REST * Math.max(0, 1 - g.fade)); g.mesh.position.y -= dt * 0.4;
      if (g.fade >= 1){ g.mesh.removeFromParent(); fading.splice(i, 1); }
    }
    const lv = pileLevel(), cur = pile.scale.x;
    const nl = lerp(cur, lv, clamp(dt * 5, 0, 1));
    const wide = Math.min(1, 0.55 + nl * 0.45); pile.scale.set(wide * 0.98, Math.max(0.001, nl), wide * 0.9);
    pile.visible = gemCount > 0;
  }
  const fading = [];

  function updatePuffs(dt){
    for (const p of puffs){
      const u = p.userData; if (u.life <= 0){ p.visible = false; continue; }
      u.life -= dt; const k = 1 - u.life / u.max;
      p.position.y += dt * (u.big ? 2.6 : 1.7); p.position.x += dt * u.vx;
      const s = (u.big ? 0.55 : 0.32) + k * (u.big ? 1.25 : 0.7);
      p.scale.set(s, s * 0.9, s);
      p.material.opacity = Math.min(1, k * 6) * (1 - k) * 0.9;
    }
  }
  function updateSparks(dt){
    for (let i = 0; i < SPARK_N; i++){
      const s = sp[i];
      if (s.life > 0){ s.life -= dt; s.v.y -= dt * 2.5; s.p.addScaledVector(s.v, dt); }
      const a = Math.max(0, s.life / s.max);
      if (a <= 0){ spPos[i * 3 + 1] = -1e4; spCol[i * 4 + 3] = 0; continue; }
      spPos[i * 3] = s.p.x; spPos[i * 3 + 1] = s.p.y; spPos[i * 3 + 2] = s.p.z;
      spCol[i * 4] = s.c.r; spCol[i * 4 + 1] = s.c.g; spCol[i * 4 + 2] = s.c.b; spCol[i * 4 + 3] = Math.min(1, a * 1.6);
    }
    spGeo.attributes.position.needsUpdate = true; spGeo.attributes.color.needsUpdate = true;
    spMat.size = Math.max(12, Math.min(26, H * 0.024)) * renderer.getPixelRatio();
  }

  function trainOffRight(){
    // all of the train is past the right edge of the screen
    const v = new THREE.Vector3();
    for (const x of [box.minX]) for (const y of [0, box.top]) { v.set(x + posX, y, 1.6).project(cam); if ((v.x + 1) / 2 * W < W + 20) return false; v.set(x + posX, y, -1.6).project(cam); if ((v.x + 1) / 2 * W < W + 20) return false; }
    return true;
  }
  function placeOffLeft(){
    posX = xLeft - box.maxX - 4;
    const v = new THREE.Vector3();
    for (let n = 0; n < 60; n++){
      let anyOn = false;
      for (const y of [0, box.top]) for (const z of [-1.6, 1.6]){ v.set(box.maxX + posX + 0.5, y, z).project(cam); if ((v.x + 1) / 2 * W > -20) anyOn = true; }
      if (!anyOn) break; posX -= 2;
    }
  }

  function updateTrain(t, dt){
    const V = reduce ? 3.5 : 6;
    if (finishing){
      phaseT += dt;
      if (phase === 'party'){
        vel = Math.max(0, vel - dt * 6);
        if (phaseT > (reduce ? 3.2 : 2.6)){ phase = 'go'; phaseT = 0; }
      } else if (phase === 'go'){
        vel = Math.min(V, vel + dt * 3);
        if (trainOffRight()){ placeOffLeft(); phase = 'back'; phaseT = 0; }
      } else if (phase === 'back'){
        const d = -posX;
        vel = clamp(Math.sqrt(2 * 2.4 * Math.max(0, d)), 0.4, V);
        if (d <= 0.02){ posX = 0; vel = 0; phase = 'party'; phaseT = 0; toot(); }
      }
      posX += vel * dt; if (phase === 'back' && posX > 0) posX = 0;
    } else {
      // home is x = 0; glide back if we were away
      if (Math.abs(posX) > 0.01){ posX = lerp(posX, 0, clamp(dt * 3, 0, 1)); } else posX = 0;
      vel = Math.max(0, vel - dt * 6);
    }
    trainRoot.position.x = posX;
    // chugging in place while brushing; gentle rocking
    const spin = vel + brush * 3.2;
    for (const w of wheels) w.n.rotation.x += spin / w.r * dt;
    const rock = (brush * 0.025 + Math.min(vel, 6) * 0.004) * MOT;
    cars.forEach((c, i) => { c.position.y = 0.3 + Math.abs(Math.sin(t * 10 + i * 0.9)) * rock * 1.6; c.rotation.z = Math.sin(t * 10 + i * 0.9) * rock * 0.4; });
    engineHop = Math.max(0, engineHop - dt);
    const hk = engineHop > 0 ? Math.sin(Math.PI * (1 - engineHop / 0.5)) : 0;
    engineGroup.scale.set(1 + hk * 0.04 * MOT, 1 + hk * 0.1 * MOT, 1 - hk * 0.03 * MOT);
    // steam
    if (spin > 0.5){ chugT -= dt; if (chugT <= 0){ chugT = clamp(2.4 / spin, 0.22, 0.6) * (reduce ? 1.6 : 1); puff(0); } }
    else { idlePuffT -= dt; if (idlePuffT <= 0){ idlePuffT = 1.4 + Math.random() * 0.8; puff(0); } }
    if (tootT > 0){
      const before = tootT; tootT -= dt;
      for (const at of [1.2, 0.85, 0.5]) if (before > at && tootT <= at){ puff(1); engineHop = 0.5; }
    }
  }
  function toot(){ tootT = 1.3; chars.forEach(c => { if (c.mode === 'ride') c.cheer = Math.max(c.cheer, 1.2); }); }

  function resetRound(){
    finishing = false; phase = 'party'; phaseT = 0; vel = 0; gemCount = 0;
    for (const g of [...flying, ...landed, ...fading]) g.mesh.removeFromParent();
    flying.length = landed.length = fading.length = 0;
    if (pile){ pile.scale.setScalar(0.001); pile.visible = false; }
    chars.forEach((c, i) => { c.mode = i === 0 ? 'ride' : 'hidden'; c.fly = null; c.cheer = 0; c.hop = 0; c.rig.visible = i === 0; c.sit = 1; });
  }

  /* ---------- load (failure leaves a harmless no-op squad) ---------- */
  try { if (renderer) await build(); }
  catch (e){ console.warn('train: models did not load', e); ready = false; }

  const api = {
    resize(w, h){ W = Math.max(1, w | 0); H = Math.max(1, h | 0); if (ready) layout(); else if (renderer) renderer.setSize(W, H, false); },
    update(t, dt, info = {}){
      if (!renderer) return;
      dt = clamp(dt || 0, 0, 0.05);
      if (!ready){ renderer.clear(); return; }
      const st = info.state || 'play';
      if (st !== lastState){
        if (st === 'title' && lastState !== null){ resetRound(); mode = 'title'; }
        if (st === 'done' && !finishing) api.finish();
        lastState = st;
      }
      brush = lerp(brush, st === 'play' && info.brushing ? 1 : 0, clamp(dt * 5, 0, 1));
      cheerAll = Math.max(0, cheerAll - dt);
      updateTrain(t, dt);
      trainRoot.updateMatrixWorld(true);
      updateChars(t, dt, st);
      updateGems(t, dt);
      updatePuffs(dt);
      updateSparks(dt);
      renderer.render(scene, cam);
    },
    start(){ mode = 'play'; if (ready) resetRound(); },
    gem(screenX, screenY, colorIndex = 0){
      if (!ready) return;
      const ci = ((colorIndex | 0) % 4 + 4) % 4;
      if (flying.length > 24){ const o = flying.shift(); o.mesh.removeFromParent(); }
      const mesh = new THREE.Mesh(gemGeos[ci], GEM_MAT); mesh.renderOrder = 4;
      const from = screenToWorld(screenX, screenY, 1.0, new THREE.Vector3());
      mesh.position.copy(from); scene.add(mesh);
      const off = new THREE.Vector3((Math.random() - 0.5) * 1.3, 0, (Math.random() - 0.5) * 1.0);
      const dist = from.distanceTo(cargoTop(tmp));
      flying.push({ mesh, from, off, ci, t: 0, dur: clamp(0.55 + dist * 0.035, 0.7, 1.15), arc: 1.5 + Math.random() * 1.2, s0: 1.15 });
      for (let i = 0; i < 6; i++) spark(from, GEM_GLOW[ci], 2.5, 0.5);
    },
    sectionDone(index, total = 4){
      if (!ready) return;
      const who = (index | 0) + 1;
      if (who >= 1 && who <= 3) arrive(who);
      chars.forEach(c => { if (c.mode === 'ride') c.cheer = Math.max(c.cheer, 1.4); });
      engineHop = 0.5; puff(1);
    },
    finish(){
      if (!ready) return;
      // anyone still missing flies in now, one after another
      let d = 0; chars.forEach((c, i) => { if (c.mode === 'hidden'){ arrive(i, d); d += 0.5; } });
      finishing = true; phase = 'party'; phaseT = reduce ? 0 : -d * 0.6; toot();
    },
    _debug: () => ({ cam, box, cars, chars }),
    topY(){ return ready ? contentTop : (H - Math.max(60, H * 0.25)); },
  };
  return api;
}
