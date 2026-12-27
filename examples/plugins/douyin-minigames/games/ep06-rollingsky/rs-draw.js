// 滚动的小狗 · Canvas 2D 渲染共享模块（透视 5 泳道音乐跑道 + 翻滚小狗 + 粒子与界面图标）
// 全部图形用纯色/半透明叠层绘制，不在每帧新建渐变或阴影模糊，保证中低端机 60fps。
import {
  LANES, ROW_D, TILE_W, TILE_HALF_Z, DOG_R, DOG_REST_Y, obstacleLaneAt,
} from './rs-data.js';

export const W = 720;
export const H = 1560;
export const CAM = { f: 560, camY: 4.4, camZ: 5.6, horizonY: 470 };
export const HW = TILE_W / 2;
export const LANE_X = [-2.24, -1.12, 0, 1.12, 2.24];
const MAX_D = 16;

export function laneX(lane) { return (lane - 2) * 1.12; }

export function project(x, y, relZ) {
  const s = CAM.f / Math.max(0.3, relZ + CAM.camZ);
  return { x: 360 + x * s, y: CAM.horizonY + (CAM.camY - y) * s, s: s };
}

// ---------------- 颜色工具 ----------------
function parseHex(hex) {
  let h = hex.replace('#', '');
  if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}
function mixRgb(a, b, t) {
  const r = Math.round(a[0] + (b[0] - a[0]) * t);
  const g = Math.round(a[1] + (b[1] - a[1]) * t);
  const bl = Math.round(a[2] + (b[2] - a[2]) * t);
  return 'rgb(' + r + ',' + g + ',' + bl + ')';
}
export function rgba(hex, a) {
  const c = parseHex(hex);
  return 'rgba(' + c[0] + ',' + c[1] + ',' + c[2] + ',' + a + ')';
}
export function mixHex(a, b, t) {
  return mixRgb(parseHex(a), parseHex(b), t);
}

// ---------------- 三套主题视觉配置 ----------------
const FIELDS = [
  'tileA', 'tileB', 'tileSide', 'tileEdge', 'crumbleA', 'crumbleB', 'crumbleSide',
  'padA', 'padB', 'padGlow', 'padInk',
  'blockFront', 'blockTop', 'blockSide', 'blockGlow',
  'pillarBody', 'pillarHi', 'pillarBase', 'pillarGlow', 'pillarTop',
  'moverFront', 'moverTop', 'moverSide', 'moverGlow',
  'laserCore', 'laserMid', 'laserOuter', 'laserBase',
  'gem', 'gemHi', 'bone', 'boneShade',
  'goldFront', 'goldTop', 'goldSide', 'goldGlow', 'finishA', 'finishB',
];

const FOG = {
  sky: [198, 236, 255],
  sunset: [255, 168, 142],
  cyber: [22, 12, 74],
};

const THEME_VIS = {
  sky: {
    bgSolid: '#79ccff',
    tileA: [244, 252, 255], tileB: [158, 222, 255], tileSide: [52, 138, 224], tileEdge: [255, 255, 255],
    crumbleA: [255, 236, 168], crumbleB: [255, 206, 112], crumbleSide: [214, 142, 44],
    padA: [255, 190, 36], padB: [255, 240, 150], padGlow: [255, 236, 140], padInk: [138, 72, 0],
    blockFront: [62, 112, 240], blockTop: [132, 176, 255], blockSide: [36, 74, 196], blockGlow: [200, 230, 255],
    pillarBody: [96, 134, 244], pillarHi: [176, 204, 255], pillarBase: [52, 78, 196], pillarGlow: [160, 224, 255], pillarTop: [255, 222, 120],
    moverFront: [255, 118, 84], moverTop: [255, 180, 124], moverSide: [198, 70, 52], moverGlow: [255, 236, 190],
    laserCore: [255, 255, 255], laserMid: [255, 96, 146], laserOuter: [255, 70, 170], laserBase: [128, 44, 118],
    gem: [96, 214, 255], gemHi: [236, 252, 255], bone: [255, 247, 226], boneShade: [222, 172, 92],
    goldFront: [255, 190, 50], goldTop: [255, 228, 130], goldSide: [208, 132, 24], goldGlow: [255, 246, 200],
    finishA: [255, 214, 96], finishB: [255, 246, 214],
  },
  sunset: {
    bgSolid: '#ff8a86',
    tileA: [255, 230, 196], tileB: [255, 154, 126], tileSide: [186, 66, 112], tileEdge: [255, 246, 220],
    crumbleA: [255, 214, 140], crumbleB: [255, 170, 96], crumbleSide: [196, 92, 70],
    padA: [255, 186, 60], padB: [255, 240, 170], padGlow: [255, 240, 150], padInk: [140, 56, 24],
    blockFront: [176, 66, 128], blockTop: [232, 112, 168], blockSide: [132, 44, 100], blockGlow: [255, 214, 236],
    pillarBody: [168, 68, 140], pillarHi: [244, 148, 196], pillarBase: [116, 44, 106], pillarGlow: [255, 200, 236], pillarTop: [255, 228, 130],
    moverFront: [255, 154, 68], moverTop: [255, 206, 132], moverSide: [198, 92, 52], moverGlow: [255, 244, 204],
    laserCore: [255, 255, 255], laserMid: [255, 122, 96], laserOuter: [255, 84, 150], laserBase: [120, 40, 100],
    gem: [255, 132, 196], gemHi: [255, 236, 248], bone: [255, 248, 230], boneShade: [224, 164, 90],
    goldFront: [255, 184, 62], goldTop: [255, 224, 130], goldSide: [200, 118, 30], goldGlow: [255, 244, 196],
    finishA: [255, 208, 96], finishB: [255, 244, 218],
  },
  cyber: {
    bgSolid: '#0b0b34',
    tileA: [38, 46, 128], tileB: [26, 30, 96], tileSide: [12, 14, 52], tileEdge: [60, 240, 255],
    crumbleA: [124, 62, 196], crumbleB: [86, 40, 156], crumbleSide: [40, 18, 86],
    padA: [255, 84, 196], padB: [255, 196, 250], padGlow: [255, 120, 220], padInk: [70, 10, 70],
    blockFront: [46, 52, 168], blockTop: [96, 108, 255], blockSide: [24, 28, 106], blockGlow: [255, 86, 222],
    pillarBody: [52, 46, 168], pillarHi: [130, 120, 255], pillarBase: [24, 22, 100], pillarGlow: [60, 240, 255], pillarTop: [255, 86, 222],
    moverFront: [255, 72, 160], moverTop: [255, 140, 210], moverSide: [150, 30, 110], moverGlow: [120, 246, 255],
    laserCore: [255, 255, 255], laserMid: [60, 240, 255], laserOuter: [255, 70, 220], laserBase: [30, 24, 96],
    gem: [60, 240, 255], gemHi: [236, 255, 255], bone: [255, 246, 222], boneShade: [170, 130, 220],
    goldFront: [255, 190, 62], goldTop: [255, 228, 132], goldSide: [190, 120, 30], goldGlow: [255, 244, 190],
    finishA: [255, 206, 90], finishB: [90, 240, 255],
  },
};

const PALETTES = {};
function paletteFor(key) {
  if (PALETTES[key]) return PALETTES[key];
  const vis = THEME_VIS[key] || THEME_VIS.sky;
  const fog = FOG[key] || FOG.sky;
  const pal = {};
  for (let f = 0; f < FIELDS.length; f++) {
    const field = FIELDS[f];
    const arr = [];
    const base = vis[field];
    for (let d = 0; d <= MAX_D; d++) {
      const k = Math.min(0.9, Math.pow(d / 13, 0.85) * 0.86);
      arr.push(mixRgb(base, fog, k));
    }
    pal[field] = arr;
  }
  PALETTES[key] = pal;
  return pal;
}

// ---------------- 分段色带背景（不使用 CanvasGradient：部分宿主会在渐变前继承半透明纯色的 alpha） ----------------
function hexRgb(hex) {
  const h = hex.charAt(0) === '#' ? hex.slice(1) : hex;
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}
function sampleStops(stops, p) {
  if (p <= stops[0][0]) return stops[0][1];
  for (let i = 1; i < stops.length; i++) {
    if (p <= stops[i][0]) {
      const a = stops[i - 1], b = stops[i];
      const k = (p - a[0]) / Math.max(1e-6, b[0] - a[0]);
      return [a[1][0] + (b[1][0] - a[1][0]) * k, a[1][1] + (b[1][1] - a[1][1]) * k, a[1][2] + (b[1][2] - a[1][2]) * k];
    }
  }
  return stops[stops.length - 1][1];
}
function rgbStr(c) {
  return 'rgb(' + Math.round(c[0]) + ',' + Math.round(c[1]) + ',' + Math.round(c[2]) + ')';
}
const BG_STOPS = {
  sky: [[0, hexRgb('#2f95ff')], [0.26, hexRgb('#6fc6ff')], [0.46, hexRgb('#b4e6ff')], [0.62, hexRgb('#e4f7ff')], [1, hexRgb('#f6fcff')]],
  sunset: [[0, hexRgb('#3a1d78')], [0.24, hexRgb('#7c3496')], [0.42, hexRgb('#e2557f')], [0.6, hexRgb('#ff8a6e')], [0.8, hexRgb('#ffbe84')], [1, hexRgb('#ffe0b0')]],
  cyber: [[0, hexRgb('#040620')], [0.28, hexRgb('#0f0c44')], [0.5, hexRgb('#25106a')], [0.7, hexRgb('#43147f')], [1, hexRgb('#160b46')]],
};
function fillBgBands(ctx, key) {
  const stops = BG_STOPS[key] || BG_STOPS.sky;
  const N = 48;
  for (let i = 0; i < N; i++) {
    const c = sampleStops(stops, (i + 0.5) / N);
    const y0 = Math.floor(H * i / N);
    const y1 = i === N - 1 ? H + 800 : Math.ceil(H * (i + 1) / N) + 1;
    ctx.fillStyle = rgbStr(c);
    ctx.fillRect(-1200, i === 0 ? -800 : y0, 3120, y1 - (i === 0 ? -800 : y0));
  }
}
function fillMistBands(ctx, key) {
  const fog = FOG[key] || FOG.sky;
  const stops = [[0, 0], [0.22, 0.55], [0.4, 0.8], [1, 0]];
  const yTop = 436, height = 184, N = 23;
  for (let i = 0; i < N; i++) {
    const a = sampleStops(stops, (i + 0.5) / N)[0];
    const y0 = yTop + Math.floor(height * i / N);
    const y1 = yTop + Math.ceil(height * (i + 1) / N) + 1;
    ctx.fillStyle = 'rgba(' + fog[0] + ',' + fog[1] + ',' + fog[2] + ',' + a.toFixed(3) + ')';
    ctx.fillRect(-40, y0, W + 80, y1 - y0);
  }
}

function circle(ctx, x, y, r) {
  ctx.beginPath();
  ctx.arc(x, y, Math.max(0.01, r), 0, Math.PI * 2);
  ctx.fill();
}

export function rr(ctx, x, y, w, h, r) {
  const rad = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.lineTo(x + w - rad, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + rad);
  ctx.lineTo(x + w, y + h - rad);
  ctx.quadraticCurveTo(x + w, y + h, x + w - rad, y + h);
  ctx.lineTo(x + rad, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - rad);
  ctx.lineTo(x, y + rad);
  ctx.quadraticCurveTo(x, y, x + rad, y);
  ctx.closePath();
}

function rnd(i) {
  const x = Math.sin(i * 127.1 + 311.7) * 43758.5453;
  return x - Math.floor(x);
}

// ---------------- 背景 ----------------
export function drawBackground(ctx, key, t) {
  const k = key === 'sunset' || key === 'cyber' ? key : 'sky';
  const bgSolid = THEME_VIS[k].bgSolid;
  ctx.fillStyle = bgSolid;
  ctx.fillRect(-800, -800, 2320, 3160);
  // 竖向色带渐变铺满天空
  fillBgBands(ctx, k);
  if (k === 'sky') drawSkyDeco(ctx, t);
  else if (k === 'sunset') drawSunsetDeco(ctx, t);
  else drawCyberDeco(ctx, t);
}

function drawSkyDeco(ctx, t) {
  // 太阳
  ctx.fillStyle = 'rgba(255,250,214,0.16)'; circle(ctx, 566, 178, 186);
  ctx.fillStyle = 'rgba(255,250,214,0.28)'; circle(ctx, 566, 178, 138);
  ctx.fillStyle = '#fff3b0'; circle(ctx, 566, 178, 86);
  ctx.fillStyle = '#fffbe2'; circle(ctx, 566, 178, 60);
  // 旋转光芒
  ctx.save();
  ctx.translate(566, 178);
  ctx.rotate(t * 0.25);
  ctx.fillStyle = 'rgba(255,248,196,0.5)';
  for (let i = 0; i < 10; i++) {
    ctx.rotate(Math.PI / 5);
    ctx.beginPath();
    ctx.moveTo(104, -8); ctx.lineTo(148, 0); ctx.lineTo(104, 8);
    ctx.closePath(); ctx.fill();
  }
  ctx.restore();
  // 彩虹（悬在左侧地平线上方）
  const cols = ['#ff6b6b', '#ffb347', '#ffe45c', '#6be58a', '#5bc8ff', '#8d7bff'];
  ctx.save();
  ctx.lineCap = 'butt';
  for (let i = 0; i < cols.length; i++) {
    ctx.strokeStyle = rgba(cols[i], 0.34);
    ctx.lineWidth = 11;
    ctx.beginPath();
    ctx.arc(120, 500, 330 - i * 11, Math.PI * 1.08, Math.PI * 1.92);
    ctx.stroke();
  }
  ctx.restore();
  // 云朵
  const cloudCol = 'rgba(255,255,255,0.92)';
  for (let i = 0; i < 7; i++) {
    const span = W + 360;
    const x = ((rnd(i * 3 + 1) * span + t * (10 + rnd(i) * 16)) % span) - 180;
    const y = 70 + rnd(i * 7 + 2) * 330;
    const sc = 0.65 + rnd(i * 5 + 3) * 0.8;
    ctx.fillStyle = i % 2 === 0 ? cloudCol : 'rgba(255,255,255,0.68)';
    circle(ctx, x, y, 34 * sc);
    circle(ctx, x + 38 * sc, y + 6 * sc, 28 * sc);
    circle(ctx, x - 40 * sc, y + 8 * sc, 26 * sc);
    circle(ctx, x + 12 * sc, y - 22 * sc, 30 * sc);
    ctx.beginPath();
    ctx.ellipse(x, y + 20 * sc, 66 * sc, 18 * sc, 0, 0, Math.PI * 2);
    ctx.fill();
  }
  // 底部软云
  for (let i = 0; i < 4; i++) {
    const x = 80 + i * 200 + Math.sin(t * 0.4 + i) * 20;
    const y = 1280 + (i % 2) * 170;
    ctx.fillStyle = 'rgba(255,255,255,0.35)';
    circle(ctx, x, y, 96); circle(ctx, x + 90, y + 20, 78); circle(ctx, x - 80, y + 24, 70);
    ctx.beginPath(); ctx.ellipse(x, y + 50, 170, 46, 0, 0, Math.PI * 2); ctx.fill();
  }
}

function drawSunsetDeco(ctx, t) {
  // 落日
  ctx.fillStyle = 'rgba(255,226,160,0.22)'; circle(ctx, 360, 430, 268);
  ctx.fillStyle = 'rgba(255,230,170,0.34)'; circle(ctx, 360, 430, 204);
  ctx.fillStyle = '#ffe6a2'; circle(ctx, 360, 430, 142);
  ctx.fillStyle = '#fff3cc'; circle(ctx, 360, 430, 96);
  // 落日渐变条纹
  ctx.fillStyle = 'rgba(255,126,140,0.55)';
  ctx.fillRect(240, 452, 240, 10);
  ctx.fillRect(258, 476, 204, 12);
  ctx.fillStyle = 'rgba(255,126,140,0.4)';
  ctx.fillRect(282, 502, 156, 12);
  // 星星点缀
  for (let i = 0; i < 22; i++) {
    const x = rnd(i * 11 + 4) * W;
    const y = 30 + rnd(i * 13 + 5) * 250;
    const tw = 0.35 + 0.65 * Math.abs(Math.sin(t * (1.2 + rnd(i) * 1.6) + i));
    ctx.fillStyle = 'rgba(255,244,214,' + (tw * 0.85).toFixed(3) + ')';
    circle(ctx, x, y, 2 + rnd(i) * 2.4);
  }
  // 糖果云
  for (let i = 0; i < 6; i++) {
    const span = W + 340;
    const x = ((rnd(i * 4 + 7) * span + t * (12 + rnd(i + 3) * 14)) % span) - 170;
    const y = 200 + rnd(i * 9 + 1) * 250;
    const sc = 0.7 + rnd(i * 2 + 5) * 0.7;
    ctx.fillStyle = i % 2 === 0 ? 'rgba(255,208,190,0.86)' : 'rgba(255,158,170,0.72)';
    circle(ctx, x, y, 32 * sc);
    circle(ctx, x + 36 * sc, y + 5 * sc, 26 * sc);
    circle(ctx, x - 36 * sc, y + 7 * sc, 24 * sc);
    ctx.beginPath(); ctx.ellipse(x, y + 18 * sc, 62 * sc, 16 * sc, 0, 0, Math.PI * 2); ctx.fill();
  }
  // 糖霜闪光
  for (let i = 0; i < 10; i++) {
    const x = rnd(i * 17 + 9) * W;
    const y = 560 + rnd(i * 19 + 3) * 820;
    const a = 0.3 + 0.5 * Math.abs(Math.sin(t * 2.2 + i * 1.3));
    drawStar4(ctx, x, y, 9 + rnd(i) * 6, 'rgba(255,244,214,' + a.toFixed(3) + ')');
  }
}

const CYBER_STARS = [];
for (let i = 0; i < 70; i++) {
  CYBER_STARS.push({ x: rnd(i * 3 + 1) * W, y: 10 + rnd(i * 7 + 2) * 430, r: 1.2 + rnd(i * 5) * 2.2, sp: 0.8 + rnd(i * 9) * 2.4, ph: rnd(i * 13) * 6.28 });
}

function drawCyberDeco(ctx, t) {
  for (let i = 0; i < CYBER_STARS.length; i++) {
    const s = CYBER_STARS[i];
    const a = 0.3 + 0.7 * Math.abs(Math.sin(t * s.sp + s.ph));
    ctx.fillStyle = i % 6 === 0 ? 'rgba(255,120,230,' + (a * 0.9).toFixed(3) + ')' : 'rgba(190,236,255,' + (a * 0.85).toFixed(3) + ')';
    circle(ctx, s.x, s.y, s.r);
  }
  // 霓虹行星
  ctx.fillStyle = 'rgba(255,86,214,0.2)'; circle(ctx, 548, 168, 126);
  ctx.fillStyle = '#ff5fd2'; circle(ctx, 548, 168, 74);
  ctx.fillStyle = 'rgba(255,150,235,0.75)'; circle(ctx, 528, 148, 30);
  ctx.save();
  ctx.translate(548, 168);
  ctx.rotate(-0.35);
  ctx.strokeStyle = 'rgba(60,240,255,0.85)';
  ctx.lineWidth = 7;
  ctx.beginPath();
  ctx.ellipse(0, 0, 126, 30, 0, 0, Math.PI * 2);
  ctx.stroke();
  ctx.strokeStyle = 'rgba(255,255,255,0.5)';
  ctx.lineWidth = 2.5;
  ctx.beginPath();
  ctx.ellipse(0, 0, 140, 38, 0, 0, Math.PI * 2);
  ctx.stroke();
  ctx.restore();
  // 霓虹小星
  for (let i = 0; i < 6; i++) {
    const x = 60 + rnd(i * 23 + 5) * 600;
    const y = 60 + rnd(i * 29 + 8) * 320;
    const a = 0.4 + 0.6 * Math.abs(Math.sin(t * 1.8 + i * 1.1));
    drawStar4(ctx, x, y, 10 + rnd(i + 2) * 8, 'rgba(120,246,255,' + a.toFixed(3) + ')');
  }
  // 地平线霓虹日光晕
  ctx.fillStyle = 'rgba(255,70,216,0.2)'; circle(ctx, 360, CAM.horizonY + 10, 250);
  ctx.fillStyle = 'rgba(255,90,220,0.32)'; circle(ctx, 360, CAM.horizonY + 10, 150);
  ctx.fillStyle = 'rgba(255,150,236,0.5)'; circle(ctx, 360, CAM.horizonY + 10, 86);
  // 网格地平线
  ctx.strokeStyle = 'rgba(60,240,255,0.22)';
  ctx.lineWidth = 2;
  for (let i = 0; i < 9; i++) {
    const y = CAM.horizonY + 26 + Math.pow(i / 8, 1.9) * 1060 + ((t * 60) % 18);
    if (y > H + 20) continue;
    ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(W, y); ctx.stroke();
  }
  for (let i = -7; i <= 7; i++) {
    ctx.beginPath();
    ctx.moveTo(360 + i * 26, CAM.horizonY + 4);
    ctx.lineTo(360 + i * 250, H + 200);
    ctx.stroke();
  }
}

function drawMist(ctx, key) {
  const k = key === 'sunset' || key === 'cyber' ? key : 'sky';
  fillMistBands(ctx, k);
}

// ---------------- 3D 盒体 ----------------
function drawBox(ctx, x, relZ, y0, hw, h, hd, colFront, colTop, colSide, edge, edgeW) {
  const zf = relZ - hd + CAM.camZ;
  const zb = relZ + hd + CAM.camZ;
  if (zb < 0.45 || zf < 0.35) return null;
  const sF = Math.min(900, CAM.f / Math.max(0.35, zf));
  const sB = Math.min(900, CAM.f / zb);
  const cxF = 360 + x * sF;
  const cxB = 360 + x * sB;
  const halfF = hw * sF;
  const halfB = hw * sB;
  const topF = CAM.horizonY + (CAM.camY - y0 - h) * sF;
  const botF = CAM.horizonY + (CAM.camY - y0) * sF;
  const topB = CAM.horizonY + (CAM.camY - y0 - h) * sB;
  const botB = CAM.horizonY + (CAM.camY - y0) * sB;
  // 顶面
  ctx.fillStyle = colTop;
  ctx.beginPath();
  ctx.moveTo(cxF - halfF, topF); ctx.lineTo(cxB - halfB, topB); ctx.lineTo(cxB + halfB, topB); ctx.lineTo(cxF + halfF, topF);
  ctx.closePath(); ctx.fill();
  // 侧面
  if (x > 0.02) {
    ctx.fillStyle = colSide;
    ctx.beginPath();
    ctx.moveTo(cxF - halfF, topF); ctx.lineTo(cxB - halfB, topB); ctx.lineTo(cxB - halfB, botB); ctx.lineTo(cxF - halfF, botF);
    ctx.closePath(); ctx.fill();
  } else if (x < -0.02) {
    ctx.fillStyle = colSide;
    ctx.beginPath();
    ctx.moveTo(cxF + halfF, topF); ctx.lineTo(cxB + halfB, topB); ctx.lineTo(cxB + halfB, botB); ctx.lineTo(cxF + halfF, botF);
    ctx.closePath(); ctx.fill();
  }
  // 正面
  ctx.fillStyle = colFront;
  ctx.beginPath();
  ctx.moveTo(cxF - halfF, topF); ctx.lineTo(cxF + halfF, topF); ctx.lineTo(cxF + halfF, botF); ctx.lineTo(cxF - halfF, botF);
  ctx.closePath(); ctx.fill();
  if (edge) {
    ctx.strokeStyle = edge;
    ctx.lineWidth = edgeW || Math.max(1.2, sF * 0.03);
    ctx.beginPath();
    ctx.moveTo(cxF - halfF, topF); ctx.lineTo(cxF + halfF, topF); ctx.lineTo(cxB + halfB, topB); ctx.lineTo(cxB - halfB, topB);
    ctx.closePath(); ctx.stroke();
  }
  return { cxF: cxF, cxB: cxB, halfF: halfF, halfB: halfB, topF: topF, botF: botF, topB: topB, botB: botB, sF: sF, sB: sB };
}

// ---------------- 行渲染 ----------------
function rowDepth(j, beatNow) {
  const d = Math.round((j - beatNow) * 1.05);
  return d < 0 ? 0 : (d > MAX_D ? MAX_D : d);
}

function quadPath(ctx, x1, y1, x2, y2, x3, y3, x4, y4) {
  ctx.beginPath();
  ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.lineTo(x3, y3); ctx.lineTo(x4, y4);
  ctx.closePath();
}

function drawPad(ctx, j, relZc, lane, d, pal, time, beatNow) {
  const palA = pal.padA[d];
  const palB = pal.padB[d];
  const palG = pal.padGlow[d];
  const cx = LANE_X[lane];
  const hw = HW - 0.16;
  const zN = relZc - 1.18;
  const zF = relZc + 1.18;
  const sN = Math.min(700, CAM.f / Math.max(0.4, zN + CAM.camZ));
  const sF = CAM.f / Math.max(0.4, zF + CAM.camZ);
  if (zF + CAM.camZ < 0.5) return;
  // 外发光
  ctx.fillStyle = palG;
  ctx.globalAlpha = 0.3 + 0.12 * Math.sin(time * 5 + j);
  quadPath(ctx,
    360 + (cx - hw - 0.1) * sF, CAM.horizonY + (CAM.camY - 0.05) * sF,
    360 + (cx + hw + 0.1) * sF, CAM.horizonY + (CAM.camY - 0.05) * sF,
    360 + (cx + hw + 0.1) * sN, CAM.horizonY + (CAM.camY - 0.05) * sN,
    360 + (cx - hw - 0.1) * sN, CAM.horizonY + (CAM.camY - 0.05) * sN);
  ctx.fill();
  ctx.globalAlpha = 1;
  // 板面
  ctx.fillStyle = palA;
  quadPath(ctx,
    360 + (cx - hw) * sF, CAM.horizonY + (CAM.camY - 0.1) * sF,
    360 + (cx + hw) * sF, CAM.horizonY + (CAM.camY - 0.1) * sF,
    360 + (cx + hw) * sN, CAM.horizonY + (CAM.camY - 0.1) * sN,
    360 + (cx - hw) * sN, CAM.horizonY + (CAM.camY - 0.1) * sN);
  ctx.fill();
  // 内板
  const hw2 = hw - 0.16;
  const zN2 = relZc - 0.92;
  const zF2 = relZc + 0.92;
  const sN2 = Math.min(700, CAM.f / Math.max(0.4, zN2 + CAM.camZ));
  const sF2 = CAM.f / Math.max(0.4, zF2 + CAM.camZ);
  ctx.fillStyle = palB;
  quadPath(ctx,
    360 + (cx - hw2) * sF2, CAM.horizonY + (CAM.camY - 0.14) * sF2,
    360 + (cx + hw2) * sF2, CAM.horizonY + (CAM.camY - 0.14) * sF2,
    360 + (cx + hw2) * sN2, CAM.horizonY + (CAM.camY - 0.14) * sN2,
    360 + (cx - hw2) * sN2, CAM.horizonY + (CAM.camY - 0.14) * sN2);
  ctx.fill();
  // 前进箭头（两枚）
  const pulse = 0.5 + 0.5 * Math.sin(time * 6 + j);
  ctx.fillStyle = pal.padInk;
  ctx.globalAlpha = 0.65 + 0.3 * pulse;
  const sM = CAM.f / Math.max(0.4, relZc + CAM.camZ);
  for (let a = 0; a < 2; a++) {
    const zTip = relZc + (a === 0 ? 0.62 : 0.18);
    const zBase = zTip - 0.36;
    const sT = CAM.f / Math.max(0.4, zTip + CAM.camZ);
    const sB = CAM.f / Math.max(0.4, zBase + CAM.camZ);
    ctx.beginPath();
    ctx.moveTo(360 + cx * sT, CAM.horizonY + (CAM.camY - 0.2) * sT);
    ctx.lineTo(360 + (cx - 0.3) * sB, CAM.horizonY + (CAM.camY - 0.2) * sB);
    ctx.lineTo(360 + (cx + 0.3) * sB, CAM.horizonY + (CAM.camY - 0.2) * sB);
    ctx.closePath();
    ctx.fill();
  }
  ctx.globalAlpha = 1;
  // 上升光柱提示
  ctx.fillStyle = palG;
  ctx.globalAlpha = 0.14 + 0.1 * pulse;
  quadPath(ctx,
    360 + (cx - 0.3) * sM, CAM.horizonY + (CAM.camY - 3.2) * sM,
    360 + (cx + 0.3) * sM, CAM.horizonY + (CAM.camY - 3.2) * sM,
    360 + (cx + 0.42) * sM, CAM.horizonY + (CAM.camY - 0.1) * sM,
    360 + (cx - 0.42) * sM, CAM.horizonY + (CAM.camY - 0.1) * sM);
  ctx.fill();
  ctx.globalAlpha = 1;
}

function drawPillar(ctx, x, relZc, d, pal, time) {
  const z = relZc + CAM.camZ;
  if (z < 0.5) return;
  const s = CAM.f / z;
  const cx = 360 + x * s;
  const rx = 0.38 * s;
  const yBot = CAM.horizonY + CAM.camY * s;
  const yTop = CAM.horizonY + (CAM.camY - 3.3) * s;
  if (yBot < -50 || yTop > H + 50) return;
  // 底座
  ctx.fillStyle = pal.pillarBase[d];
  ctx.beginPath(); ctx.ellipse(cx, yBot, rx * 1.35, rx * 0.44, 0, 0, Math.PI * 2); ctx.fill();
  // 柱身
  ctx.fillStyle = pal.pillarBody[d];
  rr(ctx, cx - rx, yTop, rx * 2, yBot - yTop, Math.min(rx, 14));
  ctx.fill();
  // 高光条
  ctx.fillStyle = pal.pillarHi[d];
  rr(ctx, cx - rx * 0.62, yTop + rx * 0.2, rx * 0.42, Math.max(2, yBot - yTop - rx * 0.4), rx * 0.2);
  ctx.fill();
  // 霓虹环纹
  const ringN = 3;
  ctx.fillStyle = pal.pillarGlow[d];
  for (let i = 0; i < ringN; i++) {
    const ph = ((time * 0.6 + i / ringN) % 1);
    const ry = yBot - (yBot - yTop) * (0.16 + ph * 0.72);
    const rw = rx * 1.08;
    ctx.globalAlpha = 0.75 - ph * 0.35;
    rr(ctx, cx - rw, ry - rx * 0.16, rw * 2, rx * 0.32, rx * 0.16);
    ctx.fill();
  }
  ctx.globalAlpha = 1;
  // 顶灯
  ctx.fillStyle = pal.pillarTop[d];
  ctx.beginPath(); ctx.ellipse(cx, yTop + rx * 0.1, rx * 1.15, rx * 0.42, 0, 0, Math.PI * 2); ctx.fill();
  ctx.fillStyle = 'rgba(255,255,255,0.75)';
  ctx.beginPath(); ctx.ellipse(cx, yTop + rx * 0.06, rx * 0.6, rx * 0.2, 0, 0, Math.PI * 2); ctx.fill();
}

function drawMover(ctx, o, j, relZc, d, pal, time) {
  const ol = obstacleLaneAt(o, j);
  const x = laneX(ol);
  const s = CAM.f / Math.max(0.4, relZc + CAM.camZ);
  // 地面投影光斑
  ctx.fillStyle = pal.moverGlow[d];
  ctx.globalAlpha = 0.28;
  ctx.beginPath(); ctx.ellipse(360 + x * s, CAM.horizonY + (CAM.camY - 0.02) * s, 0.62 * s, 0.24 * s, 0, 0, Math.PI * 2); ctx.fill();
  ctx.globalAlpha = 1;
  const box = drawBox(ctx, x, relZc, 0, 0.42, 0.84, 0.9, pal.moverFront[d], pal.moverTop[d], pal.moverSide[d], pal.moverGlow[d], Math.max(1.5, s * 0.045));
  if (!box) return;
  // 左右滑动箭头
  const dir = Math.cos((j / o.period) * Math.PI * 2 + (o.phase || 0)) >= 0 ? 1 : -1;
  const fx = box.cxF;
  const fy = (box.topF + box.botF) / 2;
  const w = box.halfF * 0.5;
  const h = Math.max(3, (box.botF - box.topF) * 0.2);
  ctx.fillStyle = pal.moverGlow[d];
  ctx.globalAlpha = 0.9;
  for (let k = -1; k <= 1; k += 2) {
    const ax = fx + k * w * 0.55;
    ctx.beginPath();
    ctx.moveTo(ax + dir * k * w * 0.42, fy);
    ctx.lineTo(ax - dir * k * w * 0.2, fy - h);
    ctx.lineTo(ax - dir * k * w * 0.2, fy + h);
    ctx.closePath(); ctx.fill();
  }
  ctx.globalAlpha = 1;
}

function drawLaser(ctx, o, j, relZc, d, pal, time) {
  const ol = obstacleLaneAt(o, j);
  const x = laneX(ol);
  const z = relZc + CAM.camZ;
  if (z < 0.5) return;
  const s = CAM.f / z;
  const cx = 360 + x * s;
  const yBot = CAM.horizonY + CAM.camY * s;
  const yTop = CAM.horizonY + (CAM.camY - 4.8) * s;
  if (yBot < -40 || yTop > H + 40) return;
  const pulse = 0.85 + 0.15 * Math.sin(time * 12 + j);
  // 底座
  ctx.fillStyle = pal.laserBase[d];
  ctx.beginPath(); ctx.ellipse(cx, yBot, s * 0.55, s * 0.2, 0, 0, Math.PI * 2); ctx.fill();
  ctx.fillStyle = pal.laserMid[d];
  ctx.beginPath(); ctx.ellipse(cx, yBot, s * 0.34, s * 0.12, 0, 0, Math.PI * 2); ctx.fill();
  // 光柱三层
  const colH = yBot - yTop;
  ctx.fillStyle = pal.laserOuter[d];
  ctx.globalAlpha = 0.22 * pulse;
  rr(ctx, cx - s * 0.36, yTop, s * 0.72, colH, s * 0.16); ctx.fill();
  ctx.fillStyle = pal.laserMid[d];
  ctx.globalAlpha = 0.6 * pulse;
  rr(ctx, cx - s * 0.17, yTop, s * 0.34, colH, s * 0.12); ctx.fill();
  ctx.fillStyle = pal.laserCore[d];
  ctx.globalAlpha = 0.92;
  rr(ctx, cx - s * 0.06, yTop, s * 0.12, colH, s * 0.05); ctx.fill();
  ctx.globalAlpha = 1;
  // 流动光点
  ctx.fillStyle = pal.laserCore[d];
  for (let k = 0; k < 3; k++) {
    const ph = ((time * 1.6 + k / 3) % 1);
    const py = yBot - ph * colH;
    ctx.globalAlpha = 0.8 * (1 - ph * 0.5);
    circle(ctx, cx, py, s * 0.11);
  }
  ctx.globalAlpha = 1;
}

function drawGem(ctx, g, relZc, d, pal, time) {
  const s = CAM.f / (relZc + CAM.camZ);
  if (s < 2) return;
  const bob = Math.sin(time * 3 + g.id * 1.7) * 0.09;
  const cx = 360 + laneX(g.lane) * s;
  const cy = CAM.horizonY + (CAM.camY - (g.y + bob)) * s;
  const r = 0.36 * s;
  // 光晕
  const colHex = g.kind === 'bone' ? '#fff0c8' : (THEME_BADGE[pal._key] || '#9fe8ff');
  ctx.fillStyle = rgba(colHex, 0.2);
  circle(ctx, cx, cy, r * 2.1);
  ctx.fillStyle = rgba(colHex, 0.26);
  circle(ctx, cx, cy, r * 1.45);
  if (g.kind === 'bone') {
    drawBoneIcon(ctx, cx, cy, r, pal.bone[d], pal.boneShade[d]);
  } else {
    drawDiamondIcon(ctx, cx, cy, r, pal.gem[d], pal.gemHi[d]);
  }
  // 旋转闪星
  const tw = Math.abs(Math.sin(time * 5 + g.id * 2.1));
  if (tw > 0.35) {
    ctx.fillStyle = 'rgba(255,255,255,' + ((tw - 0.35) * 1.4).toFixed(3) + ')';
    drawStar4(ctx, cx + r * 0.78, cy - r * 0.82, r * (0.35 + tw * 0.3), ctx.fillStyle);
  }
}
const THEME_BADGE = { sky: '#7fe0ff', sunset: '#ff9ed0', cyber: '#5cf2ff' };

function drawFinishGate(ctx, relZc, d, pal, time) {
  // 金色立柱
  drawBox(ctx, -3.36, relZc, 0, 0.26, 3.9, 0.3, pal.goldFront[d], pal.goldTop[d], pal.goldSide[d], pal.goldGlow[d], 2);
  drawBox(ctx, 3.36, relZc, 0, 0.26, 3.9, 0.3, pal.goldFront[d], pal.goldTop[d], pal.goldSide[d], pal.goldGlow[d], 2);
  // 顶梁
  const beam = drawBox(ctx, 0, relZc, 3.1, 3.62, 0.78, 0.3, pal.goldFront[d], pal.goldTop[d], pal.goldSide[d], pal.goldGlow[d], 2.5);
  if (beam) {
    // 格子旗面
    const cells = 10;
    const w = (beam.halfF * 2) / cells;
    for (let i = 0; i < cells; i++) {
      ctx.fillStyle = i % 2 === 0 ? '#fffbe8' : (pal._key === 'cyber' ? '#37f3ff' : '#ff7a9c');
      ctx.globalAlpha = 0.92;
      ctx.fillRect(beam.cxF - beam.halfF + i * w + 1, beam.topF + 5, w - 2, Math.max(2, beam.botF - beam.topF - 10));
    }
    ctx.globalAlpha = 1;
  }
  // 皇冠
  const s = CAM.f / Math.max(0.5, relZc + CAM.camZ);
  if (s > 3) {
    const cx = 360;
    const cy = CAM.horizonY + (CAM.camY - 4.5) * s;
    drawCrownIcon(ctx, cx, cy, 0.62 * s, '#ffd24a', '#fff2b0', '#a86a08');
    const tw = 0.5 + 0.5 * Math.sin(time * 4);
    ctx.fillStyle = 'rgba(255,252,214,' + (0.55 + tw * 0.4).toFixed(3) + ')';
    drawStar4(ctx, cx - 0.95 * s, cy - 0.1 * s, 0.3 * s, ctx.fillStyle);
    drawStar4(ctx, cx + 0.95 * s, cy + 0.05 * s, 0.24 * s, ctx.fillStyle);
    drawStar4(ctx, cx, cy - 0.75 * s, 0.22 * s, ctx.fillStyle);
  }
}

function drawRow(ctx, view, j) {
  const run = view.run;
  const pal = view.pal;
  const chart = run.chart;
  const key = view.level.key;
  const time = view.time;
  const beatNow = run.beatNow;
  const relZc = (j - beatNow) * ROW_D;
  if (relZc + CAM.camZ < 0.95) return;
  const zNear = relZc - TILE_HALF_Z + CAM.camZ;
  const zFar = relZc + TILE_HALF_Z + CAM.camZ;
  const sFar = CAM.f / Math.max(0.6, zFar);
  const sNear = Math.min(760, CAM.f / Math.max(0.55, zNear));
  const d = rowDepth(j, beatNow);
  const row = j >= 0 && j < chart.rows.length ? chart.rows[j] : null;
  const isStartApron = j < 0;
  const isFinish = row && row.finish;
  const yFar = CAM.horizonY + CAM.camY * sFar;
  const yNear = CAM.horizonY + CAM.camY * sNear;
  if (yFar > H + 40) return;
  const TH = 0.36;
  const yNearBot = CAM.horizonY + (CAM.camY + TH) * sNear;

  for (let l = 0; l < LANES; l++) {
    let solid = isStartApron ? 1 : (row ? row.floors[l] : 0);
    let crumble = !isStartApron && row ? row.crumble[l] : 0;
    if (!solid && !crumble) continue;
    if (j > run.chart.finishRow && j > chart.rows.length - 1) continue;
    if (j > run.chart.finishRow + 5) continue;
    const cx = LANE_X[l];
    let fx1 = 360 + (cx - HW) * sFar;
    let fx2 = 360 + (cx + HW) * sFar;
    let nx1 = 360 + (cx - HW) * sNear;
    let nx2 = 360 + (cx + HW) * sNear;
    let alpha = 1;
    let dropPx = 0;
    let crumbAge = -1;
    if (crumble && run.crumbled[j] != null) {
      crumbAge = (beatNow - run.crumbled[j]) * run.beat;
      if (crumbAge > 0.09) {
        const ft = crumbAge - 0.09;
        const fallW = 22 * ft * ft;
        dropPx = fallW * sNear * 0.92;
        alpha = Math.max(0, 1 - ft * 1.25);
        if (alpha <= 0.02 || dropPx > H) continue;
      } else if (crumbAge > 0) {
        dropPx = Math.sin(crumbAge * 60) * 4;
      }
    }
    if (alpha < 1) ctx.globalAlpha = alpha;
    // 侧面厚度
    const tone = (l + (j < 0 ? 0 : j)) & 1;
    ctx.fillStyle = crumble ? pal.crumbleSide[d] : pal.tileSide[d];
    quadPath(ctx, nx1, yNear + dropPx, nx2, yNear + dropPx, nx2, yNearBot + dropPx, nx1, yNearBot + dropPx);
    ctx.fill();
    // 顶面
    ctx.fillStyle = crumble ? (tone ? pal.crumbleB[d] : pal.crumbleA[d]) : (tone ? pal.tileB[d] : pal.tileA[d]);
    quadPath(ctx, fx1, yFar + dropPx, fx2, yFar + dropPx, nx2, yNear + dropPx, nx1, yNear + dropPx);
    ctx.fill();
    // 近边高光
    if (sNear > 22) {
      ctx.strokeStyle = crumble ? 'rgba(255,255,255,0.45)' : pal.tileEdge[d];
      ctx.lineWidth = Math.max(1, sNear * 0.016);
      ctx.beginPath();
      ctx.moveTo(nx1, yNear + dropPx); ctx.lineTo(nx2, yNear + dropPx);
      ctx.stroke();
    }
    // 碎裂预警纹
    if (crumble && crumbAge < 0) {
      ctx.strokeStyle = rgba(THEME_BADGE[key] || '#ffffff', 0.4);
      ctx.lineWidth = Math.max(1, sNear * 0.012);
      const mx = (nx1 + nx2) / 2;
      const my = (yNear + yFar) / 2 + dropPx;
      ctx.beginPath();
      ctx.moveTo(mx - (nx2 - nx1) * 0.26, my - 2);
      ctx.lineTo(mx - 2, my + 4);
      ctx.lineTo(mx + (nx2 - nx1) * 0.1, my - 3);
      ctx.lineTo(mx + (nx2 - nx1) * 0.28, my + 2);
      ctx.stroke();
    }
    if (alpha < 1) ctx.globalAlpha = 1;

    // 终点行金色地砖
    if (isFinish && !crumble) {
      ctx.fillStyle = tone ? pal.finishB[d] : pal.finishA[d];
      ctx.globalAlpha = 0.85;
      quadPath(ctx, fx1 + (fx2 - fx1) * 0.08, yFar + (yNear - yFar) * 0.08, fx2 - (fx2 - fx1) * 0.08, yFar + (yNear - yFar) * 0.08, nx2 - (nx2 - nx1) * 0.08, yNear - (yNear - yFar) * 0.08, nx1 + (nx2 - nx1) * 0.08, yNear - (yNear - yFar) * 0.08);
      ctx.fill();
      ctx.globalAlpha = 1;
    }
    // 跳板
    if (row && row.pad === l) drawPad(ctx, j, relZc, l, d, pal, time, beatNow);
  }

  if (!row) return;
  if (isFinish) drawFinishGate(ctx, relZc, d, pal, time);
  // 障碍
  for (let k = 0; k < row.obs.length; k++) {
    const o = row.obs[k];
    if (o.kind === 'block') {
      drawBox(ctx, laneX(o.lane), relZc, 0, 0.45, 0.95, 0.95, pal.blockFront[d], pal.blockTop[d], pal.blockSide[d], pal.blockGlow[d], Math.max(1.4, sNear * 0.03));
    } else if (o.kind === 'pillar') {
      drawPillar(ctx, laneX(o.lane), relZc, d, pal, time);
    } else if (o.kind === 'mover') {
      drawMover(ctx, o, beatNow, relZc, d, pal, time);
    } else if (o.kind === 'laser') {
      drawLaser(ctx, o, beatNow, relZc, d, pal, time);
    }
  }
  // 宝石
  for (let k = 0; k < row.gems.length; k++) {
    const g = row.gems[k];
    if (run.taken[g.id]) continue;
    drawGem(ctx, g, relZc, d, pal, time);
  }
}

// ---------------- 小狗 ----------------
const atlas = new Image();
let dogsReady = false;
atlas.onload = function () { dogsReady = true; };
atlas.src = 'dogs.png';

export function drawDog(ctx, cx, cy, R, skin, o) {
  if (!dogsReady) return;
  const white = skin.id === 'xiaobai' || skin.acc === 'strawberry' || skin.acc === 'headphones';
  const moving = o.beat !== undefined;
  const frame = moving ? Math.floor(o.beat * 8) % 8 : 0;
  const row = (white ? 1 : 0) + (moving ? (o.air ? 4 : 2) : 0);
  const r = R * (moving ? 1.38 : 1.04);
  const lift = moving && !o.air ? Math.abs(Math.sin(o.beat * Math.PI * 2)) * 8 : 0;
  ctx.save();
  ctx.translate(cx, cy - lift - (moving ? 6 : 0));
  ctx.rotate(o.tilt || 0);
  if (moving && (white ? o.tilt < -0.04 : o.tilt > 0.04)) ctx.scale(-1, 1);
  ctx.drawImage(atlas, frame * 192, row * 192, 192, 192, -r, -r, 2*r, 2*r);
  if (skin.acc !== 'collar' && skin.acc !== 'none') {
    ctx.translate(moving ? r * (white ? 0.13 : -0.15) : 0, -0.16*r);
    drawAccessory(ctx, skin, r * 0.8, o.time, o.seed);
  }
  ctx.restore();
}

function drawAccessory(ctx, skin, R, t, seed) {
  const acc = skin.acc;
  if (acc === 'collar') {
    ctx.strokeStyle = '#ff5a4a';
    ctx.lineWidth = R * 0.11;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.ellipse(0, R * 0.34, R * 0.56, R * 0.24, 0, Math.PI * 0.16, Math.PI * 0.84);
    ctx.stroke();
    const jig = Math.sin(t * 9 + seed) * R * 0.02;
    ctx.fillStyle = '#ffd24a';
    circle(ctx, jig, R * 0.62, R * 0.12);
    ctx.fillStyle = '#c98b0e';
    circle(ctx, jig, R * 0.65, R * 0.04);
  } else if (acc === 'strawberry') {
    ctx.save();
    ctx.translate(0, -R * 0.86);
    ctx.rotate(Math.sin(t * 4 + seed) * 0.06);
    ctx.fillStyle = '#ff4d6f';
    ctx.beginPath();
    ctx.ellipse(0, R * 0.04, R * 0.3, R * 0.26, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = 'rgba(255,255,255,0.55)';
    ctx.beginPath(); ctx.ellipse(-R * 0.1, -R * 0.04, R * 0.09, R * 0.05, -0.4, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = '#fff6cf';
    for (let i = 0; i < 5; i++) {
      const a = i * 1.257 + 0.3;
      circle(ctx, Math.cos(a) * R * 0.14, R * 0.05 + Math.sin(a) * R * 0.11, R * 0.026);
    }
    ctx.fillStyle = '#3ecf6b';
    for (let i = 0; i < 3; i++) {
      ctx.save();
      ctx.translate(0, -R * 0.18);
      ctx.rotate((i - 1) * 0.7);
      ctx.beginPath(); ctx.ellipse(0, -R * 0.09, R * 0.08, R * 0.15, 0, 0, Math.PI * 2); ctx.fill();
      ctx.restore();
    }
    ctx.fillStyle = '#2a9d4a';
    ctx.fillRect(-R * 0.025, -R * 0.34, R * 0.05, R * 0.1);
    ctx.restore();
  } else if (acc === 'peach') {
    ctx.save();
    ctx.translate(0, -R * 0.88);
    ctx.rotate(Math.sin(t * 4 + seed) * 0.05);
    ctx.fillStyle = '#ffb07a';
    circle(ctx, 0, 0, R * 0.28);
    ctx.fillStyle = '#ffd0a8';
    ctx.beginPath(); ctx.ellipse(-R * 0.08, -R * 0.07, R * 0.13, R * 0.15, -0.4, 0, Math.PI * 2); ctx.fill();
    ctx.strokeStyle = 'rgba(210,110,70,0.6)';
    ctx.lineWidth = R * 0.035;
    ctx.beginPath(); ctx.moveTo(R * 0.02, -R * 0.24); ctx.quadraticCurveTo(R * 0.1, 0, R * 0.02, R * 0.24); ctx.stroke();
    ctx.fillStyle = '#4fc66a';
    ctx.save(); ctx.translate(-R * 0.04, -R * 0.24); ctx.rotate(-0.55);
    ctx.beginPath(); ctx.ellipse(0, 0, R * 0.15, R * 0.065, 0, 0, Math.PI * 2); ctx.fill(); ctx.restore();
    ctx.save(); ctx.translate(R * 0.1, -R * 0.22); ctx.rotate(0.4);
    ctx.beginPath(); ctx.ellipse(0, 0, R * 0.12, R * 0.055, 0, 0, Math.PI * 2); ctx.fill(); ctx.restore();
    ctx.restore();
  } else if (acc === 'headphones') {
    const glow = skin.glow;
    ctx.lineCap = 'round';
    ctx.strokeStyle = rgba(glow, 0.32);
    ctx.lineWidth = R * 0.24;
    ctx.beginPath(); ctx.arc(0, -R * 0.04, R * 0.99, Math.PI * 1.06, Math.PI * 1.94); ctx.stroke();
    ctx.strokeStyle = glow;
    ctx.lineWidth = R * 0.12;
    ctx.beginPath(); ctx.arc(0, -R * 0.04, R * 0.99, Math.PI * 1.06, Math.PI * 1.94); ctx.stroke();
    for (let side = -1; side <= 1; side += 2) {
      ctx.fillStyle = '#242a94';
      rr(ctx, side * R * 0.92 - R * 0.17, -R * 0.2, R * 0.34, R * 0.54, R * 0.14);
      ctx.fill();
      ctx.fillStyle = glow;
      rr(ctx, side * R * 0.92 - R * 0.065, -R * 0.12, R * 0.13, R * 0.38, R * 0.06);
      ctx.fill();
    }
  } else if (acc === 'crown') {
    ctx.save();
    ctx.translate(0, -R * 1.0);
    ctx.rotate(Math.sin(t * 3 + seed) * 0.05);
    ctx.fillStyle = '#ffd24a';
    ctx.beginPath();
    ctx.moveTo(-R * 0.46, R * 0.28); ctx.lineTo(-R * 0.54, -R * 0.16); ctx.lineTo(-R * 0.26, R * 0.06);
    ctx.lineTo(0, -R * 0.3); ctx.lineTo(R * 0.26, R * 0.06); ctx.lineTo(R * 0.54, -R * 0.16); ctx.lineTo(R * 0.46, R * 0.28);
    ctx.closePath(); ctx.fill();
    ctx.strokeStyle = '#c98b0e';
    ctx.lineWidth = R * 0.045;
    ctx.stroke();
    ctx.fillStyle = '#fff2b0';
    rr(ctx, -R * 0.46, R * 0.16, R * 0.92, R * 0.14, R * 0.05); ctx.fill();
    ctx.fillStyle = '#ff6b9d'; circle(ctx, -R * 0.24, R * 0.12, R * 0.06);
    ctx.fillStyle = '#5be0ff'; circle(ctx, 0, R * 0.12, R * 0.065);
    ctx.fillStyle = '#b78cff'; circle(ctx, R * 0.24, R * 0.12, R * 0.06);
    const tw = 0.4 + 0.6 * Math.abs(Math.sin(t * 5 + seed));
    ctx.fillStyle = 'rgba(255,250,214,' + tw.toFixed(3) + ')';
    drawStar4(ctx, -R * 0.62, -R * 0.34, R * 0.16, ctx.fillStyle);
    drawStar4(ctx, R * 0.64, -R * 0.24, R * 0.12, ctx.fillStyle);
    ctx.restore();
  }
}

// ---------------- 粒子系统 ----------------
export function createFx() {
  return { t: 0, trail: [], trailAcc: 0, sparks: [], floats: [], rings: [], dust: [], confetti: [], stars: [] };
}

export function clearFx(fx) {
  fx.trail.length = 0; fx.sparks.length = 0; fx.floats.length = 0; fx.rings.length = 0; fx.dust.length = 0; fx.confetti.length = 0; fx.stars.length = 0;
  fx.trailAcc = 0;
}

export function updateFx(fx, dt, run, skin) {
  fx.t += dt;
  // 拖尾流光：世界坐标，留在身后自然被镜头掠过
  if (run && (run.state === 'running' || run.state === 'won')) {
    const rate = run.state === 'running' ? 30 : 16;
    fx.trailAcc += dt * rate;
    const zDog = run.beatNow * ROW_D;
    while (fx.trailAcc >= 1) {
      fx.trailAcc -= 1;
      if (fx.trail.length < 96) {
        fx.trail.push({
          z: zDog - 0.15, x: laneX(run.laneFloat) + (Math.random() - 0.5) * 0.56,
          y: 0.10 + Math.random() * 0.18 + run.baseY * 0.85,
          life: 0, max: 0.58 + Math.random() * 0.28,
          size: 0.075 + Math.random() * 0.065, ci: Math.floor(Math.random() * 5),
          sway: (Math.random() - 0.5) * 0.5, vy: 0.35 + Math.random() * 0.5,
        });
      }
    }
  }
  for (let i = fx.trail.length - 1; i >= 0; i--) {
    const p = fx.trail[i];
    p.life += dt;
    p.y += p.vy * dt * 0.45;
    p.z += dt * 0.25;
    if (p.life >= p.max) fx.trail.splice(i, 1);
  }
  for (let i = fx.sparks.length - 1; i >= 0; i--) {
    const p = fx.sparks[i];
    p.life += dt;
    p.x += p.vx * dt; p.y += p.vy * dt;
    p.vy += (p.grav || 0) * dt;
    p.vx *= 0.985; p.vy *= 0.985;
    if (p.life >= p.max) fx.sparks.splice(i, 1);
  }
  for (let i = fx.dust.length - 1; i >= 0; i--) {
    const p = fx.dust[i];
    p.life += dt;
    p.x += p.vx * dt; p.y += p.vy * dt;
    p.vx *= 0.94; p.vy *= 0.94;
    if (p.life >= p.max) fx.dust.splice(i, 1);
  }
  for (let i = fx.floats.length - 1; i >= 0; i--) {
    const p = fx.floats[i];
    p.life += dt;
    p.y -= 78 * dt;
    if (p.life >= p.max) fx.floats.splice(i, 1);
  }
  for (let i = fx.rings.length - 1; i >= 0; i--) {
    const p = fx.rings[i];
    p.life += dt;
    if (p.life >= p.max) fx.rings.splice(i, 1);
  }
  for (let i = fx.confetti.length - 1; i >= 0; i--) {
    const p = fx.confetti[i];
    p.life += dt;
    p.vy = Math.min(p.vy + 420 * dt, p.vmax);
    p.x += (p.vx + Math.sin(p.life * p.wob + p.ph) * 60) * dt;
    p.y += p.vy * dt;
    p.rot += p.vr * dt;
    if (p.y > H + 40 || p.life > p.max) fx.confetti.splice(i, 1);
  }
  for (let i = fx.stars.length - 1; i >= 0; i--) {
    const p = fx.stars[i];
    p.life += dt;
    p.rot += p.vr * dt;
    p.y += p.vy * dt;
    if (p.life >= p.max) fx.stars.splice(i, 1);
  }
}

function sparkBurst(fx, x, y, n, colors, speed, size, grav, kind) {
  for (let i = 0; i < n; i++) {
    const a = (Math.PI * 2 * i) / n + Math.random() * 0.6;
    const sp = speed * (0.55 + Math.random() * 0.7);
    fx.sparks.push({
      x: x, y: y, vx: Math.cos(a) * sp, vy: Math.sin(a) * sp - speed * 0.25,
      life: 0, max: 0.4 + Math.random() * 0.35, size: size * (0.6 + Math.random() * 0.8),
      color: colors[Math.floor(Math.random() * colors.length)], grav: grav || 260,
      kind: kind || 'dot', rot: Math.random() * 6.28, vr: (Math.random() - 0.5) * 12,
    });
  }
}

export function emitGem(fx, x, y, skin, isBone) {
  const cols = isBone ? ['#fff6dc', '#ffd98a', '#ffffff'] : [skin.glow, '#ffffff', '#9fe8ff', '#ffe27a'];
  sparkBurst(fx, x, y, 9, cols, 210, 9, 120, 'dot');
  fx.rings.push({ x: x, y: y, life: 0, max: 0.34, r0: 12, r1: 66, color: isBone ? '#ffe6a8' : '#9fe8ff', width: 5 });
  fx.floats.push({ x: x, y: y - 26, life: 0, max: 0.72, text: '+5', color: '#ffe45c' });
}

export function emitPad(fx, x, y, color) {
  fx.rings.push({ x: x, y: y, life: 0, max: 0.5, r0: 22, r1: 170, color: color || '#ffe27a', width: 9 });
  fx.rings.push({ x: x, y: y, life: 0, max: 0.62, r0: 10, r1: 118, color: '#ffffff', width: 5 });
  sparkBurst(fx, x, y, 10, ['#ffe27a', '#fff7d0', '#ffb347'], 330, 10, -120, 'star');
}

export function emitLand(fx, x, y, color) {
  for (let i = 0; i < 7; i++) {
    const dir = i % 2 === 0 ? 1 : -1;
    fx.dust.push({ x: x + dir * (10 + Math.random() * 10), y: y, vx: dir * (110 + Math.random() * 130), vy: -20 - Math.random() * 50, life: 0, max: 0.34, size: 9 + Math.random() * 8, color: color || 'rgba(255,255,255,0.8)' });
  }
}

export function emitHit(fx, x, y) {
  sparkBurst(fx, x, y, 14, ['#ff8a5c', '#ffd24a', '#ffffff', '#ff5c7a'], 360, 12, 380, 'star');
  fx.rings.push({ x: x, y: y, life: 0, max: 0.42, r0: 20, r1: 140, color: '#ff7a6b', width: 10 });
}

export function emitCrumble(fx, x, y) {
  for (let i = 0; i < 5; i++) {
    fx.dust.push({ x: x + (Math.random() - 0.5) * 40, y: y, vx: (Math.random() - 0.5) * 160, vy: 40 + Math.random() * 120, life: 0, max: 0.44, size: 8 + Math.random() * 8, color: 'rgba(255,220,170,0.85)' });
  }
}

export function emitWin(fx, colors) {
  for (let i = 0; i < 130; i++) {
    fx.confetti.push({
      x: Math.random() * W, y: -30 - Math.random() * 520,
      vx: (Math.random() - 0.5) * 200, vy: 60 + Math.random() * 160, vmax: 380 + Math.random() * 240,
      life: 0, max: 2.6 + Math.random() * 1.4, size: 9 + Math.random() * 13,
      rot: Math.random() * 6.28, vr: (Math.random() - 0.5) * 12,
      color: colors[Math.floor(Math.random() * colors.length)],
      kind: Math.floor(Math.random() * 3), ph: Math.random() * 6.28, wob: 3 + Math.random() * 4,
    });
  }
}

export function emitUnlock(fx, x, y) {
  fx.rings.push({ x: x, y: y, life: 0, max: 0.55, r0: 16, r1: 150, color: '#ffe45c', width: 8 });
  sparkBurst(fx, x, y, 12, ['#ffe45c', '#fff7cf', '#ffb347', '#ff9ed0'], 300, 10, 80, 'star');
  fx.floats.push({ x: x, y: y - 30, life: 0, max: 0.9, text: '新皮肤解锁！', color: '#fff2b0' });
}

// ---------------- 拖尾与粒子绘制 ----------------
function drawHeartIcon(ctx, cx, cy, r, color) {
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.moveTo(cx, cy + r * 0.92);
  ctx.bezierCurveTo(cx - r * 1.5, cy - r * 0.1, cx - r * 0.62, cy - r * 1.1, cx, cy - r * 0.36);
  ctx.bezierCurveTo(cx + r * 0.62, cy - r * 1.1, cx + r * 1.5, cy - r * 0.1, cx, cy + r * 0.92);
  ctx.closePath();
  ctx.fill();
}

function drawTrail(ctx, fx, run, skin) {
  const zDog = run.beatNow * ROW_D;
  const mode = skin.trail;
  const cols = skin.trailColors;
  for (let i = 0; i < fx.trail.length; i++) {
    const p = fx.trail[i];
    const relZ = p.z - zDog;
    const z = relZ + CAM.camZ;
    if (z < 0.75) continue;
    const s = CAM.f / z;
    const sx = 360 + (p.x + Math.sin(p.life * 5 + p.ci) * p.sway * 0.3) * s;
    const sy = CAM.horizonY + (CAM.camY - p.y) * s;
    const r = p.size * s;
    if (r < 0.8 || sx < -60 || sx > W + 60) continue;
    const a = Math.max(0, 1 - p.life / p.max);
    const col = cols[p.ci % cols.length];
    if (mode === 'cream' && p.ci % 2 === 0) {
      ctx.globalAlpha = a * 0.86;
      ctx.fillStyle = col;
      circle(ctx, sx, sy, r * 0.58);
      for (let toe = -1; toe <= 1; toe++) {
        circle(ctx, sx + toe * r * 0.62, sy - r * (toe ? 0.63 : 0.93), r * 0.26);
      }
    } else if (mode === 'cloud') {
      ctx.globalAlpha = a * 0.85;
      ctx.fillStyle = col;
      circle(ctx, sx, sy, r * 0.66);
      circle(ctx, sx - r * 0.5, sy + r * 0.14, r * 0.44);
      circle(ctx, sx + r * 0.5, sy + r * 0.14, r * 0.44);
    } else if (mode === 'heart') {
      ctx.globalAlpha = a * 0.92;
      drawHeartIcon(ctx, sx, sy, r * 0.9, col);
    } else if (mode === 'gold') {
      ctx.globalAlpha = a * 0.95;
      drawStar4(ctx, sx, sy, r * 1.05, col);
    } else if (mode === 'neon') {
      ctx.globalAlpha = a * 0.3;
      ctx.fillStyle = col;
      circle(ctx, sx, sy, r * 1.2);
      ctx.globalAlpha = a * 0.95;
      ctx.save();
      ctx.translate(sx, sy);
      ctx.rotate(p.ci * 0.8 + p.life * 7);
      ctx.fillStyle = col;
      ctx.fillRect(-r * 0.5, -r * 0.5, r, r);
      ctx.fillStyle = 'rgba(255,255,255,0.8)';
      ctx.fillRect(-r * 0.18, -r * 0.18, r * 0.36, r * 0.36);
      ctx.restore();
    } else if (mode === 'rainbow') {
      ctx.globalAlpha = a * 0.95;
      ctx.fillStyle = col;
      circle(ctx, sx, sy, r * 0.85);
      ctx.fillStyle = 'rgba(255,255,255,0.8)';
      circle(ctx, sx, sy, r * 0.36);
    } else {
      ctx.globalAlpha = a * 0.9;
      ctx.fillStyle = col;
      circle(ctx, sx, sy, r * 0.78);
      ctx.fillStyle = 'rgba(255,255,255,0.7)';
      circle(ctx, sx - r * 0.18, sy - r * 0.18, r * 0.3);
    }
  }
  ctx.globalAlpha = 1;
}

export function drawFx(ctx, fx, font) {
  // 冲击环
  for (let i = 0; i < fx.rings.length; i++) {
    const p = fx.rings[i];
    const t = p.life / p.max;
    const r = p.r0 + (p.r1 - p.r0) * (1 - (1 - t) * (1 - t));
    ctx.globalAlpha = Math.max(0, 1 - t) * 0.85;
    ctx.strokeStyle = p.color;
    ctx.lineWidth = p.width * (1 - t * 0.6);
    ctx.beginPath(); ctx.arc(p.x, p.y, r, 0, Math.PI * 2); ctx.stroke();
  }
  ctx.globalAlpha = 1;
  // 尘土
  for (let i = 0; i < fx.dust.length; i++) {
    const p = fx.dust[i];
    const t = p.life / p.max;
    ctx.globalAlpha = Math.max(0, 1 - t) * 0.75;
    ctx.fillStyle = p.color;
    circle(ctx, p.x, p.y, p.size * (0.6 + t * 0.9));
  }
  ctx.globalAlpha = 1;
  // 火花
  for (let i = 0; i < fx.sparks.length; i++) {
    const p = fx.sparks[i];
    const t = p.life / p.max;
    ctx.globalAlpha = Math.max(0, 1 - t);
    ctx.fillStyle = p.color;
    if (p.kind === 'star') {
      ctx.save(); ctx.translate(p.x, p.y); ctx.rotate(p.rot);
      drawStar4(ctx, 0, 0, p.size * (1 - t * 0.4), p.color);
      ctx.restore();
    } else {
      circle(ctx, p.x, p.y, p.size * (1 - t * 0.5));
    }
  }
  ctx.globalAlpha = 1;
  // 彩带
  for (let i = 0; i < fx.confetti.length; i++) {
    const p = fx.confetti[i];
    const a = p.life > p.max - 0.5 ? Math.max(0, (p.max - p.life) / 0.5) : 1;
    ctx.save();
    ctx.globalAlpha = a;
    ctx.translate(p.x, p.y);
    ctx.rotate(p.rot);
    ctx.fillStyle = p.color;
    if (p.kind === 0) ctx.fillRect(-p.size * 0.5, -p.size * 0.3, p.size, p.size * 0.6);
    else if (p.kind === 1) { ctx.beginPath(); ctx.moveTo(0, -p.size * 0.55); ctx.lineTo(p.size * 0.55, p.size * 0.4); ctx.lineTo(-p.size * 0.55, p.size * 0.4); ctx.closePath(); ctx.fill(); }
    else circle(ctx, 0, 0, p.size * 0.42);
    ctx.restore();
  }
  ctx.globalAlpha = 1;
  // 飘字
  if (fx.floats.length) {
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    for (let i = 0; i < fx.floats.length; i++) {
      const p = fx.floats[i];
      const t = p.life / p.max;
      const size = p.text.length > 3 ? 40 : 48;
      ctx.font = size + 'px ' + (font || 'sans-serif');
      ctx.globalAlpha = Math.max(0, 1 - t * t);
      ctx.lineWidth = 8;
      ctx.strokeStyle = 'rgba(40,22,60,0.85)';
      ctx.strokeText(p.text, p.x, p.y);
      ctx.fillStyle = p.color;
      ctx.fillText(p.text, p.x, p.y);
    }
    ctx.globalAlpha = 1;
  }
}

// ---------------- 世界总渲染 ----------------
export function dogScreenPos(run, hopY) {
  const sDog = CAM.f / CAM.camZ;
  return {
    x: 360 + laneX(run.laneFloat) * sDog,
    y: CAM.horizonY + (CAM.camY - (DOG_REST_Y + run.baseY + (hopY || 0))) * sDog,
  };
}

export function drawWorld(ctx, view) {
  const run = view.run;
  const pal = view.pal || paletteFor(view.level.key);
  view.pal = pal;
  pal._key = view.level.key;
  const chart = run.chart;
  const beatNow = run.beatNow;
  const fx = view.fx;
  const time = view.time;
  const skin = view.skin;
  drawBackground(ctx, view.level.key, time);

  const shake = run.shake || 0;
  ctx.save();
  if (shake > 0.001) {
    ctx.translate(Math.sin(time * 93) * shake * 22, Math.cos(time * 71) * shake * 14);
  }
  const jTop = Math.min(chart.rows.length - 1, Math.floor(beatNow) + 12);
  const jMin = Math.max(-1, Math.floor(beatNow - 0.82));


  // 小狗在屏幕上的位置
  const sDog = CAM.f / CAM.camZ;
  const dogX = laneX(run.laneFloat);
  let dogSX = 360 + dogX * sDog;
  let dogSY = CAM.horizonY + (CAM.camY - (DOG_REST_Y + run.baseY + view.hopY)) * sDog;
  let dogAlpha = 1;
  if (run.state === 'hit') {
    const k = Math.min(1, run.endT / 0.55);
    dogSX += Math.sin(run.endT * 46) * 12 * (1 - k);
    dogSY -= Math.sin(Math.min(1, run.endT / 0.32) * Math.PI) * 86;
    dogAlpha = 1 - Math.max(0, (run.endT - 0.5)) * 1.6;
  } else if (run.state === 'falling') {
    dogAlpha = 1 - Math.max(0, (run.endT - 0.55)) * 2.2;
  } else if (run.state === 'won') {
    dogSY -= Math.abs(Math.sin(run.celebrate * 7.5)) * 66 * Math.max(0.25, 1 - run.celebrate * 0.55);
  }
  dogAlpha = Math.max(0, Math.min(1, dogAlpha));

  function drawDogLayer() {
    if (dogAlpha <= 0.01) return;
    // 地面投影
    const shS = CAM.f / CAM.camZ;
    const shadowY = CAM.horizonY + CAM.camY * shS;
    const lift = run.baseY + view.hopY;
    const shK = Math.max(0.25, 1 - lift * 0.26);
    ctx.globalAlpha = (run.state === 'falling' ? Math.max(0, 0.55 - run.endT) : 0.3 * shK) * dogAlpha;
    ctx.fillStyle = '#0b1030';
    ctx.beginPath();
    ctx.ellipse(360 + dogX * shS, shadowY, 62 * shK, 18 * shK, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.globalAlpha = 1;
    // 拖尾（在小狗身后）
    drawTrail(ctx, fx, run, skin);
    ctx.globalAlpha = dogAlpha;
    let tilt = run.tilt;
    if (run.state === 'hit') tilt += Math.sin(run.endT * 38) * 0.2;
    if (run.state === 'falling') tilt += run.endT * 5;
    drawDog(ctx, dogSX, dogSY, DOG_R * sDog, skin, {
      beat: run.beatNow, air: run.jumping || view.hopY > 0.1, tilt: tilt, squash: run.squash, time: time, seed: view.seed || 0,
    });
    ctx.globalAlpha = 1;
  }

  for (let j = jTop; j >= jMin; j--) {

    drawRow(ctx, view, j);
  }
  drawDogLayer();
  ctx.restore();

  drawMist(ctx, view.level.key);
  drawFx(ctx, fx, view.font);
  // 受击 / 失误闪屏
  if (run.flash > 0.001) {
    const a = Math.min(0.5, run.flash * 1.1);
    ctx.fillStyle = run.state === 'hit' || run.outcome === 'hit' ? 'rgba(255,70,90,' + a.toFixed(3) + ')' : 'rgba(30,30,90,' + a.toFixed(3) + ')';
    ctx.fillRect(-800, -800, 2320, 3160);
  }
}

// ---------------- 图标 ----------------
export function drawDiamondIcon(ctx, cx, cy, r, c1, c2) {
  ctx.fillStyle = c1;
  ctx.beginPath();
  ctx.moveTo(cx, cy - r * 1.05); ctx.lineTo(cx + r * 0.86, cy); ctx.lineTo(cx, cy + r * 1.12); ctx.lineTo(cx - r * 0.86, cy);
  ctx.closePath(); ctx.fill();
  ctx.fillStyle = c2;
  ctx.beginPath();
  ctx.moveTo(cx, cy - r * 1.05); ctx.lineTo(cx + r * 0.86, cy); ctx.lineTo(cx, cy + r * 0.06);
  ctx.closePath(); ctx.fill();
  ctx.fillStyle = 'rgba(255,255,255,0.85)';
  ctx.beginPath();
  ctx.moveTo(cx, cy - r * 1.05); ctx.lineTo(cx - r * 0.3, cy - r * 0.12); ctx.lineTo(cx, cy + r * 0.06);
  ctx.closePath(); ctx.fill();
}

export function drawBoneIcon(ctx, cx, cy, r, c1, c2) {
  ctx.fillStyle = c2;
  rr(ctx, cx - r * 0.78, cy - r * 0.26, r * 1.56, r * 0.52, r * 0.26); ctx.fill();
  circle(ctx, cx - r * 0.72, cy - r * 0.36, r * 0.34); circle(ctx, cx - r * 0.72, cy + r * 0.36, r * 0.34);
  circle(ctx, cx + r * 0.72, cy - r * 0.36, r * 0.34); circle(ctx, cx + r * 0.72, cy + r * 0.36, r * 0.34);
  ctx.fillStyle = c1;
  rr(ctx, cx - r * 0.72, cy - r * 0.22, r * 1.44, r * 0.44, r * 0.22); ctx.fill();
  circle(ctx, cx - r * 0.7, cy - r * 0.33, r * 0.28); circle(ctx, cx - r * 0.7, cy + r * 0.33, r * 0.28);
  circle(ctx, cx + r * 0.7, cy - r * 0.33, r * 0.28); circle(ctx, cx + r * 0.7, cy + r * 0.33, r * 0.28);
  ctx.fillStyle = 'rgba(255,255,255,0.7)';
  circle(ctx, cx - r * 0.74, cy - r * 0.38, r * 0.1);
}

export function drawStar4(ctx, cx, cy, r, color) {
  ctx.fillStyle = color;
  const k = 0.3;
  ctx.beginPath();
  ctx.moveTo(cx, cy - r); ctx.lineTo(cx + r * k, cy - r * k); ctx.lineTo(cx + r, cy); ctx.lineTo(cx + r * k, cy + r * k);
  ctx.lineTo(cx, cy + r); ctx.lineTo(cx - r * k, cy + r * k); ctx.lineTo(cx - r, cy); ctx.lineTo(cx - r * k, cy - r * k);
  ctx.closePath(); ctx.fill();
}

export function drawCrownIcon(ctx, cx, cy, s, c1, c2, cDark) {
  ctx.fillStyle = c1;
  ctx.beginPath();
  ctx.moveTo(cx - s * 0.72, cy + s * 0.42);
  ctx.lineTo(cx - s * 0.84, cy - s * 0.24);
  ctx.lineTo(cx - s * 0.4, cy + s * 0.1);
  ctx.lineTo(cx, cy - s * 0.46);
  ctx.lineTo(cx + s * 0.4, cy + s * 0.1);
  ctx.lineTo(cx + s * 0.84, cy - s * 0.24);
  ctx.lineTo(cx + s * 0.72, cy + s * 0.42);
  ctx.closePath(); ctx.fill();
  if (cDark) {
    ctx.strokeStyle = cDark; ctx.lineWidth = Math.max(1.5, s * 0.07); ctx.lineJoin = 'round';
    ctx.stroke();
  }
  if (c2) {
    ctx.fillStyle = c2;
    rr(ctx, cx - s * 0.72, cy + s * 0.24, s * 1.44, s * 0.2, s * 0.08); ctx.fill();
  }
}

export function drawHeartIcon2(ctx, cx, cy, r, color) {
  drawHeartIcon(ctx, cx, cy, r, color);
}

export function drawLockIcon(ctx, cx, cy, s, color) {
  ctx.fillStyle = color;
  rr(ctx, cx - s * 0.5, cy - s * 0.08, s, s * 0.72, s * 0.14); ctx.fill();
  ctx.strokeStyle = color;
  ctx.lineWidth = Math.max(2, s * 0.16);
  ctx.beginPath();
  ctx.arc(cx, cy - s * 0.1, s * 0.32, Math.PI, 0);
  ctx.stroke();
  ctx.fillStyle = 'rgba(30,20,50,0.55)';
  circle(ctx, cx, cy + s * 0.24, s * 0.1);
}

export function drawSpeakerIcon(ctx, cx, cy, s, color, muted) {
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.moveTo(cx - s * 0.55, cy - s * 0.2); ctx.lineTo(cx - s * 0.24, cy - s * 0.2);
  ctx.lineTo(cx + s * 0.1, cy - s * 0.5); ctx.lineTo(cx + s * 0.1, cy + s * 0.5);
  ctx.lineTo(cx - s * 0.24, cy + s * 0.2); ctx.lineTo(cx - s * 0.55, cy + s * 0.2);
  ctx.closePath(); ctx.fill();
  ctx.strokeStyle = color;
  ctx.lineWidth = Math.max(2.5, s * 0.11);
  ctx.lineCap = 'round';
  if (muted) {
    ctx.beginPath();
    ctx.moveTo(cx + s * 0.26, cy - s * 0.22); ctx.lineTo(cx + s * 0.64, cy + s * 0.22);
    ctx.moveTo(cx + s * 0.64, cy - s * 0.22); ctx.lineTo(cx + s * 0.26, cy + s * 0.22);
    ctx.stroke();
  } else {
    ctx.beginPath(); ctx.arc(cx + s * 0.14, cy, s * 0.28, -0.9, 0.9); ctx.stroke();
    ctx.beginPath(); ctx.arc(cx + s * 0.14, cy, s * 0.52, -0.85, 0.85); ctx.stroke();
  }
}

export function drawPauseIcon(ctx, cx, cy, s, color) {
  ctx.fillStyle = color;
  rr(ctx, cx - s * 0.42, cy - s * 0.5, s * 0.3, s, s * 0.1); ctx.fill();
  rr(ctx, cx + s * 0.12, cy - s * 0.5, s * 0.3, s, s * 0.1); ctx.fill();
}

export function drawPlayIcon(ctx, cx, cy, s, color) {
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.moveTo(cx - s * 0.36, cy - s * 0.52); ctx.lineTo(cx + s * 0.56, cy); ctx.lineTo(cx - s * 0.36, cy + s * 0.52);
  ctx.closePath(); ctx.fill();
}

export function drawArrowIcon(ctx, cx, cy, s, dir, color) {
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.moveTo(cx + dir * s * 0.55, cy);
  ctx.lineTo(cx - dir * s * 0.15, cy - s * 0.6);
  ctx.lineTo(cx - dir * s * 0.15, cy - s * 0.24);
  ctx.lineTo(cx - dir * s * 0.6, cy - s * 0.24);
  ctx.lineTo(cx - dir * s * 0.6, cy + s * 0.24);
  ctx.lineTo(cx - dir * s * 0.15, cy + s * 0.24);
  ctx.lineTo(cx - dir * s * 0.15, cy + s * 0.6);
  ctx.closePath(); ctx.fill();
}

export function drawCheckIcon(ctx, cx, cy, s, color) {
  ctx.strokeStyle = color;
  ctx.lineWidth = Math.max(2.5, s * 0.22);
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.beginPath();
  ctx.moveTo(cx - s * 0.46, cy + s * 0.04);
  ctx.lineTo(cx - s * 0.1, cy + s * 0.4);
  ctx.lineTo(cx + s * 0.5, cy - s * 0.36);
  ctx.stroke();
}

// 关卡主题徽章（矢量小场景，供选关卡/大厅使用；全部几何都收敛在圆内，不使用 clip）
export function drawLevelBadge(ctx, cx, cy, r, key, time) {
  // 圆底
  ctx.fillStyle = key === 'sunset' ? '#ff9a7c' : (key === 'cyber' ? '#140f4e' : '#57b8ff');
  circle(ctx, cx, cy, r);
  const t = time || 0;
  if (key === 'sunset') {
    ctx.fillStyle = 'rgba(255,226,160,0.5)'; circle(ctx, cx, cy + r * 0.12, r * 0.62);
    ctx.fillStyle = '#ffe6a2'; circle(ctx, cx, cy + r * 0.12, r * 0.44);
    ctx.fillStyle = 'rgba(255,126,140,0.6)';
    ctx.fillRect(cx - r * 0.42, cy + r * 0.16, r * 0.84, r * 0.06);
    ctx.fillRect(cx - r * 0.3, cy + r * 0.27, r * 0.6, r * 0.06);
    const ox = Math.sin(t * 0.8) * r * 0.08;
    ctx.fillStyle = 'rgba(255,255,255,0.9)';
    circle(ctx, cx - r * 0.42 + ox, cy - r * 0.36, r * 0.16);
    circle(ctx, cx - r * 0.26 + ox, cy - r * 0.3, r * 0.12);
    ctx.fillStyle = '#ffd9c8';
    ctx.beginPath(); ctx.ellipse(cx - r * 0.34 + ox, cy - r * 0.26, r * 0.26, r * 0.08, 0, 0, Math.PI * 2); ctx.fill();
  } else if (key === 'cyber') {
    for (let i = 0; i < 9; i++) {
      const tw = 0.4 + 0.6 * Math.abs(Math.sin(t * 1.6 + i));
      let sx = (rnd(i * 7 + 1) - 0.5) * r * 1.7;
      let sy = (rnd(i * 11 + 3) - 0.62) * r * 1.5;
      const d = Math.sqrt(sx * sx + sy * sy);
      if (d > r * 0.78) { sx *= (r * 0.78) / d; sy *= (r * 0.78) / d; }
      ctx.fillStyle = 'rgba(190,240,255,' + tw.toFixed(3) + ')';
      circle(ctx, cx + sx, cy + sy, r * 0.045 * (1 + rnd(i)));
    }
    ctx.fillStyle = 'rgba(255,86,214,0.3)'; circle(ctx, cx + r * 0.2, cy - r * 0.12, r * 0.5);
    ctx.fillStyle = '#ff5fd2'; circle(ctx, cx + r * 0.2, cy - r * 0.12, r * 0.34);
    ctx.strokeStyle = 'rgba(60,240,255,0.9)'; ctx.lineWidth = r * 0.07;
    ctx.beginPath(); ctx.ellipse(cx + r * 0.2, cy - r * 0.12, r * 0.56, r * 0.14, -0.35, 0, Math.PI * 2); ctx.stroke();
    // 底部霓虹地面：贴着徽章圆周的弓形（不超出圆、不使用 clip）
    ctx.fillStyle = 'rgba(255,90,220,0.55)';
    ctx.beginPath();
    ctx.arc(cx, cy, r, Math.PI / 6, Math.PI * 5 / 6, false);
    ctx.closePath();
    ctx.fill();
  } else {
    ctx.fillStyle = 'rgba(255,248,196,0.4)'; circle(ctx, cx + r * 0.3, cy - r * 0.22, r * 0.46);
    ctx.fillStyle = '#fff3b0'; circle(ctx, cx + r * 0.3, cy - r * 0.22, r * 0.28);
    ctx.fillStyle = 'rgba(255,255,255,0.95)';
    const ox = Math.sin(t * 0.6) * r * 0.06;
    circle(ctx, cx - r * 0.36 + ox, cy + r * 0.1, r * 0.3);
    circle(ctx, cx - r * 0.06 + ox, cy + r * 0.02, r * 0.36);
    circle(ctx, cx - r * 0.62 + ox, cy + r * 0.22, r * 0.18);
    ctx.beginPath(); ctx.ellipse(cx - r * 0.26 + ox, cy + r * 0.3, r * 0.56, r * 0.16, 0, 0, Math.PI * 2); ctx.fill();
    const cols = ['#ff6b6b', '#ffb347', '#ffe45c', '#6be58a', '#5bc8ff'];
    ctx.save();
    ctx.lineCap = 'butt';
    for (let i = 0; i < cols.length; i++) {
      ctx.strokeStyle = rgba(cols[i], 0.85);
      ctx.lineWidth = r * 0.07;
      ctx.beginPath(); ctx.arc(cx + r * 0.2, cy + r * 0.86, r * 0.56 - i * r * 0.07, Math.PI * 1.15, Math.PI * 1.85); ctx.stroke();
    }
    ctx.restore();
  }
  ctx.strokeStyle = 'rgba(255,255,255,0.75)';
  ctx.lineWidth = Math.max(2, r * 0.07);
  ctx.beginPath(); ctx.arc(cx, cy, r - 1.5, 0, Math.PI * 2); ctx.stroke();
}
