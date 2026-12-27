// 阳光沙滩积木箱子竞技场：180° 旋转对称布局，返回可行走高度、碰撞盒、出生点与掩体点
import {
  BoxGeometry, CanvasTexture, CircleGeometry, ConeGeometry, CylinderGeometry, DoubleSide,
  Group, HemisphereLight, DirectionalLight, Mesh, MeshBasicMaterial, MeshLambertMaterial, PlaneGeometry,
  RepeatWrapping, SRGBColorSpace, SphereGeometry, LinearFilter,
} from 'three';

export const ARENA = {
  minX: -11.03, maxX: 11.03, minZ: -15.03, maxZ: 15.03,
  siteA: { x: -7.2, z: -9.2, team: 'CT' },
  siteB: { x: 7.2, z: 9.2, team: 'T' },
};

const PLAT = { hx: 3, hz: 2.5, h: 0.85, rampHalfW: 1.32, rampZ: 5.72 };

let groundTex = null;
function getGroundTexture() {
  if (groundTex) return groundTex;
  const c = document.createElement('canvas');
  c.width = 512; c.height = 512;
  const x = c.getContext('2d');
  const cols = 4, rows = 4, s = 512 / cols;
  for (let j = 0; j < rows; j++) {
    for (let i = 0; i < cols; i++) {
      x.fillStyle = (i + j) % 2 === 0 ? '#f8e3b6' : '#f3d79f';
      x.fillRect(i * s, j * s, s, s);
      // 每块积木砖内的小圆角描边
      x.strokeStyle = 'rgba(214,158,84,0.55)';
      x.lineWidth = 5;
      x.strokeRect(i * s + 7, j * s + 7, s - 14, s - 14);
      x.fillStyle = 'rgba(255,255,255,0.28)';
      x.beginPath();
      x.arc(i * s + s * 0.3, j * s + s * 0.3, 9, 0, Math.PI * 2);
      x.fill();
    }
  }
  groundTex = new CanvasTexture(c);
  groundTex.colorSpace = SRGBColorSpace;
  groundTex.wrapS = groundTex.wrapT = RepeatWrapping;
  groundTex.repeat.set(6, 8);
  groundTex.anisotropy = 4;
  groundTex.generateMipmaps = true;
  return groundTex;
}

function siteDecal(letter, color) {
  const c = document.createElement('canvas');
  c.width = 256; c.height = 256;
  const x = c.getContext('2d');
  x.clearRect(0, 0, 256, 256);
  x.beginPath();
  x.arc(128, 128, 118, 0, Math.PI * 2);
  x.fillStyle = 'rgba(255,255,255,0.72)';
  x.fill();
  x.lineWidth = 16;
  x.strokeStyle = color;
  x.stroke();
  x.font = 'bold 150px sans-serif';
  x.textAlign = 'center';
  x.textBaseline = 'middle';
  x.fillStyle = color;
  x.fillText(letter, 128, 138);
  const t = new CanvasTexture(c);
  t.colorSpace = SRGBColorSpace;
  t.generateMipmaps = false;
  t.minFilter = LinearFilter;
  return t;
}

export function createArena(flat=false) {
  const group = new Group();
  const geos = [];
  const mats = [];
  const lamCache = {};
  const basicCache = {};
  function lam(color) {
    if (!lamCache[color]) { lamCache[color] = new MeshLambertMaterial({ color: color }); mats.push(lamCache[color]); }
    return lamCache[color];
  }
  function basic(color) {
    if (!basicCache[color]) { basicCache[color] = new MeshBasicMaterial({ color: color }); mats.push(basicCache[color]); }
    return basicCache[color];
  }

  function box(w, h, d, mat, x, y, z, rx, ry, rz) {
    const g = new BoxGeometry(w, h, d);
    geos.push(g);
    const m = new Mesh(g, mat);
    m.position.set(x, y, z);
    if (rx || ry || rz) m.rotation.set(rx || 0, ry || 0, rz || 0);
    group.add(m);
    return m;
  }

  // ---------------- 光照（无实时阴影）
  const hemi = new HemisphereLight(0xfff8e7, 0xe8c48f, 1.05);
  group.add(hemi);
  const sun = new DirectionalLight(0xfff1d0, 1.55);
  sun.position.set(9, 20, 7);
  group.add(sun);
  const sun2 = new DirectionalLight(0xbfe4ff, 0.35);
  sun2.position.set(-10, 12, -8);
  group.add(sun2);

  // ---------------- 地面
  const floorGeo = new PlaneGeometry(24, 32);
  geos.push(floorGeo);
  const floorMat = new MeshLambertMaterial({ map: getGroundTexture() });
  mats.push(floorMat);
  const floor = new Mesh(floorGeo, floorMat);
  floor.rotation.x = -Math.PI / 2;
  group.add(floor);

  const outerGeo = new PlaneGeometry(130, 130);
  geos.push(outerGeo);
  const outerMat = lam(0xf0d39a);
  const outer = new Mesh(outerGeo, outerMat);
  outer.rotation.x = -Math.PI / 2;
  outer.position.y = -0.03;
  group.add(outer);

  // 场地外圈边线
  const rimMat = lam(0xffe9c0);
  box(1.0, 0.08, 32.6, rimMat, -12.2, 0.02, 0);
  box(1.0, 0.08, 32.6, rimMat, 12.2, 0.02, 0);
  box(25.4, 0.08, 1.0, rimMat, 0, 0.02, -16.2);
  box(25.4, 0.08, 1.0, rimMat, 0, 0.02, 16.2);

  // ---------------- 围墙 + 垛口 + 砖缝
  const wallBase = lam(0xfff0d4);
  const wallTop = lam(0xf9c9a0);
  const wallTrim = lam(0xffffff);
  const wallDefs = [
    { w: 28.8, d: 1.2, x: 0, z: -16.6, horiz: true },
    { w: 28.8, d: 1.2, x: 0, z: 16.6, horiz: true },
    { w: 1.2, d: 34.4, x: -12.6, z: 0, horiz: false },
    { w: 1.2, d: 34.4, x: 12.6, z: 0, horiz: false },
  ];
  for (const wd of wallDefs) {
    box(wd.w, 1.35, wd.d, wallBase, wd.x, 0.675, wd.z);
    box(wd.w + 0.06, 1.15, wd.d + 0.06, wallTop, wd.x, 1.925, wd.z);
    box(wd.w + 0.16, 0.16, wd.d + 0.16, wallTrim, wd.x, 1.33, wd.z);
    box(wd.w + 0.16, 0.16, wd.d + 0.16, wallTrim, wd.x, 2.52, wd.z);
    // 垛口
    const len = wd.horiz ? wd.w : wd.d;
    const n = Math.floor(len / 2.1);
    for (let i = 0; i < n; i++) {
      const p = -len / 2 + 1.1 + i * 2.1;
      if (wd.horiz) box(1.05, 0.55, wd.d + 0.1, wallBase, wd.x + p, 2.86, wd.z);
      else box(wd.w + 0.1, 0.55, 1.05, wallBase, wd.x, 2.86, wd.z + p);
    }
  }

  // ---------------- 角塔（四角，带蓝顶与旗）
  const towerMat = lam(0xffe4b5);
  const roofMat = lam(0x6fc6ee);
  const towerPos = [[-13.6, -18.0], [13.6, -18.0], [-13.6, 18.0], [13.6, 18.0]];
  const cylGeo = new CylinderGeometry(1.9, 2.15, 5.2, 14);
  const ringGeo = new CylinderGeometry(2.2, 2.2, 0.5, 14);
  const coneGeo = new ConeGeometry(2.45, 2.3, 14);
  const poleGeo = new CylinderGeometry(0.06, 0.06, 2.0, 6);
  const flagGeo = new ConeGeometry(0.55, 1.1, 3);
  geos.push(cylGeo, ringGeo, coneGeo, poleGeo, flagGeo);
  for (let i = 0; i < 4; i++) {
    const [tx, tz] = towerPos[i];
    const t = new Mesh(cylGeo, towerMat); t.position.set(tx, 2.6, tz); group.add(t);
    const r = new Mesh(ringGeo, wallTrim); r.position.set(tx, 5.1, tz); group.add(r);
    const c = new Mesh(coneGeo, roofMat); c.position.set(tx, 6.5, tz); group.add(c);
    const p = new Mesh(poleGeo, lam(0x8a6a4a)); p.position.set(tx, 8.4, tz); group.add(p);
    const f = new Mesh(flagGeo, basic(i % 2 === 0 ? 0xffd54d : 0xff7a8a));
    f.position.set(tx + (tx < 0 ? 0.5 : -0.5), 8.95, tz);
    f.rotation.y = Math.PI / 2;
    f.scale.set(0.18, 1, 1);
    group.add(f);
  }

  // ---------------- 中央高台（6×5，高 0.85）+ 南北斜坡
  if(!flat){
  const platMat = lam(0xffd79e);
  const platTopMat = lam(0xffc585);
  const rampMat = lam(0xffc98c);
  box(6, 0.85, 5, platMat, 0, 0.425, 0);
  box(6.3, 0.14, 5.3, platTopMat, 0, 0.85, 0);
  // 台面彩旗边条装饰
  box(6.34, 0.1, 0.22, lam(0xff8a5c), 0, 0.74, 2.62);
  box(6.34, 0.1, 0.22, lam(0xff8a5c), 0, 0.74, -2.62);
  // 台面中心星星（扁平圆柱）
  const starGeo = new CylinderGeometry(0.95, 0.95, 0.05, 20);
  geos.push(starGeo);
  const starM = new Mesh(starGeo, lam(0xffe27a));
  starM.position.set(0, 0.945, 0);
  group.add(starM);
  const starIn = new Mesh(starGeo, lam(0xfff3c4));
  starIn.position.set(0, 0.965, 0);
  starIn.scale.set(0.55, 1, 0.55);
  group.add(starIn);

  const rampLen = Math.sqrt(PLAT.rampZ * PLAT.rampZ + PLAT.h * PLAT.h);
  // 中心 z 区间 [2.5, 5.72] → 4.11；坡角 = atan(h / 水平投影)
  const slope = Math.atan2(PLAT.h, PLAT.rampZ - PLAT.hz);
  const rampSouth = box(PLAT.rampHalfW * 2, 0.16, rampLen, rampMat, 0, 0.425, 4.11, slope, 0, 0);
  const rampNorth = box(PLAT.rampHalfW * 2, 0.16, rampLen, rampMat, 0, 0.425, -4.11, -slope, 0, 0);
  // 斜坡两侧扶手矮条
  box(0.16, 0.44, rampLen, lam(0xffb877), -PLAT.rampHalfW, 0.5, 4.11, slope, 0, 0);
  box(0.16, 0.44, rampLen, lam(0xffb877), PLAT.rampHalfW, 0.5, 4.11, slope, 0, 0);
  box(0.16, 0.44, rampLen, lam(0xffb877), -PLAT.rampHalfW, 0.5, -4.11, -slope, 0, 0);
  box(0.16, 0.44, rampLen, lam(0xffb877), PLAT.rampHalfW, 0.5, -4.11, -slope, 0, 0);

  // ---------------- 积木箱子 / 沙堡矮块 / 矮墙（180° 旋转对称）
  } else { box(6,.01,5,lam(0xffcb87),0,-.004,0); }
  const colliders = [];
  const standables = [];
  const cover = [];
  const crateGeo = new BoxGeometry(1.6, 1.6, 1.6);
  const crateLidGeo = new BoxGeometry(1.68, 0.18, 1.68);
  const slatGeo = new BoxGeometry(1.85, 0.15, 0.08);
  const crenelGeo = new BoxGeometry(0.42, 0.34, 0.42);
  geos.push(crateGeo, crateLidGeo, slatGeo, crenelGeo);
  const crateMats = [new MeshLambertMaterial({ color: 0xf4a34d }), new MeshLambertMaterial({ color: 0xffc06a })];
  const lidMat = lam(0xffd695);
  const slatMat = lam(0xffe3b3);
  mats.push(crateMats[0], crateMats[1]);

  function crate(cx, cz, baseY, tint, ry) {
    const g = new Group();
    g.position.set(cx, baseY, cz);
    g.rotation.y = ry || 0;
    const b = new Mesh(crateGeo, crateMats[tint]);
    b.position.y = 0.8;
    g.add(b);
    const lid = new Mesh(crateLidGeo, lidMat);
    lid.position.y = 1.56;
    g.add(lid);
    const bottom = new Mesh(crateLidGeo, lidMat);
    bottom.position.y = 0.06;
    bottom.scale.set(1.02, 0.6, 1.02);
    g.add(bottom);
    for (const s of [-1, 1]) {
      const sl = new Mesh(slatGeo, slatMat);
      sl.position.set(0, 0.8, s * 0.81);
      sl.rotation.z = 0.78;
      g.add(sl);
      const sl2 = new Mesh(slatGeo, slatMat);
      sl2.position.set(0, 0.8, s * 0.81);
      sl2.rotation.z = -0.78;
      g.add(sl2);
    }
    group.add(g);
    return g;
  }

  function addCollider(x, z, hx, hz, h, kind) {
    colliders.push({ x, z, hx, hz, h, kind: kind || 'box' });
  }
  function addCoverRing(x, z, hx, hz, h) {
    const off = 1.35;
    const pts = [
      { x: x - hx - off * 0.55, z, h },
      { x: x + hx + off * 0.55, z, h },
      { x, z: z + hz + off * 0.55, h },
      { x, z: z - hz - off * 0.55, h },
    ];
    for (const p of pts) {
      if (Math.abs(p.x) < 11.0 && Math.abs(p.z) < 15.0) cover.push(p);
    }
  }

  // 单个大积木箱（1.6 立方）
  const singleSpots = [[-6.5, 6.5], [6.5, -6.5], [9.8, 1.0], [-9.8, -1.0]];
  for (const [x, z] of singleSpots) {
    crate(x, z, 0, 0, 0);
    addCollider(x, z, 0.91, 0.91, 1.74, 'crate');
    standables.push({ x, z, hx: 0.8, hz: 0.8, h: 1.6 });
    addCoverRing(x, z, 0.8, 0.8, 1.6);
  }
  // 双叠大积木箱（高 3.2）
  const doubleSpots = [[6.5, 6.5], [-6.5, -6.5]];
  for (const [x, z] of doubleSpots) {
    crate(x, z, 0, 1, 0);
    crate(x, z, 1.68, 0, 0);
    addCollider(x, z, 0.91, 0.91, 3.42, 'crate');
    addCoverRing(x, z, 0.8, 0.8, 3.3);
  }
  // 沙堡矮块（1.6×1.6×0.9）
  const sandMats = [lam(0xffe0a6), lam(0xffd08a)];
  function sandBlock(x, z) {
    box(1.6, 0.9, 1.6, sandMats[0], x, 0.45, z);
    box(1.72, 0.14, 1.72, sandMats[1], x, 0.9, z);
    const cg = crenelGeo;
    for (const [dx, dz] of [[-0.62, -0.62], [0.62, -0.62], [-0.62, 0.62], [0.62, 0.62]]) {
      const m = new Mesh(cg, sandMats[1]);
      m.position.set(x + dx, 1.12, z + dz);
      group.add(m);
    }
    addCollider(x, z, 0.86, 0.86, 1.34, 'sand');
    standables.push({ x, z, hx: 0.86, hz: 0.86, h: 1.12 });
    addCoverRing(x, z, 0.86, 0.86, 1.12);
  }
  for (const [x, z] of [[-9.8, 1.0], [9.8, -1.0]]) sandBlock(x, z);

  // 矮墙（3.2 长 × 0.7 厚 × 0.95 高）+ 垛口
  const wallPiece = lam(0xffd49c);
  const wallPiece2 = lam(0xf7bf84);
  function lowWall(x, z, alongX) {
    const w = alongX ? 3.2 : 0.7;
    const d = alongX ? 0.7 : 3.2;
    box(w, 0.95, d, wallPiece, x, 0.475, z);
    box(w + 0.1, 0.14, d + 0.1, wallPiece2, x, 0.95, z);
    for (let i = -1; i <= 1; i++) {
      const m = new Mesh(crenelGeo, wallPiece2);
      if (alongX) m.position.set(x + i * 1.2, 1.15, z);
      else m.position.set(x, 1.15, z + i * 1.2);
      group.add(m);
    }
    addCollider(x, z, w / 2 + 0.05, d / 2 + 0.05, 1.34, 'wall');
    standables.push({ x, z, hx: w / 2 + 0.05, hz: d / 2 + 0.05, h: 1.12 });
    addCoverRing(x, z, w / 2 + 0.05, d / 2 + 0.05, 1.12);
  }
  lowWall(-2.2, 10.2, true);
  lowWall(2.2, -10.2, true);
  lowWall(-4.6, 0, false);
  lowWall(4.6, 0, false);

  // 高台本身作为子弹遮挡盒（移动通过 heightAt 处理）
  if(!flat) colliders.push({ x: 0, z: 0, hx: PLAT.hx + 0.15, hz: PLAT.hz + 0.15, h: PLAT.h, kind: 'platform' });

  // ---------------- A / B 旗帜点
  function makeFlag(site, colorHex, letter) {
    const g = new Group();
    g.position.set(site.x, 0, site.z);
    const decalGeo = new CircleGeometry(1.7, 28);
    const decalMat = new MeshBasicMaterial({ map: siteDecal(letter, letter === 'A' ? '#ff4d5e' : '#3b82f6'), transparent: true, depthWrite: false });
    geos.push(decalGeo);
    mats.push(decalMat);
    const decal = new Mesh(decalGeo, decalMat);
    decal.rotation.x = -Math.PI / 2;
    decal.position.y = 0.045;
    g.add(decal);
    if(flat){ group.add(g);return null; }
    // 旗杆底座
    const baseGeo = new CylinderGeometry(0.62, 0.72, 0.22, 16);
    const poleGeo2 = new CylinderGeometry(0.055, 0.07, 3.4, 8);
    geos.push(baseGeo, poleGeo2);
    const base = new Mesh(baseGeo, lam(0xffffff));
    base.position.y = 0.11;
    g.add(base);
    const pole = new Mesh(poleGeo2, lam(0xfff6e6));
    pole.position.set(1.35, 1.7, 1.35);
    g.add(pole);
    const ballGeo = new SphereGeometry(0.13, 10, 8);
    geos.push(ballGeo);
    const ball = new Mesh(ballGeo, basic(0xffe27a));
    ball.position.set(1.35, 3.46, 1.35);
    g.add(ball);
    // 旗面
    const flagMat = new MeshLambertMaterial({ color: colorHex, side: DoubleSide });
    mats.push(flagMat);
    const flagGeo = new PlaneGeometry(1.5, 0.95, 8, 2);
    geos.push(flagGeo);
    const flag = new Mesh(flagGeo, flagMat);
    flag.position.set(1.35 + 0.78, 2.86, 1.35);
    g.add(flag);
    g.userData.flag = flag;
    group.add(g);
    return flag;
  }
  const flags = [makeFlag(ARENA.siteA, 0xff5a5f, 'A'), makeFlag(ARENA.siteB, 0x4f9dff, 'B')];

  // ---------------- 气球与彩旗装饰（位于高空/场外）
  const balloonGeo = new SphereGeometry(0.52, 14, 10);
  const knotGeo = new ConeGeometry(0.12, 0.22, 6);
  const strGeo = new CylinderGeometry(0.018, 0.018, 2.4, 5);
  geos.push(balloonGeo, knotGeo, strGeo);
  const balloonCols = [0xff6b7a, 0xffd54d, 0x58b7ff, 0x7ee0a2, 0xff9ad5, 0xb79cff];
  const balloons = [];
  const balloonSpots = [
    [-11.2, 6.2, -14.4], [-10.1, 7.0, -15.2], [11.2, 6.4, 14.4], [10.1, 7.2, 15.2],
    [11.0, 6.0, -15.0], [10.0, 7.1, -14.2], [-11.0, 6.3, 15.0], [-10.0, 7.3, 14.3],
    [-14.6, 6.8, -6.0], [14.6, 6.8, 6.0], [14.6, 6.2, -8.0], [-14.6, 6.4, 8.0],
  ];
  for (let i = 0; i < balloonSpots.length; i++) {
    const [bx, by, bz] = balloonSpots[i];
    const col = balloonCols[i % balloonCols.length];
    const b = new Mesh(balloonGeo, lam(col));
    b.position.set(bx, by, bz);
    b.scale.set(1, 1.15, 1);
    group.add(b);
    const k = new Mesh(knotGeo, lam(col));
    k.position.set(bx, by - 0.62, bz);
    k.rotation.x = Math.PI;
    group.add(k);
    const st = new Mesh(strGeo, lam(0xffffff));
    st.position.set(bx, by - 1.9, bz);
    group.add(st);
    balloons.push({ mesh: b, knot: k, str: st, baseY: by, phase: i * 0.9 });
  }

  // 彩旗串（横跨球场上空靠墙处，高度 > 4，不遮挡视线）
  const penGeo = new ConeGeometry(0.3, 0.52, 3);
  geos.push(penGeo);
  const penCols = [0xff6b7a, 0xffd54d, 0x58b7ff, 0x7ee0a2, 0xff9ad5];
  const buntings = [];
  function bunting(x0, y0, z0, x1, y1, z1, n, sag) {
    const g = new Group();
    for (let i = 0; i < n; i++) {
      const t = (i + 0.5) / n;
      const x = x0 + (x1 - x0) * t;
      const z = z0 + (z1 - z0) * t;
      const y = y0 + (y1 - y0) * t - Math.sin(Math.PI * t) * sag;
      const p = new Mesh(penGeo, basic(penCols[i % penCols.length]));
      p.position.set(x, y, z);
      p.rotation.x = Math.PI;
      p.scale.set(1, 1, 0.22);
      p.rotation.y = Math.atan2(x1 - x0, z1 - z0) + Math.PI / 2;
      g.add(p);
    }
    group.add(g);
    buntings.push(g);
  }
  bunting(-11.4, 4.6, -15.2, -2.2, 4.2, -15.2, 7, 0.5);
  bunting(2.2, 4.2, -15.2, 11.4, 4.6, -15.2, 7, 0.5);
  bunting(-11.4, 4.5, 15.2, -2.2, 4.1, 15.2, 7, 0.5);
  bunting(2.2, 4.1, 15.2, 11.4, 4.5, 15.2, 7, 0.5);

  // ---------------- 碰撞 / 高度函数
  function heightAt(x, z) {
    if(flat) return 0;
    let h = 0;
    if (Math.abs(x) <= PLAT.hx && Math.abs(z) <= PLAT.hz) h = PLAT.h;
    if (Math.abs(x) <= PLAT.rampHalfW) {
      const run = PLAT.rampZ - PLAT.hz;
      if (z > PLAT.hz && z < PLAT.rampZ) {
        const t = (PLAT.rampZ - z) / run;
        h = Math.max(h, PLAT.h * t + 0.05 * Math.sin(Math.PI * t));
      } else if (z < -PLAT.hz && z > -PLAT.rampZ) {
        const t = (z + PLAT.rampZ) / run;
        h = Math.max(h, PLAT.h * t + 0.05 * Math.sin(Math.PI * t));
      }
    }
    for (const s of standables) {
      if (Math.abs(x - s.x) <= s.hx && Math.abs(z - s.z) <= s.hz) h = Math.max(h, s.h);
    }
    return h;
  }

  const update = function (t) {
    for (const b of balloons) {
      const dy = Math.sin(t * 1.3 + b.phase) * 0.35;
      b.mesh.position.y = b.baseY + dy;
      b.knot.position.y = b.baseY + dy - 0.64;
      b.str.position.y = b.baseY + dy - 1.9;
      b.mesh.rotation.z = Math.sin(t * 0.9 + b.phase) * 0.12;
    }
    for (let i = 0; i < flags.length; i++) {
      const f = flags[i]; if(!f)continue;
      const pos = f.geometry.attributes.position;
      for (let j = 0; j < pos.count; j++) {
        const px = pos.getX(j);
        const wave = Math.sin(t * 4.2 + px * 3.2 + i * 1.7) * 0.09 * (px + 0.75);
        pos.setZ(j, wave);
      }
      pos.needsUpdate = true;
    }
  };

  const spawns = {
    CT: [
      { x: -8.4, z: -3.45, yaw: Math.PI / 2 },
      { x: -10.0, z: -5.8, yaw: Math.PI / 2 },
      { x: -8.4, z: 3.45, yaw: Math.PI / 2 - 0.25 },
    ],
    T: [
      { x: 8.4, z: 3.45, yaw: -Math.PI / 2 },
      { x: 10.0, z: 5.8, yaw: -Math.PI / 2 },
      { x: 8.4, z: -3.45, yaw: -Math.PI / 2 + 0.25 },
    ],
  };

  return {
    group, colliders, standables, heightAt, spawns, cover, siteA: ARENA.siteA, siteB: ARENA.siteB,
    bounds: ARENA, update,
    dispose() {
      for (const g of geos) g.dispose();
      for (const m of mats) m.dispose();
      if (groundTex) { groundTex.dispose(); groundTex = null; }
    },
  };
}
