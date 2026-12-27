import { costume, landing } from './costume.js';
import { SPR_DATA } from './spr-data.js';
import { Sound } from './sound.js';

var FONT_FAMILY = '"GameFont", "Noto Sans SC", sans-serif';
var saveHook = null;
var userPickedChar = false;

/* ============================================================
 *  小狗跑酷 v2 · 抖音小站竖屏版
 *  - 取消地下+空中混搭必杀局；难度靠速度平滑提升与障碍加密
 *  - 50 分进入黑夜模式（160 分昼夜循环，持续 90 分）
 *  - 小鸡毛跑步镜像朝右 + 跑步/趴下/吃东西新表情
 *  - 10 项成就系统（死亡次数/被撞障碍/分数/连击/黑夜）解锁 11 款皮肤
 * ============================================================ */

var W = 480, H = 300, CELL = 160, GROUND_Y = 242, PX = 96;
var NIGHT_START = 50, NIGHT_CYCLE = 160, NIGHT_LEN = 90;

/* ---------------- 小工具 ---------------- */
function clamp(v, a, b) { return v < a ? a : (v > b ? b : v); }
function pad4(n) { n = Math.max(0, Math.floor(n)); var s = String(n); while (s.length < 4) s = '0' + s; return s; }
function mixHex(h1, h2, t) {
  t = clamp(t, 0, 1);
  var r1 = parseInt(h1.slice(1, 3), 16), g1 = parseInt(h1.slice(3, 5), 16), b1 = parseInt(h1.slice(5, 7), 16);
  var r2 = parseInt(h2.slice(1, 3), 16), g2 = parseInt(h2.slice(3, 5), 16), b2 = parseInt(h2.slice(5, 7), 16);
  return 'rgb(' + Math.round(r1 + (r2 - r1) * t) + ',' + Math.round(g1 + (g2 - g1) * t) + ',' + Math.round(b1 + (b2 - b1) * t) + ')';
}
function mkCanvas(w, h) { var c = document.createElement('canvas'); c.width = w; c.height = h; return c; }
function circ(o, x, y, r, color) { o.beginPath(); o.arc(x, y, r, 0, Math.PI * 2); o.fillStyle = color; o.fill(); }
function rrOn(o, x, y, w, h, r) {
  r = Math.min(r, w / 2, h / 2);
  o.beginPath();
  o.moveTo(x + r, y);
  o.arcTo(x + w, y, x + w, y + h, r);
  o.arcTo(x + w, y + h, x, y + h, r);
  o.arcTo(x, y + h, x, y, r);
  o.arcTo(x, y, x + w, y, r);
  o.closePath();
}

/* ---------------- 角色定义 ---------------- */
var CHAR_ORDER = ['xiaobai', 'jimao'];
var CHARS = {
  xiaobai: { key: 'xiaobai', name: '小白', pill: '小白', pillSize: 17, traits: '圆耳朵 · 白色', accent: '#5bb8ec', cardBg: '#e9f6ff' },
  jimao:   { key: 'jimao',   name: '小鸡毛', pill: '小金毛（小鸡毛）', pillSize: 12.5, traits: '垂耳朵 · 奶油黄 · 红项圈', accent: '#ffb04d', cardBg: '#fff1d3' }
};

/* ---------------- 皮肤与成就系统 ---------------- */
var SKIN_ORDER = ['default', 'scarf', 'bandage', 'flower', 'cool', 'wings', 'party', 'chef', 'glow', 'wizard', 'gold'];
var SKINS = {
  default:  { id: 'default',  name: '奶糖日常',     hint: '初始皮肤 · 天然萌' },
  scarf:    { id: 'scarf',    name: '冬日围巾',   hint: '单局达到 30 分解锁' },
  bandage:  { id: 'bandage',  name: '草莓蝴蝶结',   hint: '累计摔倒 1 次解锁' },
  flower:   { id: 'flower',   name: '雏菊花环',     hint: '撞花盆/灌木/树桩 5 次' },
  cool:     { id: 'cool',     name: '西部牛仔',     hint: '累计摔倒 10 次解锁' },
  wings:    { id: 'wings',    name: '云朵天使',     hint: '被小鸟撞累计 3 次解锁' },
  party:    { id: 'party',    name: '彩糖派对',   hint: '被气球撞累计 3 次解锁' },
  chef:     { id: 'chef',     name: '小小厨神',   hint: '单局连击达到 8 次解锁' },
  glow:     { id: 'glow',     name: '星光耳机',   hint: '首次进入黑夜模式解锁' },
  wizard:   { id: 'wizard',   name: '月夜魔法师',   hint: '单局达到 100 分解锁' },
  gold:     { id: 'gold',     name: '皇冠小王子', hint: '单局达到 250 分解锁' }
};

var ACH_LIST = [
  { id: 'score30',    name: '初出茅庐',   desc: '单局得分达到 30',        goal: 30,  rewardSkin: 'scarf' },
  { id: 'death1',     name: '小意思',     desc: '累计摔倒 1 次',          goal: 1,   rewardSkin: 'bandage' },
  { id: 'hitBird',    name: '鸟口余威',   desc: '被小鸟撞到累计 3 次',    goal: 3,   rewardSkin: 'wings' },
  { id: 'night1',     name: '夜行者',     desc: '首次跑进黑夜模式',       goal: 1,   rewardSkin: 'glow' },
  { id: 'combo8',     name: '干饭王',     desc: '单局连击达到 8 次',      goal: 8,   rewardSkin: 'chef' },
  { id: 'score100',   name: '跑酷高手',   desc: '单局得分达到 100',       goal: 100, rewardSkin: 'wizard' },
  { id: 'death10',    name: '百折不挠',   desc: '累计摔倒 10 次',         goal: 10,  rewardSkin: 'cool' },
  { id: 'hitPlant',   name: '花盆缠斗王', desc: '撞花盆/灌木/树桩 5 次', goal: 5,   rewardSkin: 'flower' },
  { id: 'hitBalloon', name: '气球爆破手', desc: '被气球撞到累计 3 次',    goal: 3,   rewardSkin: 'party' },
  { id: 'score250',   name: '跑酷传说',   desc: '单局得分达到 250',       goal: 250, rewardSkin: 'gold' }
];
var ACH_MAP = {};
ACH_LIST.forEach(function (a) { ACH_MAP[a.id] = a; });

var META = {
  deaths: 0,
  byObs: { planter: 0, bush: 0, stump: 0, bird: 0, balloon: 0 },
  bestRun: 0,
  bestCombo: 0,
  nightCount: 0,
  ach: {},
  unlockedSkins: {}
};
var ACH_TOASTS = [];
var ACH_TOAST_Q = [];

/* ---------------- 精灵加载（包内相对路径 PNG） ---------------- */
var SPR = {};
var SPR_READY = false;
var sprTotal = 0, sprLoadedCount = 0;
(function loadSprites() {
  for (var who in SPR_DATA) {
    SPR[who] = {};
    for (var anim in SPR_DATA[who]) {
      (function (wKey, aKey, d) {
        var entry = { img: null, n: d.n, fps: d.fps, anchor: d.anchor || [0, 0.3, 0.97], loaded: false };
        SPR[wKey][aKey] = entry;
        sprTotal++;
        try {
          var img = new Image();
          entry.img = img;
          img.onload = function () {
            entry.loaded = true;
            sprLoadedCount++;
            if (sprLoadedCount >= sprTotal) SPR_READY = true;
          };
          img.onerror = function () { entry.error = true; };
          img.src = d.src;
          if (img.complete && img.naturalWidth > 0) {
            entry.loaded = true;
          }
        } catch (e) {}
      })(who, anim, SPR_DATA[who][anim]);
    }
  }
})();

/* ---------------- 像素素材 + 预烘焙光晕与天空渐变（避免渲染循环内新建渐变） ---------------- */
var TILES = {};
function makePixelSprite(rows, pal, scale, outlineCol) {
  var h = rows.length, w = rows[0].length, pad = 1;
  var c = mkCanvas((w + 2 * pad) * scale, (h + 2 * pad) * scale);
  var o = c.getContext('2d');
  var x, y, ch;
  if (outlineCol) {
    o.fillStyle = outlineCol;
    for (y = 0; y < h; y++) for (x = 0; x < w; x++) {
      ch = rows[y][x];
      if (ch === '.' || ch === ' ') continue;
      o.fillRect((x + pad) * scale - scale * 0.36, (y + pad) * scale - scale * 0.36, scale * 1.72, scale * 1.72);
    }
  }
  for (y = 0; y < h; y++) for (x = 0; x < w; x++) {
    ch = rows[y][x];
    if (ch === '.' || ch === ' ') continue;
    o.fillStyle = pal[ch] || '#f0f';
    o.fillRect((x + pad) * scale, (y + pad) * scale, scale, scale);
  }
  return c;
}

function makeGlowTile(sz, rgbaInner, rgbaOuter) {
  var c = mkCanvas(sz, sz);
  var o = c.getContext('2d');
  var r = sz / 2;
  var g = o.createRadialGradient(r, r, r * 0.08, r, r, r);
  g.addColorStop(0, rgbaInner);
  g.addColorStop(1, rgbaOuter);
  o.fillStyle = g;
  o.fillRect(0, 0, sz, sz);
  return c;
}

function makeSkyStrip(stops) {
  var c = mkCanvas(4, 256);
  var o = c.getContext('2d');
  var g = o.createLinearGradient(0, 0, 0, 256);
  for (var i = 0; i < stops.length; i++) g.addColorStop(stops[i][0], stops[i][1]);
  o.fillStyle = g;
  o.fillRect(0, 0, 4, 256);
  return c;
}

function buildTiles() {
  TILES.skyDay = makeSkyStrip([[0, '#58bce8'], [0.55, '#8ed8f8'], [1, '#dcf6fc']]);
  TILES.skyNight = makeSkyStrip([[0, '#0d1633'], [0.55, '#192852'], [1, '#2c4170']]);
  TILES.glowWarm = makeGlowTile(128, 'rgba(255,218,120,0.42)', 'rgba(255,218,120,0)');
  TILES.glowMoon = makeGlowTile(128, 'rgba(255,238,160,0.42)', 'rgba(255,238,160,0)');
  TILES.glowGold = makeGlowTile(128, 'rgba(255,214,64,0.36)', 'rgba(255,214,64,0)');
  TILES.glowCyan = makeGlowTile(128, 'rgba(160,245,255,0.32)', 'rgba(160,245,255,0)');

  TILES.burger = makePixelSprite([
    "..BBBBBBB..",
    ".BSBBSBBBB.",
    "BBBBBBBBBBB",
    "GGGGGGGGGGG",
    "CCYYCCYYCCC",
    "PPPPPPPPPPP",
    "BBBBBBBBBBB",
    ".BBBBBBBBB."
  ], { B: '#f2a14a', S: '#fff4d8', G: '#5ec850', C: '#ffd23e', Y: '#ffe98a', P: '#8a4a2a' }, 2, '#3a2414');

  TILES.bone = makePixelSprite([
    "BB......BB",
    "BBB....BBB",
    "BBBBBBBBBB",
    "BBBBBBBBBB",
    "BBB....BBB",
    "BB......BB"
  ], { B: '#fff3da' }, 2, '#6b4a2a');

  var birdPal = { W: '#bfe8ff', B: '#4f9fe8', E: '#ffffff', K: '#1d1d24', O: '#ffb52e', T: '#2f7cc4' };
  TILES.bird = [
    makePixelSprite([
      "....WWW........",
      "...WWWWW.......",
      "..WWWWWWW......",
      "...WWWWWWW.....",
      "....BBBBBBBBTT.",
      "..OBBEEBBBBBBT.",
      ".OOBBEKBBBBBB..",
      "..OBBBBBBBBBB..",
      "....BBBBBBBB...",
      ".....BB..BB...."
    ], birdPal, 2, '#263a52'),
    makePixelSprite([
      "...............",
      "....BBBBBBBBTT.",
      "..OBBEEBBBBBBT.",
      ".OOBBEKBBBBBB..",
      "..OBBBBBBBBBB..",
      "....BBBBBBBB...",
      ".....BB..BB....",
      ".......WWW.....",
      "......WWWWW....",
      ".....WWWWWWW..."
    ], birdPal, 2, '#263a52')
  ];

  TILES.balloon = makePixelSprite([
    "....PPPP....",
    "..PPPPPPPP..",
    ".PPPWPPPPPP.",
    ".PPWWPPPPPP.",
    "PPPWWPPPPPPP",
    "PPPWPPPPPPPP",
    "PPPPPPPPPPPP",
    ".PPPPPPPPPP.",
    "..PPPPPPPP..",
    "...PPPPPP...",
    "....PPPP....",
    ".....PP.....",
    ".....SS.....",
    "......S.....",
    "......S....."
  ], { P: '#ff5d7a', W: '#ffd0d8', S: '#6b4a2a' }, 2, '#4a1d2a');

  (function () {
    var c = mkCanvas(40, 38), o = c.getContext('2d');
    var ink = '#33261e';
    o.fillStyle = ink; o.fillRect(0, 16, 40, 22);
    o.fillStyle = '#d97b4a'; o.fillRect(2, 18, 36, 18);
    o.fillStyle = '#eda06c'; o.fillRect(2, 18, 36, 3);
    o.fillStyle = '#b85a34'; o.fillRect(2, 33, 36, 3);
    o.fillStyle = '#9c4f2c';
    o.fillRect(2, 26, 36, 1);
    o.fillRect(10, 21, 1, 5); o.fillRect(21, 21, 1, 5); o.fillRect(31, 21, 1, 5);
    o.fillRect(5, 27, 1, 6); o.fillRect(16, 27, 1, 6); o.fillRect(27, 27, 1, 6);
    o.fillStyle = ink; o.fillRect(4, 12, 32, 6);
    o.fillStyle = '#7a4a2c'; o.fillRect(6, 13, 28, 4);
    o.fillStyle = '#2f8a4c';
    o.fillRect(9, 8, 2, 6); o.fillRect(19, 4, 2, 10); o.fillRect(29, 9, 2, 5);
    o.fillRect(11, 10, 3, 2); o.fillRect(16, 8, 3, 2); o.fillRect(26, 11, 3, 2);
    o.fillStyle = ink; o.fillRect(6, 4, 8, 8);
    o.fillStyle = '#ff6b7a'; o.fillRect(8, 6, 4, 4);
    o.fillStyle = '#ffe066'; o.fillRect(9, 7, 2, 2);
    o.fillStyle = ink; o.fillRect(16, 0, 8, 8);
    o.fillStyle = '#ffd23e'; o.fillRect(18, 2, 4, 4);
    o.fillStyle = '#ff8c42'; o.fillRect(19, 3, 2, 2);
    o.fillStyle = ink; o.fillRect(26, 5, 8, 8);
    o.fillStyle = '#fff3f0'; o.fillRect(28, 7, 4, 4);
    o.fillStyle = '#ffd23e'; o.fillRect(29, 8, 2, 2);
    TILES.planter = c;
  })();

  (function () {
    var c = mkCanvas(36, 34), o = c.getContext('2d');
    var ink = '#2c221a';
    var blobs = [[10, 21, 9], [18, 14, 11], [27, 21, 8.5], [18, 26, 11]];
    blobs.forEach(function (b) { circ(o, b[0], b[1], b[2] + 1.7, ink); });
    o.fillStyle = ink; o.fillRect(2, 24, 32, 10);
    blobs.forEach(function (b) { circ(o, b[0], b[1], b[2], '#2f8f4e'); });
    o.fillStyle = '#2f8f4e'; o.fillRect(4, 25, 28, 8);
    blobs.forEach(function (b) { circ(o, b[0] - 2.2, b[1] - 2.6, b[2] * 0.62, '#46ad5f'); });
    circ(o, 15, 10, 4, '#7bd07e');
    circ(o, 8, 18, 2.2, '#ffd95a'); circ(o, 25, 15, 2.2, '#ff8c9a'); circ(o, 19, 24, 2.2, '#fff3f0');
    TILES.bush = c;
  })();

  (function () {
    var c = mkCanvas(34, 32), o = c.getContext('2d');
    var ink = '#33261e';
    o.fillStyle = ink; rrOn(o, 2, 6, 30, 25, 6); o.fill();
    o.fillStyle = '#c9884a'; rrOn(o, 4, 8, 26, 21, 5); o.fill();
    o.fillStyle = '#e0a868'; rrOn(o, 4, 8, 26, 8, 4); o.fill();
    o.fillStyle = '#9c5f2c';
    o.fillRect(8, 19, 2, 8); o.fillRect(16, 19, 2, 9); o.fillRect(24, 19, 2, 8);
    o.fillRect(10, 15, 14, 1.6); o.fillRect(12, 22, 10, 1.6);
    o.fillStyle = '#2f8a4c'; o.fillRect(15, 2, 2, 6); o.fillRect(17, 2, 4, 3); o.fillRect(12, 3, 3, 3);
    TILES.stump = c;
  })();

  (function () {
    var c = mkCanvas(56, 56), o = c.getContext('2d');
    circ(o, 28, 28, 25, 'rgba(255,240,168,0.55)');
    circ(o, 28, 28, 18, '#ffd84d');
    circ(o, 28, 28, 13, '#ffe98a');
    circ(o, 23, 23, 4, 'rgba(255,255,255,0.55)');
    TILES.sun = c;
  })();

  function makeCloud(w) {
    var c = mkCanvas(w, 28), o = c.getContext('2d');
    o.fillStyle = '#d9effc';
    circs(o, w, 0);
    o.fillStyle = '#fffdf4';
    circs(o, w, -2.5);
    return c;
  }
  function circs(o, w, dy) {
    circ(o, w * 0.28, 17 + dy, 9, o.fillStyle);
    circ(o, w * 0.5, 12 + dy, 12, o.fillStyle);
    circ(o, w * 0.72, 17 + dy, 9, o.fillStyle);
    o.beginPath(); rrOn(o, w * 0.16, 16 + dy, w * 0.68, 10, 5); o.fill();
  }
  TILES.cloud = [makeCloud(64), makeCloud(84)];

  (function () {
    var c = mkCanvas(60, 32), o = c.getContext('2d');
    var ink = '#235f3c';
    for (var rep = -1; rep <= 1; rep++) {
      var ox = rep * 60;
      circ(o, ox + 15, 27, 13.5, ink); circ(o, ox + 45, 25, 12.5, ink);
    }
    o.fillStyle = ink; o.fillRect(0, 22, 60, 10);
    for (var rep2 = -1; rep2 <= 1; rep2++) {
      var ox2 = rep2 * 60;
      circ(o, ox2 + 15, 28, 12, '#3a9c58'); circ(o, ox2 + 45, 26, 11, '#3a9c58');
    }
    o.fillStyle = '#3a9c58'; o.fillRect(0, 24, 60, 8);
    for (var rep3 = -1; rep3 <= 1; rep3++) {
      var ox3 = rep3 * 60;
      circ(o, ox3 + 13, 23, 5, '#57b96f'); circ(o, ox3 + 43, 21.5, 4.5, '#57b96f');
      circ(o, ox3 + 9, 29, 2, '#ffd95a'); circ(o, ox3 + 24, 24, 2, '#fff3f0'); circ(o, ox3 + 50, 29, 2, '#ff9bb0');
    }
    TILES.mid = c;
  })();

  (function () {
    var c = mkCanvas(64, 28), o = c.getContext('2d');
    o.fillStyle = '#f0e0b4'; o.fillRect(0, 0, 64, 28);
    o.fillStyle = '#d9bd82'; o.fillRect(0, 0, 64, 3);
    o.fillStyle = '#c49a5e'; o.fillRect(0, 25, 64, 3);
    o.fillStyle = '#dcc795';
    o.fillRect(8, 8, 10, 2); o.fillRect(34, 15, 12, 2); o.fillRect(52, 6, 7, 2); o.fillRect(22, 21, 9, 2);
    o.fillStyle = '#e6d3a3';
    o.fillRect(42, 21, 5, 2); o.fillRect(4, 15, 4, 2);
    TILES.path = c;
  })();

  (function () {
    var c = mkCanvas(80, 30), o = c.getContext('2d');
    o.fillStyle = '#57bd5f'; o.fillRect(0, 0, 80, 30);
    o.fillStyle = '#7bd678'; o.fillRect(0, 0, 80, 4);
    o.fillStyle = '#3f9e52';
    var blades = [[6, 6, 8], [18, 8, 6], [33, 5, 9], [49, 9, 6], [63, 6, 8], [73, 8, 5]];
    blades.forEach(function (b) { o.fillRect(b[0], b[1], 2, b[2]); o.fillRect(b[0] + 2, b[1] + 2, 2, b[2] - 2); });
    function flower(x, y, col) {
      o.fillStyle = '#2f8a4c'; o.fillRect(x + 1, y + 2, 2, 6);
      o.fillStyle = col; o.fillRect(x - 2, y, 3, 3); o.fillRect(x + 3, y, 3, 3); o.fillRect(x, y - 3, 3, 3); o.fillRect(x, y + 3, 3, 3);
      o.fillStyle = '#ffd23e'; o.fillRect(x + 1, y + 1, 2, 2);
    }
    flower(12, 14, '#fff6e4'); flower(41, 17, '#ffd95a'); flower(68, 13, '#ff9bb0');
    o.fillStyle = '#4dae58'; o.fillRect(0, 26, 80, 4);
    TILES.grass = c;
  })();
}

/* ============================================================
 *  游戏状态
 * ============================================================ */
var coreReady = false;
var T = 0;

function saveBest(v) {
  S.best = Math.max(S.best, v | 0);
  META.bestRun = Math.max(META.bestRun || 0, S.best);
  if (saveHook) saveHook();
}
function saveChar() { if (saveHook) saveHook(); }

var S = {
  state: 'select',      /* select | playing | paused | gameover */
  char: 'jimao',
  skin: 'default',
  best: 0,
  oldBest: 0,
  newRecord: false,
  selectT: 0,
  time: 0,
  worldX: 0,
  gear: 1,
  baseSpeed: 176,
  speed: 176,
  score: 0, burgers: 0, bones: 0, combo: 0, comboT: 0,
  obstacles: [], items: [], parts: [], floats: [],
  nextX: 0, spawnCount: 0, lastPat: '', lastWaveType: '', lastGapPx: 0,
  rng: 1, fixedSeed: null,
  crashing: false, crashT: 0, overT: 0, pauseT: 0, crashKind: '',
  bannerT: 0, recordBannerT: 0, nightBannerT: 0, shake: 0, flash: 0,
  nightMix: 0, wantNight: false,
  dustT: 0,
  showAch: false, achTab: 'skins', achPage: 0, achPageNo: 0,
  skinHint: '', skinHintT: 0, runUnlocks: [],
  onEvent: null,
  player: null
};
var input = { jumpDown: false, slideDown: false };

function newPlayer() {
  return {
    y: GROUND_Y, vy: 0, onGround: true, sliding: false, slideT: 0,
    prevJump: false, prevSlide: false, jumpLock: 0, jumpT: 0, buffer: 0, coyote: 0,
    anim: 'run', animT: 0, eatT: 0
  };
}

function rnd() {
  S.rng = (S.rng + 0x6D2B79F5) | 0;
  var t = S.rng;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t = t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}

function logEvent(type, data) {
  if (S.onEvent) { try { S.onEvent(type, data || {}); } catch (e) {} }
}

/* ---------------- 成就与皮肤逻辑 ---------------- */
function isSkinUnlocked(id) {
  return id === 'default' || !!(META.unlockedSkins && META.unlockedSkins[id]);
}

S.tapJump=true;
var tapChanged=false, skinChanged=false;
function equipSkin(id, silent) {
  if (!SKINS[id] || !isSkinUnlocked(id)) return false;
  skinChanged=true; S.skin = id;
  if (saveHook) saveHook();
  if (!silent) { Sound.uiClick(); logEvent('skin', { skin: id }); }
  return true;
}

function achCur(a) {
  var b = META.byObs || {};
  switch (a.id) {
    case 'score30':
    case 'score100':
    case 'score250':
      return Math.max(S.score || 0, META.bestRun || 0);
    case 'death1':
    case 'death10':
      return META.deaths || 0;
    case 'hitBird':
      return b.bird || 0;
    case 'hitBalloon':
      return b.balloon || 0;
    case 'hitPlant':
      return (b.planter || 0) + (b.bush || 0) + (b.stump || 0);
    case 'night1':
      return META.nightCount || 0;
    case 'combo8':
      return Math.max(META.bestCombo || 0, S.combo || 0);
  }
  return 0;
}

function achUnlockedCount() {
  var n = 0;
  for (var i = 0; i < ACH_LIST.length; i++) if (META.ach[ACH_LIST[i].id]) n++;
  return n;
}

function checkAchievements(silent) {
  var changed = false;
  for (var i = 0; i < ACH_LIST.length; i++) {
    var a = ACH_LIST[i];
    if (META.ach[a.id]) continue;
    if (achCur(a) >= a.goal) {
      META.ach[a.id] = true;
      META.unlockedSkins[a.rewardSkin] = true;
      changed = true;
      if(silent) continue;
      S.runUnlocks = S.runUnlocks || [];
      S.runUnlocks.push(a.id);
      ACH_TOAST_Q.push({ title: a.name, skin: SKINS[a.rewardSkin].name, t: 0, life: 1.8 });
      if (!silent) {

        Sound.achieve();
        logEvent('achieve', { id: a.id, skin: a.rewardSkin });
      }
    }
  }
  if (changed && saveHook) saveHook();
}

function updateAchToasts(dt) {
  while (ACH_TOAST_Q.length && ACH_TOASTS.length < 1) {
    ACH_TOASTS.push(ACH_TOAST_Q.shift());
  }
  for (var i = ACH_TOASTS.length - 1; i >= 0; i--) {
    ACH_TOASTS[i].t += dt;
    if (ACH_TOASTS[i].t >= ACH_TOASTS[i].life) ACH_TOASTS.splice(i, 1);
  }
}

/* ---------------- 关卡生成（v2 纯地面 / 纯空中波次） ---------------- */
function addItem(kind, x, h) {
  S.items.push({ kind: kind, x: x, y: GROUND_Y - h, ph: rnd() * 6.283, taken: false });
}
function addGround(kind, x, w, h) {
  S.obstacles.push({ kind: kind, fly: false, x: x, y: GROUND_Y, w: w, h: h, cy: GROUND_Y - h / 2, ph: rnd() * 6.283 });
}
function addFly(kind, x) {
  S.obstacles.push({ kind: kind, fly: true, x: x, y: GROUND_Y, w: (kind === 'bird' ? 30 : 24), h: 22, cy: GROUND_Y - 35, ph: rnd() * 6.283 });
}

var PATTERNS = [
  { id: 'burgers', kind: 'i', tw: [4, 2, 1, 1], len: 86, build: function (x) {
      addItem('burger', x + 20, 24); addItem('burger', x + 46, 24); addItem('burger', x + 72, 24);
  }},
  { id: 'burger_arc', kind: 'i', tw: [2, 2, 2, 2], len: 96, build: function (x) {
      addItem('burger', x + 18, 26); addItem('burger', x + 42, 46); addItem('burger', x + 66, 46); addItem('burger', x + 90, 26);
  }},
  { id: 'planter_one', kind: 'g', tw: [5, 4, 3, 2], len: 72, build: function (x) {
      addGround('planter', x + 50, 38, 36);
      addItem('burger', x + 26, 44); addItem('burger', x + 50, 64); addItem('burger', x + 74, 44);
  }},
  { id: 'bush_one', kind: 'g', tw: [4, 4, 2, 2], len: 70, build: function (x) {
      addGround('bush', x + 48, 36, 34);
      addItem('bone', x + 26, 40); addItem('bone', x + 48, 56); addItem('bone', x + 70, 40);
  }},
  { id: 'stump_one', kind: 'g', tw: [3, 3, 2, 2], len: 68, build: function (x) {
      addGround('stump', x + 48, 32, 32);
      addItem('burger', x + 28, 44); addItem('burger', x + 48, 62); addItem('burger', x + 68, 44);
  }},
  { id: 'twin_planter', kind: 'g', tw: [0, 3, 4, 3], len: 104, build: function (x) {
      addGround('planter', x + 42, 36, 34); addGround('planter', x + 80, 36, 34);
      addItem('burger', x + 30, 48); addItem('burger', x + 61, 70); addItem('burger', x + 92, 48);
  }},
  { id: 'twin_bush', kind: 'g', tw: [0, 2, 3, 3], len: 102, build: function (x) {
      addGround('bush', x + 42, 34, 32); addGround('bush', x + 78, 34, 32);
      addItem('bone', x + 32, 44); addItem('bone', x + 60, 64); addItem('bone', x + 88, 44);
  }},
  { id: 'stump_pair', kind: 'g', tw: [0, 0, 3, 3], len: 102, build: function (x) {
      addGround('stump', x + 42, 32, 32); addGround('stump', x + 80, 32, 32);
      addItem('burger', x + 30, 46); addItem('burger', x + 61, 68); addItem('burger', x + 92, 46);
  }},
  { id: 'bird_one', kind: 'a', tw: [5, 4, 3, 2], len: 74, build: function (x) {
      addFly('bird', x + 52);
      addItem('bone', x + 32, 12); addItem('bone', x + 52, 12); addItem('bone', x + 72, 12);
  }},
  { id: 'balloon_one', kind: 'a', tw: [3, 4, 3, 2], len: 74, build: function (x) {
      addFly('balloon', x + 52);
      addItem('bone', x + 32, 12); addItem('bone', x + 52, 12); addItem('bone', x + 72, 12);
  }},
  { id: 'bird_pair', kind: 'a', tw: [0, 3, 4, 3], len: 146, build: function (x) {
      addFly('bird', x + 48); addFly('bird', x + 126);
      addItem('bone', x + 30, 12); addItem('bone', x + 64, 12); addItem('bone', x + 98, 12); addItem('bone', x + 130, 12);
  }},
  { id: 'balloon_pair', kind: 'a', tw: [0, 0, 3, 3], len: 148, build: function (x) {
      addFly('balloon', x + 48); addFly('balloon', x + 128);
      addItem('bone', x + 30, 12); addItem('bone', x + 64, 12); addItem('bone', x + 98, 12); addItem('bone', x + 132, 12);
  }},
  { id: 'bird_trio', kind: 'a', tw: [0, 0, 0, 3], len: 222, build: function (x) {
      addFly('bird', x + 46); addFly('bird', x + 124); addFly('bird', x + 202);
      addItem('bone', x + 30, 12); addItem('bone', x + 76, 12); addItem('bone', x + 122, 12); addItem('bone', x + 168, 12); addItem('bone', x + 210, 12);
  }}
];
var PAT_MAP = {};
PATTERNS.forEach(function (p) { PAT_MAP[p.id] = p; });
var INTRO = ['burgers', 'planter_one', 'bird_one', 'bush_one'];

function curTier() {
  var s = S.score;
  return s < 25 ? 0 : (s < 70 ? 1 : (s < 140 ? 2 : 3));
}

function spawnPattern(x0) {
  var tier = curTier();
  var pat = null;
  if (S.spawnCount < INTRO.length) {
    pat = PAT_MAP[INTRO[S.spawnCount]];
  } else {
    var pool = PATTERNS.filter(function (p) { return p.id !== S.lastPat && p.tw[tier] > 0; });
    var total = 0, i;
    for (i = 0; i < pool.length; i++) total += pool[i].tw[tier];
    var r = rnd() * total;
    for (i = 0; i < pool.length; i++) { r -= pool[i].tw[tier]; if (r <= 0) { pat = pool[i]; break; } }
    if (!pat) pat = PAT_MAP.burgers;
  }
  S.spawnCount++;
  S.lastPat = pat.id;
  pat.build(x0);

  var spd = S.speed || 185;
  var gapPx = spd * [0.72, 0.66, 0.60, 0.56][tier] + 28 + rnd() * 18;
  if ((pat.kind === 'g' || pat.kind === 'a') && (S.lastWaveType === 'g' || S.lastWaveType === 'a') && pat.kind !== S.lastWaveType) {
    gapPx += spd * 0.34 + 32;
  }
  if (pat.kind === 'g' || pat.kind === 'a') S.lastWaveType = pat.kind;
  S.lastGapPx = gapPx;
  return x0 + pat.len + gapPx;
}

/* ---------------- 状态切换 ---------------- */
function selectCharKey(k) {
  if (!CHARS[k] || S.char === k) return;
  userPickedChar = true;
  S.char = k;
  saveChar();
  Sound.uiMove();
  logEvent('uiMove', { char: k });
}

function startRun(charKey) {
  if (CHARS[charKey]) S.char = charKey;
  saveChar();
  S.state = 'playing';
  S.showAch = false;
  S.crashing = false; S.crashT = 0; S.overT = 0; S.pauseT = 0;
  S.time = 0; S.worldX = 0; S.gear = 1; S.baseSpeed = 176; S.speed = 176;
  S.score = 0; S.burgers = 0; S.bones = 0; S.combo = 0; S.comboT = 0;
  S.obstacles = []; S.items = []; S.parts = []; S.floats = [];
  S.nextX = 330; S.spawnCount = 0; S.lastPat = ''; S.lastWaveType = '';
  ACH_TOASTS.length = ACH_TOAST_Q.length = 0;
  S.crashKind = ''; S.runUnlocks = []; S.skinHint = ''; S.skinHintT = 0;
  S.nightMix = 0; S.wantNight = false; S.nightBannerT = 0;
  S.oldBest = S.best; S.newRecord = false;
  S.bannerT = 0.85; S.recordBannerT = 0; S.shake = 0; S.flash = 0; S.dustT = 0;
  S.rng = (S.fixedSeed == null ? (Date.now() & 0x7fffffff) : S.fixedSeed) | 0;
  S.player = newPlayer();
  input.jumpDown = false; input.slideDown = false;
  Sound.uiStart();
  logEvent('start', { char: S.char, seed: S.rng });
  Sound.unlock(); Sound.startBgm();
}

function pauseGame() {
  if (S.state !== 'playing' || S.crashing) return;
  S.state = 'paused'; S.pauseT = 0;
  input.jumpDown = false; input.slideDown = false;
  Sound.stopBgm(); Sound.uiClick();
  logEvent('pause', {});
}

function resumeGame() {
  if (S.state !== 'paused') return;
  S.showAch = false;
  S.state = 'playing';
  Sound.uiClick();
  Sound.startBgm();
  logEvent('resume', {});
}

function toSelect() {
  S.showAch = false;
  S.state = 'select'; S.selectT = 0;
  input.jumpDown = false; input.slideDown = false;
  S.parts = []; S.floats = [];
  Sound.stopBgm();
  Sound.uiClick();
  logEvent('select', {});
}

function setGear(g) {
  g = clamp(g, 0, 2);
  if (g === S.gear) { Sound.gearNull(); return; }
  var up = g > S.gear;
  S.gear = g;
  if (up) Sound.gearUp(); else Sound.gearDown();
  addFloat(PX + 8, S.player.y - 74, g === 2 ? '加速！' : (g === 0 ? '慢一点' : '正常速度'), g === 2 ? '#ff6b5e' : '#5bb8ec', 0.7, 13);
  logEvent('gear', { gear: g });
}

function openAchPanel(tab) {
  if (S.state === 'playing' && !S.crashing) pauseGame();
  S.showAch = true; S.previewChar = S.char;
  S.achTab = tab || 'settings';
  S.achPage = 0;
  S.achPageNo = 0;
  input.jumpDown = false; input.slideDown = false;
  Sound.uiClick();
}

function closeAchPanel() {
  S.showAch = false;
  Sound.uiClick();
}

function turnAchPage(d) {
  var cur = (S.achTab === 'skins') ? S.achPage : S.achPageNo;
  cur = ((cur + d) % 2 + 2) % 2;
  if (S.achTab === 'skins') S.achPage = cur; else S.achPageNo = cur;
  Sound.uiMove();
}

/* ---------------- 输入动作 ---------------- */
function pressAction(act) {
  if (act === 'mute') { toggleMute(); return; }
  Sound.unlock();
  if (S.showAch) {
    if (act === 'start' || act === 'slide') closeAchPanel();
    else if (act === 'slow') turnAchPage(-1);
    else if (act === 'fast') turnAchPage(1);
    return;
  }
  if (S.state === 'select') {
    if (act === 'slow' || act === 'fast') selectCharKey(CHAR_ORDER[(CHAR_ORDER.indexOf(S.char) + 1) % 2]);
    else if (act === 'jump' || act === 'start') startRun(S.char);
    return;
  }
  if (S.state === 'playing') {
    if (S.crashing) return;
    if (act === 'jump') input.jumpDown = true;
    else if (act === 'slide') input.slideDown = true;
    else if (act === 'slow') setGear(S.gear - 1);
    else if (act === 'fast') setGear(S.gear + 1);
    else if (act === 'start') pauseGame();
    return;
  }
  if (S.state === 'paused') {
    if (act === 'start') resumeGame();
    else if (act === 'jump') startRun(S.char);
    else if (act === 'slide') toSelect();
    return;
  }
  if (S.state === 'gameover') {
    if (S.overT < 0.3) return;
    if (act === 'jump') startRun(S.char);
    else if (act === 'start') toSelect();
    return;
  }
}

function holdAction(act, down) {
  if (S.showAch) { input.jumpDown = false; input.slideDown = false; return; }
  if (act === 'jump') input.jumpDown = (S.state === 'playing' && !S.crashing) ? !!down : false;
  else if (act === 'slide') input.slideDown = (S.state === 'playing' && !S.crashing) ? !!down : false;
}

function activateHot(id) {
  if (S.showAch) {
    if (id === 'ach_close') closeAchPanel();
    else if(id==='settings_sound') toggleMute();
    else if(id==='settings_tap'){ tapChanged=true; S.tapJump=!S.tapJump; Sound.uiClick(); if(saveHook) saveHook(); }
    else if (id === 'preview_swap') { S.previewChar = S.previewChar === 'jimao' ? 'xiaobai' : 'jimao'; Sound.uiClick(); }
    else if (id === 'ach_tab_skins') { S.achTab = 'skins'; Sound.uiClick(); }
    else if (id === 'ach_tab_ach') { S.achTab = 'ach'; Sound.uiClick(); }
    else if (id === 'ach_page_prev') turnAchPage(-1);
    else if (id === 'ach_page_next') turnAchPage(1);
    else if (id.indexOf('skin_') === 0) {
      var sid = id.slice(5);
      if (!isSkinUnlocked(sid)) {
        S.skinHint = '未解锁 · ' + SKINS[sid].hint; S.skinHintT = 3.2;
        Sound.gearNull();
      } else {
        equipSkin(sid, false);
        S.skinHint = '已换上「' + SKINS[sid].name + '」！小白和小鸡毛同步穿戴'; S.skinHintT = 3.0;
      }
    } else if (id.indexOf('aequip_') === 0) {
      var aid = id.slice(7), a = ACH_MAP[aid];
      if (a && META.ach[aid]) {
        equipSkin(a.rewardSkin, false);
        S.skinHint = '已换上「' + SKINS[a.rewardSkin].name + '」！'; S.skinHintT = 2.6;
      }
    }
    return;
  }
  if (id === 'card_xiaobai') selectCharKey('xiaobai');
  else if (id === 'card_jimao') selectCharKey('jimao');
  else if (id === 'start') startRun(S.char);
  else if (id === 'pause_resume') resumeGame();
  else if (id === 'pause_restart') startRun(S.char);
  else if (id === 'pause_select') toSelect();
  else if (id === 'again') { if (S.overT >= 0.3) startRun(S.char); }
  else if (id === 'reselect') { if (S.overT >= 0.3) toSelect(); }
  else if (id === 'settings' && S.state !== 'playing') openAchPanel('settings');
}

function toggleMute() {
  Sound.unlock();
  Sound.setMuted(!Sound.muted);
  if (saveHook) saveHook();
  if (!Sound.muted) Sound.uiClick();
  logEvent('mute', { muted: Sound.muted });
}

/* ============================================================
 *  玩法更新
 * ============================================================ */
function setAnim(n) {
  var p = S.player;
  if (p.anim !== n) { p.anim = n; p.animT = 0; }
}

function updatePlayer(dt) {
  var p = S.player;
  p.animT += dt;
  if (p.eatT > 0) p.eatT -= dt;

  if (input.jumpDown && !p.prevJump) { p.buffer = 0.13; }
  p.prevJump = input.jumpDown;
  p.buffer -= dt; p.coyote -= dt;

  if (p.sliding) {
    p.slideT += dt;
    if ((!input.slideDown && p.slideT > 0.30) || p.slideT > 1.5) { p.sliding = false; }
  }
  var slideEdge = input.slideDown && !p.prevSlide;
  p.prevSlide = input.slideDown;
  if (slideEdge && p.onGround && !p.sliding && p.buffer <= 0) {
    p.sliding = true; p.slideT = 0; p.eatT = 0;
    setAnim('slide');
    Sound.slide();
    spawnDust(7, true);
    logEvent('slide', {});
  }

  if (p.buffer > 0 && (p.onGround || p.coyote > 0)) {
    p.buffer = 0; p.sliding = false; p.onGround = false; p.coyote = 0;
    p.vy = -320; p.jumpT = 0; p.jumpLock = 0.07;
    setAnim('jump');
    Sound.jump();
    spawnDust(6, true);
    logEvent('jump', {});
  }

  if (!p.onGround) {
    p.jumpT += dt; p.jumpLock -= dt;
    var holding = input.jumpDown || p.jumpLock > 0;
    var g;
    if (p.vy < 0) g = (holding && p.jumpT < 0.44) ? 760 : 1600;
    else g = 1150;
    p.vy += g * dt;
    p.y += p.vy * dt;
    if (p.y >= GROUND_Y) {
      p.y = GROUND_Y; p.vy = 0; p.onGround = true; p.coyote = 0.07;
      p.landedAt = T; Sound.land();
      spawnDust(4, false);
      logEvent('land', {});
    }
  } else {
    p.y = GROUND_Y;
    if (p.sliding) setAnim('slide');
    else if (p.eatT > 0) setAnim('eat');
    else setAnim('run');
  }
}

function crash(hitKind) {
  if (S.crashing) return;
  S.crashing = true; S.crashT = 0;
  S.crashKind = hitKind || 'planter';
  S.player.sliding = false; S.player.onGround = true; S.player.y = GROUND_Y;
  S.player.anim = 'crash'; S.player.animT = 0; S.player.eatT = 0;
  S.shake = 0.5; S.flash = 0.28;
  input.jumpDown = false; input.slideDown = false;
  Sound.stopBgm();
  Sound.crash();
  spawnStars(PX + 4, GROUND_Y - 34, 13);
  addFloat(PX + 6, GROUND_Y - 72, '砰！', '#ff5a4d', 0.85, 20);
  META.deaths = (META.deaths || 0) + 1;
  META.byObs = META.byObs || {};
  META.byObs[S.crashKind] = (META.byObs[S.crashKind] || 0) + 1;
  META.bestRun = Math.max(META.bestRun || 0, S.score);
  checkAchievements(false);
  saveBest(S.best);
  logEvent('crash', { score: S.score, best: S.best, kind: S.crashKind, deaths: META.deaths });
}

function pickup(it) {
  it.taken = true;
  var fast = (S.gear === 2);
  var pts = (it.kind === 'burger' ? 2 : 1) + (fast ? 1 : 0);
  S.combo++; S.comboT = 2.8;
  var bonus = false;
  if (S.combo % 5 === 0) { pts += 1; bonus = true; }
  S.score += pts;
  if (it.kind === 'burger') S.burgers++; else S.bones++;
  S.player.eatT = 0.30;
  META.bestRun = Math.max(META.bestRun || 0, S.score);
  META.bestCombo = Math.max(META.bestCombo || 0, S.combo);
  addFloat(PX + 16, S.player.y - 58, '+' + pts, it.kind === 'burger' ? '#ffb020' : '#ff7a59', 0.72, 16);
  spawnSparkle(it.x - S.worldX, it.y, it.kind === 'burger' ? '#ffd23e' : '#fff3d6', 7);
  Sound.pickup(it.kind, S.combo);
  logEvent('pickup', { kind: it.kind, pts: pts, score: S.score, combo: S.combo, bonus: bonus });
  if (bonus) {
    addFloat(PX, S.player.y - 82, '连击 x' + S.combo + ' +1', '#ff8c42', 0.95, 13);
    logEvent('combo', { combo: S.combo });
  }
  if (S.score > S.best) {
    S.best = S.score;
    if (!S.newRecord && S.oldBest > 0 && S.score > S.oldBest) {
      S.newRecord = true;
      S.recordBannerT = 1.8;
      S.player.eatT = 0.7;
      Sound.record();
      spawnConfetti(30);
      logEvent('record', { score: S.score, oldBest: S.oldBest });
    }
  }
  checkAchievements(false);
}

function playerHitBox() {
  var p = S.player;
  return p.sliding ? [PX - 19, p.y - 15, 38, 15] : [PX - 13, p.y - 30, 26, 28];
}
function obstacleHitBox(o) {
  if (o.fly) {
    if (o.kind === 'bird') return [o.x - 12, o.cy - 8, 24, 16];
    return [o.x - 9, o.cy - 11, 18, 20];
  }
  return [o.x - o.w / 2 + 4, GROUND_Y - o.h + 4, o.w - 8, o.h - 4];
}

function collide() {
  var box = playerHitBox();
  var i, o, it;
  for (i = 0; i < S.obstacles.length; i++) {
    o = S.obstacles[i];
    var dx = o.x - S.worldX;
    if (dx < -70 || dx > W + 70) continue;
    var ob = obstacleHitBox(o);
    var pb = [S.worldX + box[0], box[1], box[2], box[3]];
    if (pb[0] < ob[0] + ob[2] && pb[0] + pb[2] > ob[0] && pb[1] < ob[1] + ob[3] && pb[1] + pb[3] > ob[1]) {
      crash(o.kind);
      return;
    }
  }
  for (i = 0; i < S.items.length; i++) {
    it = S.items[i];
    if (it.taken) continue;
    var idx = it.x - (S.worldX + PX);
    if (idx > 44 || idx < -44) continue;
    var pwl = S.worldX + box[0], pwr = pwl + box[2], pwt = box[1], pwb = box[1] + box[3];
    if (it.x + 12 > pwl && it.x - 12 < pwr && it.y + 13 > pwt && it.y - 13 < pwb) {
      pickup(it);
    }
  }
}

function targetNightForScore(sc) {
  if (sc < NIGHT_START) return false;
  var ph = (sc - NIGHT_START) % NIGHT_CYCLE;
  return ph < NIGHT_LEN;
}
function nextNightGap(sc) {
  if (sc < NIGHT_START) return NIGHT_START - Math.floor(sc);
  var ph = (sc - NIGHT_START) % NIGHT_CYCLE;
  return Math.ceil(NIGHT_CYCLE - ph);
}
function updateNight(dt) {
  var want = targetNightForScore(S.score);
  if (want && !S.wantNight) {
    S.nightBannerT = 2.6;
    META.nightCount = (META.nightCount || 0) + 1;
    checkAchievements(false);
    spawnConfetti(18);
    if (saveHook) saveHook();
  }
  S.wantNight = want;
  var target = want ? 1 : 0;
  S.nightMix += (target - S.nightMix) * Math.min(1, dt * 1.5);
  if (Math.abs(target - S.nightMix) < 0.003) S.nightMix = target;
  if (S.nightBannerT > 0) S.nightBannerT -= dt;
}

function update(dt) {
  dt = Math.min(dt, 0.05);
  T += dt;
  updateAchToasts(dt);
  if (S.skinHintT > 0) S.skinHintT -= dt;
  if (S.showAch) return;
  if (S.state === 'select') { S.selectT += dt; return; }
  if (S.state === 'paused') { S.pauseT += dt; return; }

  if (S.state === 'playing') {
    if (!S.crashing) {
      S.time += dt;
      var autoBase = 176 + Math.min(96, S.score * 0.40 + S.time * 1.15);
      S.baseSpeed = autoBase;
      var spd = Math.min(310, autoBase * [0.80, 1.0, 1.20][S.gear]);
      S.speed = spd;
      S.worldX += spd * dt;
      updatePlayer(dt);
      while (S.nextX < S.worldX + W + 70) {
        S.nextX = spawnPattern(S.nextX);
      }
      collide();
      if (S.combo > 0) { S.comboT -= dt; if (S.comboT <= 0) S.combo = 0; }
      if (S.bannerT > 0) S.bannerT -= dt;
      if (S.recordBannerT > 0) S.recordBannerT -= dt;
      if (S.flash > 0) S.flash -= dt;
      if (S.shake > 0) S.shake -= dt;
      S.obstacles = S.obstacles.filter(function (o) { return o.x - o.w / 2 > S.worldX - 110; });
      S.items = S.items.filter(function (it) { return it.x > S.worldX - 60 && !it.taken; });
      S.dustT -= dt;
      if (S.player.onGround && !S.crashing && S.dustT <= 0) {
        S.dustT = S.player.sliding ? 0.045 : 0.11;
        spawnDust(1, false);
      }
      updateNight(dt);
    } else {
      S.crashT += dt;
      S.speed = Math.max(0, S.speed * (1 - 4.5 * dt));
      S.worldX += S.speed * dt;
      if (S.shake > 0) S.shake -= dt;
      if (S.flash > 0) S.flash -= dt;
      if (S.recordBannerT > 0) S.recordBannerT -= dt;
      if (S.crashT >= 0.95) {
        S.state = 'gameover'; S.overT = 0;
        saveBest(S.best);
        if (S.newRecord) spawnConfetti(34);
        Sound.gameover();
        logEvent('gameover', { score: S.score, best: S.best, newRecord: S.newRecord, deaths: META.deaths });
      }
    }
  } else if (S.state === 'gameover') {
    S.overT += dt;
  }
  updateParticles(dt);
}

/* ---------------- 粒子 / 飘字 ---------------- */
function addParticle(o) {
  var d = { x: 0, y: 0, vx: 0, vy: 0, g: 0, life: 0.5, max: 0.5, size: 3, color: '#fff', shape: 'rect', rot: 0, vr: 0 };
  for (var k in o) d[k] = o[k];
  d.max = d.life;
  S.parts.push(d);
}
function spawnDust(n, burst) {
  for (var i = 0; i < n; i++) {
    addParticle({
      x: PX - 16 + Math.random() * 12, y: GROUND_Y + 1 - Math.random() * 4,
      vx: -(S.speed * 0.22) - Math.random() * (burst ? 70 : 26),
      vy: burst ? -(14 + Math.random() * 42) : -(6 + Math.random() * 16),
      g: burst ? 130 : 40,
      life: 0.28 + Math.random() * 0.22, size: 2 + Math.random() * 2.4,
      color: 'rgba(255,246,228,' + (0.55 + Math.random() * 0.35).toFixed(2) + ')'
    });
  }
}
function spawnSparkle(x, y, color, n) {
  for (var i = 0; i < n; i++) {
    var a = Math.random() * Math.PI * 2, sp = 40 + Math.random() * 95;
    addParticle({ x: x, y: y, vx: Math.cos(a) * sp, vy: Math.sin(a) * sp - 26, g: 110, life: 0.34 + Math.random() * 0.26, size: 2 + Math.random() * 2.6, color: color, shape: 'rect' });
  }
  addParticle({ x: x, y: y, vx: 0, vy: -20, g: 0, life: 0.26, size: 5, color: '#fffbe8', shape: 'star', rot: 0, vr: 4 });
}
function spawnStars(x, y, n) {
  var cols = ['#ffd23e', '#fff3d6', '#ff8c42', '#ff6b5e'];
  for (var i = 0; i < n; i++) {
    var a = Math.random() * Math.PI * 2, sp = 60 + Math.random() * 140;
    addParticle({ x: x, y: y, vx: Math.cos(a) * sp, vy: Math.sin(a) * sp - 50, g: 220, life: 0.5 + Math.random() * 0.35, size: 5 + Math.random() * 3, color: cols[i % cols.length], shape: 'star', rot: Math.random() * 6, vr: (Math.random() - 0.5) * 14 });
  }
}
function spawnConfetti(n) {
  var cols = ['#ff6b5e', '#ffd23e', '#5bb8ec', '#57bd5f', '#ff9bb0', '#fff3d6'];
  for (var i = 0; i < n; i++) {
    addParticle({ x: 60 + Math.random() * 360, y: -10 - Math.random() * 90, vx: (Math.random() - 0.5) * 70, vy: 70 + Math.random() * 90, g: 60, life: 1.5 + Math.random() * 0.7, size: 3.5 + Math.random() * 2.5, color: cols[i % cols.length], shape: 'confetti', rot: Math.random() * 6, vr: (Math.random() - 0.5) * 12 });
  }
}
function addFloat(x, y, text, color, life, size) {
  S.floats.push({ x: x, y: y, text: text, color: color, life: life, max: life, size: size });
}
function updateParticles(dt) {
  var i;
  for (i = 0; i < S.parts.length; i++) {
    var p = S.parts[i];
    p.life -= dt; p.vy += p.g * dt; p.x += p.vx * dt; p.y += p.vy * dt; p.rot += p.vr * dt;
  }
  S.parts = S.parts.filter(function (p) { return p.life > 0; });
  for (i = 0; i < S.floats.length; i++) {
    var f = S.floats[i];
    f.life -= dt; f.y -= 32 * dt;
  }
  S.floats = S.floats.filter(function (f) { return f.life > 0; });
}

/* ============================================================
 *  精灵与皮肤绘制
 * ============================================================ */
function ensureCore() {
  if (!TILES.burger) buildTiles();
  if (!coreReady) coreReady = true;
  if (!S.player) S.player = newPlayer();
}
function init() { ensureCore(); }
function updateFrame(dt) {
  ensureCore();
  if (dt > 0.05) dt = 0.05;
  if (dt < 0) dt = 0;
  update(dt);
}

function drawSpriteOn(g, who, anim, t, cx, bottomY, size, opts, skin) {
  var a = SPR[who] && SPR[who][anim];
  if (!a) return;
  var fi = Math.floor(t * a.fps);
  if (opts && opts.clamp) { fi = Math.min(a.n - 1, Math.max(0, fi)); }
  else { fi = ((fi % a.n) + a.n) % a.n; }
  if ((a.loaded || (a.img && a.img.complete && a.img.naturalWidth > 0)) && a.img) {
    if (skin) costume(g,skin,who,anim,fi,t,cx,bottomY,size,true);
    g.drawImage(a.img, fi * CELL, 0, CELL, CELL, cx - size / 2, bottomY - size, size, size);
    if (skin) costume(g,skin,who,anim,fi,t,cx,bottomY,size,false);
    return;
  }
  var r = size * 0.30;
  var fur = who === 'xiaobai' ? '#ffffff' : '#f5c96b';
  g.save();
  g.fillStyle = fur;
  g.strokeStyle = '#33261e';
  g.lineWidth = Math.max(2, size * 0.035);
  g.beginPath(); g.arc(cx, bottomY - r * 1.5, r * 1.25, 0, Math.PI * 2); g.fill(); g.stroke();
  g.fillStyle = who === 'xiaobai' ? '#f2f2f2' : '#d99b3c';
  g.beginPath(); g.arc(cx - r, bottomY - r * 2.3, r * 0.45, 0, Math.PI * 2); g.fill();
  g.beginPath(); g.arc(cx + r, bottomY - r * 2.3, r * 0.45, 0, Math.PI * 2); g.fill();
  if (who === 'jimao') {
    g.fillStyle = '#eb4a3b';
    g.fillRect(cx - r, bottomY - r * 0.55, r * 2, r * 0.35);
  }
  g.fillStyle = '#33261e';
  g.beginPath(); g.arc(cx - r * 0.4, bottomY - r * 1.6, r * 0.13, 0, Math.PI * 2); g.fill();
  g.beginPath(); g.arc(cx + r * 0.4, bottomY - r * 1.6, r * 0.13, 0, Math.PI * 2); g.fill();
  g.restore();
}

function drawSkinWrapOn(g, who, skinKey, anim, t, cx, bottomY, size, opts) {
  drawSpriteOn(g,who,anim,t,cx,bottomY,size,opts,skinKey || 'default');
}

function drawTrophyIcon(g, x, y, s, col) {
  g.save(); g.translate(x, y); g.scale(s, s);
  g.fillStyle = col; g.strokeStyle = '#33261e'; g.lineWidth = 1.6;
  rrOn(g, -5, -6, 10, 8, 3); g.fill(); g.stroke();
  g.beginPath(); g.arc(-5, -2, 3, Math.PI * 0.5, Math.PI * 1.5); g.stroke();
  g.beginPath(); g.arc(5, -2, 3, -Math.PI * 0.5, Math.PI * 0.5); g.stroke();
  g.fillRect(-1.5, 2, 3, 4); g.fillRect(-4, 5, 8, 2.4);
  g.restore();
}

function drawTxtOn(g, str, x, y, size, color, align, weight, stroke, strokeW) {
  g.font = (weight || 'bold') + ' ' + size + 'px ' + FONT_FAMILY;
  g.textAlign = align || 'left';
  g.textBaseline = 'alphabetic';
  if (stroke) {
    g.lineJoin = 'round';
    g.lineWidth = strokeW || 3;
    g.strokeStyle = stroke;
    g.strokeText(str, x, y);
  }
  g.fillStyle = color;
  g.fillText(str, x, y);
}

var CLOUDS = [
  { x: 30, y: 24, v: 0, s: 1.0 }, { x: 172, y: 62, v: 1, s: 0.8 }, { x: 326, y: 18, v: 1, s: 0.95 },
  { x: 462, y: 78, v: 0, s: 0.72 }, { x: 604, y: 42, v: 0, s: 1.12 }
];

/* ============================================================
 *  全屏自适应直绘（含黑夜模式 + 皮肤穿戴 + 预烘焙光晕）
 * ============================================================ */
function renderWorldFull(g, rect, opts) {
  ensureCore();
  if (!TILES.burger) return;
  opts = opts || {};
  var rx = rect.x, ry = rect.y, rw = rect.w, rh = rect.h;
  var vw = opts.vw || 400;
  var s = (opts.scale != null) ? opts.scale : (rw / vw);
  var gy = (opts.groundY != null) ? opts.groundY : (ry + rh * 0.72);
  var cam = (opts.forceCam != null) ? opts.forceCam : ((S.state === 'select') ? S.selectT * 42 : S.worldX);
  var pxDesign = (opts.dogX != null) ? opts.dogX : (rx + PX * s);
  var worldZeroX = pxDesign - PX * s;
  var nm = opts.forceDay ? 0 : (S.nightMix || 0);
  var sk = S.skin || 'default';

  g.save();
  if (opts.shake !== false && S.shake > 0 && S.state === 'playing') {
    var a = S.shake * 10 * s;
    g.translate(Math.sin(T * 97) * a, Math.cos(T * 83) * a * 0.7);
  }

  // 1. 满幅天空（预烘焙昼/夜梯度条叠加，零每帧渐变分配）
  var skyH = Math.max(20, gy - ry) + 40;
  g.drawImage(TILES.skyDay, rx - 20, ry - 20, rw + 40, skyH);
  if (nm > 0.01) {
    g.save();
    g.globalAlpha = nm;
    g.drawImage(TILES.skyNight, rx - 20, ry - 20, rw + 40, skyH);
    g.restore();
  }

  // 2. 星空（黑夜渐入）
  var skySpan = Math.max(200, gy - ry);
  if (nm > 0.02) {
    g.save();
    for (var si = 0; si < 38; si++) {
      var sx = rx + ((si * 97 + 23) % Math.max(100, Math.round(rw)));
      var sy = ry + 18 + ((si * 53 + 17) % Math.max(80, Math.round(skySpan * 0.65)));
      var tw = 0.52 + 0.48 * Math.sin(T * 3.1 + si * 1.6);
      g.globalAlpha = nm * tw;
      g.fillStyle = (si % 4 === 0) ? '#ffe89e' : '#e6f2ff';
      var ssz = (si % 5 === 0) ? Math.max(3, 3.2 * s) : Math.max(2, 2.2 * s);
      g.fillRect(sx, sy, ssz, ssz);
    }
    g.restore();
  }

  // 3. 太阳 / 月亮
  var sunSize = Math.round(62 * s);
  var sunX = (opts.sunX != null) ? opts.sunX : (rx + rw - sunSize * 1.15);
  var sunY = (opts.sunY != null) ? opts.sunY : (ry + Math.max(120, skySpan * 0.22));
  if (nm < 0.99) {
    g.save();
    g.globalAlpha = 1 - nm;
    g.drawImage(TILES.sun, Math.round(sunX - sunSize / 2), Math.round(sunY - sunSize / 2 + Math.sin(T * 1.3) * 3 * s), sunSize, sunSize);
    g.restore();
  }
  if (nm > 0.02) {
    g.save();
    g.globalAlpha = nm;
    var mr = 24 * s;
    g.drawImage(TILES.glowMoon, sunX - mr * 2.2, sunY - mr * 2.2, mr * 4.4, mr * 4.4);
    g.fillStyle = '#ffe89e';
    g.beginPath(); g.arc(sunX, sunY, mr, 0, Math.PI * 2); g.fill();
    g.fillStyle = mixHex('#58bce8', '#142044', nm);
    g.beginPath(); g.arc(sunX + mr * 0.42, sunY - mr * 0.28, mr * 0.82, 0, Math.PI * 2); g.fill();
    g.restore();
  }

  // 4. 云朵
  g.save();
  g.globalAlpha = 1 - 0.55 * nm;
  for (var ci = 0; ci < CLOUDS.length; ci++) {
    var c = CLOUDS[ci];
    var wrapW = rw + 260 * s;
    var cxPos = ((c.x * s * 1.8 - cam * 0.12 * s - T * 10 * s) % wrapW + wrapW) % wrapW - 130 * s;
    var cImg = TILES.cloud[c.v];
    var cs = s * c.s * 1.18;
    var cyPos = ry + skySpan * (0.13 + (ci % 3) * 0.19) + Math.sin(T * 0.8 + c.x) * 4 * s;
    g.drawImage(cImg, Math.round(rx + cxPos), Math.round(cyPos), Math.round(cImg.width * cs), Math.round(cImg.height * cs));
  }
  g.restore();

  // 5. 远山（昼夜混色）
  var off1 = ((cam * 0.22 * s) % (360 * s) + (360 * s)) % (360 * s);
  g.fillStyle = mixHex('#8ad892', '#1f3a48', nm);
  for (var h1 = -1; h1 < 3; h1++) {
    var bx1 = rx + h1 * 360 * s - off1;
    g.beginPath(); g.arc(bx1 + 90 * s, gy - 2 * s, 96 * s, Math.PI, Math.PI * 2); g.closePath(); g.fill();
    g.beginPath(); g.arc(bx1 + 250 * s, gy - 2 * s, 128 * s, Math.PI, Math.PI * 2); g.closePath(); g.fill();
  }
  var off2 = ((cam * 0.30 * s) % (300 * s) + (300 * s)) % (300 * s);
  g.fillStyle = mixHex('#6cc480', '#172e3b', nm);
  for (var h2 = -1; h2 < 3; h2++) {
    var bx2 = rx + h2 * 300 * s - off2;
    g.beginPath(); g.arc(bx2 + 62 * s, gy, 76 * s, Math.PI, Math.PI * 2); g.closePath(); g.fill();
    g.beginPath(); g.arc(bx2 + 204 * s, gy, 102 * s, Math.PI, Math.PI * 2); g.closePath(); g.fill();
  }

  // 6. 树篱中景条 + 黑夜压暗/暖光灯点
  var midW = 60 * s, midH = 32 * s;
  var mo = ((cam * 0.55 * s) % midW + midW) % midW;
  for (var mx = rx - mo - midW; mx < rx + rw + midW; mx += midW) {
    g.drawImage(TILES.mid, Math.round(mx), Math.round(gy - midH + 2 * s), Math.ceil(midW) + 1, Math.ceil(midH));
  }
  if (nm > 0.02) {
    g.fillStyle = 'rgba(10,20,42,' + (0.60 * nm).toFixed(3) + ')';
    g.fillRect(rx - 20, gy - midH - 8 * s, rw + 40, midH + 10 * s);
    g.save();
    g.globalAlpha = nm;
    for (var li = 0; li < 6; li++) {
      var lx0 = rx + ((li * 150 * s - cam * 0.55 * s) % (rw + 180 * s) + (rw + 180 * s)) % (rw + 180 * s) - 60 * s;
      g.fillStyle = '#ffd76e';
      g.fillRect(Math.round(lx0), Math.round(gy - 18 * s + (li % 2) * 5 * s), 5 * s, 5 * s);
    }
    g.restore();
  }

  // 7. 草地与砖石跑道
  var pathW = 64 * s, pathH = 30 * s;
  g.fillStyle = mixHex('#4fb358', '#1f4f3c', nm);
  g.fillRect(rx - 20, gy + pathH - 2 * s, rw + 40, Math.max(0, (ry + rh) - (gy + pathH)) + 40);

  var po = ((cam * s) % pathW + pathW) % pathW;
  for (var px = rx - po - pathW; px < rx + rw + pathW; px += pathW) {
    g.drawImage(TILES.path, Math.round(px), Math.round(gy), Math.ceil(pathW) + 1, Math.ceil(pathH));
  }

  var grassW = 80 * s, grassH = 32 * s;
  var go = ((cam * 1.15 * s) % grassW + grassW) % grassW;
  for (var gx = rx - go - grassW; gx < rx + rw + grassW; gx += grassW) {
    g.drawImage(TILES.grass, Math.round(gx), Math.round(gy + pathH - 2 * s), Math.ceil(grassW) + 1, Math.ceil(grassH));
  }
  if ((ry + rh) - (gy + pathH + grassH) > 20 * s) {
    var grassW2 = 104 * s, grassH2 = 38 * s;
    var go2 = ((cam * 1.28 * s) % grassW2 + grassW2) % grassW2;
    g.globalAlpha = 0.72;
    for (var gx2 = rx - go2 - grassW2; gx2 < rx + rw + grassW2; gx2 += grassW2) {
      g.drawImage(TILES.grass, Math.round(gx2), Math.round(gy + pathH + grassH * 1.05), Math.ceil(grassW2) + 1, Math.ceil(grassH2));
    }
    g.globalAlpha = 1;
  }

  // 黑夜跑道压暗 + 路灯暖光池 + 萤火虫
  if (nm > 0.02) {
    g.fillStyle = 'rgba(16,24,54,' + (0.42 * nm).toFixed(3) + ')';
    g.fillRect(rx - 20, gy, rw + 40, Math.max(0, (ry + rh) - gy) + 40);

    var lampGap = 240 * s;
    var lo = ((cam * 0.55 * s) % lampGap + lampGap) % lampGap;
    g.save();
    g.globalAlpha = nm;
    for (var lk = -1; lk < 5; lk++) {
      var lx2 = rx + lk * lampGap - lo + 90 * s;
      g.drawImage(TILES.glowWarm, lx2 - 68 * s, gy - 22 * s, 136 * s, 48 * s);
      g.fillStyle = '#2b3552';
      g.fillRect(Math.round(lx2 - 2.5 * s), Math.round(gy - 56 * s), Math.max(3, 5 * s), Math.round(56 * s));
      g.fillStyle = '#ffe08a';
      g.beginPath(); g.arc(lx2, gy - 58 * s, 7 * s, 0, Math.PI * 2); g.fill();
      g.strokeStyle = '#1d263e'; g.lineWidth = Math.max(1.5, 2 * s); g.stroke();
    }
    for (var fi2 = 0; fi2 < 14; fi2++) {
      var ffx = rx + ((fi2 * 67 * s - cam * 0.35 * s + Math.sin(T * 0.9 + fi2) * 18 * s) % (rw + 60 * s) + (rw + 60 * s)) % (rw + 60 * s) - 20 * s;
      var ffy = gy - 160 * s + ((fi2 * 37 * s) % (140 * s)) + Math.cos(T * 1.4 + fi2 * 2) * 9 * s;
      var fal = (0.35 + 0.65 * Math.abs(Math.sin(T * 2.5 + fi2))) * nm;
      g.globalAlpha = fal;
      g.fillStyle = '#dcff82';
      g.beginPath(); g.arc(ffx, ffy, 2.8 * s, 0, Math.PI * 2); g.fill();
    }
    g.restore();
  }

  // 8. 世界物体（障碍物 / 汉堡 / 骨头）
  if (opts.showEntities !== false && S.state !== 'select') {
    for (var oi = 0; oi < S.obstacles.length; oi++) {
      var o = S.obstacles[oi];
      var ox = worldZeroX + (o.x - S.worldX) * s;
      if (ox < rx - 90 * s || ox > rx + rw + 90 * s) continue;
      if (o.fly) {
        var bob = Math.sin(T * 4 + o.ph) * 1.6 * s;
        var fcy = gy + (o.cy - GROUND_Y) * s;
        g.fillStyle = 'rgba(20,25,45,0.16)';
        g.beginPath(); g.ellipse(ox, gy + 5 * s, 14 * s, 3.8 * s, 0, 0, 6.283); g.fill();
        if (nm > 0.02) {
          g.save();
          g.globalAlpha = 0.65 * nm;
          g.drawImage(TILES.glowWarm, ox - 28 * s, fcy + bob - 28 * s, 56 * s, 56 * s);
          g.restore();
        }
        var fspr = (o.kind === 'bird') ? TILES.bird[Math.floor((T * 9 + o.ph) % 2)] : TILES.balloon;
        var fw = fspr.width * s * 1.04, fh = fspr.height * s * 1.04;
        g.drawImage(fspr, Math.round(ox - fw / 2), Math.round(fcy + bob - fh / 2), Math.round(fw), Math.round(fh));
        if (S.time < 5.5 && S.state === 'playing' && !S.crashing) {
          drawTxtOn(g, '趴', ox, fcy - fh * 0.65 + bob, Math.round(13 * s), '#fff3c4', 'center', 'bold', '#33261e', Math.max(2.5, 3.5 * s));
        }
      } else {
        var spr = TILES[o.kind];
        var sw = spr.width * s * 1.04, sh = spr.height * s * 1.04;
        g.fillStyle = 'rgba(20,25,45,0.16)';
        g.beginPath(); g.ellipse(ox, gy + 4 * s, sw * 0.42, 4 * s, 0, 0, 6.283); g.fill();
        g.drawImage(spr, Math.round(ox - sw / 2), Math.round(gy - sh + 2 * s), Math.round(sw), Math.round(sh));
        if (S.time < 5.5 && S.state === 'playing' && !S.crashing) {
          drawTxtOn(g, '跳', ox, gy - sh - 8 * s, Math.round(13 * s), '#ffd23e', 'center', 'bold', '#33261e', Math.max(2.5, 3.5 * s));
        }
      }
    }
    for (var ii = 0; ii < S.items.length; ii++) {
      var it = S.items[ii];
      if (it.taken) continue;
      var ix = worldZeroX + (it.x - S.worldX) * s;
      if (ix < rx - 50 * s || ix > rx + rw + 50 * s) continue;
      var ibob = Math.sin(T * 3.2 + it.ph) * 2.8 * s;
      var iy = gy + (it.y - GROUND_Y) * s;
      var ispr = (it.kind === 'burger') ? TILES.burger : TILES.bone;
      var iw = ispr.width * s * 1.15, ih = ispr.height * s * 1.15;
      g.fillStyle = 'rgba(51,38,30,0.12)';
      g.beginPath(); g.ellipse(ix, gy + 4 * s, 10 * s, 3 * s, 0, 0, 6.283); g.fill();
      g.drawImage(ispr, Math.round(ix - iw / 2), Math.round(iy + ibob - ih / 2), Math.round(iw), Math.round(ih));
      if (Math.floor(T * 5 + it.ph * 2) % 5 === 0) {
        g.fillStyle = '#fffbe8';
        g.fillRect(Math.round(ix + 11 * s), Math.round(iy - 13 * s), 3.5 * s, 3.5 * s);
      }
    }
  }

  // 9. 主角小狗（黑夜柔光 + 当前皮肤穿戴）
  if (opts.showDog !== false) {
    var p = S.player;
    var dogX = (opts.dogX != null) ? opts.dogX : pxDesign;
    var who = S.char;
    var dogSize = (opts.dogSize != null) ? opts.dogSize : Math.round(88 * s);
    var jumpH = Math.max(0, GROUND_Y - p.y);
    var pyDesign = gy - jumpH * s;
    var sr = Math.max(12 * s, 27 * s - jumpH * 0.14 * s);
    if (nm > 0.05 && S.state !== 'gameover' && !opts.idleRun) {
      g.save();
      g.globalAlpha = 0.65 * nm;
      g.drawImage(TILES.glowWarm, dogX - 58 * s, pyDesign - 78 * s, 116 * s, 116 * s);
      g.restore();
    }
    g.fillStyle = 'rgba(25,25,35,0.22)';
    g.beginPath(); g.ellipse(dogX, gy + 5 * s, sr, 5 * s, 0, 0, 6.283); g.fill();

    if (!opts.idleRun && S.state==='playing' && p.onGround) landing(g,sk,dogX,gy,s,T-p.landedAt);
    if (opts.idleRun) {
      var feedJump = (opts.feedJumpY || 0) * s;
      var fAnim = feedJump > 2 ? 'jump' : 'run';
      var fBob = feedJump > 2 ? 0 : Math.sin(T * 14) * 2.5 * s;
      drawSkinWrapOn(g, who, sk, fAnim, T, dogX, gy - feedJump + 3 * s + fBob, dogSize);
    } else if (S.state === 'gameover') {
      if (S.newRecord) drawSkinWrapOn(g, who, sk, 'win', S.overT, dogX, gy + 4 * s, dogSize * 1.06);
      else drawSkinWrapOn(g, who, sk, 'crash', 10, dogX, gy + 3 * s, dogSize, { clamp: true });
    } else if (S.crashing) {
      drawSkinWrapOn(g, who, sk, 'crash', S.crashT, dogX, gy + 3 * s, dogSize, { clamp: true });
    } else if (p.sliding) {
      drawSkinWrapOn(g, who, sk, 'slide', p.animT, dogX + 4 * s, pyDesign + 2 * s, dogSize * 0.96);
      g.strokeStyle = 'rgba(255,255,255,0.85)'; g.lineWidth = Math.max(2, 2.4 * s);
      for (var si2 = 0; si2 < 3; si2++) {
        var ph = (T * 6 + si2 * 0.37) % 1;
        var lx = dogX - 38 * s - ph * 50 * s, ly = pyDesign - 8 * s - si2 * 7 * s;
        g.beginPath(); g.moveTo(lx, ly); g.lineTo(lx + 22 * s, ly); g.stroke();
      }
    } else if (!p.onGround) {
      drawSkinWrapOn(g, who, sk, 'jump', p.animT, dogX, pyDesign + 2 * s, dogSize);
    } else if (p.eatT > 0) {
      drawSkinWrapOn(g, who, sk, 'eat', p.animT, dogX, pyDesign + 2 * s, dogSize * 1.02);
    } else {
      var rbob = Math.sin(p.animT * 21) * 1.6 * s;
      drawSkinWrapOn(g, who, sk, 'run', p.animT, dogX, pyDesign + 2 * s + rbob, dogSize);
    }

    if (S.gear === 2 && S.state === 'playing' && !opts.idleRun) {
      g.strokeStyle = 'rgba(255,255,255,0.6)'; g.lineWidth = Math.max(2, 2 * s);
      for (var j = 0; j < 4; j++) {
        var ph2 = (T * 3.2 + j * 0.29) % 1;
        var lx2 = rx + rw - ph2 * (rw + 60 * s) + 30 * s;
        var ly2 = gy - 110 * s + j * 28 * s;
        g.beginPath(); g.moveTo(lx2, ly2); g.lineTo(lx2 + 32 * s, ly2); g.stroke();
      }
    }
  }

  // 10. 粒子 & 飘字
  if (opts.showEntities !== false && S.state !== 'select') {
    for (var pi = 0; pi < S.parts.length; pi++) {
      var pt = S.parts[pi];
      var ptx = worldZeroX + pt.x * s;
      var pty = gy + (pt.y - GROUND_Y) * s;
      g.globalAlpha = Math.max(0, Math.min(1, pt.life / pt.max * 1.7));
      g.fillStyle = pt.color;
      if (pt.shape === 'star') {
        g.save(); g.translate(ptx, pty); g.rotate(pt.rot);
        var sz = pt.size * s;
        g.fillRect(-sz, -sz * 0.34, sz * 2, sz * 0.68);
        g.fillRect(-sz * 0.34, -sz, sz * 0.68, sz * 2);
        g.restore();
      } else if (pt.shape === 'confetti') {
        g.save(); g.translate(ptx, pty); g.rotate(pt.rot);
        var csz = pt.size * s;
        g.fillRect(-csz, -csz * 0.5, csz * 2, csz);
        g.restore();
      } else {
        g.fillRect(Math.round(ptx), Math.round(pty), pt.size * s, pt.size * s);
      }
    }
    g.globalAlpha = 1;
    for (var fi = 0; fi < S.floats.length; fi++) {
      var fl = S.floats[fi];
      var fx = worldZeroX + fl.x * s;
      var fy = gy + (fl.y - GROUND_Y) * s;
      g.globalAlpha = Math.max(0, Math.min(1, fl.life / fl.max * 2));
      drawTxtOn(g, fl.text, fx, fy, Math.round(fl.size * s * 1.15), fl.color, 'center', 'bold', '#33261e', Math.max(3, 4.5 * s));
    }
    g.globalAlpha = 1;
  }

  if (opts.shake !== false && S.flash > 0) {
    g.fillStyle = 'rgba(255,90,70,' + Math.min(0.28, S.flash * 0.85).toFixed(3) + ')';
    g.fillRect(rx - 20, ry - 20, rw + 40, rh + 40);
  }
  g.restore();
  return { scale: s, groundY: gy, dogX: pxDesign };
}

function getBurgerTile() { ensureCore(); return TILES.burger; }
function getGlobalTime() { return T; }

/* ---------------- 云存档序列化与合并 ---------------- */
function snapshotPrefs() {
  return {
    best: S.best | 0,
    char: S.char,
    tapJump:S.tapJump,
    muted: !!Sound.muted,
    skin: S.skin || 'default',
    meta: {
      deaths: META.deaths | 0,
      byObs: META.byObs,
      bestRun: META.bestRun | 0,
      bestCombo: META.bestCombo | 0,
      nightCount: META.nightCount | 0,
      ach: META.ach,
      unlockedSkins: META.unlockedSkins
    }
  };
}

function restorePrefs(rec) {
  if (!rec || typeof rec !== 'object') throw new Error('bad archive');
  if (typeof rec.best === 'number' && isFinite(rec.best) && rec.best >= 0) {
    var b = Math.floor(rec.best);
    if (b > S.best) { S.best = b; S.oldBest = Math.max(S.oldBest, S.best); }
  }
  if (typeof rec.char === 'string' && CHARS[rec.char] && !userPickedChar && S.state === 'select') {
    S.char = rec.char;
  }
  if (typeof rec.muted === 'boolean' && !Sound.userSet) {
    Sound.applyMuted(rec.muted);
  }
  if (rec.meta && typeof rec.meta === 'object') {
    var rm = rec.meta;
    META.deaths = META.deaths + Math.max(0,rm.deaths | 0);
    META.bestRun = Math.max(META.bestRun | 0, (rm.bestRun | 0) || 0, S.best);
    META.bestCombo = Math.max(META.bestCombo | 0, (rm.bestCombo | 0) || 0);
    META.nightCount = META.nightCount + Math.max(0,rm.nightCount | 0);
    if (rm.byObs && typeof rm.byObs === 'object') {
      for (var k in META.byObs) META.byObs[k] = META.byObs[k] + Math.max(0,rm.byObs[k] | 0);
    }
    if (rm.ach && typeof rm.ach === 'object') {
      for (var ak in rm.ach) if (rm.ach[ak]) META.ach[ak] = true;
    }
  }
  META.bestRun = Math.max(META.bestRun,S.best);
  for(const a of ACH_LIST) if(META.ach[a.id]) META.unlockedSkins[a.rewardSkin]=true;
  checkAchievements(true);
  if(!tapChanged && typeof rec.tapJump==='boolean') S.tapJump=rec.tapJump;
  if (!skinChanged && SKIN_ORDER.includes(rec.skin) && isSkinUnlocked(rec.skin)) {
    S.skin = rec.skin;
  }
}

function setSaveHook(fn) {
  saveHook = fn;
  Sound.notifyChange(function () { if (saveHook) saveHook(); });
}

function setFontFamily(f) {
  if (f) FONT_FAMILY = f;
}

export const game = {
  S: S,
  Sound: Sound,
  W: W,
  H: H,
  CHARS: CHARS,
  CHAR_ORDER: CHAR_ORDER,
  SKINS: SKINS,
  SKIN_ORDER: SKIN_ORDER,
  ACH_LIST: ACH_LIST,
  ACH_MAP: ACH_MAP,
  META: META,
  ACH_TOASTS: ACH_TOASTS,
  init: init,
  update: updateFrame,
  renderWorldFull: renderWorldFull,
  drawSpriteOn: drawSpriteOn,
  drawSkinWrapOn: drawSkinWrapOn,
  drawTrophyIcon: drawTrophyIcon,
  getBurgerTile: getBurgerTile,
  getTime: getGlobalTime,
  press: pressAction,
  hold: holdAction,
  execHot: activateHot,
  toggleMute: toggleMute,
  selectChar: selectCharKey,
  startRun: function (c) { startRun(c || S.char); },
  pauseGame: pauseGame,
  resumeGame: resumeGame,
  toSelect: toSelect,
  openAch: openAchPanel,
  closeAch: closeAchPanel,
  turnAchPage: turnAchPage,
  isSkinUnlocked: isSkinUnlocked,
  equipSkin: equipSkin,
  achCur: achCur,
  achUnlockedCount: achUnlockedCount,
  nextNightGap: nextNightGap,
  snapshotPrefs: snapshotPrefs,
  restorePrefs: restorePrefs,
  setSaveHook: setSaveHook,
  setFont: setFontFamily,
  isSpritesReady: function () { return SPR_READY; }
};
