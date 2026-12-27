const module = {exports:{}};
(function (tt, dy) {
if (!dy) throw new Error('[dy] 请通过互动内容入口加载此模块');
return function () {
var __douyinInteractBridgeEnv = {win:window, loadDetail:fn=>fn()};
(function (__douyinInteractBridgeWin, __douyinInteractBridgeLoadDetail) {
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __export = (target, all) => {
  for (var name2 in all)
    __defProp(target, name2, { get: all[name2], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

// chunk-TKYWJPBU.js
var chunk_TKYWJPBU_exports = {};
__export(chunk_TKYWJPBU_exports, {
  TAU: () => TAU,
  Trail: () => Trail,
  achievements: () => achievements,
  airLens: () => airLens,
  anchors: () => anchors,
  animals: () => animals,
  arches: () => arches,
  bench: () => bench,
  blank: () => blank,
  book: () => book,
  chestBed: () => chestBed,
  chests: () => chests,
  chimes: () => chimes,
  clamp: () => clamp,
  clearSolids: () => clearSolids,
  deckAt: () => deckAt,
  ellipsoid: () => ellipsoid,
  floorAt: () => floorAt,
  freeRadius: () => freeRadius,
  games: () => games,
  goal: () => goal,
  ground: () => ground,
  grove: () => grove,
  height: () => height,
  hoops: () => hoops,
  leaves: () => leaves,
  letters: () => letters,
  mat: () => mat,
  mbtiOutfits: () => mbtiOutfits,
  memories: () => memories,
  memory: () => memory,
  merge: () => merge,
  metric: () => metric,
  obstacles: () => obstacles,
  paint: () => paint,
  panel: () => panel,
  path: () => path,
  placesToVisit: () => placesToVisit,
  pointOf: () => pointOf,
  preloadAlbum: () => preloadAlbum,
  probe: () => probe,
  progress: () => progress,
  recalc: () => recalc,
  resetGarden: () => resetGarden,
  restore: () => restore,
  river: () => river,
  rng: () => rng,
  sailVolume: () => sailVolume,
  setMoving: () => setMoving,
  skyY: () => skyY,
  smooth: () => smooth,
  solid: () => solid,
  spots: () => spots,
  stakes: () => stakes,
  stars: () => stars,
  stones: () => stones,
  summit: () => summit,
  surfaceAt: () => surfaceAt,
  uiLayout: () => uiLayout,
  wall: () => wall,
  wind: () => wind
});
module.exports = __toCommonJS(chunk_TKYWJPBU_exports);
var TAU = Math.PI * 2;
var clamp = (a, b, c) => Math.min(c, Math.max(a, b));
var smooth = (x) => {
  const k = clamp(x, 0, 1);
  return k * k * (3 - 2 * k);
};
var river = (x) => -12 + 2.6 * Math.sin(x * 0.126);
var path = (z) => Math.sin((z + 12) * 0.23) * 0.67;
var stream = (x, z) => Math.abs(z - river(x));
var brook = (z) => -40.8 + 1.2 * Math.sin((z - 29) * 0.49);
var shore = (x, z) => Math.hypot(x, z + 2) + 2 * Math.sin(0.23 * z) + Math.sin(0.27 * x);
function ground(x, z) {
  const h = 1.25 + 0.72 * Math.cos(0.183 * x + 0.075 * z) + 0.65 * Math.sin(0.26 * z - 0.13 * x) + 0.26 * Math.sin(x * 0.38 + 0.32 * z) + 4.9 * Math.exp(-((x - 22) ** 2 + (z - 17) ** 2) / 93) + 5.7 * Math.exp(-((x + 24) ** 2 + (z + 23) ** 2) / 102) + 3.2 * Math.exp(-((x - 17) ** 2 + (z + 24) ** 2) / 115) + 2.3 * Math.exp(-((x + 12) ** 2 + (z - 20) ** 2) / 48) + 2.8 * Math.exp(-((x - 42) ** 2 + (z + 25) ** 2) / 120) + 3.6 * Math.exp(-((x + 40) ** 2 + (z - 30) ** 2) / 150) + 2.5 * Math.exp(-((x + 42) ** 2 + (z + 36) ** 2) / 130);
  const flat = smooth((Math.hypot(x, z - 6.8) - 2) / 6);
  let raw = h * flat + 2.15 * (1 - flat);
  const blend = (v, k) => {
    raw += (v - raw) * smooth(k);
  };
  const beach = Math.hypot(x - 49, (z + 24) * 1.15);
  blend(0.22 + 0.065 * Math.sin(x * 1.6 + z * 0.38), (14 - beach) / 5);
  blend(-0.89, (x - 44.7 + 0.77 * Math.sin(z * 0.83)) / 2.8 * smooth((11 - Math.abs(z + 25)) / 4));
  blend(-1.2, (5.9 - Math.abs(z + 26)) / 2 * smooth((x - 46) / 3));
  blend(3.4 + 0.18 * Math.sin(x * 0.5 + z * 0.32), (12 - Math.hypot(x - 38, z - 31)) / 5);
  blend(2.28 + 0.07 * Math.sin(x + z * 0.7), (12 - Math.hypot(x + 31, z - 34)) / 5);
  blend(0.4 + (Math.abs(x - brook(z)) - 2) * 0.22, (9 - Math.abs(x + 40)) / 4 * smooth((17 - Math.abs(z - 30)) / 5));
  blend(-0.68, (2.4 - Math.abs(x - brook(z))) / 1.4 * smooth((15 - Math.abs(z - 30)) / 3));
  blend(3.2, (10 - Math.hypot(x + 42, z + 36)) / 6);
  const bank = smooth((stream(x, z) - 1.45) / 3.8), coast = smooth((64 - shore(x, z)) / 6);
  return (-0.78 + (raw + 0.78) * bank) * coast - 2.45 * (1 - coast);
}
function deckAt(z) {
  const index = clamp(Math.floor((z + 18) / 0.6), 0, 19), a = -6 + index * 0.6;
  return 2.15 - 0.047 * (a * a + (z + 12 - a) * (2 * a + 0.6));
}
function floorAt(x, z) {
  if (Math.abs(x) < 1.98 && Math.abs(z + 12) < 6) {
    return Math.max(ground(x, z), deckAt(z));
  }
  return Math.max(0.01, ground(x, z));
}
var anchors = [[-2.23, 2.6, "\u98CE\u8F66\u5761"], [-2.85, -19.2, "\u56DE\u97F3\u5EAD"], [-23, -24, "\u4E91\u4E0A\u6811"], [22, 17, "\u65E5\u843D\u53F0"], [-17, 19, "\u84B2\u516C\u82F1\u6E7E"]];
var chests = [[1.12, -0.5], [0, -28], [-28, -20], [24, 18], [-15, 22], [31, -20], [9, 29], [-29, 0]];
var stones = [[-3.6, -22.5, "\u4E00"], [0.3, -25.3, "\u4E8C"], [3.7, -22.5, "\u4E09"]];
var stars = [[0, 5.05], [0.43, -4.9], [-0.06, -11.8], [0.25, -16.2], [-4, -19.5], [6, -24], [10, -30], [21, -25], [26, -20], [27, -9], [19, -3], [17, 6], [20, 12], [23, 21], [13, 26], [1, 31], [-10, 25], [-18, 16], [-24, 10], [-33, 2], [-26, -4], [-17, -10], [-23, -18], [-26, -26], [-15, -31], [-5, -32], [-14, 4], [-7, -3], [9, 6], [4, 16]];
var styles = ["\u539F\u91CE", "\u65B0\u82BD", "\u96CF\u83CA\u82B1\u73AF", "\u871C\u7CD6\u738B\u51A0", "\u661F\u591C\u5C16\u5E3D", "\u98DE\u884C\u955C", "\u8393\u679C\u8774\u8776\u7ED3", "\u6708\u5149\u82B1\u51A0", "\u661F\u591C\u7ED2\u5E3D", "\u6D77\u76D0\u8D1D\u96F7\u5E3D", "\u6696\u9633\u82B1\u51A0", "\u6D6E\u4E91\u7ED2\u5E3D", "\u6DF1\u6D77\u8D1D\u96F7\u5E3D", "\u8393\u679C\u82B1\u51A0", "\u6A58\u5B50\u7ED2\u5E3D", "\u5F69\u8679\u51A0\u5195", "\u6D77\u98CE\u8D1D\u96F7\u5E3D", "\u5C71\u8336\u51A0\u5195", "\u9752\u82F9\u679C\u7ED2\u5E3D", "\u6817\u5B50\u8D1D\u96F7\u5E3D", "\u5411\u65E5\u8475\u82B1\u51A0", "\u6EAA\u8C37\u51A0\u5195", "\u751C\u6A59\u8D1D\u96F7\u5E3D"];
var needs = ["\u521D\u59CB\u88C5\u626E", "\u62FE\u53D6\u661F\u5C51", "\u70B9\u4EAE\u98CE\u94C3", "\u6253\u5F00\u5B9D\u7BB1", "\u89E3\u5F00\u77F3\u9635", "\u6ED1\u7FD4 3 \u79D2", "\u5171\u9E23 3 \u6B21", ...styles.slice(7).map(() => "\u6027\u683C\u6D4B\u8BD5\u89E3\u9501")];
var wind = [-8.2, -26.8, "\u98CE\u4E4B\u6CC9"];
var summit = [-23, -35, "\u4E91\u7B3A\u5C9B"];
var skyY = 12.9;
var letters = [[0, -11.85, "\u6865\u4E0A\u7684\u82B1\u7B3A"], [-18.7, 22.5, "\u6D77\u8FB9\u7684\u4FE1"], [23, 12.8, "\u843D\u65E5\u7684\u4FE1"], [8.4, -32, "\u677E\u6797\u7684\u4FE1"]];
var notes = [
  ["\u4E00\u8D77\u53BB\u515C\u98CE", "\u5C0F\u767D", "\u6211\u60F3\u4E00\u4E2A\u4EBA\u53BB\u515C\u98CE\u3002", "\u5C0F\u9E21\u6BDB", "\u90A3\u4F60\u600E\u4E48\u8FD8\u7275\u7740\u6211\uFF1F", "\u5C0F\u767D", "\u6015\u4F60\u4E00\u4E2A\u4EBA\u5F85\u7740\u5440\u3002"],
  ["\u9001\u4F60\u4E00\u6735\u82B1", "\u5C0F\u767D", "\u8FD9\u6735\u82B1\uFF0C\u8DEF\u4E0A\u6361\u7684\u3002", "\u5C0F\u9E21\u6BDB", "\u90A3\u4F60\u8DD1\u56DE\u6865\u5934\u4E09\u6B21\u5E72\u561B\uFF1F", "\u5C0F\u767D", "\u6311\u4E00\u6735\u6700\u50CF\u4F60\u7684\u3002"],
  ["\u98CE\u91CC\u7684\u7EA6\u5B9A", "\u5C0F\u767D", "\u98CE\u8FD9\u4E48\u5927\uFF0C\u4F60\u542C\u5F97\u89C1\u6211\u5417\uFF1F", "\u5C0F\u9E21\u6BDB", "\u4F60\u558A\u4E00\u58F0\uFF0C\u6211\u5C31\u56DE\u4E24\u58F0\u3002", "\u5C0F\u767D", "\u90A3\u6211\u53EF\u8981\u4E00\u76F4\u558A\u5566\u3002"],
  ["\u4E91\u6D77\u4E5F\u4E00\u8D77\u8D70", "\u5C0F\u9E21\u6BDB", "\u660E\u5929\u8FD8\u60F3\u4E00\u4E2A\u4EBA\u51FA\u95E8\u5417\uFF1F", "\u5C0F\u767D", "\u55EF\u3002\u8FD8\u5E26\u4E0A\u4F60\u3002", "\u5C0F\u9E21\u6BDB", "\u4F60\u5728\uFF0C\u5F80\u54EA\u513F\u8D70\u6211\u90FD\u4E50\u610F\u3002"]
];
var terrainGrid = new Float32Array(185 * 185).fill(NaN);
function grid(ix, iz) {
  const n = ix + 92 + (iz + 92) * 185;
  if (ix < -92 || ix > 92 || iz < -92 || iz > 92) return ground(ix * 128 / 184, iz * 128 / 184);
  if (Number.isNaN(terrainGrid[n])) terrainGrid[n] = ground(ix * 128 / 184, iz * 128 / 184);
  return terrainGrid[n];
}
function surfaceAt(x, z, under = false) {
  const step = 128 / 184, i = Math.floor(x / step), j = Math.floor(z / step), l = i * step, k = j * step;
  const u = (x - l) / step, v = (z - k) / step;
  let y = u + v <= 1 ? grid(i, j) * (1 - u - v) + grid(i + 1, j) * u + grid(i, j + 1) * v : grid(i + 1, j + 1) * (u + v - 1) + grid(i, j + 1) * (1 - u) + grid(i + 1, j) * (1 - v);
  if (!under && Math.abs(x) < 1.89 && Math.abs(z + 12) < 6) y = Math.max(y, deckAt(z));
  if (Math.abs(z - 30) < 0.78 && Math.abs(x + 40.3) < 3.88) y = Math.max(y, 0.68 - 0.023 * (x + 40.3) ** 2);
  return Math.max(2e-3, y);
}
var pawRadius = 0.56;
var obstacles = [];
var arches = [[0, -30, 1], [-15.6, -26, 0.6], [29, -13, 0.64], [-10, 26, 0.7]];
function wall(x, z, r, h, type, canopy = 0, base2 = 0) {
  const y = surfaceAt(x, z);
  obstacles.push([x, z, r, y + h, type, canopy, base2 + y]);
}
wall(-31, 37.25, 2.12, 4.77, "house");
wall(-44.5, -38.5, 1.28, 7.45, "tower");
wall(6.65, -4, 2, 7.84, "mill");
for (const [x, z] of [[-10, -4.3], [-14.49, -6.5], [14, -25], [-21, 14], [18, 17]]) {
  const y = Math.max(ground(x, z + 2.08) + 0.037, ground(x, z), ground(x + 1.59, z + 1.38) - 0.132, ground(x - 1.59, z + 1.38) - 0.132);
  obstacles.push([x, z, 1.66, y + 3.55, "cottage", 1.94, y]);
}
for (const [x, z, k] of arches) for (const side of [-1, 1]) {
  wall(x + side * 3.21 * k, z, 0.805 * k, 4.15 * k, "arch");
}
for (const [x, z] of anchors) wall(x, z, 0.68, 1.92, "bell");
function chestBed(x, z) {
  let low = Infinity, high = -Infinity;
  for (let i = -3; i <= 3; i++) for (let j = -2; j <= 2; j++) {
    const y = surfaceAt(x + i * 0.181, z + j * 0.194);
    low = Math.min(low, y);
    high = Math.max(high, y);
  }
  return { base: low - 0.094, top: high + 0.057 };
}
for (const [x, z] of chests) wall(x, z, 0.57, chestBed(x, z).top - surfaceAt(x, z) + 1.32, "chest");
for (const [x, z] of stones) wall(x, z, 0.645, 2.86, "stone");
for (const j of [-1, 1]) {
  for (let n = 0; n < 40; n++) {
    const z = -17.85 + n * 0.3;
    obstacles.push([1.84 * j, z, 0.167, deckAt(z) + 0.65, "rail"]);
  }
  for (let n = 0; n < 7; n++) {
    const z = -17.1 + n * 1.8;
    obstacles.push([1.82 * j, z, 0.236, deckAt(z) + (n % 2 ? 0.86 : 1.56), "lamp"]);
  }
  for (let n = 0; n <= 36; n++) {
    const z = 4.6 - n * 0.34, x = j * (3.3 + Math.sin(0.29 * z) * 0.23);
    wall(x, z, 0.1, 0.922, "fence");
  }
}
var fixed = obstacles.length;
function resetGarden() {
  obstacles.length = fixed;
}
var stakes = [-1, 1].map((j) => [summit[0] - 2.91 + j * 1.71, summit[1] - 1.87 - j * 1.31, 0.16, skyY + 3.33, "flag"]);
function freeRadius(x, z, high = false, cap = 2) {
  let r = cap;
  for (const o of high ? stakes : obstacles) {
    const d = r + o[2], dx = x - o[0], dz = z - o[1];
    if (Math.abs(dx) < d && Math.abs(dz) < d) r = Math.min(r, Math.hypot(dx, dz) - o[2]);
  }
  return r;
}
var metric = (p, b) => Math.hypot(p.x - b[0], p.z - b[1]);
function rng(seed) {
  return () => (seed = Math.imul(1664525, seed) + 1013904223 >>> 0) / 4294967296;
}
var expansionRegions = [
  { id: "bay", name: "\u851A\u84DD\u6D77\u6E7E", x: 44, z: -24, kind: "coast", story: "\u628A\u8D1D\u58F3\u8D34\u5728\u8033\u8FB9\uFF0C\u542C\u4E00\u542C\u6D77\u7684\u56DE\u4FE1" },
  { id: "sunflower", name: "\u5411\u65E5\u8475\u82B1\u6D77", x: 37, z: 31, kind: "flower", story: "\u6BCF\u4E00\u6735\u82B1\u90FD\u66FF\u670B\u53CB\u7559\u7740\u4E00\u70B9\u9633\u5149" },
  { id: "creek", name: "\u6797\u95F4\u6EAA\u8C37", x: -39, z: 30, kind: "creek", story: "\u6EAA\u6C34\u628A\u6CA1\u8BF4\u5B8C\u7684\u8BDD\u9001\u8FC7\u6728\u6865" },
  { id: "lighthouse", name: "\u98CE\u4E4B\u706F\u5854", x: -43, z: -37, kind: "summit", story: "\u98CE\u628A\u4E24\u53EA\u5C0F\u72D7\u7684\u613F\u671B\u5439\u5230\u540C\u4E00\u76CF\u706F\u4E0B" },
  { id: "home", name: "\u5C0F\u72D7\u4E4B\u5BB6", x: -31, z: 34, kind: "home", story: "\u8FD9\u91CC\u6C38\u8FDC\u6709\u4E00\u76CF\u706F\u4E3A\u4F60\u7559\u7740" },
  { id: "camp", name: "\u677E\u6797\u91CE\u8425\u5730", x: -27, z: 27, kind: "camp", story: "\u628A\u6BEF\u5B50\u94FA\u597D\uFF0C\u4ECA\u665A\u4E00\u8D77\u770B\u661F\u661F" }
];
var animals = [
  { id: "seal", name: "\u5C0F\u6D77\u8C79", kind: "seal", x: 44.65, z: -22.3, region: "bay", keepsake: "\u6D77\u8FB9\u8D1D\u58F3", sound: "seal" },
  { id: "rabbit", name: "\u82B1\u5761\u5C0F\u5154", kind: "rabbit", x: 36, z: 30, region: "sunflower", keepsake: "\u67D4\u8F6F\u82B1\u74E3", sound: "rabbit" },
  { id: "duck", name: "\u6EAA\u8C37\u5C0F\u9E2D", kind: "duck", x: -40.9, z: 28.4, region: "creek", keepsake: "\u5C0F\u9E2D\u7FBD\u6BDB", sound: "duck" },
  { id: "gull", name: "\u767D\u7FC5\u6D77\u9E25", kind: "gull", x: 45.3, z: -28.6, region: "bay", keepsake: "\u6D77\u98CE\u7FBD\u6BDB", sound: "gull" },
  { id: "hedgehog", name: "\u62B1\u677E\u679C\u7684\u5C0F\u523A\u732C", kind: "hedgehog", x: -28.1, z: 27, region: "camp", keepsake: "\u677E\u679C\u5FBD\u7AE0", sound: "hedgehog" },
  { id: "cat", name: "\u5C4B\u6A90\u5C0F\u732B", kind: "cat", x: -33.65, z: 33.4, region: "home", keepsake: "\u5348\u7761\u94C3\u94DB", sound: "cat" }
];
var games = [
  { id: "rings", name: "\u98CE\u73AF\u6ED1\u7FD4\u6311\u6218", region: "lighthouse", x: -40, z: -34, icon: "\u25CB", goal: "\u8FDE\u7EED\u7A7F\u8D8A 8 \u679A\u98CE\u73AF", reward: "\u98CE\u4E4B\u62AB\u98CE" },
  { id: "fishing", name: "\u6D77\u8FB9\u5782\u9493", region: "bay", x: 43, z: -26, icon: "~", goal: "\u6D6E\u6F02\u4E00\u6C89\u5C31\u6536\u7AFF\uFF0C\u5E26\u56DE\u4E24\u4EF6\u793C\u7269", reward: "\u74F6\u4E2D\u4FE1" },
  { id: "treasure", name: "\u6D77\u6EE9\u5BFB\u5B9D", region: "bay", x: 43, z: -19, icon: "\u2605", goal: "\u8DDF\u7740\u7F57\u76D8\u627E\u5230 3 \u4EF6\u5B9D\u7269", reward: "\u8D1D\u58F3\u76F8\u6846" },
  { id: "ball", name: "\u5C0F\u72D7\u9876\u7403\u8FDB\u95E8", region: "sunflower", x: 39, z: 30, icon: "\u25CF", goal: "\u628A\u5706\u7403\u63A8\u5165\u6728\u95E8", reward: "\u5F69\u8272\u5730\u6BEF" },
  { id: "bells", name: "\u56DE\u97F3\u77F3\u67F1\u4E0E\u98CE\u94C3", region: "creek", x: -36.3, z: 29, icon: "\u266B", goal: "\u6309\u63D0\u793A\u5B8C\u6210 4 \u97F3\u65CB\u5F8B", reward: "\u98CE\u94C3\u706F" },
  { id: "hide", name: "\u8FFD\u9010\u8367\u5149\u8776", region: "camp", x: -25, z: 25, icon: "\u2606", goal: "\u8FFD\u4E0A\u5E76\u8F7B\u89E6\u4E09\u53EA\u8367\u5149\u8776", reward: "\u82B1\u73AF\u6302\u4EF6" }
];
var keepsakes = [
  ["\u6D77\u8FB9\u8D1D\u58F3", "\u851A\u84DD\u6D77\u6E7E", "\u5C0F\u6D77\u8C79\u628A\u6700\u5706\u7684\u4E00\u679A\u63A8\u5230\u6211\u7684\u722A\u8FB9\u3002"],
  ["\u67D4\u8F6F\u82B1\u74E3", "\u5411\u65E5\u8475\u82B1\u6D77", "\u5C0F\u5154\u8BF4\uFF0C\u82B1\u74E3\u843D\u4E0B\u65F6\u4E5F\u8981\u8BB0\u5F97\u62AC\u5934\u3002"],
  ["\u5C0F\u9E2D\u7FBD\u6BDB", "\u6797\u95F4\u6EAA\u8C37", "\u6EAA\u6C34\u628A\u4E00\u6839\u7FBD\u6BDB\u9001\u6765\uFF0C\u50CF\u4E00\u5C01\u8F7B\u8F7B\u7684\u4FE1\u3002"],
  ["\u6D77\u98CE\u7FBD\u6BDB", "\u851A\u84DD\u6D77\u6E7E", "\u6D77\u9E25\u7ED5\u4E86\u4E09\u5708\uFF0C\u628A\u98CE\u4E5F\u88C5\u8FDB\u4E86\u53E3\u888B\u3002"],
  ["\u677E\u679C\u5FBD\u7AE0", "\u677E\u6797\u91CE\u8425\u5730", "\u523A\u732C\u62B1\u7740\u677E\u679C\u8D70\u5F97\u5F88\u6162\uFF0C\u5374\u6CA1\u6709\u9519\u8FC7\u661F\u5149\u3002"],
  ["\u5348\u7761\u94C3\u94DB", "\u5C0F\u72D7\u4E4B\u5BB6", "\u5C4B\u6A90\u4E0B\u7684\u5C0F\u732B\u6253\u7740\u547C\u565C\uFF0C\u94C3\u94DB\u66FF\u5B83\u8BF4\u665A\u5B89\u3002"],
  ["\u74F6\u4E2D\u4FE1", "\u6D77\u8FB9\u5782\u9493", "\u6F6E\u6C34\u628A\u6CA1\u5BC4\u51FA\u7684\u90A3\u53E5\u8BDD\u9001\u5230\u5CB8\u4E0A\u3002"],
  ["\u98CE\u4E4B\u62AB\u98CE", "\u98CE\u73AF\u6ED1\u7FD4\u6311\u6218", "\u7A7F\u8FC7\u98CE\u73AF\u4EE5\u540E\uFF0C\u8033\u6735\u4F1A\u8BB0\u4F4F\u5929\u7A7A\u7684\u5F62\u72B6\u3002"],
  ["\u5F69\u8272\u5730\u6BEF", "\u5C0F\u72D7\u9876\u7403\u8FDB\u95E8", "\u7403\u6EDA\u8FDB\u95E8\u7684\u90A3\u4E00\u523B\uFF0C\u6574\u7247\u82B1\u6D77\u90FD\u5728\u9F13\u638C\u3002"],
  ["\u98CE\u94C3\u706F", "\u56DE\u97F3\u77F3\u67F1\u4E0E\u98CE\u94C3", "\u56DB\u4E2A\u97F3\u7B26\u5408\u5728\u4E00\u8D77\uFF0C\u50CF\u4E24\u53EA\u5C0F\u72D7\u7684\u811A\u6B65\u3002"],
  ["\u82B1\u73AF\u6302\u4EF6", "\u8FFD\u9010\u8367\u5149\u8776", "\u8367\u5149\u8776\u505C\u5728\u82B1\u73AF\u4E0A\uFF0C\u966A\u6211\u8D70\u56DE\u8425\u5730\u3002"],
  ["\u8D1D\u58F3\u76F8\u6846", "\u6D77\u6EE9\u5BFB\u5B9D", "\u4E09\u4E2A\u5C0F\u6C99\u5751\u8FDE\u6210\u4E00\u9897\u6B6A\u6B6A\u7684\u5FC3\uFF0C\u521A\u597D\u88C5\u4E0B\u6211\u4EEC\u3002"],
  ["\u95E8\u94C3\u4E1D\u5E26", "\u98CE\u8F66\u5761", "\u90A3\u4E2A\u603B\u89E3\u4E0D\u5F00\u7684\u7ED3\uFF0C\u4ECA\u5929\u6211\u60F3\u591A\u7559\u4E00\u4F1A\u513F\u3002"],
  ["\u6E7F\u4E86\u89D2\u7684\u82B1\u7B3A", "\u77F3\u6865", "\u6865\u90A3\u5934\uFF0C\u6709\u53EA\u5C0F\u72D7\u66FF\u6211\u6342\u7740\u4E00\u53E5\u5BF9\u4E0D\u8D77\u3002"],
  ["\u5C0F\u5C4B\u94A5\u5319", "\u5C0F\u72D7\u4E4B\u5BB6", "\u6211\u4E00\u8F6C\u94A5\u5319\uFF0C\u4E24\u53EA\u5C3E\u5DF4\u5C31\u540C\u65F6\u6447\u8D77\u6765\u4E86\u3002"],
  ["\u5BF9\u676F", "\u677E\u6797\u91CE\u8425\u5730", "\u6211\u90A3\u53EA\u7F3A\u4E86\u4E2A\u89D2\u3002\u5B83\u6BCF\u6B21\u90FD\u628A\u597D\u7684\u63A8\u7ED9\u6211\u3002"],
  ["\u4E91\u6D77\u660E\u4FE1\u7247", "\u4E91\u7B3A\u5C9B", "\u4E91\u4F1A\u98D8\u8D70\uFF0C\u80CC\u9762\u6B6A\u6B6A\u626D\u626D\u7684\u5B57\u7559\u4E0B\u6765\u5566\u3002"],
  ["\u5C0F\u793C\u76D2", "\u661F\u591C\u5B9D\u7BB1", "\u6253\u5F00\u4EE5\u540E\u5C31\u4E00\u5F20\u7EB8\uFF0C\u4E0A\u9762\u5199\u7740\u4ECA\u5929\u4E5F\u966A\u4F60\u3002"]
];
var mbtiQuestions = [
  ["\u4E0B\u96E8\u5566\uFF0C\u6211\u60F3\u53BB\u54EA\u91CC\u8EB2\u4E00\u8EB2\uFF1F", "\u7A9D\u8FDB\u6211\u7684\u5C0F\u6BEF\u5B50", "\u53BB\u627E\u670B\u53CB\u8E29\u6C34", "IE"],
  ["\u5C0F\u8DEF\u5206\u5C94\uFF0C\u6211\u628A\u9F3B\u5B50\u51D1\u8FC7\u53BB\u3002", "\u627E\u627E\u5730\u4E0A\u7684\u722A\u5370", "\u731C\u98CE\u4F1A\u628A\u6211\u5E26\u53BB\u54EA\u513F", "SN"],
  ["\u670B\u53CB\u6CA1\u8D76\u4E0A\u672B\u73ED\u8239\uFF0C\u6211\u5148\u2026\u2026", "\u67E5\u67E5\u4E0B\u4E00\u73ED\u8239", "\u628A\u80A9\u8180\u501F\u7ED9\u5B83", "TF"],
  ["\u660E\u5929\u53BB\u770B\u6D77\uFF0C\u6211\u4ECA\u665A\u4F1A\u2026\u2026", "\u88C5\u597D\u6C34\u58F6\u548C\u996D\u56E2", "\u9192\u4E86\u518D\u770B\u5929\u6C14", "JP"],
  ["\u91CE\u9910\u6563\u573A\u4E86\uFF0C\u6211\u8FD8\u60F3\u2026\u2026", "\u5B89\u9759\u5730\u6570\u661F\u661F", "\u62DB\u547C\u5927\u5BB6\u73A9\u9876\u7403", "IE"],
  ["\u6211\u6700\u60F3\u85CF\u8FDB\u4FE1\u5C01\u7684\u662F\u2026\u2026", "\u6652\u5E72\u7684\u82B1\u74E3", "\u6211\u68A6\u5230\u7684\u82B1\u56ED", "SN"],
  ["\u5B83\u628A\u6211\u7684\u997C\u5E72\u78B0\u6389\u4E86\u3002", "\u5546\u91CF\u5206\u4E00\u5757\u65B0\u7684", "\u5148\u628A\u5B83\u54C4\u5F00\u5FC3", "TF"],
  ["\u56DE\u5BB6\u7684\u8DEF\u4E0A\u98D8\u6765\u70E4\u6817\u5B50\u9999\u3002", "\u4E0B\u6B21\u518D\u6765\uFF0C\u5148\u56DE\u5BB6", "\u8F6C\u4E2A\u5F2F\u5C31\u80FD\u5403\u5230", "JP"]
];
var codes = ["INFP", "INFJ", "ISFP", "ISFJ", "INTP", "INTJ", "ENFP", "ENFJ", "ESFP", "ESTP", "ENTJ", "ENTP", "ISTJ", "ESTJ", "ISTP", "ESFJ"];
var titles = ["\u7ED9\u6708\u4EAE\u5199\u4FE1\u7684\u4EBA", "\u591C\u8DEF\u5F15\u706F\u5458", "\u6D77\u8FB9\u753B\u5BB6", "\u88AB\u7A9D\u5B88\u62A4\u8005", "\u4E91\u6735\u7814\u7A76\u5458", "\u8FDC\u822A\u9886\u961F", "\u5FEB\u4E50\u53D1\u82BD\u5E08", "\u62E5\u62B1\u6536\u85CF\u5BB6", "\u91CE\u9910\u4E3B\u6301\u4EBA", "\u6D6A\u5C16\u63A2\u9669\u5BB6", "\u5C71\u8DEF\u5F00\u62D3\u8005", "\u70B9\u5B50\u5927\u738B", "\u5C0F\u4E8B\u8BB0\u5FC6\u5B98", "\u82B1\u56ED\u7BA1\u7406\u5458", "\u6728\u6865\u4FEE\u7406\u5E08", "\u5206\u4EAB\u751C\u6A59\u7684\u4EBA"];
var palette = [11704558, 5406145, 5813935, 15577957, 9157336, 3826583, 15562134, 16096088, 15243223, 3448495, 13786710, 8895337, 10318164, 16760877, 6601350, 16613450];
var mbtiOutfits = Object.fromEntries(codes.map((code, i) => [code, {
  code,
  name: styles[i + 7],
  title: titles[i],
  index: i + 7,
  color: palette[i],
  line: ["\u6211\u6536\u597D\u4E86\u4F60\u7684\u6084\u6084\u8BDD\uFF0C\u8FDE\u6708\u4EAE\u4E5F\u4E0D\u544A\u8BC9\u3002", "\u4F60\u8BF4\u522B\u7B49\u3002\u6211\u628A\u706F\u7559\u5230\u6700\u540E\u4E00\u73ED\u8239\u3002", "\u6211\u753B\u4E86\u6574\u7247\u6D77\uFF0C\u5728\u6700\u4EAE\u7684\u5730\u65B9\u70B9\u4E0A\u4F60\u3002", "\u6BCF\u6B21\u90FD\u591A\u6652\u4E00\u6761\u88AB\u5B50\uFF0C\u4E07\u4E00\u4F60\u6765\u5462\u3002", "\u8FD9\u6735\u4E91\u4E3A\u4EC0\u4E48\u50CF\u4F60\uFF1F\u6211\u60F3\u4E86\u4E00\u6574\u5929\u3002", "\u8DEF\u6211\u67E5\u8FC7\u4E86\uFF0C\u6CBF\u9014\u6709\u4E09\u5BB6\u4F60\u7231\u7684\u9762\u5305\u5E97\u3002", "\u4F60\u7B11\u4E86\u4E00\u4E0B\uFF0C\u6211\u7684\u5C3E\u5DF4\u5FD9\u4E86\u4E00\u4E0B\u5348\u3002", "\u6211\u80FD\u542C\u89C1\u4F60\u8BF4\u6CA1\u4E8B\u65F6\uFF0C\u5C0F\u5C0F\u7684\u53F9\u6C14\u58F0\u3002", "\u591A\u5E26\u4E00\u4EFD\u96F6\u98DF\uFF0C\u5C31\u80FD\u591A\u4EA4\u4E00\u4E2A\u670B\u53CB\u3002", "\u4F60\u60F3\u53BB\u8FDC\u4E00\u70B9\uFF1F\u597D\uFF0C\u6211\u5148\u66FF\u4F60\u8BD5\u8BD5\u6C34\u3002", "\u5C71\u518D\u9AD8\u4E5F\u6162\u6162\u722C\uFF0C\u6211\u628A\u6700\u540E\u4E00\u6B65\u7559\u7ED9\u4F60\u3002", "\u8981\u662F\u98CE\u4E5F\u80FD\u6253\u5305\uFF0C\u6211\u5148\u5BC4\u4F60\u4E00\u53E3\u6625\u5929\u3002", "\u6211\u8BB0\u5F97\u4F60\u7684\u676F\u5B50\uFF0C\u8981\u7559\u4E00\u6307\u624D\u4E0D\u70EB\u3002", "\u6211\u7ED9\u6BCF\u6735\u82B1\u90FD\u6D47\u4E86\u6C34\uFF0C\u4E5F\u7ED9\u4F60\u5012\u4E86\u4E00\u676F\u3002", "\u6211\u628A\u6643\u7684\u90A3\u5757\u6728\u677F\u4FEE\u597D\uFF0C\u4F60\u53EF\u4EE5\u653E\u5FC3\u8DF3\u3002", "\u751C\u7684\u90A3\u534A\u7ED9\u4F60\uFF0C\u9178\u7684\u90A3\u534A\u6211\u4EEC\u4E00\u8D77\u76B1\u7709\u3002"][i]
}]));
function testResult(answers) {
  return ["IE", "SN", "TF", "JP"].map((pair, i) => {
    const sum = answers[i] + answers[i + 4];
    return pair[sum === 1 ? answers[i] : sum / 2];
  }).join("");
}
var achievements = [
  ["\u7B2C\u4E00\u6B21\u51FA\u53D1", 1, "\u8FFD\u98CE\u5C0F\u72D7"],
  ["\u770B\u89C1\u851A\u84DD\u6D77\u6E7E", 1, "\u6D77\u8FB9\u62FE\u5149\u8005"],
  ["\u767B\u4E0A\u5411\u65E5\u8475\u9AD8\u5761", 1, "\u5411\u9633\u7684\u8033\u6735"],
  ["\u8D70\u8FC7\u6797\u95F4\u6EAA\u8C37", 1, "\u6EAA\u6C34\u6765\u5BA2"],
  ["\u70B9\u4EAE\u98CE\u4E4B\u706F\u5854", 1, "\u591C\u822A\u5458"],
  ["\u9047\u89C1\u52A8\u7269\u670B\u53CB", 6, "\u7A97\u53F0\u7EFF\u690D"],
  ["\u548C\u6D77\u8C79\u6253\u62DB\u547C", 1, "\u6D77\u8FB9\u8D1D\u58F3"],
  ["\u7A7F\u8FC7\u516B\u679A\u98CE\u73AF", 1, "\u98CE\u4E4B\u62AB\u98CE"],
  ["\u6D6E\u6F02\u4E0B\u7684\u79D8\u5BC6", 1, "\u74F6\u4E2D\u4FE1"],
  ["\u6C99\u6EE9\u85CF\u5B9D\u56FE", 1, "\u8D1D\u58F3\u76F8\u6846"],
  ["\u628A\u7403\u9876\u8FDB\u6728\u95E8", 1, "\u5F69\u8272\u5730\u6BEF"],
  ["\u542C\u61C2\u98CE\u94C3\u6697\u53F7", 1, "\u98CE\u94C3\u706F"],
  ["\u8FFD\u5230\u8367\u5149\u8776", 1, "\u82B1\u73AF\u6302\u4EF6"],
  ["\u6211\u7684\u5C0F\u72D7\u6027\u683C", 8, "\u4E13\u5C5E\u5E3D\u9970"],
  ["\u7A7F\u4E0A\u4E2A\u6027\u88C5\u626E", 1, "\u7A7F\u642D\u5C0F\u80FD\u624B"],
  ["\u5E03\u7F6E\u4E09\u5904\u89D2\u843D", 3, "\u5C0F\u5C0F\u8BBE\u8BA1\u5E08"],
  ["\u6302\u8D77\u7B2C\u4E00\u5F20\u76F8\u7247", 1, "\u76F8\u6846\u5B88\u62A4\u8005"],
  ["\u88C5\u6EE1\u4E09\u53EA\u76F8\u6846", 3, "\u56DE\u5FC6\u4FDD\u7BA1\u5458"],
  ["\u62CD\u4E0B\u5341\u5F20\u7167\u7247", 10, "\u65C5\u884C\u6444\u5F71\u5E08"],
  ["\u98DE\u884C\u4E00\u767E\u7C73", 100, "\u4E91\u7AEF\u65C5\u5BA2"],
  ["\u4E24\u53EA\u5C0F\u72D7\u7684\u91CD\u9022", 1, "\u53CC\u4EBA\u6C99\u53D1"],
  ["\u8BFB\u5B8C\u4E00\u6761\u6545\u4E8B\u7EBF", 18, "\u665A\u5B89\u8BFB\u8005"],
  ["\u6536\u9F50\u7EAA\u5FF5\u7269", keepsakes.length, "\u73CD\u85CF\u5BB6"],
  ["\u63A8\u5F00\u5BB6\u95E8", 1, "\u5C0F\u5C4B\u4E3B\u4EBA"],
  ["\u4E00\u8D77\u505A\u4E94\u4EF6\u4E8B", 5, "\u6700\u4F73\u62CD\u6863"],
  ["\u89E3\u5F00\u77F3\u9635", 3, "\u661F\u591C\u5C16\u5E3D"],
  ["\u70B9\u4EAE\u4E00\u76CF\u98CE\u94C3", 1, "\u96CF\u83CA\u82B1\u73AF"],
  ["\u96C6\u9F50\u661F\u5C51", 30, "\u661F\u5149\u6536\u85CF\u5BB6"],
  ["\u6536\u5230\u4E24\u5C01\u56DE\u4FE1", 36, "\u98CE\u94C3\u5C9B\u7684\u5BB6\u4EBA"]
];
function progress(s) {
  const regions = s.regionVisits || [], games2 = s.gamesCompleted || [], seen = s.animalsSeen || [], frames = (s.frames || []).filter((x) => x != null).length;
  const lengths = s.books.map((b) => b.choices.length);
  return [
    s.chapters > 0,
    ...["bay", "sunflower", "creek", "lighthouse"].map((id) => regions.includes(id)),
    seen.length,
    seen.includes("seal"),
    ...["rings", "fishing", "treasure", "ball", "bells", "hide"].map((id) => games2.includes(id)),
    s.mbtiAnswers.length,
    !!s.dressed,
    s.home.furniture.length,
    frames,
    frames,
    s.shotsTaken,
    Math.floor(s.airDistance),
    Math.max(...lengths) > 9,
    Math.max(...lengths),
    s.keepsakes.length,
    s.home.visited,
    s.daily.filter((i) => i >= 16).length,
    s.puzzle,
    s.anchors.length,
    s.stars.length,
    lengths[0] + lengths[1]
  ].map((n, i) => Math.min(+n || 0, achievements[i][1]));
}
var achievementFlags = (s) => progress(s).map((n, i) => n >= achievements[i][1]);
var decor = ["\u5899\u7EB8", "\u6728\u5730\u677F", "\u5730\u6BEF", "\u53CC\u4EBA\u6C99\u53D1", "\u98CE\u94C3\u706F", "\u5C0F\u72D7\u7A9D", "\u7EFF\u690D", "\u4E66\u67B6", "\u7A97\u5E18", "\u8336\u51E0"];
var variants = [["\u5976\u6CB9", "\u6D77\u76D0", "\u871C\u6843"], ["\u677E\u6728", "\u80E1\u6843", "\u6D45\u67AB"], ["\u65E0", "\u84DD\u975B", "\u5F69\u8679"], ["\u65E0", "\u8584\u8377", "\u7126\u7CD6"], ["\u65E0", "\u6696\u9EC4", "\u6C34\u84DD"], ["\u65E0", "\u4E91\u6735", "\u8393\u679C"], ["\u65E0", "\u9F9F\u80CC\u7AF9", "\u5411\u65E5\u8475"], ["\u65E0", "\u7ED8\u672C", "\u73A9\u5076"], ["\u65E0", "\u8584\u8377", "\u9E45\u9EC4"], ["\u65E0", "\u6817\u6728", "\u767D\u8721\u6728"]];
var unlocks = ["", "", "\u9876\u7403\u8FDB\u95E8", "\u91CD\u9022", "\u98CE\u94C3\u6311\u6218", "\u627E\u5230\u4E00\u4EF6\u7EAA\u5FF5\u7269", "\u9047\u89C1\u516D\u79CD\u52A8\u7269", "\u6536\u5230\u82B1\u7B3A", "\u82B1\u5761\u7559\u5FF5", "\u5B8C\u6210\u4EFB\u4E00\u6311\u6218"];
var canDecorate = (s, i) => [true, true, s.gamesCompleted.includes("ball"), s.books.some((b) => b.choices.length > 9), s.gamesCompleted.includes("bells"), s.keepsakes.length > 0, s.animalsSeen.length === 6, s.letters.length > 0, s.regionVisits.includes("sunflower"), s.gamesCompleted.length > 0][i];
function ensureV007(s) {
  var _a, _b, _c, _d, _e, _f, _g, _h, _i;
  (_b = (_a = s.home).layout) != null ? _b : _a.layout = decor.map(() => 0);
  (_d = (_c = s.home).swapped) != null ? _d : _c.swapped = false;
  (_e = s.dressed) != null ? _e : s.dressed = false;
  (_f = s.shotsTaken) != null ? _f : s.shotsTaken = s.photoShots.length;
  (_g = s.airDistance) != null ? _g : s.airDistance = 0;
  (_h = s.mbtiOwned) != null ? _h : s.mbtiOwned = [];
  (_i = s.likes) != null ? _i : s.likes = 0;
  return s;
}
function photoSnapshot(g, location2, clock = Date.now()) {
  var _a;
  const s = g.save, a = g.hero, round = (n) => Math.round(n * 100) / 100, paired = !!(((_a = g.action) == null ? void 0 : _a.pair) && g.close);
  return {
    scene: location2.name,
    camera: { x: round(a.x), y: round(a.y), z: round(a.z), yaw: round(g.yaw), high: a.high },
    pose: paired ? "photo" : "selfie",
    lead: s.lead,
    companion: paired ? 1 - s.lead : null,
    wear: s.wear.slice(),
    title: paired ? "\u4ECA\u5929\u6211\u4FE9\u90FD\u5728\u753B\u91CC\u5566" : "\u6211\u628A\u8FD9\u9635\u98CE\u5E26\u56DE\u5BB6\u4E86",
    filter: g.chapter > 8 ? "sunset" : "sun",
    chapter: g.chapter,
    date: new Date(clock + 288e5).toISOString().slice(0, 16).replace("T", " "),
    location: location2.label
  };
}
var placesToVisit = [...expansionRegions, ...games, ...animals];
var pointOf = (o) => [o.x, o.z, o.name];
function migrateKeepsakes(s) {
  const give = (i) => {
    if (!s.keepsakes.includes(i)) s.keepsakes.push(i);
  };
  if (s.anchors.includes(0)) give(12);
  if (s.letters.includes(0)) give(13);
  if (s.regionVisits.includes("home") || s.home.visited) give(14);
  if (s.regionVisits.includes("camp")) give(15);
  if (s.summit) give(16);
  if (s.chests.includes(1)) give(17);
}
var names = ["\u5C0F\u91D1\u6BDB", "\u5C0F\u767D"];
var grove = [-12.12, -20.6, "\u6797\u95F4\u82B1\u5761"];
var bench = [21.9, 14.25, "\u65E5\u843D\u957F\u6905"];
var mat = [-15.5, 19.9, "\u91CE\u9910\u57AB"];
var trail = [
  stars[0],
  anchors[0],
  chests[0],
  letters[0],
  anchors[1],
  chests[1],
  grove,
  wind,
  summit,
  summit,
  bench,
  mat,
  [expansionRegions[0].x, expansionRegions[0].z, expansionRegions[0].name],
  [expansionRegions[1].x, expansionRegions[1].z, expansionRegions[1].name],
  [expansionRegions[2].x, expansionRegions[2].z, expansionRegions[2].name],
  [expansionRegions[3].x, expansionRegions[3].z, expansionRegions[3].name],
  [expansionRegions[4].x, expansionRegions[4].z, expansionRegions[4].name],
  [expansionRegions[5].x, expansionRegions[5].z, expansionRegions[5].name]
];
var headings = ["\u95E8\u53E3\u7684\u722A\u5370", "\u6CA1\u54CD\u7684\u98CE\u94C3", "\u7559\u4E00\u534A", "\u77F3\u6865\u4E0A\u7684\u4FE1", "\u558A\u4E00\u58F0", "\u4E09\u58F0\u6697\u53F7", "\u6797\u95F4\u82B1\u5761", "\u98CE\u4E4B\u6CC9", "\u53E6\u4E00\u5F20\u7968", "\u7EC8\u4E8E\u7B49\u5230\u4F60", "\u957F\u6905\u4E0A\u7684\u7A7A\u4F4D", "\u4E00\u8D77\u56DE\u5BB6", "\u851A\u84DD\u6D77\u6E7E\u7684\u56DE\u4FE1", "\u5411\u65E5\u8475\u7684\u7EA6\u5B9A", "\u6EAA\u8C37\u6728\u6865", "\u98CE\u4E4B\u706F\u5854", "\u5C0F\u72D7\u4E4B\u5BB6", "\u628A\u5BB6\u7559\u7ED9\u4F60"];
var reunion = 9;
var spots = [
  [bench, "\u5750\u957F\u6905", "bench", "\u65E5\u843D\u53F0"],
  [mat, "\u5403\u96F6\u98DF", "snack", "\u84B2\u516C\u82F1\u6E7E"],
  [[5.1, -10.12, "\u6D45\u6C34\u6EE9"], "\u8E0F\u6C34", "splash", "\u6EAA\u6D41"],
  [grove, "\u95FB\u82B1", "sniff", "\u6797\u95F4\u82B1\u5761"],
  [[5.6, 1.46, "\u98CE\u8F66\u4E0B"], "\u5439\u98CE", "wind", "\u98CE\u8F66\u5761"],
  [summit, "\u62CD\u7167", "selfie", "\u4E91\u7B3A\u5C9B"],
  [[-4.95, -13.5, "\u77F3\u6EE9"], "\u559D\u6C34", "drink", "\u77F3\u6865\u897F"],
  [[0.12, -20.6, "\u56DE\u97F3\u5899"], "\u542C\u56DE\u97F3", "wave", "\u56DE\u97F3\u5EAD"]
];
var solo = [
  ["sit", "\u5750\u4E0B", "\u7ED9\u811A\u4E2B\u653E\u4E2A\u5047\u3002", "paw"],
  ["lie", "\u8DB4\u4E0B", "\u8FD9\u4E00\u5C0F\u5757\u8349\u5730\u5F52\u6211\u4E86\u3002", "cloth"],
  ["wave", "\u6325\u722A", "\u770B\u89C1\u6211\u4E86\u5417\uFF1F", "woof"],
  ["wag", "\u6447\u5C3E\u5DF4", "\u5C3E\u5DF4\u5148\u66FF\u6211\u7B54\u5E94\u4E86\u3002", "cloth"],
  ["sleep", "\u5348\u7761", "\u5C31\u95ED\u773C\u4E94\u5206\u949F\u2026\u2026", "breath"],
  ["stretch", "\u4F38\u61D2\u8170", "\u4ECE\u722A\u5C16\u9192\u5230\u5C3E\u5DF4\u3002", "breath"],
  ["spin", "\u8F6C\u5708", "\u7ED5\u4E00\u5708\uFF0C\u70E6\u607C\u6389\u4E00\u5730\uFF01", "dash"],
  ["selfie", "\u62CD\u624B\u8BB0", "\u4ECA\u5929\u7684\u98CE\uFF0C\u6536\u597D\u5566\u3002", "shutter"]
];
var together = [
  ["nose", "\u78B0\u9F3B", "\u9F3B\u5C16\u51C9\u51C9\u7684\uFF0C\u662F\u771F\u7684\u4F60\u3002", "duet"],
  ["cuddle", "\u8E6D\u8E6D", "\u518D\u9760\u8FD1\u4E00\u70B9\u70B9\u3002", "cloth"],
  ["both", "\u4E00\u8D77\u5750", "\u4ECA\u5929\u8C01\u4E5F\u4E0D\u7528\u7B49\u8C01\u4E86\u3002", "breath"],
  ["pat", "\u6478\u6478\u5934", "\u8FD9\u4E0B\u4E24\u53EA\u8033\u6735\u90FD\u987A\u4E86\u3002", "paw"],
  ["photo", "\u5408\u5F71", "\u5494\u5693\uFF0C\u8FD9\u56DE\u8C01\u4E5F\u6CA1\u8DD1\u51FA\u753B\u9762\u3002", "shutter"]
];
var places = spots.map(([p, n, id, label], i) => [id, n, [
  "\u811A\u4E2B\u6643\u5230\u65E5\u843D\u3002",
  "\u997C\u5E72\u788E\u53EF\u4E0D\u80FD\u7559\u4E0B\u3002",
  "\u6C34\u82B1\u8DD1\u5F97\u6BD4\u6211\u5FEB\uFF01",
  "\u597D\u9999\u2026\u2026\u963F\u568F\uFF01",
  "\u8033\u6735\u4E5F\u80FD\u5F53\u98CE\u8F66\u3002",
  "\u62CD\u5230\u4E86\uFF01\u4E91\u6735\u6709\u6211\u7684\u5F62\u72B6\u3002",
  "\u5148\u559D\u4E00\u53E3\uFF0C\u518D\u6162\u6162\u8D70\u3002",
  "\u6211\u8BF4\u6C6A\uFF0C\u5C71\u8C37\u8BF4\u6C6A\u6C6A\u3002"
][i], ["cloth", "crunch", "splash", "sneeze", "glide", "shutter", "sip", "duet"][i]]);
var activities = [...solo, ...places, ...together];
var gold = [
  ["\u6211\u8BF4\u60F3\u4E00\u4E2A\u4EBA\u9759\u9759\uFF0C\u5C0F\u767D\u771F\u7684\u8D70\u4E86\u3002\u95E8\u53E3\u6709\u4E00\u4E32\u6E7F\u722A\u5370\u3002", "\u8FFD\u4E0A\u53BB\u9053\u6B49", "\u6211\u8FD8\u6CA1\u9759\u591F\u4E09\u79D2\uFF0C\u5C31\u5DF2\u7ECF\u60F3\u5B83\u4E86\u3002", "\u5148\u770B\u811A\u5370", "\u6BCF\u9694\u4E09\u6B65\u5C31\u6709\u4E00\u5BF9\u671D\u56DE\u770B\u7684\u811A\u5370\u3002"],
  ["\u98CE\u94C3\u91CC\u585E\u7740\u767D\u7ED2\u6BDB\u3002\u539F\u6765\u6015\u5435\u9192\u6211\uFF0C\u8FDE\u94C3\u90FD\u5305\u597D\u4E86\u3002", "\u628A\u94C3\u6447\u54CD", "\u53EE\u3002\u5C0F\u767D\uFF0C\u542C\u89C1\u5C31\u7B49\u7B49\u6211\u3002", "\u628A\u767D\u7ED2\u6536\u597D", "\u98CE\u8F66\u6307\u7740\u8DEF\u8FB9\u90A3\u53EA\u5C0F\u6728\u7BB1\u3002"],
  ["\u7BB1\u5B50\u91CC\u6709\u534A\u5757\u997C\u5E72\uFF0C\u8FB9\u4E0A\u8FD8\u523B\u7740\u6211\u7684\u5C0F\u7259\u5370\u3002", "\u54AC\u4E00\u5C0F\u53E3", "\u751C\u7684\u3002\u53EF\u6211\u8FD8\u662F\u60F3\u8DDF\u5B83\u62A2\u7740\u5403\u3002", "\u63E3\u8FDB\u53E3\u888B", "\u5305\u88C5\u7EB8\u4E0A\u753B\u4E86\u4E00\u5EA7\u5F2F\u5F2F\u7684\u77F3\u6865\u3002"],
  ["\u82B1\u7B3A\u5199\u7740\u300C\u4F60\u60F3\u5B89\u9759\uFF0C\u6211\u5C31\u8D70\u8FDC\u4E00\u70B9\u300D\u3002\u7EB8\u89D2\u88AB\u6C34\u6CE1\u76B1\u4E86\u3002", "\u9694\u7740\u6865\u558A\u5B83", "\u6211\u4E0D\u662F\u8981\u4F60\u8D70\u8FDC\u554A\u3002\u5C0F\u6EAA\u628A\u8BDD\u9001\u53BB\u4E86\u56DE\u97F3\u5EAD\u3002", "\u6298\u6210\u7EB8\u8239", "\u8239\u62D0\u4E86\u4E2A\u5F2F\uFF0C\u505C\u5728\u56DE\u97F3\u5EAD\u90A3\u8FB9\u3002"],
  ["\u6211\u558A\u5C0F\u767D\uFF0C\u5C71\u91CC\u5374\u53EA\u56DE\u6211\u81EA\u5DF1\u7684\u540D\u5B57\u3002", "\u5B66\u5B83\u8F7B\u8F7B\u558A", "\u98CE\u94C3\u5E94\u4E86\u4E00\u4E0B\u3002\u5B83\u4E5F\u5728\u8FD9\u513F\u627E\u8FC7\u6211\uFF01", "\u653E\u5F00\u55D3\u5B50\u558A", "\u4E09\u5EA7\u77F3\u67F1\u6328\u4E2A\u4EAE\u4E86\u3002\u662F\u6211\u4EEC\u6572\u95E8\u7684\u6697\u53F7\u3002"],
  ["\u7BB1\u5E95\u538B\u7740\u4E91\u6D77\u8F66\u7968\u3002\u4E24\u5F20\uFF0C\u90FD\u88AB\u6298\u6210\u4E86\u5C0F\u8239\u3002", "\u5C55\u5F00\u6211\u7684\u7968", "\u80CC\u9762\u7C98\u7740\u82B1\u74E3\uFF0C\u662F\u90A3\u7247\u6797\u95F4\u82B1\u5761\u7684\u3002", "\u5148\u770B\u5B83\u7684\u7968", "\u753B\u7740\u6211\u6253\u55B7\u568F\u7684\u6837\u5B50\u3002\u53C8\u53BB\u6458\u82B1\u4E86\u5427\u3002"],
  ["\u767D\u82B1\u65C1\u662F\u4E00\u6392\u5C0F\u5751\u3002\u5B83\u6311\u82B1\u603B\u8981\u628A\u6BCF\u4E00\u6735\u90FD\u95FB\u8FC7\u3002", "\u6311\u6700\u6B6A\u7684\u90A3\u6735", "\u5C0F\u767D\u8BF4\u8FC7\uFF0C\u6B6A\u6B6A\u7684\u50CF\u6211\u7761\u9192\u7684\u8033\u6735\u3002", "\u5E26\u8D70\u843D\u82B1", "\u82B1\u74E3\u5728\u722A\u5FC3\u8F6C\u4E86\u4E00\u5708\uFF0C\u98D8\u5411\u98CE\u4E4B\u6CC9\u3002"],
  ["\u98CE\u4E4B\u6CC9\u8FB9\u6302\u4E86\u6761\u5C0F\u7EB8\u7B7E\u300C\u4E0D\u50AC\u4F60\uFF0C\u6162\u6162\u6765\u300D\u3002", "\u8DDF\u7740\u82B1\u74E3\u98DE", "\u6211\u60F3\u5FEB\u70B9\u89C1\u5230\u4F60\uFF0C\u8FD9\u56DE\u662F\u6211\u81EA\u5DF1\u7740\u6025\u3002", "\u6DF1\u547C\u5438\u518D\u98DE", "\u539F\u6765\u5B89\u9759\u4E0B\u6765\u4E5F\u53EF\u4EE5\u60F3\u5FF5\u8C01\u3002"],
  ["\u4E91\u7B3A\u5C9B\u6709\u4E24\u5F20\u5E76\u6392\u7684\u5750\u57AB\u3002\u9760\u91CC\u7684\u90A3\u5F20\u8FD8\u70ED\u7740\u3002", "\u628A\u534A\u5757\u997C\u5E72\u653E\u4E0B", "\u8EAB\u540E\u4F20\u6765\u54BD\u53E3\u6C34\u7684\u58F0\u97F3\u3002\u6293\u5230\u5566\uFF01", "\u8F7B\u8F7B\u6572\u4E09\u4E0B", "\u53E9\u3001\u53E9\u3001\u53E9\u3002\u80CC\u540E\u591A\u56DE\u4E86\u6211\u4E00\u4E0B\u3002"],
  ["\u5C0F\u767D\u8BF4\u300C\u6211\u6015\u4F60\u5ACC\u6211\u5435\uFF0C\u5C31\u6765\u8FD9\u513F\u5077\u5077\u60F3\u4F60\u300D\u3002", "\u6211\u4E5F\u60F3\u4F60\u4E86", "\u5C0F\u767D\u8BF4\u300C\u90A3\u6211\u4E0B\u6B21\u5B89\u9759\u5730\u6328\u7740\u4F60\u300D\u3002", "\u4E0B\u6B21\u522B\u8D70\u4E86", "\u5C0F\u767D\u8BF4\u300C\u597D\uFF0C\u4F60\u9759\u4F60\u7684\uFF0C\u6211\u966A\u6211\u7684\u300D\u3002"],
  ["\u957F\u6905\u4E0A\u521A\u597D\u7A7A\u51FA\u4E00\u4E2A\u6211\u7684\u4F4D\u7F6E\u3002\u5C0F\u767D\u4E00\u76F4\u6CA1\u5F80\u4E2D\u95F4\u5750\u3002", "\u6328\u8FC7\u53BB\u5750", "\u5C0F\u767D\u8BF4\u300C\u4F60\u7684\u8033\u6735\u6321\u4F4F\u6211\u7684\u5915\u9633\u5566\u300D\u3002\u5C3E\u5DF4\u5374\u6CA1\u632A\u3002", "\u5206\u5B83\u534A\u4E2A\u5915\u9633", "\u5C0F\u767D\u8BF4\u300C\u5927\u7684\u90A3\u534A\u7ED9\u4F60\uFF0C\u6211\u770B\u4F60\u5C31\u597D\u300D\u3002"],
  ["\u628A\u6700\u540E\u4E00\u5757\u997C\u5E72\u5206\u6210\u4E24\u534A\uFF0C\u5C0F\u767D\u53C8\u628A\u5927\u5757\u63A8\u7ED9\u6211\u3002", "\u4E00\u8D77\u54AC\u4E00\u53E3", "\u8FD9\u6B21\u8C01\u4E5F\u4E0D\u7528\u7559\u4E00\u534A\u3002\u660E\u5929\u8FD8\u4E00\u8D77\u51FA\u95E8\u3002", "\u7EA6\u597D\u660E\u5929", "\u5C0F\u767D\u8BF4\u300C\u660E\u5929\u60F3\u4E00\u4E2A\u4EBA\u9759\u9759\uFF0C\u8BB0\u5F97\u53EB\u6211\u300D\u3002"]
];
var white = [
  ["\u6211\u53EA\u8BF4\u4E86\u53E5\u300C\u4ECA\u5929\u597D\u7D2F\u300D\uFF0C\u5C0F\u91D1\u6BDB\u5C31\u53FC\u7740\u996D\u76D2\u8DD1\u4E86\u3002", "\u770B\u770B\u6CE5\u722A\u5370", "\u4E00\u6DF1\u4E00\u6D45\u3002\u5B83\u51C6\u662F\u53C8\u5E26\u4E86\u6BD4\u81EA\u5DF1\u5927\u7684\u4E1C\u897F\u3002", "\u558A\u5B83\u56DE\u6765", "\u6CA1\u7B49\u5230\u6C6A\uFF0C\u5012\u542C\u89C1\u4E86\u5761\u4E0A\u7684\u98CE\u94C3\u3002"],
  ["\u7EA2\u4E1D\u5E26\u7F20\u4F4F\u4E86\u98CE\u94C3\u3002\u8FD9\u4E2A\u7B28\u7ED3\uFF0C\u6211\u89E3\u8FC7\u597D\u591A\u6B21\u3002", "\u89E3\u5F00\u4E1D\u5E26", "\u7CFB\u5F97\u771F\u7D27\uFF0C\u91CC\u5934\u7ADF\u85CF\u4E86\u628A\u5C0F\u94DC\u94A5\u5319\u3002", "\u8BFB\u8BFB\u6302\u724C", "\u6B6A\u6B6A\u626D\u626D\u5199\u7740\u300C\u4E0D\u8BB8\u7A7A\u7740\u809A\u5B50\u96BE\u8FC7\u300D\u3002"],
  ["\u7BB1\u91CC\u662F\u6211\u7684\u996D\u76D2\uFF0C\u714E\u86CB\u6446\u6210\u7B11\u8138\uFF0C\u5C11\u4E86\u4E00\u8FB9\u5634\u89D2\u3002", "\u5C1D\u4E00\u53E3", "\u679C\u7136\u662F\u5B83\u5077\u5403\u4E86\u3002\u6865\u8FB9\u8FD8\u6709\u4E00\u8DEF\u86CB\u5C51\u3002", "\u7ED9\u5B83\u7559\u7740", "\u996D\u76D2\u76D6\u91CC\u5939\u7740\u4E00\u5F20\u77F3\u6865\u7684\u753B\u3002"],
  ["\u6865\u4E0A\u538B\u7740\u4E00\u5F20\u7EB8\u300C\u7B49\u6211\u628A\u4ECA\u5929\u54C4\u597D\uFF0C\u5C31\u56DE\u6765\u300D\u3002", "\u6211\u53BB\u63A5\u4F60", "\u6211\u4E0D\u7528\u7B49\u4ECA\u5929\u53D8\u597D\uFF0C\u60F3\u5148\u89C1\u5230\u4F60\u3002", "\u7FFB\u5230\u80CC\u9762", "\u5B83\u5217\u4E86\u597D\u591A\u529E\u6CD5\uFF0C\u7B2C\u4E00\u6761\u662F\u53BB\u56DE\u97F3\u5EAD\u501F\u4E2A\u7B11\u58F0\u3002"],
  ["\u56DE\u97F3\u5EAD\u4F20\u6765\u4E00\u58F0\u300C\u5C0F\u767D\uFF0C\u7B11\u4E00\u4E2A\u561B\u300D\u3002\u5C3E\u97F3\u6709\u70B9\u54D1\u3002", "\u56DE\u5B83\u4E00\u4E2A\u7B11", "\u54C8\u54C8\u3002\u539F\u6765\u6211\u5DF2\u7ECF\u7B11\u4E86\uFF0C\u8D76\u7D27\u53BB\u544A\u8BC9\u5B83\u3002", "\u542C\u542C\u8FD8\u6709\u4EC0\u4E48", "\u4E09\u58F0\u8F7B\u6572\uFF0C\u5B83\u6015\u6211\u542C\u4E0D\u6E05\u53C8\u6572\u4E86\u4E09\u58F0\u3002"],
  ["\u661F\u591C\u7BB1\u91CC\u6709\u4E00\u5F20\u6E05\u5355\u3002\u300C\u501F\u7B11\u58F0\u300D\u5212\u6389\u4E86\uFF0C\u4E0B\u4E00\u884C\u662F\u300C\u6458\u5C0F\u592A\u9633\u300D\u3002", "\u770B\u770B\u6D82\u9E26", "\u5C0F\u592A\u9633\u957F\u4E86\u53F6\u5B50\uFF0C\u539F\u6765\u662F\u82B1\u5761\u4E0A\u7684\u82B1\u3002", "\u628A\u6E05\u5355\u6298\u597D", "\u4E3A\u54C4\u6211\u5F00\u5FC3\u8DD1\u4E86\u8FD9\u4E48\u8FDC\uFF0C\u722A\u5B50\u8BE5\u9178\u4E86\u3002"],
  ["\u82B1\u4E1B\u91CC\u6709\u6839\u91D1\u8272\u7684\u6BDB\uFF0C\u8FD8\u6709\u4E2A\u6454\u6B6A\u4E86\u7684\u996D\u76D2\u76D6\u3002", "\u95FB\u95FB\u82B1", "\u963F\u568F\uFF01\u6211\u77E5\u9053\u5B83\u4E3A\u5565\u6CA1\u628A\u82B1\u5E26\u56DE\u6765\u4E86\u3002", "\u6361\u8D77\u76D2\u76D6", "\u98CE\u628A\u76D2\u76D6\u5439\u5F97\u6253\u8F6C\uFF0C\u6307\u7740\u98CE\u4E4B\u6CC9\u3002"],
  ["\u98CE\u4E4B\u6CC9\u6709\u5F20\u5C0F\u7968\u300C\u53BB\u4E91\u4E0A\uFF0C\u7ED9\u5C0F\u767D\u6253\u5305\u4E00\u4E2A\u6674\u5929\u300D\u3002", "\u6211\u4E5F\u98DE\u4E0A\u53BB", "\u6674\u4E0D\u6674\u90FD\u884C\uFF0C\u6211\u53EA\u60F3\u628A\u8FD9\u53EA\u50BB\u72D7\u9886\u56DE\u6765\u3002", "\u5148\u7EC3\u4E00\u53E5\u8BDD", "\u8C22\u8C22\u4F60\u3002\u518D\u7EC3\u4E00\u904D\uFF0C\u522B\u89C1\u9762\u53EA\u4F1A\u8BF4\u7B28\u86CB\u3002"],
  ["\u5C9B\u4E0A\u6563\u7740\u4E00\u5730\u68C9\u82B1\u7CD6\u3002\u5B83\u771F\u60F3\u628A\u4E91\u88C5\u8FDB\u996D\u76D2\u91CC\u554A\u3002", "\u634F\u634F\u68C9\u82B1\u7CD6", "\u4E91\u6CA1\u52A8\uFF0C\u540E\u9762\u7684\u91D1\u8033\u6735\u52A8\u4E86\u4E00\u4E0B\u3002", "\u628A\u76D2\u76D6\u9012\u8FC7\u53BB", "\u4E00\u53EA\u719F\u6089\u7684\u5C0F\u722A\u5B50\u8BD5\u63A2\u7740\u4F38\u4E86\u51FA\u6765\u3002"],
  ["\u5C0F\u91D1\u6BDB\u8BF4\u300C\u4E91\u88C5\u4E0D\u8FDB\u53BB\uFF0C\u6211\u662F\u4E0D\u662F\u53C8\u641E\u7838\u4E86\uFF1F\u300D", "\u4F60\u65E9\u5C31\u54C4\u597D\u6211\u5566", "\u5C0F\u91D1\u6BDB\u8BF4\u300C\u771F\u7684\uFF1F\u90A3\u6211\u53EF\u4EE5\u6447\u5C3E\u5DF4\u4E86\u5417\uFF1F\u300D", "\u6211\u7F3A\u7684\u662F\u4F60", "\u5C0F\u91D1\u6BDB\u8BF4\u300C\u90A3\u6211\u628A\u81EA\u5DF1\u6253\u5305\u7ED9\u4F60\uFF01\u300D"],
  ["\u6211\u5750\u5728\u957F\u6905\u4E0A\uFF0C\u5B83\u5FD9\u7740\u62FF\u722A\u5B50\u66FF\u6211\u906E\u592A\u9633\u3002", "\u53EB\u5B83\u6B47\u6B47", "\u5C0F\u91D1\u6BDB\u8BF4\u300C\u597D\u5427\uFF0C\u6211\u4E5F\u6709\u4E00\u70B9\u70B9\u7D2F\u300D\u3002", "\u7ED9\u5B83\u63C9\u63C9\u722A\u5B50", "\u5C0F\u91D1\u6BDB\u8BF4\u300C\u539F\u6765\u6211\u4E5F\u53EF\u4EE5\u88AB\u54C4\u5440\u300D\u3002"],
  ["\u91CE\u9910\u57AB\u4E0A\uFF0C\u996D\u76D2\u91CC\u8FD8\u5269\u534A\u4E2A\u7B11\u8138\u3002\u5B83\u5077\u5077\u770B\u6211\u7684\u8868\u60C5\u3002", "\u8865\u4E0A\u53E6\u4E00\u534A", "\u6211\u7B11\u4E86\u3002\u5B83\u8BF4\u8FD9\u662F\u4ECA\u5929\u6700\u50CF\u592A\u9633\u7684\u4E1C\u897F\u3002", "\u4ECA\u5929\u6362\u6211\u54C4\u4F60", "\u5B83\u5F80\u6211\u80A9\u4E0A\u4E00\u6B6A\u3002\u660E\u5929\u4E0D\u8D76\u8DEF\u4E86\uFF0C\u4E00\u8D77\u7761\u61D2\u89C9\u3002"]
];
var small = [
  ["\u957F\u6905\u5E95\u4E0B\u6709\u5F20\u7EB8\u6761\u300C\u8BF7\u66FF\u6211\u770B\u4E00\u4F1A\u513F\u665A\u971E\u300D\u3002", "\u7B49\u5230\u5929\u9ED1", "\u5929\u8FB9\u6700\u540E\u90A3\u70B9\u7C89\uFF0C\u50CF\u521A\u70E4\u597D\u7684\u6843\u5B50\u3002", "\u753B\u4E0B\u6765", "\u6211\u753B\u4E86\u4E00\u9897\u86CB\u9EC4\uFF0C\u8FD8\u753B\u4E86\u4E24\u53CC\u773C\u775B\u3002"],
  ["\u57AB\u5B50\u4E0A\u6709\u4E2A\u7A7A\u76D8\uFF0C\u65C1\u8FB9\u5199\u7740\u300C\u62FF\u4E00\u5757\uFF0C\u7559\u4E00\u5757\u300D\u3002", "\u7559\u5757\u997C\u5E72", "\u76D8\u5B50\u91CC\u591A\u4E86\u4E00\u5F20\u5C0F\u5C0F\u7684\u8C22\u8C22\u3002", "\u7559\u9897\u7CD6", "\u6211\u628A\u7CD6\u7EB8\u6298\u6210\u4E86\u5C0F\u5C0F\u7684\u98CE\u8F66\u3002"],
  ["\u6C34\u6D3C\u91CC\u6709\u4E00\u5C0F\u7247\u84DD\u5929\u3002", "\u8E29\u51FA\u5927\u6C34\u82B1", "\u597D\u50CF\u628A\u5929\u8E29\u788E\u4E86\uFF0C\u6570\u5230\u4E09\u53C8\u597D\u4E86\u3002", "\u8F7B\u8F7B\u70B9\u4E00\u4E0B", "\u6D9F\u6F2A\u8DD1\u4E86\u597D\u8FDC\uFF0C\u66FF\u6211\u53BB\u6253\u62DB\u547C\u3002"],
  ["\u4E00\u53EA\u871C\u8702\u8DB4\u5728\u82B1\u4E0A\u7761\u7740\u4E86\u3002", "\u5C0F\u58F0\u9053\u665A\u5B89", "\u5B83\u7FFB\u4E86\u4E2A\u8EAB\u3002\u6211\u4E5F\u5F00\u59CB\u72AF\u56F0\u3002", "\u95FB\u9694\u58C1\u90A3\u6735", "\u963F\u568F\uFF01\u8FD9\u4E0B\u6574\u7247\u82B1\u5761\u90FD\u9192\u4E86\u3002"],
  ["\u98CE\u8F66\u53F6\u5B50\u634E\u6765\u4E00\u9635\u98CE\u3002\u8981\u628A\u54EA\u4EF6\u4E8B\u5439\u8D70\uFF1F", "\u4ECA\u5929\u7684\u59D4\u5C48", "\u8033\u6735\u98DE\u8D77\u6765\u4E86\uFF0C\u5FC3\u4E5F\u8F7B\u4E86\u4E00\u70B9\u3002", "\u660E\u5929\u7684\u62C5\u5FC3", "\u5148\u8FC7\u5B8C\u4ECA\u5929\uFF0C\u660E\u5929\u7684\u98CE\u660E\u5929\u518D\u5439\u3002"],
  ["\u8FD9\u5F20\u4E91\u6D77\u660E\u4FE1\u7247\u51C6\u5907\u5BC4\u7ED9\u8C01\uFF1F", "\u5BC4\u7ED9\u660E\u5929\u7684\u6211", "\u8BB0\u5F97\u62AC\u5934\uFF0C\u4E91\u6BCF\u5929\u90FD\u4E0D\u4E00\u6837\u3002", "\u5BC4\u7ED9\u8001\u670B\u53CB", "\u80CC\u9762\u5C31\u5199\u4E00\u53E5\uFF0C\u54EA\u5929\u518D\u4E00\u8D77\u51FA\u6765\u8D70\u8D70\uFF1F"],
  ["\u6709\u53EA\u8717\u725B\u6B63\u5F80\u6C34\u8FB9\u722C\u3002", "\u966A\u5B83\u6162\u6162\u8D70", "\u8D70\u8FD9\u4E48\u6162\uFF0C\u624D\u53D1\u73B0\u77F3\u5934\u4E5F\u4F1A\u95EA\u5149\u3002", "\u5148\u559D\u4E00\u53E3", "\u51B0\u51B0\u51C9\u51C9\u3002\u7ED9\u8717\u725B\u7559\u4E00\u7247\u6811\u836B\u3002"],
  ["\u5C71\u8C37\u613F\u610F\u66FF\u6211\u4FDD\u7BA1\u4E00\u53E5\u8BDD\u3002", "\u6211\u4ECA\u5929\u5F88\u68D2", "\u5B83\u56DE\u4E86\u6211\u4E09\u904D\u3002\u90A3\u6211\u5C31\u4FE1\u5566\u3002", "\u6211\u53EF\u4EE5\u6B47\u4E00\u6B47", "\u56DE\u97F3\u4E5F\u5C0F\u58F0\u4E86\uFF0C\u6015\u5435\u5230\u6211\u3002"]
];
function page(lead, index, side = false) {
  const extraGold = [
    ["\u6D77\u98CE\u628A\u8D1D\u58F3\u63A8\u5230\u6211\u7684\u722A\u8FB9\uFF0C\u5C0F\u6D77\u8C79\u8FD8\u66FF\u6211\u62CD\u4E86\u62CD\u809A\u76AE\u3002", "\u628A\u8D1D\u58F3\u8D34\u8FD1\u8033\u6735", "\u91CC\u9762\u6709\u5C0F\u767D\u7684\u58F0\u97F3\u3002\u5B83\u8BF4\uFF0C\u6D77\u8FB9\u4E5F\u8981\u7559\u4E00\u4EFD\u597D\u5403\u7684\u3002", "\u5148\u548C\u6D77\u8C79\u6253\u62DB\u547C", "\u5B83\u7FFB\u4E86\u4E2A\u8EAB\uFF0C\u50CF\u662F\u5728\u8BF4\u4E0B\u6B21\u4E00\u8D77\u6652\u592A\u9633\u3002"],
    ["\u82B1\u6D77\u6BD4\u60F3\u8C61\u4E2D\u66F4\u9AD8\uFF0C\u6211\u53EA\u770B\u89C1\u4E00\u9876\u5411\u65E5\u8475\u5E3D\u5B50\u5728\u98CE\u91CC\u6643\u3002", "\u987A\u7740\u82B1\u5F71\u8D70", "\u6BCF\u4E00\u6735\u82B1\u90FD\u5728\u66FF\u6211\u6307\u8DEF\uFF0C\u6700\u540E\u6307\u5411\u5C0F\u767D\u7684\u811A\u5370\u3002", "\u6458\u4E00\u7247\u843D\u74E3", "\u5B83\u6CA1\u6709\u79BB\u5F00\uFF0C\u53EA\u662F\u628A\u9633\u5149\u6298\u597D\u653E\u5728\u4E86\u6211\u624B\u91CC\u3002"],
    ["\u6728\u6865\u4E0B\u6709\u4E00\u53EA\u5C0F\u9E2D\uFF0C\u6EAA\u6C34\u5E26\u6765\u4E00\u53E5\u6CA1\u8BF4\u5B8C\u7684\u8BDD\u3002", "\u966A\u5B83\u8FC7\u6865", "\u6865\u90A3\u5934\u662F\u5C0F\u767D\u5199\u7684\u5B57\uFF0C\u6B6A\u6B6A\u7684\uFF0C\u5374\u4E00\u76F4\u7B49\u7740\u6211\u3002", "\u628A\u7FBD\u6BDB\u6536\u597D", "\u6211\u4F1A\u628A\u8FD9\u5C01\u4FE1\u5E26\u56DE\u5BB6\uFF0C\u6162\u6162\u5FF5\u7ED9\u5B83\u542C\u3002"],
    ["\u706F\u5854\u7684\u98CE\u5F88\u5927\uFF0C\u8FDC\u5904\u7684\u4E24\u53EA\u8033\u6735\u7EC8\u4E8E\u671D\u6211\u8F6C\u8FC7\u6765\u3002", "\u4E3E\u8D77\u722A\u5B50\u6325\u6325", "\u4E0D\u5FC5\u8DD1\u4E86\u3002\u706F\u5149\u7167\u5230\u7684\u5730\u65B9\uFF0C\u6211\u4EEC\u90FD\u5728\u8FD9\u91CC\u3002", "\u70B9\u4EAE\u706F\u5854", "\u4E00\u76CF\u706F\u7167\u7740\u4E24\u53EA\u5C0F\u72D7\uFF0C\u4E5F\u7167\u7740\u56DE\u5BB6\u7684\u8DEF\u3002"],
    ["\u95E8\u53E3\u7684\u5C0F\u706F\u4E00\u76F4\u4EAE\u7740\uFF0C\u5C4B\u91CC\u6709\u4E24\u53EA\u676F\u5B50\u548C\u4E00\u5F20\u7A7A\u5730\u6BEF\u3002", "\u628A\u82B1\u653E\u5728\u7A97\u8FB9", "\u5C0F\u767D\u8BF4\uFF0C\u5BB6\u4E0D\u662F\u623F\u5B50\uFF0C\u662F\u6709\u4EBA\u613F\u610F\u7B49\u4F60\u56DE\u6765\u3002", "\u63A8\u5F00\u95E8", "\u5C3E\u5DF4\u5148\u8D70\u8FDB\u53BB\uFF0C\u5FC3\u4E5F\u8DDF\u7740\u6696\u4E86\u3002"],
    ["\u6211\u628A\u4E00\u8DEF\u6361\u5230\u7684\u4E1C\u897F\u6446\u5728\u684C\u4E0A\uFF0C\u50CF\u628A\u4ECA\u5929\u91CD\u65B0\u8FC7\u4E86\u4E00\u904D\u3002", "\u6302\u8D77\u5408\u5F71", "\u7167\u7247\u91CC\u6CA1\u6709\u98CE\uFF0C\u53EA\u6709\u6211\u4EEC\u4E00\u8D77\u7B11\u7684\u6837\u5B50\u3002", "\u7559\u4E00\u76CF\u706F", "\u660E\u5929\u8FD8\u4F1A\u6709\u65B0\u7684\u8DEF\uFF0C\u4F46\u8FD9\u91CC\u4F1A\u4E00\u76F4\u6709\u4F4D\u7F6E\u3002"]
  ];
  const extraWhite = [
    ["\u6D77\u8FB9\u7684\u8D1D\u58F3\u6392\u6210\u4E00\u884C\uFF0C\u5C0F\u91D1\u6BDB\u628A\u6700\u5927\u7684\u90A3\u679A\u7559\u7ED9\u4E86\u6211\u3002", "\u5206\u5B83\u4E00\u534A", "\u5B83\u8BF4\u6D77\u98CE\u5F88\u5927\uFF0C\u521A\u597D\u53EF\u4EE5\u628A\u4E24\u4E2A\u4EBA\u7684\u6C89\u9ED8\u5439\u5230\u4E00\u8D77\u3002", "\u66FF\u5B83\u6536\u597D", "\u5C0F\u6D77\u8C79\u5728\u65C1\u8FB9\u62CD\u809A\u76AE\uFF0C\u50CF\u662F\u5728\u50AC\u6211\u4EEC\u5FEB\u70B9\u548C\u597D\u3002"],
    ["\u82B1\u5761\u4E0A\u7684\u5411\u65E5\u8475\u90FD\u671D\u7740\u540C\u4E00\u8FB9\uFF0C\u6211\u77E5\u9053\u5B83\u53C8\u8DD1\u53BB\u770B\u592A\u9633\u4E86\u3002", "\u8DDF\u7740\u82B1\u8D70", "\u5B83\u6CA1\u8D70\u8FDC\uFF0C\u53EA\u662F\u60F3\u5148\u66FF\u6211\u6311\u4E00\u675F\u4E0D\u523A\u773C\u7684\u5149\u3002", "\u53EB\u5B83\u56DE\u6765", "\u5C0F\u91D1\u6BDB\u8BF4\uFF0C\u82B1\u6D77\u8FD9\u4E48\u5927\uFF0C\u8FD8\u662F\u4F60\u6700\u5BB9\u6613\u627E\u5230\u3002"],
    ["\u6EAA\u8C37\u7684\u6728\u6865\u6643\u4E86\u4E00\u4E0B\uFF0C\u4E00\u6839\u7FBD\u6BDB\u843D\u5728\u6211\u7684\u811A\u8FB9\u3002", "\u6162\u6162\u8FC7\u6865", "\u5B83\u5728\u6865\u90A3\u5934\u7B49\u6211\uFF0C\u8FDE\u6C34\u58F0\u90FD\u5B66\u4F1A\u653E\u8F7B\u4E86\u3002", "\u628A\u7FBD\u6BDB\u522B\u5728\u8033\u8FB9", "\u5C0F\u91D1\u6BDB\u7B11\u6211\u50CF\u4E00\u53EA\u5C0F\u8239\uFF0C\u6211\u8BF4\u90A3\u5C31\u4E00\u8D77\u6F02\u56DE\u5BB6\u3002"],
    ["\u98CE\u4E4B\u706F\u5854\u4EAE\u8D77\u6765\u65F6\uFF0C\u6211\u542C\u89C1\u5B83\u5728\u98CE\u91CC\u558A\u6211\u7684\u540D\u5B57\u3002", "\u5927\u58F0\u56DE\u5E94", "\u5B83\u8DD1\u8FC7\u6765\u53C8\u6025\u5FD9\u5239\u4F4F\uFF0C\u8BF4\u6015\u628A\u6211\u7684\u75B2\u60EB\u649E\u6563\u3002", "\u8F7B\u8F7B\u70B9\u5934", "\u6211\u5F80\u524D\u8D70\u4E86\u4E00\u6B65\uFF0C\u5B83\u5C31\u628A\u5C3E\u5DF4\u6447\u6210\u4E86\u4E00\u76CF\u5C0F\u706F\u3002"],
    ["\u5BB6\u95E8\u53E3\u7684\u57AB\u5B50\u88AB\u6652\u5F97\u6696\u6696\u7684\uFF0C\u5C4B\u6A90\u4E0B\u8FD8\u6709\u4E00\u53EA\u6253\u547C\u565C\u7684\u5C0F\u732B\u3002", "\u5148\u5750\u4E00\u4F1A\u513F", "\u5C0F\u91D1\u6BDB\u628A\u6C34\u676F\u63A8\u7ED9\u6211\uFF0C\u50CF\u4EC0\u4E48\u90FD\u6CA1\u6709\u53D1\u751F\u8FC7\u3002", "\u628A\u94A5\u5319\u4EA4\u7ED9\u5B83", "\u5B83\u8BF4\u4EE5\u540E\u60F3\u4E00\u4E2A\u4EBA\u65F6\uFF0C\u4E5F\u8981\u8BB0\u5F97\u7ED9\u5BB6\u7559\u4E00\u76CF\u706F\u3002"],
    ["\u684C\u4E0A\u7684\u7EAA\u5FF5\u7269\u8D8A\u6765\u8D8A\u591A\uFF0C\u50CF\u6211\u4EEC\u4E00\u8D77\u8D70\u8FC7\u7684\u811A\u5370\u3002", "\u628A\u6700\u540E\u4E00\u4EF6\u653E\u4E0B", "\u5C0F\u91D1\u6BDB\u8BF4\uFF0C\u793C\u7269\u4E0D\u662F\u7EC8\u70B9\uFF0C\u662F\u4E0B\u6B21\u51FA\u95E8\u7684\u7406\u7531\u3002", "\u7EA6\u597D\u660E\u5929", "\u6211\u8BF4\u597D\u3002\u660E\u5929\u4E0D\u7528\u627E\u8C01\uFF0C\u6211\u4EEC\u4E00\u8D77\u51FA\u53D1\u3002"]
  ];
  const extra = lead ? extraWhite : extraGold;
  const row = side ? small[index] : index >= 12 ? extra[index - 12] : lead ? white[index] : gold[index];
  const [line2, a, x, b, y] = row || ["\u6CBF\u7740\u98CE\u91CC\u7684\u811A\u5370\u8D70", "\u6162\u6162\u8D70", "\u6211\u4F1A\u5728\u524D\u9762\u7B49\u4F60", "\u4E00\u8D77\u8D70", "\u90A3\u5C31\u628A\u4ECA\u5929\u7559\u5728\u8FD9\u91CC"];
  const anim = side ? [places[index][0], ["selfie", "wag", "drink", "sniff", "stretch", "wave", "sit", "wag"][index]] : index === reunion ? ["cuddle", "nose"] : index === 10 ? ["both", "pat"] : index === 11 ? ["photo", "cuddle"] : [["wag", "sniff"], ["wave", "sit"], ["snack", "wag"], ["wave", "stretch"], ["wag", "wave"], ["sit", "sniff"], ["sniff", "spin"], ["wave", "stretch"], ["snack", "wave"], ["wave", "sit"], ["snack", "wag"], ["photo", "cuddle"], ["wave", "sniff"], ["wag", "spin"], ["sit", "stretch"], ["wave", "cuddle"], ["photo", "cuddle"], ["both", "pat"]][index] || ["wag", "sit"];
  return { title: side ? spots[index][3] + " \xB7 " + spots[index][1] : headings[index], line: line2, options: [a, b], replies: [x, y], anim, side, index, lead };
}
function book(s) {
  return s.books[s.lead];
}
function met(s) {
  return book(s).choices.length > reunion;
}
function memories(s) {
  const b = book(s);
  return [...b.choices.map((k, i) => [page(s.lead, i), k]), ...b.days.flatMap((k, i) => k < 0 ? [] : [[page(s.lead, i, true), k]])];
}
var { abs, sqrt, min, max, hypot, ceil, floor, sin, cos } = Math;
var grid2 = /* @__PURE__ */ new Map();
var items = [];
var bucket = (x, z) => floor(x / 2) + 256 * floor(z / 2);
function clearSolids() {
  grid2.clear();
  items.length = 0;
}
function add(o, x, y, z) {
  o.minX = o.x - x;
  o.maxX = o.x + x;
  o.minY = o.y - y;
  o.maxY = o.y + y;
  o.minZ = o.z - z;
  o.maxZ = o.z + z;
  items.push(o);
  for (let i = floor((o.minX - 1.15) / 2); i <= floor((o.maxX + 1.15) / 2); i++)
    for (let k = floor((o.minZ - 1.15) / 2); k <= floor((o.maxZ + 1.15) / 2); k++) {
      const id = i + 256 * k;
      if (!grid2.has(id)) grid2.set(id, []);
      grid2.get(id).push(o);
    }
  return o;
}
var unit = [1, 0, 0, 0, 1, 0, 0, 0, 1];
function ellipsoid(tag, x, y, z, w, h, d) {
  return add({ tag, x, y, z, w, h, d, kind: 2, m: unit }, w, h, d);
}
function panel(tag, x, y, z, w, h, d, yaw = 0) {
  const c = cos(yaw), s = sin(yaw);
  return add({ tag, x, y, z, w, h, d, kind: 0, m: [c, 0, -s, 0, 1, 0, s, 0, c] }, abs(c) * w + abs(s) * d, h, abs(s) * w + abs(c) * d);
}
function sailVolume(x, y, z) {
  const a = -0.31, c = cos(a), s = sin(a), r = 0.805 * hypot(4.39, 0.98);
  add({ tag: "sail", kind: 1, x, y, z, w: r, h: 0.138, d: r, taper: 0, m: [c, 0, -s, s, 0, c, 0, -1, 0] }, abs(c) * r + 0.138 * abs(s), r, abs(s) * r + 0.138 * abs(c));
  ellipsoid("hub", x + 0.08 * s, y, z + 0.08 * c, 0.37, 0.37, 0.44);
}
function solid(tag, geo, mat2, xyz, first) {
  var _a, _b;
  const p = geo.parameters || {}, type = geo.type;
  let x = mat2[12], y = mat2[13], z = mat2[14];
  const u = hypot(mat2[0], mat2[1], mat2[2]), v = hypot(mat2[4], mat2[5], mat2[6]), w = hypot(mat2[8], mat2[9], mat2[10]);
  if (u * v * w === 0) return;
  const m = [mat2[0] / u, mat2[1] / u, mat2[2] / u, mat2[4] / v, mat2[5] / v, mat2[6] / v, mat2[8] / w, mat2[9] / w, mat2[10] / w];
  let W = u, H = v, D = w, kind = 0, taper = 0, faces;
  if (type === "BoxGeometry") {
    W *= p.width / 2;
    H *= p.height / 2;
    D *= p.depth / 2;
  } else if (type === "CylinderGeometry" || type === "ConeGeometry") {
    const a = (_a = p.radiusTop) != null ? _a : 0, b = (_b = p.radiusBottom) != null ? _b : p.radius;
    H *= p.height / 2;
    W *= max(a, b);
    D *= max(a, b);
    taper = (a - b) / max(a, b);
    kind = 1;
  } else if (type === "SphereGeometry") {
    W *= p.radius;
    H *= p.radius;
    D *= p.radius;
    kind = 2;
  } else if (type === "IcosahedronGeometry" || type === "DodecahedronGeometry" || type === "OctahedronGeometry") {
    faces = [];
    kind = 3;
    W = H = D = 0;
    for (let i = first; i + 8 < xyz.length; i += 9) {
      const a = xyz[i] - x, b = xyz[i + 1] - y, c = xyz[i + 2] - z;
      const q = xyz[i + 3] - xyz[i], r = xyz[i + 4] - xyz[i + 1], s = xyz[i + 5] - xyz[i + 2];
      const l = xyz[i + 6] - xyz[i], n = xyz[i + 7] - xyz[i + 1], e = xyz[i + 8] - xyz[i + 2];
      let A = r * e - s * n, B = s * l - q * e, C = q * n - r * l;
      const j = hypot(A, B, C);
      if (j < 1e-10) continue;
      A /= j;
      B /= j;
      C /= j;
      faces.push(A, B, C, a * A + b * B + c * C);
      for (let t = i; t < i + 9; t += 3) {
        W = max(W, abs(xyz[t] - x));
        H = max(H, abs(xyz[t + 1] - y));
        D = max(D, abs(xyz[t + 2] - z));
      }
    }
    if (faces.length) add({ tag, kind, x, y, z, faces: new Float32Array(faces) }, W, H, D);
    return;
  } else if (type === "TorusGeometry") {
    for (let i = 0; i < 32; i++) {
      const a = i * Math.PI / 16, q = p.radius * cos(a) * u, r = p.radius * sin(a) * v, d = p.tube * max(u, v, w);
      ellipsoid(tag, x + m[0] * q + m[3] * r, y + m[1] * q + m[4] * r, z + m[2] * q + m[5] * r, d, d, d);
    }
    return;
  } else return;
  if (W <= 0 || H <= 0 || D <= 0) return;
  const span = (i) => abs(m[i]) * W + abs(m[3 + i]) * H + abs(m[6 + i]) * D;
  return add({ tag, kind, x, y, z, w: W, h: H, d: D, m, taper }, span(0), span(1), span(2));
}
function setMoving(o, dx, dy, dz) {
  o.sx = dx;
  o.sy = dy;
  o.sz = dz;
}
var nearest = { depth: 0, nx: 0, ny: 0, nz: 0, tag: "", o: null };
function test(o, x, y, z, r, out) {
  const X = x - (o.sx || 0), Y = y - (o.sy || 0), Z = z - (o.sz || 0);
  if (Y + r <= o.minY || Y - r >= o.maxY || X + r <= o.minX || X - r >= o.maxX || Z + r <= o.minZ || Z - r >= o.maxZ || o.off) return;
  const a = X - o.x, b = Y - o.y, c = Z - o.z;
  let distance = -Infinity, A = 0, B = 0, C = 0;
  if (o.kind === 3) {
    const p = o.faces;
    for (let i = 0; i < p.length; i += 4) {
      const d = p[i] * a + p[i + 1] * b + p[i + 2] * c - p[i + 3];
      if (d >= r) return;
      if (d > distance) {
        distance = d;
        A = p[i];
        B = p[i + 1];
        C = p[i + 2];
      }
    }
  } else {
    const m = o.m, u = m[0] * a + m[1] * b + m[2] * c, v = m[3] * a + m[4] * b + m[5] * c, w = m[6] * a + m[7] * b + m[8] * c;
    const W = o.w, H = o.h, D = o.d;
    let i = 0, j = 0, k = 0;
    if (o.kind === 0) {
      const dx = abs(u) - W, dy = abs(v) - H, dz = abs(w) - D;
      if (dx > 0 || dy > 0 || dz > 0) {
        i = u - clamp(u, -W, W);
        j = v - clamp(v, -H, H);
        k = w - clamp(w, -D, D);
        distance = sqrt(i * i + j * j + k * k);
      } else {
        distance = max(dx, dy, dz);
        if (distance === dx) i = u > 0 ? 1 : -1;
        else if (distance === dy) j = v > 0 ? 1 : -1;
        else k = w > 0 ? 1 : -1;
      }
    } else if (o.kind === 1) {
      const f = W / D, L2 = sqrt(u * u + w * w * f * f), slope = W * o.taper / (2 * H);
      const across = L2 - W * (1 - 0.5 * abs(o.taper)) - slope * clamp(v, -H, H), end = abs(v) - H;
      if (across <= 0 || end <= 0) {
        distance = max(across / sqrt(1 + slope * slope), end);
        if (distance === end) j = v > 0 ? 1 : -1;
        else {
          i = L2 > 0 ? u / L2 : 1;
          j = -slope;
          k = L2 > 0 ? w * f * f / L2 : 0;
        }
      } else {
        i = L2 > 0 ? across * u / L2 : 0;
        k = L2 > 0 ? across * w * f / L2 : 0;
        j = v > 0 ? end : -end;
        distance = sqrt(i * i + j * j + k * k);
      }
    } else {
      const U = W * W, V = H * H, Q = D * D;
      const level = sqrt(u * u / U + v * v / V + w * w / Q);
      if (level <= 1) {
        i = u / U;
        j = v / V;
        k = w / Q;
        distance = (level - 1) * min(W, H, D);
        if (level < 1e-8) j = 1;
      } else {
        let lo = 0, hi = max(W, H, D) * sqrt(u * u + v * v + w * w);
        for (let h = 0; h < 13; h++) {
          const t = (lo + hi) * 0.5;
          if (U * u * u / (U + t) ** 2 + V * v * v / (V + t) ** 2 + Q * w * w / (Q + t) ** 2 > 1) lo = t;
          else hi = t;
        }
        i = u * lo / (U + lo);
        j = v * lo / (V + lo);
        k = w * lo / (Q + lo);
        distance = sqrt(i * i + j * j + k * k);
        if (!distance) {
          i = u / U;
          j = v / V;
          k = w / Q;
        }
      }
    }
    if (distance >= r - out.depth) return;
    const L = 1 / max(1e-12, sqrt(i * i + j * j + k * k));
    A = (m[0] * i + m[3] * j + m[6] * k) * L;
    B = (m[1] * i + m[4] * j + m[7] * k) * L;
    C = (m[2] * i + m[5] * j + m[8] * k) * L;
  }
  if (distance < r - out.depth) {
    out.depth = r - distance;
    out.nx = A;
    out.ny = B;
    out.nz = C;
    out.tag = o.tag;
    out.o = o;
  }
}
var none = [];
function probe(x, y, z, r, out = nearest, terrain = true) {
  out.depth = 0;
  out.tag = "";
  out.o = null;
  if (terrain && y - r < 10) {
    const h = surfaceAt(x, z, true);
    if (y - r < h) {
      out.depth = h - y + r;
      out.nx = out.nz = 0;
      out.ny = 1;
      out.tag = "terrain";
    }
  }
  const cells = grid2.get(bucket(x, z)) || none;
  for (let i = 0; i < cells.length; i++) test(cells[i], x, y, z, r, out);
  return out.depth > 0 ? out : null;
}
var tmp = {};
var contact = {};
var bands = [[0.39, 0.388], [0.677, 0.671], [0.981, 0.756], [1.29, 0.49]];
function bodyHit(x, y, z, extra = 0, hat = false, out = contact) {
  out.depth = 0;
  for (let j = 0; j < bands.length; j++) {
    const p = bands[j], r = p[1] + extra, at = y + p[0];
    if (probe(x, at, z, r, tmp, false) && tmp.depth > out.depth) Object.assign(out, tmp);
  }
  if (y < 18) for (const [dx, dz] of toe) {
    if (probe(x + 0.235 * dx, y + 0.155, z + 0.235 * dz, 0.152 + extra, tmp, false) && tmp.depth > out.depth) Object.assign(out, tmp);
  }
  if (hat && probe(x, y + 1.46, z, 0.446 + extra, tmp, false) && tmp.depth > out.depth) Object.assign(out, tmp);
  return out.depth > 1e-6 ? out : null;
}
var toe = [[0, 1], [0, -1], [1, 0], [-1, 0], [0.707, 0.707], [-0.707, 0.707], [0.707, -0.707], [-0.707, -0.707]];
var reach = Array.from({ length: 12 }, (_, i) => [cos(i * Math.PI / 6), sin(i * Math.PI / 6)]);
function groundY(x, z) {
  let h = surfaceAt(x, z, true);
  for (const [dx, dz] of reach) {
    h = max(h, surfaceAt(x + 0.46 * dx, z + 0.46 * dz, true) - 8e-3, surfaceAt(x + 0.713 * dx, z + 0.713 * dz, true) - 0.244);
  }
  return h;
}
function flySweep(p, x, y, z, dx, dy, dz, dt) {
  const steps = max(1, ceil(hypot(dx, dy, dz) / 0.125)), scale = 1 / steps;
  let below = false, above = false, tag = "", ratio = 1;
  for (let j = 0; j < steps; j++) {
    const ox = x, oy = y, oz = z;
    x += dx * scale;
    y += dy * scale;
    z += dz * scale;
    const base2 = y > 10 ? 0 : groundY(x, z);
    if (y < base2) {
      y = base2;
      below = true;
    }
    for (let k = 0; k < 10; k++) {
      const h = bodyHit(x, y, z, 0, p.hat);
      if (!h) break;
      const { nx, ny, nz, depth } = h;
      tag = h.tag;
      const push = depth + 45e-5;
      x += nx * push;
      y += ny * push;
      z += nz * push;
      if (ny > 0.55) below = true;
      if (ny < -0.55) above = true;
      if (!k && abs(ny) < 0.42 && -(dx * nx + dz * nz) > 0.73 * hypot(dx, dz)) {
        const side = dx * nz - dz * nx;
        const glide = min(0.067, scale * hypot(dx, dz) * 0.53) * (abs(side) < 5e-3 ? 1 : Math.sign(side));
        x += nz * glide;
        z -= nx * glide;
        y += abs(glide) * 0.47;
      }
      if (!k && ny < -0.64 && dy > 0) {
        const tx = x - summit[0], tz = z - summit[1], len = hypot(tx, tz);
        const glide = min(0.09, dy * scale * 0.79);
        x += glide * (len > 0 ? tx / len : 1);
        z += glide * (len > 0 ? tz / len : 0);
      }
      y = max(y, groundY(x, z));
    }
    if (bodyHit(x, y, z, 0, p.hat) && !bodyHit(ox, oy, oz, 0, p.hat)) {
      x = ox;
      y = oy;
      z = oz;
    }
  }
  if (bodyHit(x, y, z, 0.29, p.hat)) ratio = 0.11;
  p.tiltScale = ratio;
  p.airContact = tag;
  p.x = x;
  p.z = z;
  p.high = hypot(x - summit[0], z - summit[1]) <= 4.37 && y >= skyY - 0.024;
  p.under = abs(x) < 1.89 && abs(z + 12) < 6 && y < surfaceAt(x, z) - 0.021;
  p.y = y - (p.high ? skyY : surfaceAt(x, z, p.under));
  p.above = above;
  p.below = below;
  return y;
}
function sight(x, y, z, dx, dy, dz) {
  const n = ceil(hypot(dx, dy, dz) / 0.16);
  for (let j = 1; j <= n; j++) {
    const s = j / n;
    if (probe(x + s * dx, y + s * dy, z + s * dz, 0.162)) return (j - 1) / n;
  }
  return 1;
}
function airLens(camera, g, origin) {
  const c = camera.position, a = g.hero, x = a.x, y = (a.high ? skyY : surfaceAt(x, a.z, a.under)) + a.y + 0.91, z = a.z;
  const dx = c.x - x, dy = c.y - y, dz = c.z - z;
  const reach2 = hypot(dx, dz), base2 = Math.atan2(dx, dz);
  let k = sight(x, y, z, dx, dy, dz);
  if (k === 1) return;
  let best = k * reach2, X = dx * k, Y = dy * k, Z = dz * k;
  for (const [angle2, rise] of [[0, 0.49], [0.44, 0.27], [-0.44, 0.27], [0, 0.94], [0.91, 0.36], [-0.91, 0.36], [0, -0.3], [1.57, 0.24], [-1.57, 0.24], [3.14, 0.27]]) {
    const u = sin(base2 + angle2) * reach2, v = dy + rise * reach2, w = cos(base2 + angle2) * reach2;
    const t = sight(x, y, z, u, v, w), score2 = reach2 * t / (1 + 0.35 * abs(angle2) + 0.43 * abs(rise));
    if (score2 > best) {
      best = score2;
      X = u * t;
      Y = v * t;
      Z = w * t;
    }
    if (best >= reach2 * 0.72) break;
  }
  c.set(x + X, y + Y, z + Z);
  camera.lookAt(origin);
}
var { sin: sin2, cos: cos2, min: min2, max: max2, hypot: hypot2, abs: abs2, sqrt: sqrt2, PI } = Math;
var angle = (a) => Math.atan2(sin2(a), cos2(a));
var damp = (a, b, k, dt) => a + (b - a) * (1 - Math.exp(-k * dt));
var base = (p) => p.high ? skyY : surfaceAt(p.x, p.z, p.under);
var height = (p) => base(p) + p.y;
function pawn(x, z) {
  return { x, z, y: 0, yaw: PI, dy: 0, run: 0, high: false, under: false, bank: 0, pitch: 0, land: 0 };
}
var rail = (o) => o[4] === "rail" || o[4] === "lamp";
function hull(o, x, z, y) {
  const [cx, cz, r, top, type, , h] = o;
  let dx = x - cx, dz = z - cz;
  if (type === "cottage" || type === "chest" || type === "house") {
    const roof = type === "cottage", w = type === "house" ? 2.48 : roof ? y > h + 1.96 ? 1.91 : 1.64 : 0.56, d = type === "house" ? 2.04 : roof ? y > h + 1.96 ? 1.69 : 1.51 : 0.41;
    const rx = dx - clamp(dx, -w, w), rz = dz - clamp(dz, -d, d);
    if (rx || rz) {
      const n = hypot2(rx, rz);
      return [n, rx / n, rz / n];
    }
    return abs2(dx) - w > abs2(dz) - d ? [abs2(dx) - w, dx < 0 ? -1 : 1, 0] : [abs2(dz) - d, 0, dz < 0 ? -1 : 1];
  }
  const dist = hypot2(dx, dz);
  const radius = type === "mill" ? clamp(2 - 0.133 * (y - surfaceAt(cx, cz)), 0.31, 2) : r;
  return [dist - radius, dist ? dx / dist : 1, dist ? dz / dist : 0];
}
function crown(o, x, z) {
  if (o[4] === "cottage") return o[3] - 0.623 * min2(1.86, abs2(x - o[0]));
  if (o[4] === "rock") return o[3] - min2(0.55, hypot2(x - o[0], z - o[1]) ** 2 / max2(0.05, o[2]) * 0.51);
  return o[3];
}
function ceiling(p) {
  return 28;
}
function clearance(x, z, y, high = false, under = false, cap = 3, airborne = false) {
  if (airborne) {
    const hit = bodyHit(x, y, z);
    return hit ? max2(0, 0.56 - hit.depth) : bodyHit(x, y, z, 0.27) ? 0.81 : cap;
  }
  for (const o of high ? stakes : obstacles) {
    if (abs2(x - o[0]) > o[2] + cap + 0.4 || abs2(z - o[1]) > o[2] + cap + 0.4 || y >= crown(o, x, z) - 1e-3 || under && rail(o)) continue;
    cap = min2(cap, hull(o, x, z, y)[0]);
  }
  return cap;
}
function move(p, dx, dz, dt, air = false) {
  const y = height(p), old = p.high;
  let x = p.x + dx, z = p.z + dz;
  const edge = shore(p.x, p.z);
  if (edge > 60 && (!air || dx || dz)) {
    const R = max2(0.1, hypot2(p.x, p.z + 2)), nx = p.x / R, nz = (p.z + 2) / R;
    const wind2 = smooth((edge - 60) / 3.2), push = wind2 * (max2(0, dx * nx + dz * nz) + dt * 4.3);
    x -= push * nx;
    z -= push * nz;
  }
  if (air) {
    flySweep(p, p.x, y, p.z, x - p.x, 0, z - p.z, dt);
    return;
  }
  const inSpan = abs2(x) < 2.12 && abs2(z + 12) < 6;
  let under = !air && inSpan && (p.under || abs2(p.x) >= 2.12 && y + 1.36 < deckAt(z) - 0.34);
  if (!air && under && deckAt(z) - 0.34 < y + 1.35) {
    z = p.z;
    under = abs2(x) < 2.12;
  }
  const radius = metric({ x, z }, summit);
  let high = radius <= 4.37 && y >= skyY - 0.095;
  for (let pass = 0; pass < 3; pass++) {
    let changed = false;
    for (const o of high ? stakes : obstacles) {
      const range = o[2] + 1.06;
      if (abs2(x - o[0]) > range || abs2(z - o[1]) > range || under && rail(o)) continue;
      const top = crown(o, x, z);
      if (y >= top - 1e-3) continue;
      if (o[4] === "rock" && top <= surfaceAt(x, z, under) + 0.25) continue;
      const [dist, nx, nz] = hull(o, x, z, y);
      const r = o[4] === "fence" || o[4] === "rail" ? 0.423 : o[4] === "tree" ? 0.51 : pawRadius;
      if (dist < r - 1e-5) {
        x += nx * (r - dist);
        z += nz * (r - dist);
        changed = true;
      }
    }
    if (!changed) break;
  }
  high = hypot2(x - summit[0], z - summit[1]) <= 4.37 && y >= skyY - 0.095;
  p.x = x;
  p.z = z;
  p.high = high;
  p.under = under;
  const floor2 = base(p);
  if (old && !high || y - floor2 > 0.27) p.y = max2(0, y - floor2);
  else p.y = 0;
}
function support(p) {
  let top = base(p);
  const y = height(p);
  for (const o of p.high ? stakes : obstacles) {
    if (abs2(p.x - o[0]) > o[2] + 0.8 || abs2(p.z - o[1]) > o[2] + 0.8 || p.under && rail(o)) continue;
    const h = crown(o, p.x, p.z);
    if (h <= y + 0.023 && h > top && hull(o, p.x, p.z, y)[0] < 0.38) top = h;
  }
  for (const [a, b, k] of arches) if (abs2(p.z - b) < 0.64 * k && abs2(p.x - a) < 3.2 * k) {
    const h = ground(a, b) + 4.23 * k + sqrt2(max2(0, (3.2 * k) ** 2 - (p.x - a) ** 2));
    if (h < y + 0.18) top = max2(top, h);
  }
  return top;
}
var teal = "#197978";
var pale = "#dfecdf";
var ink = "#194954";
var cream = "#fffbee";
var amber = "#ffdb83";
var pages = { backpack: "\u6211\u7684\u80CC\u5305", print: "\u7167\u7247", memoryCard: "\u6000\u91CC\u7684\u8BB0\u5FC6", mbti: "\u6211\u7684\u5C0F\u72D7\u6027\u683C", interior: "\u5E03\u7F6E\u5C0F\u5C4B", games: "\u5C9B\u4E0A\u6311\u6218", result: "\u6311\u6218\u624B\u8BB0", animal: "\u65B0\u670B\u53CB", achieve: "\u65C5\u9014\u6210\u5C31", closet: "\u4E2A\u6027\u88C5\u626E", routes: "\u53BB\u54EA\u91CC\u73A9" };
var pageSize = { achieve: 4, closet: 6, interior: 6, routes: 6, backpack: 4 };
function items2(st) {
  const s = st.g.save;
  switch (st.panel) {
    case "backpack":
      return st.bagTab === "keepsakes" ? keepsakes : st.bagTab === "cards" ? notes : s.photoShots;
    case "closet":
      return styles.slice(1);
    case "interior":
      return decor;
    case "achieve":
      return achievements;
    case "routes":
      return placesToVisit;
  }
  return [];
}
function controls(st) {
  var _a;
  const g = st.g, s = g.save, list = [], rows = items2(st), page2 = st.page || 0, panel2 = st.panel;
  const put = (id, x, y, w, h, label, fill = pale, sz = 14) => list.push({ id, x, y, w, h, label, fill, sz });
  const four = (prefix, y) => s.frames.forEach((n, i) => put(prefix + i, (i - 1.5) * 109, y, 101, 33, "\u76F8\u6846 " + (i + 1) + (n != null ? " \xB7 \u5DF2\u6302" : ""), n == null ? pale : amber, 12));
  if (pageSize[panel2]) {
    const n = pageSize[panel2], max4 = Math.max(1, Math.ceil(rows.length / n));
    if (page2 > 0) put("prevPage", -175, 115, 89, 32, "\u4E0A\u4E00\u9875");
    if (page2 < max4 - 1) put("nextPage", 175, 115, 89, 32, "\u4E0B\u4E00\u9875");
    if (panel2 === "backpack") {
      ["\u7167\u7247", "\u7EAA\u5FF5\u7269", "\u660E\u4FE1\u7247"].forEach((v, i) => put("bag" + i, (i - 1) * 142, -74, 134, 33, v, st.bagTab === ["photos", "keepsakes", "cards"][i] ? teal : pale));
    }
    if (panel2 === "closet") {
      for (let i = 0; i < 2; i++) put("dress" + i, (i - 0.5) * 163, -71, 149, 34, names[i], st.dressing === i ? teal : pale);
      put("wear0", 0, 115, 184, 32, s.wear[st.dressing] ? "\u6362\u56DE\u539F\u91CE" : "\u539F\u91CE \xB7 \u7A7F\u6234\u4E2D", teal, 13);
    }
    if (panel2 === "interior") put("layout", 0, 115, 185, 33, "\u5BF9\u8C03\u8336\u51E0\u548C\u5C0F\u7A9D", teal, 13);
    if (panel2 === "routes") {
      ["\u98CE\u666F", "\u6311\u6218", "\u52A8\u7269"].forEach((v, i) => put("routeTab" + i, (i - 1) * 140, -73, 126, 32, v, page2 === i ? teal : pale));
    }
    for (let k = 0; k < n; k++) {
      const i = k + page2 * n;
      if (i >= rows.length) break;
      const x = (k % 2 - 0.5) * 218, y = Math.floor(k / 2);
      if (panel2 === "backpack") put("entry" + i, x, -17 + y * 73, 210, 67, "", pale);
      if (panel2 === "achieve") put("medal" + i, 0, -60 + 43 * k, 428, 39, "", ((_a = s.achievementStates) == null ? void 0 : _a[i]) ? "#fff0c7" : pale);
      if (panel2 === "closet") put("wear" + (i + 1), (k % 3 - 1) * 146, -13 + Math.floor(k / 3) * 66, 138, 59, "", s.wear[st.dressing] === i + 1 ? amber : s.unlocked.includes(i + 1) ? pale : "#eaeade");
      if (panel2 === "interior") put("furn" + i, x, -56 + y * 57, 210, 51, "", canDecorate(s, i) ? "#e0f0dc" : "#efeade");
      if (panel2 === "routes") put("goTo" + i, x, -26 + y * 47, 208, 39, rows[i].name, (i < 6 ? s.regionVisits : i < 12 ? s.gamesCompleted : s.animalsSeen).includes(rows[i].id) ? amber : pale);
    }
  } else if (panel2 === "print") {
    if (!st.zoom) {
      four("frame", 112);
      put("zoom", 0, -9, 308, 172, "", null);
    }
  } else if (panel2 === "mbti") {
    const q = mbtiQuestions[s.mbtiAnswers.length];
    if (q) {
      put("mbti0", -111, 45, 215, 51, q[1], teal);
      put("mbti1", 111, 45, 215, 51, q[2], amber);
    } else {
      put("mbtiReset", -102, 90, 172, 40, "\u91CD\u65B0\u6D4B\u8BD5");
      put("toWear", 102, 90, 172, 40, "\u53BB\u8BBE\u7F6E\u7A7F\u6234", teal);
    }
  } else if (panel2 === "games" || panel2 === "result") {
    put("startGame", -103, 88, 188, 44, panel2 === "games" ? "\u5F00\u59CB\u6311\u6218" : "\u518D\u73A9\u4E00\u6B21", teal);
    put("continue", 103, 88, 188, 44, "\u7EE7\u7EED\u63A2\u7D22");
  } else if (panel2 === "animal") {
    ["\u6253\u62DB\u547C", "\u5582\u70B9\u5FC3", "\u6478\u6478"].forEach((v, i) => put("pet" + i, (i - 1) * 141, 82, 131, 45, v, i === 1 ? amber : teal));
  }
  return list;
}
function icon(c, n, x, y, got) {
  c.save();
  c.translate(x, y);
  c.fillStyle = got ? "#ffda94" : "#e8e1d1";
  c.beginPath();
  c.arc(0, 0, 20, 0, Math.PI * 2);
  c.fill();
  c.lineWidth = 1.7;
  c.strokeStyle = got ? "#99502e" : "#a7ab99";
  c.fillStyle = got ? ["#ff9b96", "#fff7ef", "#55aca2", "#ee8568"][n % 4] : "#dfdbce";
  if ([0, 11].includes(n)) {
    c.beginPath();
    c.moveTo(0, 11);
    c.bezierCurveTo(-36, -16, 36, -16, 0, 11);
    c.fill();
    c.stroke();
    for (let k = -1; k <= 1; k++) {
      c.beginPath();
      c.moveTo(0, 10);
      c.lineTo(7 * k, -6);
      c.stroke();
    }
  } else if ([6, 13, 16, 17].includes(n)) {
    c.fillRect(-12, -8, 24, 16);
    c.strokeRect(-12, -8, 24, 16);
    c.beginPath();
    c.moveTo(-12, -7);
    c.lineTo(0, 3);
    c.lineTo(12, -7);
    c.stroke();
  } else if ([2, 3, 4, 14].includes(n)) {
    c.rotate(0.64);
    c.beginPath();
    c.ellipse(0, -2, 7, 11, 0, 0, Math.PI * 2);
    c.fill();
    c.stroke();
    c.beginPath();
    c.moveTo(0, -8);
    c.lineTo(0, 14);
    c.stroke();
  } else {
    for (let j = 0; j < 6; j++) {
      c.rotate(Math.PI / 3);
      c.beginPath();
      c.ellipse(0, 7, 4, 6, 0, 0, Math.PI * 2);
      c.fill();
      c.stroke();
    }
  }
  c.restore();
}
function drawPage(c, state, txt, rect2, star2) {
  var _a;
  const g = state.g, s = g.save, p = state.panel, page2 = state.page || 0, rows = items2(state);
  const labels = controls(state), values = progress(s);
  const text = (str, x, y, size = 14, color = ink, width = 425) => txt(str, x, y, size, color, width);
  if (p === "print" && state.zoom) {
    const shot = state.images.get(state.selected);
    if (shot) c.drawImage(shot, -235, -132, 470, 264);
    return;
  }
  for (const r of labels) {
    const { x, y, w, h, id } = r;
    if (r.fill) rect2(c, x, y, w, h, 12, r.fill);
    if (r.label) text(r.label, x, y, r.sz, r.fill === teal ? cream : ink, w - 12);
    if (id.startsWith("entry")) {
      const i = +id.slice(5);
      if (state.bagTab === "keepsakes") {
        const k = keepsakes[i], got = s.keepsakes.includes(i);
        icon(c, i, x - 75, y, got);
        text(k[0], x + 20, y - 10, 15);
        text(got ? k[1] : "\u5BFB\u8BBF \xB7 " + k[1], x + 20, y + 11, 12, teal, 136);
      } else {
        const j = state.bagTab === "cards" ? -1 - i : rows.length - 1 - i, photo = s.photoShots[j], im = state.images.get(j);
        if (im) c.drawImage(im, x - 101, y - 28, 97, 56);
        const on = j >= 0 || i < s.chapters;
        text(on ? (photo == null ? void 0 : photo.location) || notes[i][0] : "\u5C1A\u672A\u89E3\u9501", x + 50, y - 9, 13, ink, 96);
        text(((_a = photo == null ? void 0 : photo.date) == null ? void 0 : _a.slice(5, 16)) || "\u6545\u4E8B " + (i + 1), x + 50, y + 10, 11, teal, 91);
      }
    } else if (id.startsWith("medal")) {
      const i = +id.slice(5), [n, goal2, reward] = rows[i];
      star2(c, -191, y, 11, values[i] === goal2 ? "#e99b26" : "#aec3b4", 5);
      text(n, -102, y, 14, ink, 151);
      text(values[i] + " / " + goal2, 19, y, 13, teal, 65);
      text((s.badge === i ? "\u4F69\u6234 \xB7 " : "") + reward, 130, y, 13, ink, 148);
    } else if (id.startsWith("wear") && id !== "wear0") {
      const i = +id.slice(4), ok = s.unlocked.includes(i), wear = s.wear[state.dressing] === i;
      text(styles[i], x, y - 10, 14, ink, 130);
      text(wear ? "\u7A7F\u6234\u4E2D" : ok ? "\u70B9\u51FB\u7A7F\u6234" : i >= 7 ? Object.values(mbtiOutfits)[i - 7].code + " \u89E3\u9501" : needs[i], x, y + 11, 12, teal, 127);
    } else if (id.startsWith("furn")) {
      const i = +id.slice(4), on = canDecorate(s, i);
      text(decor[i], x, y - 10, 14);
      text(on ? "\u66F4\u6362 \xB7 " + variants[i][s.home.layout[i]] : "\u89E3\u9501 \xB7 " + unlocks[i], x, y + 10, 12, teal, 189);
    }
  }
  if (pageSize[p]) {
    const pages2 = Math.max(1, Math.ceil(rows.length / pageSize[p]));
    if (p === "closet" || p === "interior") text(page2 + 1 + " / " + pages2, -169, -114, 12, teal, 72);
    else text(page2 + 1 + " / " + pages2 + (p === "achieve" ? "   \xB7   \u70B9\u4EAE\u540E\u53EF\u4F69\u6234\u79F0\u53F7" : ""), 0, 115, 12, teal, 227);
    if (p === "backpack" && !rows.length) text("\u5728\u300C\u52A8\u4F5C\u300D\u91CC\u62CD\u5F20\u7167\uFF0C\u5E26\u56DE\u5BB6\u5427\u3002", 0, 12, 17, teal);
  } else if (p === "print") {
    const n = state.selected, im = state.images.get(n), photo = s.photoShots[n];
    if (im) c.drawImage(im, -151, -92, 302, 170);
    text(photo ? photo.location + (photo.chapter ? " \xB7 \u7B2C" + photo.chapter + "\u7AE0" : " \xB7 \u5E8F\u7AE0") : notes[-1 - n][0], -192, -49, 12, ink, 75);
    text(photo ? photo.date.slice(0, 10) : "\u6545\u4E8B\u660E\u4FE1\u7247", -192, -28, 11, teal, 75);
    text(photo ? photo.date.slice(11) : "", -192, -11, 12, teal, 75);
    if (photo) {
      for (const [k, i] of [photo.lead, photo.companion].entries()) if (i != null) {
        text(names[i], 193, -49 + 55 * k, 12, ink, 72);
        text(styles[photo.wear[i]], 193, -30 + 55 * k, 11, teal, 76);
      }
    }
    text((photo == null ? void 0 : photo.title) || notes[-1 - n][2], 0, 87, 12, teal);
    text("\u70B9\u56FE\u653E\u5927", -190, 47, 11, teal, 74);
    if (state.bound != null) text("\u5DF2\u6302 " + (state.bound + 1), 192, 59, 13, teal);
  } else if (p === "memoryCard") {
    const i = state.selected, k = keepsakes[i], on = s.keepsakes.includes(i);
    icon(c, i, 0, -62, on);
    text(k[0], 0, -18, 21);
    text(k[1], 0, 15, 15, teal);
    text(on ? k[2] : "\u6563\u6B65\u65F6\u591A\u7559\u5FC3\uFF0C\u8FD9\u4E00\u9875\u8FD8\u5728\u7B49\u6211\u3002", 0, 56, 15);
  } else if (p === "mbti") {
    const n = s.mbtiAnswers.length, q = mbtiQuestions[n], o = mbtiOutfits[s.mbti];
    if (q) {
      text("\u7B2C " + (n + 1) + " / " + mbtiQuestions.length + " \u9898", 0, -71, 14, teal);
      text(q[0], 0, -16, 20);
      text("\u51ED\u7B2C\u4E00\u53CD\u5E94\u9009\u5C31\u597D\uFF0C\u8FD9\u662F\u5C0F\u72D7\u7684\u8DA3\u5473\u6D4B\u8BD5\u3002", 0, 103, 12, teal);
    } else if (o) {
      text(s.mbti + " \xB7 " + o.title, 0, -57, 21, teal);
      text(o.line, 0, -12, 15);
      text("\u89E3\u9501\u4E86 " + o.name, 0, 33, 17, teal);
    }
  } else if (p === "animal") {
    const a = animals[state.animal];
    text(a.name, 0, -57, 22, teal);
    text(["\u5B83\u6253\u4E86\u4E2A\u6EDA\uFF0C\u6084\u6084\u628A\u809A\u76AE\u6652\u6696\u3002", "\u5B83\u7684\u8033\u6735\u6BD4\u811A\u5148\u8DF3\u4E86\u8D77\u6765\u3002", "\u6C34\u6CE2\u4E00\u5708\u5708\uFF0C\u50CF\u5728\u7ED9\u6211\u5199\u4FE1\u3002", "\u5B83\u628A\u98CE\u85CF\u5728\u7FC5\u8180\u4E0B\u9762\u3002", "\u5B83\u7D27\u7D27\u62B1\u7740\u4ECA\u5929\u6361\u6765\u7684\u677E\u679C\u3002", "\u5B83\u628A\u5C0F\u9662\u91CC\u6700\u6696\u7684\u4E00\u5757\u5730\u7559\u7ED9\u6211\u3002"][state.animal], 0, -13, 16);
    text("\u76F8\u8BC6\u7EAA\u5FF5 \xB7 " + a.keepsake, 0, 26, 14, teal);
  } else if (p === "games" || p === "result") {
    const gm = games[state.game], r = g.gameResult;
    text(gm.name, 0, -66, 21, teal);
    text(r ? (r.won ? "\u6311\u6218\u6210\u529F" : "\u4E0B\u6B21\u518D\u6765") + " \xB7 " + r.count + "/" + r.total + " \xB7 \u5F97\u5206 " + r.score : gm.goal, 0, -23, 17);
    text(((r == null ? void 0 : r.caught.length) ? r.caught.join("\u3001") + " \xB7 " : "") + ((r == null ? void 0 : r.won) ? "\u5E26\u56DE\u4E86" : "\u901A\u5173\u7EAA\u5FF5 \xB7 ") + gm.reward, 0, 22, 15, teal);
  }
}
var ivory = "#fff9e9";
var ink2 = "#194954";
var blue = "#176a70";
var teal2 = "#1b8980";
var sun = "#ffd364";
var night = "rgba(12,49,58,.61)";
function rect(c, x, y, w, h, r, fill, stroke, line2 = 1) {
  const a = Math.min(w * 0.5, h * 0.5, r);
  x -= w / 2;
  y -= h / 2;
  c.beginPath();
  c.moveTo(x + a, y);
  c.arcTo(x + w, y, x + w, y + h, a);
  c.arcTo(x + w, y + h, x, y + h, a);
  c.arcTo(x, y + h, x, y, a);
  c.arcTo(x, y, x + w, y, a);
  if (fill) {
    c.fillStyle = fill;
    c.fill();
  }
  if (stroke) {
    c.lineWidth = line2;
    c.strokeStyle = stroke;
    c.stroke();
  }
}
function spot(c, x, y, r, fill, edge, width = 1) {
  c.beginPath();
  c.arc(x, y, r, 0, TAU);
  if (fill) {
    c.fillStyle = fill;
    c.fill();
  }
  if (edge) {
    c.lineWidth = width;
    c.strokeStyle = edge;
    c.stroke();
  }
}
function line(c, v, color, w) {
  c.strokeStyle = color;
  c.lineWidth = w;
  c.beginPath();
  c.moveTo(v[0], v[1]);
  for (let j = 2; j < v.length; j += 2) c.lineTo(v[j], v[j + 1]);
  c.stroke();
}
function star(c, x, y, r, color, n = 4) {
  c.fillStyle = color;
  c.beginPath();
  for (let j = 0; j < n * 2; j++) {
    const d = j % 2 ? r * 0.42 : r, a = j * Math.PI / n;
    c.lineTo(x + Math.sin(a) * d, y - Math.cos(a) * d);
  }
  c.closePath();
  c.fill();
}
function glyph(c, icon2, x, y, size, color = ivory) {
  c.save();
  c.translate(x, y);
  c.scale(size / 40, size / 40);
  c.lineJoin = c.lineCap = "round";
  const l = (v, w = 2.85, col = color) => line(c, v, col, w), circ = (x2, y2, r) => spot(c, x2, y2, r, null, color, 2.54);
  switch (icon2) {
    case "settings":
      circ(0, 0, 5);
      circ(0, 0, 12);
      for (let j = 0; j < 8; j++) {
        c.rotate(TAU / 8);
        l([0, -12, 0, -15.5], 4.2);
      }
      break;
    case "jump":
      l([-10, 1, 0, -10, 10, 1], 3.7);
      l([0, -8, 0, 11], 3.7);
      l([-11, 14, 11, 14], 2.25);
      break;
    case "dash":
      for (const d of [-6, 6]) l([d - 4, -11, d + 5, 0, d - 4, 11], 4.1);
      break;
    case "wing":
      for (const d of [-1, 1]) {
        c.save();
        c.scale(d, 1);
        l([0, 9, 3, -5, 17, -11, 14, -3, 6, 2]);
        l([11, 3, 2, 10]);
        c.restore();
      }
      break;
    case "sound":
      spot(c, 0, 6, 6, color);
      for (let d of [-12, -4, 4, 12]) spot(c, d, -4 - Math.abs(d) * -0.32, 3.3, color);
      break;
    case "map":
      l([-14, -9, -5, -13, 4, -9, 14, -13, 14, 9, 4, 13, -5, 9, -14, 13, -14, -9], 2.3);
      l([-5, -13, -5, 9], 2);
      l([4, -9, 4, 13], 2);
      break;
    case "bag":
      rect(c, 0, 2, 26, 23, 6, null, color, 2.7);
      l([-7, -9, -5, -15, 5, -15, 7, -9], 2.7);
      l([-11, 0, 11, 0], 2);
      l([0, -1, 0, 4], 3);
      break;
    case "close":
      l([-9, -9, 9, 9]);
      l([9, -9, -9, 9]);
      break;
    case "guide":
      l([-10, 11, -5, -5, 10, -11, 5, 5, -10, 11]);
      spot(c, 0, 0, 2.4, color);
      break;
    case "go":
      l([-3, -7, 5, 0, -3, 7], 3.4);
      break;
    case "lock":
      rect(c, 0, 5, 20, 15, 4, color);
      circ(0, -4, 7);
      break;
    case "gold":
    case "white": {
      const white2 = icon2 === "white", fur = white2 ? "#fffdfa" : "#fcd28b";
      for (const s of [-1, 1]) {
        if (white2) spot(c, 11 * s, -8, 6.5, fur);
        else {
          c.save();
          c.translate(12 * s, -3);
          c.rotate(-s * 0.62);
          rect(c, 0, 0, 7.4, 16, 4.1, "#ecab57");
          c.restore();
        }
      }
      rect(c, 0, 1, 26, 23, 11, fur);
      for (const s of [-1, 1]) spot(c, 4.5 * s, 1, 1.43, "#331f21");
      spot(c, 0, 1, 1.43, "#331f21");
      l([-4, 4, -2, 5, 0, 3, 2, 5, 4, 4], 1.6, "#331f21");
      break;
    }
  }
  c.restore();
}
function logo(c, family, x, y, size) {
  c.save();
  c.translate(x, y);
  c.lineJoin = c.lineCap = "round";
  c.font = "bold " + size + "px " + family;
  c.textBaseline = "middle";
  c.textAlign = "center";
  const text = "maltese\u4E16\u754C", w = c.measureText(text).width;
  c.strokeStyle = "rgba(18,64,70,.32)";
  c.lineWidth = size * 0.223;
  c.strokeText(text, 0, size * 0.064);
  c.strokeStyle = "#1e6870";
  c.lineWidth = size * 0.17;
  c.strokeText(text, 0, 0);
  c.fillStyle = "#ffe6a0";
  c.fillText(text, 0, size * 0.053);
  c.fillStyle = "#fff9df";
  c.fillText(text, 0, 0);
  for (const s of [-1, 1]) {
    star(c, s * (w * 0.5 + size * 0.4), -size * 0.034, size * 0.243, "#19636c");
    star(c, s * (w * 0.5 + size * 0.4), -size * 0.05, size * 0.19, sun);
    star(c, s * (w * 0.5 + size * 0.58), -size * 0.32, size * 0.088, ivory);
  }
  c.restore();
}
var album = [];
function preloadAlbum() {
  for (let i = 0; i < notes.length; i++) memory(i);
}
function memory(i) {
  if (!album[i]) {
    const im = new __douyinInteractBridgeWin.Image(), item = album[i] = { im, done: false };
    im.onload = () => {
      item.done = true;
    };
    im.src = "photos/note" + i + ".jpg";
  }
  return album[i];
}
function uiLayout(box, w, h, state) {
  const W = box.right - box.left, H = box.bottom - box.top, sc = Math.max(0.13, Math.min(W / 624, H / 309, 1.65));
  const y = box.top, bot = box.bottom, cx = (box.left + box.right) / 2, cy = (y + bot) / 2, left = box.left, right = box.right;
  let hits = [], parts = {};
  const hit = (id, x, y2, width, height2 = width) => {
    const o = { id, x, y: y2, w: width * sc, h: height2 * sc };
    hits.push(o);
    parts[id] = o;
  };
  const panel2 = state.panel;
  const rel = (id, x, y2, w2, h2) => hit(id, cx + x * sc, cy + y2 * sc, w2, h2);
  const g = state.g;
  if (g == null ? void 0 : g.talk) {
    if (g.talk.reply < 0) {
      hit("answer0", cx - 124 * sc, bot - 28 * sc, 238, 44);
      hit("answer1", cx + 124 * sc, bot - 28 * sc, 238, 44);
    } else hit("next", cx, bot - 28 * sc, 214, 44);
  } else if (panel2 === "moves") {
    const dual = g.save.met;
    hit("close", cx + 231 * sc, bot - 147 * sc, 40);
    for (let i = 0; i < (dual ? 3 : 2); i++) hit("tab" + i, cx + (i - (dual ? 1 : 0.5)) * 135 * sc, bot - 147 * sc, 126, 38);
    const tab = state.tab, arr = tab === 0 ? solo : tab === 1 ? spots : together;
    arr.forEach((row, i) => hit(
      tab === 1 ? "visit" + i : "play" + (tab === 2 ? solo.length + spots.length + i : i),
      cx + (i % 4 - 1.5) * 118 * sc,
      bot - (94 - Math.floor(i / 4) * 56) * sc,
      110,
      49
    ));
    if (tab === 2) hit("follow", cx + 59 * sc, bot - 38 * sc, 220, 49);
  } else if (panel2) {
    rel("close", 211, -114, 40);
    if (panel2 === "options") {
      rel("music", -99, -37, 188, 41);
      rel("effects", 99, -37, 188, 41);
      rel("journal", -99, 14, 188, 46);
      rel("diary", 99, 14, 188, 46);
      rel("wardrobe", 0, 66, 387, 46);
      rel("personality", -142, 115, 126, 34);
      rel("achieve", 0, 115, 130, 34);
      rel(state.home ? "tips" : "return", 142, 115, 131, 34);
    }
    if (panel2 === "diary") {
      rel("earlier", -155, 111, 104, 38);
      rel("later", 155, 111, 104, 38);
    }
    if (pages[panel2]) for (const b of controls(state)) rel(b.id, b.x, b.y, b.w, b.h);
    if (panel2 === "journal") for (let i = 0; i < 4; i++) rel("note" + i, (i - 1.5) * 110, -69, 103, 36);
    if (panel2 === "map") rel("routes", -112, 124, 199, 30);
    if (panel2 === "map") for (let i = 0; i < 6; i++) rel("warp" + i, 127, -62 + i * 35, 188, 32);
    if (panel2 === "tips") rel("back", 0, 110, 208, 37);
  } else if (!state.feed) {
    if (g == null ? void 0 : g.indoor) {
      for (const [i, id] of ["decorate", "frames", "quiz", "homeExit"].entries()) hit(id, cx + (i - 1.5) * 133 * sc, bot - 26 * sc, 125, 42);
      return { hits, parts, box, sc, w, h, cx, cy };
    }
    hit((g == null ? void 0 : g.game) ? "abandon" : "settings", right - 28 * sc, y + 28 * sc, 46);
    if (state.home) {
      for (let i = 0; i < 2; i++) hit("pick" + i, cx + (i - 0.5) * 202 * sc, bot - 32 * sc, 190, 53);
    } else {
      if (!(g == null ? void 0 : g.game)) {
        hit("map", left + 29 * sc, y + 28 * sc, 47);
        hit("bag", left + 83 * sc, y + 28 * sc, 47);
        hit("guide", cx, y + 28 * sc, 225, 47);
      }
      hit("stick", left + 79 * sc, bot - 77 * sc, 132);
      if (g == null ? void 0 : g.flight) {
        hit("up", right - 47 * sc, bot - 126 * sc, 70);
        hit("down", right - 47 * sc, bot - 46 * sc, 70);
        hit("sprint", right - 125 * sc, bot - 46 * sc, 65);
      } else if (g == null ? void 0 : g.game) {
        hit("act", right - 53 * sc, bot - 62 * sc, 91);
        hit("sprint", right - 148 * sc, bot - 62 * sc, 64);
      } else {
        hit("moves", right - 91 * sc, y + 28 * sc, 63, 44);
        hit("jump", right - 47 * sc, bot - 45 * sc, 72);
        hit("wing", right - 126 * sc, bot - 43 * sc, 65);
        hit("act", right - 47 * sc, bot - 128 * sc, 70);
        hit("sprint", right - 126 * sc, bot - 119 * sc, 61);
      }
    }
  }
  return { hits, parts, box, sc, w, h, cx, cy };
}
function paint(c, font, layout, state, profile) {
  const { box, sc, w, h, cx, cy, parts } = layout, g = state.g, s = profile.save;
  c.lineCap = c.lineJoin = "round";
  function txt(str, x, y, size, color = ink2, limit = 900, align = "center") {
    c.font = size + "px " + font;
    const tw = c.measureText(str).width;
    if (tw > limit) c.font = size * limit / tw + "px " + font;
    c.fillStyle = color;
    c.textAlign = align;
    c.textBaseline = "middle";
    c.fillText(str, x, y);
  }
  function pill(id, text, fill = blue, color = ivory, size = 16) {
    const r = parts[id];
    if (!r) return;
    rect(c, r.x, r.y, r.w, r.h, 15 * sc, fill, "#fff7de", sc * 1.4);
    txt(text, r.x, r.y, size * sc, color, r.w - 10 * sc);
  }
  if (g == null ? void 0 : g.talk) {
    const d = g.talk, spoken = d.reply !== -1, who = spoken && d.index >= 9 && !d.side ? g.friend : names[s.lead];
    const y = box.bottom - 92 * sc;
    rect(c, cx, y, 553 * sc, 75 * sc, 20 * sc, "rgba(13,58,63,.92)", "#fff8d9", 1.6 * sc);
    const line2 = spoken ? d.replies[d.reply] : d.line;
    txt((d.side ? "\u98CE\u94C3\u65E5\u5E38" : d.index + 1 + " / " + trail.length) + "   \xB7   " + d.title + "     " + who, cx, y - 20 * sc, 13 * sc, "#ffe197", 440 * sc);
    const lines = line2.length > 29 ? [line2.slice(0, Math.round(line2.length / 2)), line2.slice(Math.round(line2.length / 2))] : [line2];
    lines.forEach((l, j2) => txt(l, cx, y + (lines.length > 1 ? 2 + j2 * 21 : 12) * sc, 16.8 * sc, ivory, 515 * sc));
    if (!spoken) {
      pill("answer0", d.options[0], teal2);
      pill("answer1", d.options[1], "#ffe3aa", ink2);
    } else pill("next", !d.side && d.index === trail.length - 1 ? "\u6536\u8FDB\u624B\u8BB0 \xB7 \u7EE7\u7EED\u73A9" : "\u6536\u8FDB\u624B\u8BB0", teal2);
    return;
  }
  if (state.panel === "moves") {
    rect(c, cx, box.bottom - 88 * sc, 520 * sc, 173 * sc, 22 * sc, "rgba(19,61,63,.91)", ivory, 1.4 * sc);
    const tab = state.tab;
    ["\u6211\u7684\u52A8\u4F5C", "\u5C9B\u4E0A\u65E5\u5E38", "\u548C" + g.friend].forEach((n, i) => pill("tab" + i, n, tab === i ? sun : blue, tab === i ? ink2 : ivory, 15));
    const close = parts.close;
    glyph(c, "close", close.x, close.y, 32 * sc);
    (tab === 0 ? solo : tab === 1 ? spots : together).forEach((row, i) => {
      const id = tab === 1 ? "visit" + i : "play" + (tab === 2 ? solo.length + spots.length + i : i), slot = parts[id];
      const checked = tab === 1 ? book(s).days[i] >= 0 : s.daily.includes(+id.slice(4));
      const col = checked ? "#fff0c9" : "#f5f8e9";
      if (tab !== 1) pill(id, row[1], col, ink2, 16);
      else {
        rect(c, slot.x, slot.y, slot.w, slot.h, 13 * sc, col);
        txt(row[1], slot.x, slot.y - 8 * sc, 15.5 * sc, ink2);
        txt(row[3] + " \xB7 \u5BFB\u8DEF", slot.x, slot.y + 11 * sc, 11.5 * sc, blue, 100 * sc);
      }
      if (checked) star(c, slot.x - slot.w * 0.4, slot.y - 13 * sc, 5 * sc, "#e89321");
    });
    if (tab === 2) pill("follow", book(s).follow ? "\u8BA9" + g.friend + "\u539F\u5730\u4F11\u606F" : "\u53EB" + g.friend + "\u8DDF\u4E0A\u6765", teal2);
    return;
  }
  if (state.panel) {
    c.fillStyle = "rgba(9,41,54,.43)";
    c.fillRect(0, 0, w, h);
    c.save();
    c.translate(cx, cy);
    c.scale(sc, sc);
    rect(c, 0, 3, 486, 287, 26, "rgba(21,62,60,.48)");
    rect(c, 0, 0, 486, 286, 26, ivory, "#fffeef", 3);
    const title = pages[state.panel] || { options: "\u8BBE\u7F6E", map: "\u98CE\u94C3\u5C9B", closet: "\u6210\u5C31\u88C5\u626E", tips: "\u64CD\u4F5C\u6307\u5357", journal: "\u65E7\u65E5\u76F8\u518C", diary: "\u5BFB\u53CB\u624B\u8BB0", backpack: "\u80CC\u5305", mbti: "\u6027\u683C\u6D4B\u8BD5 \xB7 \u4E2A\u6027\u88C5\u626E", interior: "\u5C0F\u72D7\u4E4B\u5BB6", games: "3D \u6E38\u620F" }[state.panel];
    txt(title, 0, -114, 21);
    for (const d of [-1, 1]) star(c, 94 * d, -116, 7, "#efa338");
    spot(c, 211, -114, 17, "#e0ebe4");
    glyph(c, "close", 211, -114, 29, blue);
    if (pages[state.panel]) drawPage(c, state, txt, rect, star);
    if (state.panel === "options") {
      txt(profile.status() + "   \xB7   \u63A2\u7D22\u5EA6 " + s.percent + "%   \xB7   \u6700\u9AD8\u5206 " + s.best, 0, -80, 12, "#587879");
      for (const [i, key, text] of [[0, "music", "\u80CC\u666F\u97F3\u4E50"], [1, "effects", "\u4E92\u52A8\u97F3\u6548"]]) {
        const x = i ? 99 : -99, y = -37;
        rect(c, x, y, 188, 41, 14, "#e0efe7");
        txt(text, x - 75, y, 15, ink2, 98, "left");
        rect(c, x + 49, y, 54, 24, 14, s[key] ? teal2 : "#9cafa7");
        spot(c, x + 49 + (s[key] ? 14 : -14), y, 9, ivory);
      }
      for (let i = 0; i < 2; i++) {
        const x = i ? 99 : -99;
        rect(c, x, 14, 188, 46, 14, teal2);
        txt(i ? "\u5BFB\u53CB\u624B\u8BB0" : "\u65E7\u65E5\u76F8\u518C", x - 23, 14, 16, ivory);
        txt(i ? g.chapter + " / " + trail.length : s.chapters + " / 4", x + 58, 14, 13, "#ffedb6");
      }
      rect(c, 0, 66, 387, 46, 15, blue);
      star(c, -165, 66, 9, sun, 5);
      txt("\u6210\u5C31\u88C5\u626E", -101, 66, 17, ivory);
      txt(s.unlocked.length + " / " + styles.length, 107, 66, 15, "#ffedb6");
      glyph(c, "go", 165, 66, 28);
      txt("\u6027\u683C\u6D4B\u8BD5", -142, 115, 15, blue);
      txt("\u6210\u5C31\u56FE\u9274", 0, 115, 15, blue);
      txt(state.home ? "\u64CD\u4F5C\u6307\u5357" : state.saving ? "\u6B63\u5728\u540C\u6B65" : state.failed ? "\u91CD\u8BD5\u540C\u6B65" : "\u5B58\u6863\u56DE\u5230\u9996\u9875", 142, 115, 14, blue, 127);
    }
    if (state.panel === "diary") {
      const list = memories(s), pos = Math.min(list.length - 1, state.entry), row = list[pos];
      txt(names[s.lead] + "   \xB7   \u5BFB\u53CB " + g.chapter + "/" + trail.length + "     \u65E5\u5E38 " + book(s).days.filter((i) => i >= 0).length + "/8     \u6253\u5361 " + s.shotsTaken, 0, -82, 14, teal2);
      rect(c, 0, -7, 429, 117, 19, "#e6f0df");
      if (row) {
        const [d, k] = row;
        txt(d.title, 0, -44, 17, blue);
        txt(d.line, 0, -17, 14, ink2, 412);
        txt("\u6211\u8BF4\u300C" + d.options[k] + "\u300D", 0, 10, 15, "#955228");
        txt(d.replies[k], 0, 34, 14, ink2, 409);
      } else txt("\u70B9\u7F57\u76D8\uFF0C\u8DDF\u7740\u811A\u5370\u53BB\u627E" + g.friend + "\u5427\u3002", 0, -4, 16, ink2);
      const badges = s.achievements.filter((n) => !styles.includes(n));
      txt(badges.length ? badges.join(" \xB7 ") : "\u8D70\u8D70\u505C\u505C\uFF0C\u8BD5\u8BD5\u516D\u4E2A\u4E0D\u540C\u7684\u52A8\u4F5C\u3002", 0, 70, 13, teal2, 417);
      for (let i of [-1, 1]) {
        rect(c, 155 * i, 111, 104, 38, 12, blue);
        txt(i < 0 ? "\u4E0A\u4E00\u9875" : "\u4E0B\u4E00\u9875", 155 * i, 111, 14, ivory);
      }
      txt(pos + 1 + " / " + list.length, 0, 111, 14, blue);
    }
    if (state.panel === "journal") {
      const j2 = state.note, card = notes[j2];
      for (let i = 0; i < 4; i++) {
        const x = (i - 1.5) * 110, on = i < s.chapters;
        rect(c, x, -69, 103, 36, 12, on ? i === j2 ? blue : "#e1f0e5" : "#ebeade");
        if (on) txt(notes[i][0], x, -69, 13, i === j2 ? ivory : ink2, 97);
        else {
          glyph(c, "lock", x - 31, -69, 18, "#78918c");
          txt(["\u5E8F\u7AE0", "\u7B2C\u4E00\u7AE0", "\u7B2C\u4E8C\u7AE0", "\u7B2C\u4E09\u7AE0"][i], x + 9, -69, 13, "#68837f");
        }
      }
      if (!s.chapters) {
        txt("\u9009\u62E9\u4E3B\u89D2\uFF0C\u53BB\u5BFB\u56DE\u670B\u53CB\u5427", 0, 25, 17, teal2);
        txt("\u8DEF\u4E0A\u9047\u89C1\u7684\u6545\u4E8B\u4F1A\u7559\u5728\u8FD9\u91CC\u3002", 0, 59, 14, blue);
      } else {
        const shot = memory(j2);
        rect(c, -118, 36, 208, 158, 14, "#efcd98");
        if (!shot.done) {
          glyph(c, "white", -119, 18, 78);
          txt("\u7FFB\u5F00\u8FD9\u9875\u56DE\u5FC6", -119, 75, 14, blue);
        } else {
          c.drawImage(shot.im, -220, -41.5, 204, 153);
        }
        for (let i = 0; i < 3; i++) {
          const y = -29 + 53 * i, is = card[1 + i * 2] === "\u5C0F\u767D";
          rect(c, 113, y + 12, 219, 48, 12, is ? "#e2efe7" : "#ffe9bc");
          txt(card[1 + i * 2], 16, y + 1, 11, is ? teal2 : "#916134", 80, "left");
          txt(card[2 + i * 2], 16, y + 21, 14, ink2, 199, "left");
        }
        txt("\u65C5\u9014\u4FE1\u7B3A   " + s.letters.length + " / " + letters.length + "        \u8D70\u8FC7   " + Math.round(s.distance) + " \u7C73", 0, 127, 11, blue);
      }
    }
    if (state.panel === "tips") {
      const rows = ["\u5DE6\u4FA7\u79FB\u52A8\uFF0C\u62D6\u52A8\u753B\u9762\u8F6C\u5411\u3002\u70B9\u4E0A\u65B9\u7F57\u76D8\u81EA\u52A8\u5BFB\u8DEF\u3002", "\u9760\u8FD1\u7EBF\u7D22\u70B9\u722A\u5370\uFF0C\u56DE\u97F3\u5EAD\u6309\u4E00\u3001\u4E8C\u3001\u4E09\u5171\u9E23\u3002", "\u4E24\u53EA\u90FD\u80FD\u98DE\u3002\u70B9\u8D77\u98DE\uFF0C\u6309\u4F4F\u5347\u964D\uFF0C\u677E\u5F00\u60AC\u505C\u3002", "\u7A7A\u4E2D\u53EF\u52A0\u901F\uFF0C\u964D\u5230\u5730\u9762\u4F1A\u6536\u7FFC\u3002\u5C0F\u767D\u53EF\u4E8C\u6BB5\u8DF3\u3002", "\u52A8\u4F5C\u91CC\u80FD\u6253\u5361\u3001\u627E\u65E5\u5E38\u3002\u91CD\u9022\u540E\u53EF\u4EE5\u4E00\u8D77\u73A9\u3002", "\u8BBE\u7F6E\u53EF\u7FFB\u624B\u8BB0\u3001\u6362\u88C5\u626E\u3001\u56DE\u9996\u9875\u8D70\u53E6\u4E00\u6761\u8DEF\u7EBF\u3002"];
      rows.forEach((s2, i) => txt(s2, 0, -72 + i * 28, 14, ink2, 434));
      rect(c, 0, 110, 208, 37, 16, teal2);
      txt("\u77E5\u9053\u4E86", 0, 110, 15, ivory);
    }
    if (state.panel === "map") {
      const x = -114, y = 6, q = 1.57;
      spot(c, x, y, 110, "#84d7d9");
      spot(c, x, y, 100, "#bfdb8e");
      spot(c, x, y, 88, "#abd88c");
      const riverLine = [];
      for (let i = -57; i <= 57; i += 2) riverLine.push(x + i * q, y + q * river(i));
      line(c, riverLine, "#60bfd0", 8);
      stars.forEach(([a, b], i) => {
        if (!s.stars.includes(i)) star(c, x + q * a, y + q * b, 3.85, "#fff8be", 5);
      });
      chests.forEach(([a, b], i) => {
        if (!s.chests.includes(i)) {
          rect(c, x + q * a, y + q * b, 9, 7, 2, "#ae632f", "#ffe1a4");
          rect(c, x + q * a, y + q * b, 2, 6, 1, sun);
        }
      });
      letters.forEach(([a, b], i) => {
        if (!s.letters.includes(i)) {
          const u = x + q * a, v = y + q * b;
          rect(c, u, v, 13, 9, 2, ivory, "#d45d50", 1.3);
          line(c, [u - 5, v - 3, u, v + 1, u + 5, v - 3], "#d45d50", 1.3);
        }
      });
      for (const [a, b] of stones) star(c, x + q * a, y + q * b, 5, "#7259aa");
      glyph(c, "wing", x + wind[0] * q, y + wind[1] * q, 21, blue);
      star(c, x + summit[0] * q, y + summit[1] * q, 10, "#95529c", 5);
      for (const r of expansionRegions) spot(c, x + r.x * q, y + r.z * q, 4.1, "#f07f41", ivory, 1);
      rect(c, -112, 124, 199, 30, 12, teal2);
      txt("\u65B0\u533A\u57DF \xB7 \u6311\u6218 \xB7 \u52A8\u7269", -112, 124, 14, ivory);
      rect(c, 127, 113, 188, 32, 11, "#ffdf8f");
      txt("\u98CE\u4E4B\u6CC9", 80, 113, 14);
      txt("\u5BFB\u8DEF", 175, 113, 13, blue);
      anchors.forEach(([a, b, n], i) => {
        const on = s.anchors.includes(i);
        spot(c, x + q * a, y + q * b, 6, on ? teal2 : "#688787", ivory, 1.5);
        rect(c, 127, -62 + i * 35, 188, 32, 12, on ? blue : "#e3e8df");
        txt(n, 80, -62 + i * 35, 14, on ? ivory : "#587472");
        txt("\u5BFB\u8DEF", 175, -62 + i * 35, 13, on ? sun : "#5e7274");
      });
      spot(c, x + g.hero.x * q, y + g.hero.z * q, 5.1, "#fc6940", ivory, 2);
      txt("\u661F\u5C51 " + s.stars.length + "/30   \u5B9D\u7BB1 " + s.chests.length + "/8   \u63A2\u7D22 " + s.percent + "%", 0, -88, 12, blue);
    }
    c.restore();
    return;
  }
  if (state.home) {
    const k = Math.min(sc * 43, (box.right - box.left) / 9.8, h * 0.12);
    logo(c, font, cx, Math.max(box.top + k * 0.74, h * 0.187), k);
    if (state.feed) {
      if (state.spark) {
        for (const d of [-1, 1]) {
          star(c, cx + d * h * 0.455, h * 0.44, h * 0.065, sun);
          star(c, cx + d * h * 0.49, h * 0.34, h * 0.031, ivory);
        }
      }
      return;
    }
    for (let i = 0; i < 2; i++) {
      const a = parts["pick" + i], on = s.lead === i, progress2 = s.books[i].choices.length;
      rect(c, a.x, a.y + 3 * sc, a.w, a.h, 23 * sc, "rgba(10,61,63,.48)");
      rect(c, a.x, a.y, a.w, a.h, 23 * sc, i ? "#1a6c70" : "#ffdf99", ivory, 2 * sc);
      glyph(c, i ? "white" : "gold", a.x - 60 * sc, a.y, 41 * sc);
      txt(names[i], a.x + 3 * sc, a.y - 9 * sc, 18 * sc, i ? ivory : ink2);
      txt(progress2 ? "\u7EE7\u7EED\u65C5\u7A0B " + progress2 + "/" + trail.length : "\u53BB\u627E" + names[1 - i], a.x + 3 * sc, a.y + 11 * sc, 12.6 * sc, i ? "#ffefb8" : "#7b451e");
      glyph(c, "go", a.x + 69 * sc, a.y, 26 * sc, i ? ivory : ink2);
    }
  }
  function round(id, icon2, fill = night) {
    const { x, y, w: w2 } = parts[id], r = w2 * 0.457;
    spot(c, x, y, r, fill, "rgba(255,255,242,.86)", sc * 1.55);
    spot(c, x, y, r - 3 * sc, null, "rgba(255,255,244,.21)", sc);
    glyph(c, icon2, x, y, w2 * 0.701);
  }
  if (g == null ? void 0 : g.indoor) {
    ["\u5E03\u7F6E\u5C0F\u5C4B", "\u76F8\u6846\u4E0E\u7167\u7247", "\u6027\u683C\u5C0F\u6D4B\u8BD5", "\u51FA\u95E8\u6563\u6B65"].forEach((v, i) => pill(["decorate", "frames", "quiz", "homeExit"][i], v, i === 3 ? teal2 : night, ivory, 14));
    rect(c, box.left + 86 * sc, box.top + 20 * sc, 164 * sc, 31 * sc, 15 * sc, night);
    txt("\u5C0F\u72D7\u4E4B\u5BB6 \xB7 \u8F7B\u70B9\u76F8\u6846", box.left + 86 * sc, box.top + 20 * sc, 14 * sc, ivory);
    return;
  }
  if (g == null ? void 0 : g.game) round("abandon", "close");
  else round("settings", "settings");
  if (state.home) return;
  if (!g.game) round("bag", "bag");
  if (g.action && !g.like && ["photo", "selfie"].includes(g.action.id) && g.action.t > 0.45 && g.action.phase < 0.88) {
    const flash = Math.max(0, 1 - (g.action.t - 0.45) * 4);
    if (flash) {
      c.fillStyle = "rgba(255,250,237," + flash * 0.64 + ")";
      c.fillRect(0, 0, w, h);
    }
    for (const d of [-1, 1]) for (const e of [-1, 1]) {
      const X = cx + d * 202 * sc, Y = cy + e * 111 * sc;
      line(c, [X - d * 25 * sc, Y, X, Y, X, Y - e * 25 * sc], ivory, 3 * sc);
    }
    rect(c, cx, box.bottom - 23 * sc, 214 * sc, 31 * sc, 16 * sc, night);
    txt("\u98CE\u94C3\u5C9B \xB7 \u7B2C " + s.shotsTaken + " \u5F20\u7559\u5FF5", cx, box.bottom - 23 * sc, 14 * sc, ivory);
    return;
  }
  if (!g.game) round("map", "map");
  const j = parts.stick;
  spot(c, j.x, j.y, 52 * sc, "rgba(26,66,64,.19)", "rgba(255,255,250,.78)", 1.75 * sc);
  spot(c, j.x + g.tx * 30 * sc, j.y + g.ty * 30 * sc, 23 * sc, "rgba(255,255,247,.61)", ivory, 2 * sc);
  const near2 = g.near();
  if (g.game) {
    const m = g.game, y = box.top + 30 * sc;
    rect(c, cx, y, 338 * sc, 55 * sc, 19 * sc, night);
    txt(m.gm.name + "   " + m.count + " / " + m.total + "   " + Math.ceil(m.limit - m.time) + " \u79D2  \xB7  " + m.score + " \u5206", cx + 14 * sc, y - 10 * sc, 14 * sc, ivory, 272 * sc);
    txt(m.hint, cx + 14 * sc, y + 11 * sc, 14 * sc, sun, 266 * sc);
    const pt = m.target || [g.hero.x, g.hero.z];
    c.save();
    c.translate(cx - 140 * sc, y);
    c.rotate(Math.atan2(pt[0] - g.hero.x, g.hero.z - pt[1]) + g.yaw - 0.74);
    glyph(c, "guide", 0, 0, 31 * sc, sun);
    c.restore();
  } else {
    const a = parts.guide, [target, goal2] = g.objective();
    rect(c, a.x, a.y, a.w, a.h, 24 * sc, g.guide ? teal2 : night, "#fffceb", 1.25 * sc);
    const dx = target[0] - g.hero.x, dz = target[1] - g.hero.z;
    c.save();
    c.translate(a.x - 89 * sc, a.y);
    c.rotate(Math.atan2(dx, -dz) + g.yaw - 0.74);
    glyph(c, "guide", 0, 0, 32 * sc, sun);
    c.restore();
    const tip = g.guide ? "\u8F7B\u70B9\u505C\u6B62\u5BFB\u8DEF" : g.flight ? "\u9AD8\u5EA6 " + height(g.hero).toFixed(1) + " \u7C73 \xB7 \u70B9\u6B64\u5BFB\u8DEF" : near2 ? "\u70B9\u53F3\u4FA7\u300C" + near2.name + "\u300D" : "\u8F7B\u70B9\u81EA\u52A8\u5BFB\u8DEF";
    txt(goal2 + "  " + Math.round(metric(g.hero, target)) + "\u7C73", a.x + 10 * sc, a.y - 8 * sc, 15 * sc, ivory, 175 * sc);
    txt(tip, a.x + 10 * sc, a.y + 10 * sc, 11.9 * sc, "#ffeda4", 174 * sc);
    if (g.chapter === 5 && s.puzzle < 3) {
      rect(c, cx, a.y + 38 * sc, 73 * sc, 20 * sc, 10 * sc, night);
      for (let i = 0; i < 3; i++) star(c, cx + (i - 1) * 20 * sc, a.y + 38 * sc, 7 * sc, i < s.puzzle ? "#61ffdf" : i === s.puzzle ? sun : "#b9c8c7");
    }
    if (s.badge != null && achievements[s.badge]) {
      txt(achievements[s.badge][0], parts.bag.x, parts.bag.y + 37 * sc, 12 * sc, ivory, 105 * sc);
    }
  }
  const button = (id, label, icon2, on) => {
    const r = parts[id];
    spot(c, r.x, r.y, r.w * 0.463, on ? "#ab5e1aee" : night, on ? sun : ivory, sc * 1.55);
    if (icon2) glyph(c, icon2, r.x, r.y - 7 * sc, 29 * sc);
    txt(label, r.x, r.y + (icon2 ? 13 : 0) * sc, (icon2 ? 12.8 : 16) * sc, ivory, r.w * 0.82);
  };
  button("sprint", g.flight ? "\u52A0\u901F" : "\u51B2\u523A", "dash", g.boost || g.dash);
  if (g.flight) {
    button("up", "\u4E0A\u5347", null, g.vertical > 0);
    button("down", "\u4E0B\u964D", null, g.vertical < 0);
  } else {
    if (!g.game) {
      pill("moves", "\u52A8\u4F5C", blue, ivory, 15.5);
      button("jump", "\u8DF3\u8DC3", "jump", g.bounces);
      button("wing", "\u8D77\u98DE", "wing", false);
    }
    button("act", (near2 == null ? void 0 : near2.name) || "\u5171\u9E23", "sound", near2);
  }
  if (g.messageTime > 0 || g.like > 0) {
    const y = box.bottom - 24 * sc;
    rect(c, cx, y, 278 * sc, 31 * sc, 16 * sc, night);
    txt(g.like > 0 ? "\u559C\u6B22\u8FD9\u6BB5\u65C5\u7A0B\uFF0C\u6B22\u8FCE\u70B9\u8D5E\u652F\u6301\u4F5C\u8005" : g.notice, cx, y, 13.7 * sc, ivory, 266 * sc);
  }
}
var hoops = Array.from({ length: 8 }, (_, i) => [-40 + 1.25 * Math.sin(i * 0.84), -28.5 + 5.45 * i, 7.45 + Math.sin(i * 0.72) * 0.75]);
var digs = [[42.7, -21], [44.4, -18.7], [40.4, -16.9]];
var chimes = Array.from({ length: 4 }, (_, i) => [-36.3 + (i - 1.5) * 1.78, 26.8]);
var goal = [39, 23.5];
var leaves = [[-26, 22.4], [-23, 24.2], [-25.8, 26.4]];
var name = ["\u4E00", "\u4E8C", "\u4E09", "\u56DB"];
function challenge(g, i) {
  const gm = games[i];
  if (!gm || g.indoor || g.flight || g.talk) return false;
  if (metric(g.hero, [gm.x, gm.z]) > 8) {
    g.navigate([gm.x, gm.z, gm.name]);
    return false;
  }
  g.stop();
  g.speed = g.tx = g.ty = 0;
  g.action = null;
  g.gameResult = null;
  const m = g.game = {
    i,
    id: gm.id,
    gm,
    score: 0,
    count: 0,
    total: [8, 2, 3, 1, 4, 3][i],
    limit: [55, 36, 65, 60, 58, 50][i],
    time: 0,
    cool: 0,
    seq: [0, 2, 1, 3],
    caught: [],
    phase: "cast",
    clock: 0,
    ball: [39, 28],
    vx: 0,
    vz: 0,
    roll: 0,
    focus: 0,
    combo: 0,
    previous: 0,
    marks: []
  };
  if (gm.id === "rings") {
    g.launch();
    g.want = Math.PI;
  }
  if (gm.id === "fishing") g.want = -Math.PI / 2;
  if (gm.id === "bells" || gm.id === "ball") g.want = 0;
  g.turnWait = 1;
  g.activeGame = gm.id;
  g.sound("click");
  updateGame(g, 0);
  return true;
}
function point(m, pt, a, hint, label) {
  m.target = pt;
  m.distance = metric(a, pt);
  m.hint = hint;
  m.label = label;
}
function score(g, fx = "star") {
  const m = g.game;
  m.combo = m.time - m.previous <= 6 ? m.combo + 1 : 1;
  m.previous = m.time;
  m.score += 100 + 20 * (m.combo - 1);
  m.count++;
  m.cool = 0.24;
  g.sound(fx);
  if (m.count === m.total) g.finishGame(true);
}
function updateGame(g, dt) {
  const m = g.game, a = g.hero;
  if (!m) return;
  m.time += dt;
  m.cool = Math.max(0, m.cool - dt);
  if (m.time >= m.limit) return g.finishGame(false);
  if (m.id === "rings") {
    const next = hoops[m.count], dz = a.z - next[1];
    point(m, next, a, "\u73AF\u5FC3\u9AD8 " + next[2].toFixed(1) + " \u7C73 \xB7 \u8FDE\u7A7F " + m.combo, "\u8D77\u98DE");
    if (m.prevZ != null && dz * m.prevZ <= 0 && Math.abs(dz - m.prevZ) > 1e-4 && g.flight && Math.hypot(a.x - next[0], height(a) + 0.85 - next[2]) < 2.02) {
      score(g, "glide");
      m.prevZ = null;
    } else m.prevZ = dz;
  } else if (m.id === "fishing") {
    if (m.phase !== "cast") {
      m.clock += dt;
      if (m.phase === "wait" && m.clock > m.bite) {
        m.phase = "bite";
        g.sound("splash");
      }
      if (m.phase === "bite" && m.clock > m.bite + 1.36) {
        m.phase = "cast";
        m.combo = 0;
        g.say("\u5C3E\u5DF4\u4E00\u7529\uFF0C\u5B83\u8DD1\u5566\u3002\u518D\u8BD5\u4E00\u6B21\uFF01", 1.7);
      }
    }
    point(m, [43, -26], a, m.phase === "bite" ? "\u6D6E\u6F02\u6C89\u5566\uFF0C\u5FEB\u6536\u7AFF\uFF01" : m.phase === "cast" ? "\u7AD9\u5728\u5CB8\u8FB9\uFF0C\u5F80\u6D77\u91CC\u629B\u7AFF" : "\u7B49\u6A59\u8272\u6D6E\u6F02\u6C89\u4E0B\u53BB\u2026", m.phase === "cast" ? "\u629B\u7AFF" : "\u6536\u7AFF");
  } else if (m.id === "treasure") {
    point(m, digs[m.count], a, "\u6C99\u4E0B\u6709\u5FAE\u5149 \xB7 " + metric(a, digs[m.count]).toFixed(1) + " \u7C73", "\u6316\u6398");
    if (m.distance < 3 && m.time > (m.ping || 0)) {
      g.sound("sand");
      m.ping = m.time + 0.32 + 0.25 * m.distance;
    }
  } else if (m.id === "ball") {
    const b = m.ball, dx = b[0] - a.x, dz = b[1] - a.z, d = Math.hypot(dx, dz);
    if (d < 1.14 && d > 1e-3 && a.y < 0.7) {
      const strength = Math.max(0, (Math.sin(a.yaw) * dx + Math.cos(a.yaw) * dz) / d) * g.speed;
      const impulse = Math.max(0, 5.55 * strength - (m.vx * dx + m.vz * dz) / d) + Math.max(0, 1.06 - d) * 10;
      if (impulse > 1 && m.cool <= 0) {
        g.sound("bounce");
        m.cool = 0.25;
      }
      m.vx += impulse * dx / d;
      m.vz += impulse * dz / d;
    }
    b[0] += m.vx * dt;
    b[1] += m.vz * dt;
    m.roll += Math.hypot(m.vx, m.vz) * dt / 0.53;
    m.vx *= Math.exp(-1.55 * dt);
    m.vz *= Math.exp(-1.55 * dt);
    if (Math.abs(b[0] - 39) > 5) {
      b[0] = clamp(b[0], 34, 44);
      m.vx *= -0.66;
    }
    if (b[1] <= goal[1] && Math.abs(b[0] - 39) < 1.57) return score(g, "bounce");
    if (b[1] < 23.3 || b[1] > 33) {
      b[1] = clamp(b[1], 23.3, 33);
      m.vz *= -0.66;
    }
    point(m, b, a, "\u8DD1\u5230\u7403\u540E\u9762\uFF0C\u671D\u82B1\u95E8\u63A8\u7403", "\u91CD\u6446\u7403");
  } else if (m.id === "bells") {
    const d = chimes.map((p) => metric(a, p));
    m.focus = d.indexOf(Math.min(...d));
    point(m, chimes[m.seq[m.count]], a, "\u6309\u987A\u5E8F\u6572\u54CD " + m.seq.map((n, i) => i < m.count ? "\u2713" : name[n]).join("  "), "\u6572" + name[m.focus]);
  } else {
    const [x, z] = leaves[m.count], phase = m.time * 1.43;
    point(m, [x + 1.22 * Math.cos(phase), z + 1.36 * Math.sin(phase * 0.81)], a, "\u8FFD\u4E0A\u4EAE\u8D77\u7684\u90A3\u4E00\u53EA\uFF0C\u8F7B\u8F7B\u78B0\u4E00\u4E0B", "\u8F7B\u78B0");
  }
}
function interactGame(g) {
  const m = g.game;
  if (!m || m.cool > 0) return;
  const a = g.hero;
  if (m.id === "rings") {
    if (!g.flight) g.launch();
    return;
  }
  if (m.id === "ball") {
    m.ball = [39, 28];
    m.vx = m.vz = 0;
    g.say("\u5706\u7403\u6EDA\u56DE\u6765\u4E86");
    return;
  }
  if (m.id === "fishing") {
    if (m.distance > 3.45) {
      g.say("\u5F80\u5CB8\u8FB9\u8D70\u4E00\u70B9");
      return;
    }
    if (m.phase === "cast") {
      m.bite = 1.8 + Math.random() * 2.15;
      m.phase = "wait";
      m.clock = 0;
      g.sound("cast");
    } else if (m.phase === "bite") {
      const fish = m.count ? "\u74F6\u4E2D\u4FE1" : ["\u5C0F\u94F6\u9C7C", "\u73CA\u745A\u9C7C", "\u73CD\u73E0\u8D1D"][Math.floor(Math.random() * 3)];
      m.caught.push(fish);
      m.phase = "cast";
      g.say("\u9493\u5230" + fish + "\u5566\uFF01");
      score(g, "sip");
    } else {
      m.phase = "cast";
      m.combo = 0;
      g.say("\u518D\u8010\u5FC3\u7B49\u4E00\u4F1A\u513F\u5427");
    }
    return;
  }
  if (m.id === "bells") {
    if (metric(a, chimes[m.focus]) > 1.55) {
      g.say("\u9760\u8FD1\u4E00\u53EA\u98CE\u94C3");
      return;
    }
    g.sound("rune" + (m.focus + 1));
    m.flash = m.focus;
    m.lit = m.time + 0.5;
    if (m.seq[m.count] !== m.focus) {
      m.count = m.score = m.combo = 0;
      g.say("\u542C\u9519\u5566\uFF0C\u4ECE\u7B2C\u4E00\u58F0\u518D\u6765");
      return;
    }
    score(g, "paw");
    return;
  }
  if (m.distance > (m.id === "hide" ? 1.56 : 1.23)) {
    g.say("\u518D\u9760\u8FD1\u4E00\u70B9\u70B9");
    return;
  }
  m.marks.push(m.target);
  score(g, m.id === "hide" ? "star" : "sand");
}
var diary = () => ({ choices: [], days: spots.map(() => -1), follow: true, rest: null });
var count = stars.length + chests.length + anchors.length + 2 + letters.length + expansionRegions.length;
function blank() {
  return ensureV007({
    v: 4,
    books: [diary(), diary()],
    daily: [],
    photos: [],
    photoShots: [],
    keepsakes: [],
    animalsSeen: [],
    gamesCompleted: [],
    gameScores: {},
    regionVisits: [],
    frames: [null, null, null, null],
    home: { wallpaper: 0, floor: 0, furniture: [], visited: false },
    mbtiAnswers: [],
    mbti: "",
    mbtiOutfit: "",
    indoor: false,
    met: false,
    letters: [],
    summit: false,
    chapters: 0,
    anchors: [],
    stars: [],
    chests: [],
    puzzle: 0,
    percent: 0,
    score: 0,
    best: 0,
    distance: 0,
    airtime: 0,
    resonance: 0,
    lead: 0,
    music: true,
    effects: true,
    wear: [0, 0],
    unlocked: [0],
    achievements: [],
    last: -1,
    likes: 0
  });
}
function recalc(s) {
  ensureV007(s);
  migrateKeepsakes(s);
  const n = s.stars.length, b = s.chests.length, a = s.anchors.length, p = +(s.puzzle === 3);
  s.chapters = Math.max(s.chapters, book(s).choices.length ? 1 : 0);
  s.met = met(s);
  if (s.chapters && s.anchors.includes(0) && s.stars.includes(0)) s.chapters = Math.max(s.chapters, 2);
  if (s.chapters === 2 && s.letters.includes(0) && s.anchors.includes(1)) s.chapters = 3;
  if (s.chapters === 3 && p && s.chests.includes(1) && s.summit) s.chapters = 4;
  s.score = n * 10 + b * 60 + a * 40 + p * 160 + s.letters.length * 35 + (s.summit ? 120 : 0);
  s.best = Math.max(s.best, s.score);
  s.percent = Math.round((n + b + a + p + s.letters.length + Number(s.summit) + s.regionVisits.length) * 100 / count);
  s.unlocked = [true, n > 0, a > 0, b > 0, p, s.airtime >= 3, s.resonance >= 3].flatMap((yes, i) => yes ? [i] : []).concat(s.mbtiOwned);
  s.achievements = s.unlocked.slice(1).map((i) => styles[i]);
  if (s.books.some((b2) => b2.choices.length > reunion)) s.achievements.push("\u7EC8\u4E8E\u7B49\u5230\u4F60");
  if (s.daily.length >= 6) s.achievements.push("\u6162\u60A0\u60A0\u7684\u4E00\u5929");
  if (s.books.some((b2) => b2.days.every((i) => i >= 0))) s.achievements.push("\u98CE\u94C3\u5C9B\u5E38\u5BA2");
  if (s.books.every((b2) => b2.choices.length === trail.length)) s.achievements.push("\u4E24\u5C01\u56DE\u4FE1");
  s.achievementStates = achievementFlags(s);
  return s;
}
function restore(str) {
  const s = JSON.parse(str);
  function valid(a, max4) {
    return Array.isArray(a) && a.every((i) => Number.isInteger(i) && i >= 0 && i < max4);
  }
  if ((s == null ? void 0 : s.v) === 1) Object.assign(s, { v: 2, letters: [], summit: false, chapters: s.anchors.length || s.stars.length ? 1 : 0 });
  if ((s == null ? void 0 : s.v) === 2) Object.assign(s, { v: 3, books: [diary(), diary()], daily: [], photos: [], met: false });
  if ((s == null ? void 0 : s.v) === 3) Object.assign(s, { v: 4, photoShots: [], keepsakes: [], animalsSeen: [], gamesCompleted: [], gameScores: {}, regionVisits: [], frames: [null, null, null, null], home: { wallpaper: 0, floor: 0, furniture: [], visited: false }, mbtiAnswers: [], mbti: "", mbtiOutfit: "", indoor: false, likes: 0 });
  if ((s == null ? void 0 : s.v) !== 4 || !Array.isArray(s.books) || s.books.length !== 2 || !s.books.every((b) => b && valid(b.choices, 2) && b.choices.length <= trail.length && typeof b.follow === "boolean" && Array.isArray(b.days) && b.days.length === spots.length && b.days.every((n) => [-1, 0, 1].includes(n)) && (b.rest === null || Array.isArray(b.rest) && b.rest.length === 3 && b.rest.every(Number.isFinite) && Math.hypot(b.rest[0], b.rest[1]) < 68 && [0, 1].includes(b.rest[2]))) || !valid(s.daily, activities.length) || !valid(s.photos, 8) || !Array.isArray(s.photoShots) || s.photoShots.length > 32 || !s.photoShots.every((p) => p && typeof p.scene === "string" && p.scene.length < 80 && p.camera && Number.isFinite(p.camera.x) && Number.isFinite(p.camera.y) && Number.isFinite(p.camera.z) && typeof p.filter === "string") || !Array.isArray(s.keepsakes) || !s.keepsakes.every((i) => Number.isInteger(i) && i >= 0 && i < keepsakes.length) || !Array.isArray(s.animalsSeen) || !s.animalsSeen.every((i) => animals.some((a) => a.id === i)) || !Array.isArray(s.gamesCompleted) || !s.gamesCompleted.every((i) => games.some((g) => g.id === i)) || !Array.isArray(s.frames) || s.frames.length !== 4 || !s.frames.every((i) => i === null || Number.isInteger(i) && i >= -s.chapters && i < s.photoShots.length) || !s.home || !Array.isArray(s.home.furniture) || !Array.isArray(s.mbtiAnswers) || s.mbtiAnswers.length > mbtiQuestions.length || typeof s.mbti !== "string" || typeof s.mbtiOutfit !== "string" || typeof s.met !== "boolean" || !valid(s.letters, letters.length) || typeof s.summit !== "boolean" || !valid([s.chapters], 5) || !valid(s.anchors, anchors.length) || !valid(s.stars, stars.length) || !valid(s.chests, chests.length) || !valid(s.wear, styles.length) || s.wear.length !== 2 || !valid([s.puzzle], 4) || !valid([s.lead], 2) || typeof s.music !== "boolean" || typeof s.effects !== "boolean" || !(s.last === -1 || s.anchors.includes(s.last)) || ![s.airtime, s.distance, s.resonance, s.best].every((n) => Number.isFinite(n) && n >= 0)) throw new Error("\u5B58\u6863\u683C\u5F0F\u9519\u8BEF");
  ensureV007(s);
  if (!Array.isArray(s.regionVisits) || !s.regionVisits.every((id) => expansionRegions.some((r) => r.id === id)) || !valid(s.mbtiAnswers, 2) || !Array.isArray(s.mbtiOwned) || !s.mbtiOwned.every((i) => Number.isInteger(i) && i >= 7 && i < styles.length) || s.mbti !== s.mbtiOutfit || s.mbti !== (s.mbtiAnswers.length === 8 ? testResult(s.mbtiAnswers) : "") || !valid(s.home.layout, 3) || s.home.layout.length !== decor.length || !valid(s.home.furniture, decor.length) || typeof s.home.visited !== "boolean" || typeof s.home.swapped !== "boolean" || typeof s.dressed !== "boolean" || ![s.airDistance, s.shotsTaken, s.likes].every((n) => Number.isFinite(n) && n >= 0) || !s.gameScores || typeof s.gameScores !== "object" || !Object.entries(s.gameScores).every(([k, v]) => games.some((g) => g.id === k) && Number.isFinite(v) && v >= 0) || s.photoShots.some((p) => !valid(p.wear, styles.length) || p.wear.length !== 2 || !valid([p.lead], 2) || ![null, 0, 1].includes(p.companion) || !Number.isFinite(p.camera.yaw) || Math.hypot(p.camera.x, p.camera.z) > 69 || ![p.title, p.location, p.date, p.pose, p.filter].every((z) => typeof z === "string" && z.length < 65)) || str.length > 5e4 || /data:image|base64/i.test(str)) throw Error("\u65C5\u7A0B\u8BB0\u5F55\u635F\u574F");
  s.indoor = false;
  for (const key of ["stars", "anchors", "chests", "letters", "daily", "photos", "keepsakes", "animalsSeen", "gamesCompleted", "regionVisits"]) s[key] = Array.from(new Set(s[key]));
  recalc(s);
  s.wear = s.wear.map((i) => s.unlocked.includes(i) ? i : 0);
  return s;
}
function merge(old, local, changes) {
  var _a;
  ensureV007(old);
  ensureV007(local);
  for (const k of ["stars", "anchors", "chests", "letters", "daily", "photos", "keepsakes", "animalsSeen", "gamesCompleted", "regionVisits"]) old[k] = Array.from(new Set(old[k].concat(local[k])));
  const used = new Set(old.frames.filter((n) => n >= 0 && n !== null).map((n) => old.photoShots[n]));
  const cloud = old.frames.map((n) => n == null || n < 0 ? n : old.photoShots[n]);
  const merged = old.photoShots.concat(local.photoShots);
  if (changes.has("frames")) local.frames.forEach((n, k) => {
    if (n != null) {
      cloud[k] = n < 0 ? n : local.photoShots[n];
      used.add(cloud[k]);
    }
  });
  while (merged.length > 32) merged.splice(merged.findIndex((p) => !used.has(p)), 1);
  old.photoShots = merged;
  old.frames = cloud.map((p) => typeof p === "object" && p !== null ? merged.indexOf(p) : p);
  (_a = old.home).visited || (_a.visited = local.home.visited);
  for (let i = 0; i < decor.length; i++) if (changes.has("decor" + i)) old.home.layout[i] = local.home.layout[i];
  if (changes.has("layout")) old.home.swapped = local.home.swapped;
  old.home.wallpaper = old.home.layout[0];
  old.home.floor = old.home.layout[1];
  old.home.furniture = Array.from(new Set(old.home.furniture.concat(local.home.furniture)));
  if (changes.has("mbtiAnswers")) for (const k of ["mbtiAnswers", "mbti", "mbtiOutfit"]) old[k] = local[k];
  old.mbtiOwned = Array.from(/* @__PURE__ */ new Set([...old.mbtiOwned, ...local.mbtiOwned]));
  old.dressed || (old.dressed = local.dressed);
  for (const [k, v] of Object.entries(local.gameScores)) old.gameScores[k] = Math.max(old.gameScores[k] || 0, v);
  old.books.forEach((b, i) => {
    const other = local.books[i];
    if (other.choices.length > b.choices.length) b.choices.push(...other.choices.slice(b.choices.length));
    other.days.forEach((n, j) => {
      if (n !== -1) b.days[j] = n;
    });
    if (changes.has("follow" + i)) {
      b.follow = other.follow;
      b.rest = other.rest;
    }
  });
  old.chapters = Math.max(old.chapters, local.chapters);
  old.summit = old.summit || local.summit;
  old.likes = Math.max(old.likes, local.likes);
  old.puzzle = Math.max(old.puzzle, local.puzzle);
  old.best = Math.max(old.best, local.best);
  for (const k of ["airtime", "resonance", "distance", "airDistance", "shotsTaken"]) old[k] += local[k];
  for (const k of ["music", "effects", "last", "lead", "wear", "badge"]) if (changes.has(k)) old[k] = local[k];
  return recalc(old);
}
var { sin: sin3, cos: cos3, hypot: hypot3, PI: PI2, min: min3, max: max3, abs: abs3 } = Math;
function route(p, goal2, local = false) {
  const step = 0.52, N = 241, mid = (N - 1) / 2, sz = N * N;
  const id = (x, z) => Math.round(z / step + mid) * N + Math.round(x / step + mid);
  const point2 = (i) => [(i % N - mid) * step, (Math.floor(i / N) - mid) * step];
  const start = id(p.x, p.z), open = [start], cost = new Float32Array(sz).fill(Infinity), parent = new Int32Array(sz).fill(-1), est = new Float32Array(sz);
  const seen = new Uint8Array(sz), blocked = new Uint8Array(sz);
  for (const [x, z, r, , type] of obstacles) {
    if (type === "rock" && r < 0.43) continue;
    const center = id(x, z), radius = (type === "cottage" ? 2.28 : r) + pawRadius + 0.11, range = Math.ceil(radius / step);
    for (let i = -range; i <= range; i++) for (let j = -range; j <= range; j++) {
      const k = center + i + j * N, [a, b] = point2(k);
      if (hypot3(a - x, b - z) < radius) blocked[k] = 1;
    }
  }
  cost[start] = 0;
  let end = -1;
  for (let loops = 0; open.length && loops < (local ? 750 : sz); loops++) {
    let best = 0;
    for (let j = 1; j < open.length; j++) if (est[open[j]] < est[open[best]]) best = j;
    const a = open[best];
    open[best] = open[open.length - 1];
    open.pop();
    if (seen[a]) continue;
    seen[a] = 1;
    const [x, z] = point2(a);
    if (hypot3(x - goal2[0], z - goal2[1]) < (local ? 0.75 : stars.includes(goal2) || letters.includes(goal2) || goal2 === wind || trail.includes(goal2) && !chests.includes(goal2) && !anchors.includes(goal2) || spots.some((v) => v[0] === goal2) ? 0.82 : 1.78)) {
      end = a;
      break;
    }
    for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) {
      const k = a + i + j * N;
      if (k < 0 || k >= sz || seen[k] || blocked[k]) continue;
      const [x2, z2] = point2(k);
      if (shore(x2, z2) > 60.7) continue;
      const next = cost[a] + step * (i && j ? 1.414 : 1) * (floorAt(x2, z2) < 0.1 ? 2.4 : 1);
      if (next >= cost[k]) continue;
      parent[k] = a;
      cost[k] = next;
      est[k] = next + hypot3(x2 - goal2[0], z2 - goal2[1]);
      open.push(k);
    }
  }
  let path2 = [goal2];
  for (let j = end; j >= 0 && j !== start; j = parent[j]) path2.push(point2(j));
  return path2;
}
function landingSpot(target, hat) {
  const [x, z] = target, island = target === summit;
  let best = 0, point2 = target;
  for (const r of [0, 0.68, 1.03, 1.32, 1.54, 1.72, 2.06, 2.24, 2.8]) {
    for (let j = 0; j < (r ? 20 : 1); j++) {
      const u = x + r * sin3(j * PI2 / 10), v = z + r * cos3(j * PI2 / 10), y = island ? skyY : surfaceAt(u, v);
      if (bodyHit(u, y, v, 0, hat) || !island && clearance(u, v, y) < 0.58) continue;
      let top = y;
      for (; top < 16.9; top += 0.32) if (bodyHit(u, top, v, 0.015, hat)) break;
      if (top >= 16.9) return [u, v];
      if (top > best) {
        best = top;
        point2 = [u, v];
      }
    }
  }
  return point2;
}
var near = (a, b, d) => metric(a, b) < d;
var insert = (list, k) => {
  if (!list.includes(k)) list.push(k);
};
var inSky = (p, target) => target === summit ? p.high : !p.high;
function location(p) {
  if (p.high) return 5;
  let best = Infinity, n = 0;
  spots.forEach(([target], i) => {
    if (i !== 5 && metric(p, target) < best) {
      n = i;
      best = metric(p, target);
    }
  });
  return n;
}
function photoLocation(p) {
  let best = { name: "\u98CE\u94C3\u5C9B", label: "\u98CE\u94C3\u5C9B" }, d = Infinity;
  for (const [target, , id, label] of spots) {
    const q = metric(p, target);
    if (q < d) {
      d = q;
      best = { name: id, label };
    }
  }
  for (const r of expansionRegions) {
    const q = Math.hypot(p.x - r.x, p.z - r.z);
    if (q < d) {
      d = q;
      best = { name: r.id, label: r.name };
    }
  }
  return best;
}
var Trail = class {
  constructor(save, sound, mark) {
    this.save = save;
    this.sound = sound;
    this.mark = mark;
    this.hero = pawn(0, 7.4);
    this.pal = pawn(-1.75, 7.6);
    this.yaw = this.want = 0;
    this.pitch = this.tilt = 0.247;
    this.keys = {};
    this.steps = this.speed = this.dash = this.pulse = this.bounces = this.clock = this.messageTime = this.stomp = this.rest = this.joy = this.chill = 0;
    this.energy = 1;
    this.tx = this.ty = this.vertical = 0;
    this.notice = "";
    this.guide = this.gliding = this.flight = this.high = false;
    this.turnWait = this.hold = this.idle = this.change = this.boost = this.lift = this.edgeTime = 0;
    this.dest = this.target = this.talk = this.action = null;
    this.auto = false;
    this.framing = 0;
    this.palVisible = false;
    this.dailyTarget = -1;
    this.side = -1;
    this.like = 0;
    this.touch = {};
    this.camTurn = 0;
    this.camPitch = 0.31;
    this.activeGame = "";
    this.game = this.gameResult = null;
    this.indoor = false;
    this.frameRects = [];
    this.fade = 0;
    this.door = null;
    this.poi = null;
    this.petTime = 0;
    this.followStats = { frames: 0, maxXZ: 0, max3D: 0, abrupt: 0, sceneResets: 0, threshold: 0.72 };
  }
  get chapter() {
    return book(this.save).choices.length;
  }
  get friend() {
    return names[1 - this.save.lead];
  }
  get pair() {
    var _a;
    return this.save.met || ((_a = this.talk) == null ? void 0 : _a.index) === reunion && !this.talk.side;
  }
  get close() {
    return this.save.met && !this.gliding && metric(this.pal, [this.hero.x, this.hero.z]) < 3.95 && abs3(height(this.hero) - height(this.pal)) < 1.6;
  }
  begin(lead) {
    const s = this.save;
    s.lead = lead;
    s.chapters = max3(1, s.chapters);
    recalc(s);
    this.mark("lead");
    if (this.chapter === 8 || this.chapter === 9 || this.chapter === 10 && s.summit) {
      this.hero = pawn(summit[0], summit[1] + 0.6);
      this.hero.high = this.high = true;
    } else if (this.chapter > 0) this.travel(s.last, false);
    this.placePal();
    this.say(this.chapter ? "\u7EE7\u7EED\u65C5\u7A0B   \xB7   \u70B9\u7F57\u76D8\u5BFB\u8DEF" : "\u6211\u8981\u53BB\u627E" + this.friend + "   \xB7   \u70B9\u4E0A\u65B9\u7F57\u76D8\u8FFD\u811A\u5370", 3.6);
  }
  placePal() {
    const p = this.hero, b = book(this.save), rest = b.rest;
    if (!b.follow && rest) {
      this.pal = pawn(rest[0], rest[1]);
      this.pal.high = !!rest[2];
    } else {
      this.pal = pawn(p.x - 1.8, p.z + 1.18);
      this.pal.high = p.high;
      this.companion(0.02, true);
    }
  }
  say(text, t = 2.5) {
    this.notice = text;
    this.messageTime = t;
  }
  award(text, sound) {
    const s = this.save, n = s.unlocked.length;
    recalc(s);
    this.joy = 0.59;
    this.sound(sound);
    this.say(text + (n < s.unlocked.length ? " \xB7 \u89E3\u9501" + styles[s.unlocked[s.unlocked.length - 1]] : ""));
    this.mark();
  }
  stop() {
    this.guide = this.auto = false;
    this.dest = this.target = null;
    this.hold = 0;
    this.dailyTarget = -1;
  }
  travel(i, warp = true) {
    if (i < 0 || !this.save.anchors.includes(i)) return;
    if (warp) {
      this.navigate(anchors[i]);
      return;
    }
    const [x, z, n] = anchors[i];
    this.hero = pawn(x, z + 1.79);
    move(this.hero, 0, 0, 0.02);
    this.stop();
    this.action = null;
    this.bounces = this.dash = this.speed = this.lift = 0;
    this.energy = 1;
    this.high = this.gliding = this.flight = false;
    this.want = this.yaw = 0;
    this.tilt = this.pitch = 0.247;
    this.placePal();
  }
  objective() {
    if (this.game) return [this.game.target || [this.hero.x, this.hero.z], this.game.gm.name];
    if (this.dest) return [this.dest, this.dest[2] || "\u98CE\u94C3\u5C9B"];
    const s = this.save, i = this.chapter;
    if (i === 5 && s.puzzle < 3) return [stones[s.puzzle], "\u5171\u9E23\u77F3\u67F1 " + stones[s.puzzle][2]];
    if (i < trail.length) return [trail[i], i === 0 ? "\u627E" + this.friend + " \xB7 \u8FFD\u811A\u5370" : i === 1 ? "\u70B9\u4EAE\u98CE\u8F66\u5761" : i === 2 ? "\u6253\u5F00\u5C0F\u6728\u7BB1" : i === 4 ? "\u70B9\u4EAE\u56DE\u97F3\u5EAD" : i === 5 ? "\u6253\u5F00\u661F\u591C\u5B9D\u7BB1" : i === 8 ? "\u98DE\u5F80\u4E91\u7B3A\u5C9B" : i === 9 ? "\u627E\u5230" + this.friend : i === 11 ? "\u91CE\u9910\u57AB \xB7 \u56DE\u5BB6" : headings[i]];
    let closest, dist = Infinity;
    for (const [arr, done, label] of [[spots.map((o) => o[0]), book(s).days.flatMap((n, k) => n >= 0 ? [k] : []), "\u65E5\u5E38"], [letters, s.letters, "\u5BFB\u627E\u85CF\u4FE1"], [stars, s.stars, "\u62FE\u53D6\u661F\u5C51"], [anchors, s.anchors, "\u70B9\u4EAE\u98CE\u94C3"], [chests, s.chests, "\u5F00\u542F\u5B9D\u7BB1"]]) {
      arr.forEach((item, i2) => {
        const d = metric(this.hero, item);
        if (!done.includes(i2) && d < dist) {
          dist = d;
          closest = [item, label === "\u65E5\u5E38" ? item[2] : label];
        }
      });
    }
    return closest || [anchors[0], "\u63A2\u7D22\u5B8C\u6210"];
  }
  near() {
    if (this.flight || this.hero.y > 0.38 || this.hero.under) return;
    if (this.game) return { kind: "challenge", name: this.game.label };
    if (this.poi && metric(this.hero, this.poi.target) < 2.55) return this.poi;
    const p = this.hero, s = this.save, i = this.chapter, candidates = [];
    if (this.dailyTarget >= 0 && inSky(p, spots[this.dailyTarget][0]) && near(p, spots[this.dailyTarget][0], 1.88)) return { kind: "day", i: this.dailyTarget, name: spots[this.dailyTarget][1] };
    const storyRange = [1.42, 2.52, 2.28, 1.58, 2.56, 2.32, 1.85, 2.1, 2.7, 3.7, 1.8, 1.9, 2.45, 2.45, 2.45, 2.45, 2.45, 2.45][i] || 3.2;
    if (i < trail.length && inSky(p, trail[i]) && near(p, trail[i], storyRange) && (i !== 5 || s.puzzle === 3)) return { kind: "story", i, name: ["\u811A\u5370", "\u98CE\u94C3", "\u6728\u7BB1", "\u8BFB\u4FE1", "\u98CE\u94C3", "\u5F00\u7BB1", "\u770B\u82B1", "\u7EB8\u7B7E", "\u8F66\u7968", "\u91CD\u9022", "\u5750\u5750", "\u91CE\u9910"][i] || headings[i] };
    if (!p.high) for (const [kind, arr, range] of [["bell", anchors, 2.5], ["chest", chests, 2.32], ["pillar", stones, 2.55]]) {
      arr.forEach((v, i2) => {
        if (kind === "chest" && s.chests.includes(i2) || kind === "pillar" && s.puzzle === 3) return;
        const d = metric(p, v);
        if (d < range) candidates.push({ kind, i: i2, d, name: kind === "bell" ? s.anchors.includes(i2) ? "\u4F20\u9001" : "\u70B9\u4EAE" : kind === "chest" ? "\u5F00\u7BB1" : "\u5171\u9E23" });
      });
    }
    const target = this.target || this.objective()[0];
    spots.forEach(([v, n], i2) => {
      if (inSky(p, v) && near(p, v, 1.88)) candidates.push({ kind: "day", i: i2, d: metric(p, v), name: n });
    });
    if (!p.high) {
      animals.forEach((a, i2) => {
        const d = metric(p, [a.x, a.z]);
        if (d < 2.35) candidates.push({ kind: "animal", i: i2, d, name: a.name });
      });
      games.forEach((gm, i2) => {
        const d = metric(p, [gm.x, gm.z]);
        if (d < 2.75) candidates.push({ kind: "game", i: i2, d, name: gm.name });
      });
      expansionRegions.forEach((r, i2) => {
        const d = metric(p, [r.x, r.z]);
        if (d < (r.id === "home" ? 2.36 : 1.7)) candidates.push({ kind: "region", i: i2, d: d + (r.id === "home" ? 0 : 1.3), name: r.id === "home" ? "\u56DE\u5BB6" : r.name });
      });
    }
    return candidates.find((o) => {
      const point2 = o.kind === "day" ? spots[o.i][0] : o.kind === "animal" ? [animals[o.i].x, animals[o.i].z] : o.kind === "game" ? [games[o.i].x, games[o.i].z] : o.kind === "region" ? [expansionRegions[o.i].x, expansionRegions[o.i].z] : { bell: anchors, chest: chests, pillar: stones }[o.kind][o.i];
      return point2 && target && point2[0] === target[0] && point2[1] === target[1];
    }) || candidates.sort((a, b) => a.d - b.d)[0] || (p.high ? { kind: "return", name: "\u4E0B\u5C71" } : near(p, wind, 1.98) ? { kind: "fly", name: "\u8D77\u98DE" } : this.close ? { kind: "pair", name: "\u8D34\u8D34" } : null);
  }
  discussion(i, side = false) {
    const s = this.save;
    this.stop();
    this.speed = this.tx = this.ty = this.dash = 0;
    this.keys = {};
    this.action = null;
    this.talk = page(s.lead, i, side);
    this.talk.reply = -1;
    if (!side) {
      if (i === 0) insert(s.stars, 0);
      if (i === 3) insert(s.letters, 0);
      if (i === 1 || i === 4) {
        s.last = i === 1 ? 0 : 1;
        insert(s.anchors, s.last);
        this.mark("last");
      }
      if (i === 2 || i === 5) insert(s.chests, i === 2 ? 0 : 1);
      if (i === 8) s.summit = true;
      if (i >= 12) {
        const r = expansionRegions[i - 12];
        if (r) {
          insert(s.regionVisits, r.id);
          if (r.id === "sunflower") insert(s.keepsakes, 1);
        }
      }
      if (i === reunion) this.placePal();
    }
    this.sound(side ? "page" : i === reunion ? "duet" : i === 5 || i === 2 ? "chest" : i === 1 || i === 4 ? "bell" : "letter");
    recalc(s);
    this.mark();
  }
  choose(k) {
    const d = this.talk, s = this.save, b = book(s);
    if (!d || d.reply !== -1 || ![0, 1].includes(k)) return;
    d.reply = k;
    if (d.side) {
      b.days[d.index] = k;
      this.perform(solo.length + d.index, true);
    } else {
      b.choices.push(k);
      recalc(s);
      if (d.index === reunion) {
        b.follow = true;
        b.rest = null;
      }
      this.animate(d.anim[k], d.index >= reunion && this.close);
      if (d.anim[k] === "photo" || d.anim[k] === "selfie") this.capturePhoto();
      if (d.index === 10 && k === 0) this.action.id = "bench";
      this.sound(d.index === reunion ? "duet" : k ? "woof" : "star");
    }
    this.joy = 0.62;
    this.mark("choices");
  }
  capturePhoto() {
    const s = this.save;
    const shot = photoSnapshot(this, photoLocation(this.hero));
    s.shotsTaken++;
    if (s.photoShots.length >= 32) {
      const drop = s.photoShots.findIndex((p, i) => !s.frames.includes(i));
      s.photoShots.splice(drop, 1);
      s.frames = s.frames.map((n) => n != null && n > drop ? n - 1 : n);
    }
    s.photoShots.push(shot);
    insert(s.photos, location(this.hero));
    recalc(s);
    this.mark("photoShots");
    this.sound("shutter");
    this.say("\u7167\u7247\u6536\u8FDB\u80CC\u5305 \xB7 " + shot.location, 2.3);
    return shot;
  }
  petAnimal(i) {
    const a = animals[i];
    if (!a) return;
    this.petTime = 2.6;
    this.petIndex = i;
    this.animate("wave");
    insert(this.save.animalsSeen, a.id);
    const n = keepsakes.findIndex((k) => k[0] === a.keepsake);
    if (n >= 0) insert(this.save.keepsakes, n);
    this.save.regionVisits.includes(a.region) || this.save.regionVisits.push(a.region);
    recalc(this.save);
    this.joy = 0.56;
    this.sound(a.sound || "woof");
    this.mark("animalsSeen");
    this.say(a.name + "\u671D\u6211\u70B9\u70B9\u5934 \xB7 \u7EAA\u5FF5\u7269\u5DF2\u6536\u8FDB\u80CC\u5305", 2.8);
  }
  startGame(i) {
    return challenge(this, i);
  }
  gameTap() {
    interactGame(this);
  }
  finishGame(won = false) {
    const m = this.game;
    if (!m) return;
    const gm = m.gm, s = this.save;
    this.gameResult = { i: m.i, won, score: m.score, count: m.count, total: m.total, caught: m.caught };
    this.game = null;
    this.activeGame = "";
    this.stop();
    this.speed = this.tx = this.ty = this.vertical = 0;
    if (!won) {
      this.say("\u98CE\u5728\u7B49\u4F60\uFF0C\u518D\u8BD5\u4E00\u6B21\u5427");
      return;
    }
    s.gameScores[gm.id] = max3(s.gameScores[gm.id] || 0, m.score);
    insert(s.gamesCompleted, gm.id);
    insert(s.keepsakes, keepsakes.findIndex((k) => k[0] === gm.reward));
    insert(s.regionVisits, gm.region);
    this.award(gm.name + "\u5B8C\u6210 \xB7 " + gm.reward, "chest");
  }
  setMbtiAnswer(k) {
    const s = this.save;
    if (![0, 1].includes(k) || s.mbtiAnswers.length >= mbtiQuestions.length) return;
    s.mbtiAnswers.push(k);
    if (s.mbtiAnswers.length === mbtiQuestions.length) {
      s.mbti = s.mbtiOutfit = testResult(s.mbtiAnswers);
      insert(s.mbtiOwned, mbtiOutfits[s.mbti].index);
      this.sound("bell");
    }
    recalc(s);
    this.mark("mbtiAnswers");
  }
  resetMbti() {
    this.save.mbtiAnswers = [];
    this.save.mbti = "";
    this.save.mbtiOutfit = "";
    this.mark("mbtiAnswers");
  }
  setFurniture(i) {
    const s = this.save, h = s.home;
    if (!canDecorate(s, i)) return false;
    h.layout[i] = (h.layout[i] + 1) % 3;
    h.wallpaper = h.layout[0];
    h.floor = h.layout[1];
    insert(h.furniture, i);
    recalc(s);
    this.mark("decor" + i);
    this.sound("switch");
    return true;
  }
  setFrame(slot, index) {
    const s = this.save;
    if (!Number.isInteger(slot) || slot < 0 || slot >= 4 || !Number.isInteger(index) || index < -s.chapters || index >= s.photoShots.length) return false;
    s.frames[slot] = index;
    recalc(s);
    this.mark("frames");
    this.sound("shutter");
    return true;
  }
  doorTo(inside) {
    if (this.door || this.indoor === inside) return;
    this.stop();
    this.action = null;
    this.speed = this.tx = this.ty = 0;
    this.poi = null;
    this.door = { inside, time: 0 };
    this.sound("door");
  }
  travelDoor(dt) {
    const d = this.door;
    if (!d) return;
    d.time += dt;
    this.fade = smooth(1 - abs3(d.time - 0.45) / 0.45);
    if (d.time >= 0.45 && this.indoor !== d.inside) {
      this.indoor = d.inside;
      this.save.home.visited = true;
      recalc(this.save);
      this.mark("home");
      if (!d.inside) this.say("\u95E8\u524D\u7684\u98CE\uFF0C\u8FD8\u5728\u7B49\u6211\u3002", 1.8);
    }
    if (d.time >= 0.9) {
      this.door = null;
      this.fade = 0;
    }
  }
  followReport() {
    return { ...this.followStats };
  }
  finish() {
    const d = this.talk;
    if (!d || d.reply < 0) return;
    const s = this.save;
    this.talk = null;
    if (!d.side && d.index === trail.length - 1 && s.likes < 1) {
      s.likes = 1;
      this.like = 4;
      this.mark("likes");
      this.say("\u559C\u6B22\u8FD9\u6BB5\u65C5\u7A0B\uFF0C\u6B22\u8FCE\u70B9\u8D5E\u652F\u6301\u4F5C\u8005", 4);
    } else if (!d.side && d.index === reunion) this.say("\u627E\u5230" + this.friend + "\u5566\uFF01\u70B9\u52A8\u4F5C\u4E00\u8D77\u73A9", 3.5);
    else this.say(d.side ? "\u6536\u8FDB\u624B\u8BB0\u5566" : "\u4E0B\u4E00\u7AD9 \xB7 " + this.objective()[1] + "   \u70B9\u7F57\u76D8\u5BFB\u8DEF");
  }
  interact() {
    if (this.game) {
      this.gameTap();
      return;
    }
    if (this.flight || this.talk) return;
    const s = this.save, c = this.near();
    this.target = null;
    this.poi = null;
    if ((c == null ? void 0 : c.kind) === "challenge") {
      this.gameTap();
      return;
    }
    if ((c == null ? void 0 : c.kind) === "animal" || (c == null ? void 0 : c.kind) === "game") {
      this.stop();
      this.selection = c.i;
      return c.kind;
    }
    if ((c == null ? void 0 : c.kind) === "story" || (c == null ? void 0 : c.kind) === "day") {
      this.discussion(c.i, c.kind === "day");
      return;
    }
    if ((c == null ? void 0 : c.kind) === "return") {
      this.leave();
      return;
    }
    if ((c == null ? void 0 : c.kind) === "fly") {
      this.launch();
      return;
    }
    if ((c == null ? void 0 : c.kind) === "pair") return "duo";
    if ((c == null ? void 0 : c.kind) === "region") {
      const r = expansionRegions[c.i];
      insert(s.regionVisits, r.id);
      this.mark("regionVisits");
      if (r.id === "home") {
        this.doorTo(true);
        return "home";
      }
      this.award("\u5230\u4E86" + r.name, "bell");
      return "region";
    }
    if ((c == null ? void 0 : c.kind) === "bell") {
      if (s.anchors.includes(c.i)) return "map";
      s.anchors.push(c.i);
      s.last = c.i;
      this.mark("last");
      this.award(anchors[c.i][2] + "\u5DF2\u70B9\u4EAE", "bell");
      return;
    }
    if ((c == null ? void 0 : c.kind) === "chest") {
      if (c.i === 1 && s.puzzle < 3) {
        this.say("\u8DDF\u7740\u91D1\u5149\uFF0C\u6309\u4E00\u3001\u4E8C\u3001\u4E09\u5171\u9E23");
        return;
      }
      s.chests.push(c.i);
      this.award("\u7BB1\u5B50\u91CC\u6709\u6735\u5C0F\u91D1\u82B1\uFF01", "chest");
      return;
    }
    if (this.pulse > 0.32) return;
    this.pulse = 1;
    s.resonance++;
    if (c) {
      if (c.i === s.puzzle) {
        s.puzzle++;
        this.award(s.puzzle === 3 ? "\u56DE\u54CD\u51D1\u9F50\u4E86\uFF0C\u53BB\u5F00\u661F\u591C\u5B9D\u7BB1\u5427" : "\u56DE\u58F0 " + s.puzzle + " / 3 \xB7 \u8DDF\u7740\u5149\u8D70", "rune" + s.puzzle);
      } else this.award("\u53BB\u4EAE\u91D1\u5149\u7684\u7B2C" + stones[s.puzzle][2] + "\u5EA7\u77F3\u67F1", "woof");
    } else this.award(s.met ? "\u542C\uFF0C\u8FDC\u5904\u4E5F\u6709\u4E00\u58F0\u6C6A\uFF01" : "\u6C6A\uFF01\u5C71\u8C37\u4E5F\u5728\u5E2E\u6211\u627E" + this.friend, "woof");
  }
  toggle() {
    if (!this.save.met) return;
    const b = book(this.save), p = this.pal;
    if (this.flight || this.bounces) return this.say("\u843D\u5730\u540E\u518D\u4E00\u8D77\u4F11\u606F\u5427");
    b.follow = !b.follow;
    b.rest = b.follow ? null : [p.x, p.z, +p.high];
    if (b.follow) this.pal.run = 0;
    this.mark("follow" + this.save.lead);
    this.say(this.friend + (b.follow ? "\u8DDF\u4E0A\u6765\u5566" : "\u5750\u4E0B\u4F11\u606F\u4E86"));
    this.sound("woof");
  }
  animate(id, pair = false) {
    this.action = { id, pair, t: 0, duration: id === "sleep" ? 8 : id === "photo" || id === "selfie" ? 4.6 : 3.45, phase: 0, amount: 0 };
    this.turnWait = this.action.duration;
    this.speed = 0;
  }
  perform(i, dialogue = false) {
    if (!activities[i] || this.flight || this.bounces) return;
    const pair = i >= solo.length + spots.length;
    if (pair && !this.close) {
      this.say("\u8BA9" + this.friend + "\u9760\u8FD1\u4E00\u70B9\u518D\u8BD5\u5427");
      return;
    }
    this.stop();
    const [id, , txt, fx] = activities[i];
    this.animate(id, pair);
    if (dialogue) this.action.id = this.talk.anim[this.talk.reply];
    insert(this.save.daily, i);
    if (id === "photo" || id === "selfie" || this.action.id === "selfie") this.capturePhoto();
    if (!dialogue) this.say(txt, 3.1);
    this.sound(fx);
    recalc(this.save);
    this.mark("daily");
  }
  jump() {
    if (this.flight || this.bounces >= 1 + this.save.lead) return;
    this.stop();
    this.action = null;
    this.bounces++;
    this.hero.dy = this.bounces === 1 ? 7.64 : 6.68;
    this.sound("jump");
    this.joy = 0.45;
  }
  sprint() {
    if (this.flight) {
      this.boost = 1.55;
      this.sound("dash");
    } else if (this.rest <= 0 && this.energy > 0.19) {
      this.stop();
      this.action = null;
      this.dash = 1;
      this.rest = 0.69;
      this.energy -= 0.19;
      this.sound("dash");
    }
  }
  launch() {
    if (this.flight) return;
    this.stop();
    this.action = null;
    this.flight = this.gliding = true;
    this.bounces = 1;
    this.lift = 0.68;
    this.hero.dy = max3(1.8, this.hero.dy);
    this.sound("rise");
    this.speed = this.dash = 0;
    this.say("\u63A8\u6447\u6746\u8F6C\u5411 \xB7 \u4E0D\u52A8\u6447\u6746\u5C31\u662F\u60AC\u505C", 2.5);
  }
  land() {
    const a = this.hero;
    this.lift = this.boost = this.bounces = this.vertical = 0;
    this.flight = this.gliding = false;
    a.dy = 0;
    a.land = 1;
    this.sound("paw");
    if (a.high && !this.save.summit) {
      this.save.summit = true;
      this.award("\u5230\u8FBE\u4E91\u7B3A\u5C9B", "bell");
    }
  }
  leave() {
    this.navigate(wind);
    this.say("\u6CBF\u7740\u98CE\uFF0C\u98DE\u56DE\u98CE\u4E4B\u6CC9");
  }
  navigate(dest = null, spot2 = -1) {
    if (!dest) this.poi = null;
    if (this.guide && !dest) {
      this.stop();
      this.say("\u5DF2\u505C\u6B62\u5BFB\u8DEF", 1);
      return;
    }
    this.stop();
    this.action = null;
    const target = dest || this.objective()[0];
    if ((target === summit && !this.high || target !== summit && this.high) && !this.flight) this.launch();
    this.dest = dest;
    this.guide = true;
    this.dailyTarget = spot2;
    this.say("\u8DDF\u7740\u98CE\u8D70 \xB7 \u63A8\u6447\u6746\u505C\u4E0B", 1.4);
  }
  companion(dt, reset = false) {
    var _a, _b, _c, _d;
    const a = this.hero, b = this.pal, s = this.save, record = book(s), stats = this.followStats;
    this.palVisible = !!this.pair;
    if (!this.pair) return;
    const meet = ((_a = this.talk) == null ? void 0 : _a.index) === reunion && !this.talk.side;
    if (!record.follow && !meet && !((_b = this.action) == null ? void 0 : _b.pair)) {
      b.run = damp(b.run, 0, 9, dt);
      return;
    }
    b.hat = !!s.wear[1 - s.lead];
    const ca = cos3(this.yaw), sa = sin3(this.yaw), air = this.flight || !!a.high;
    const ox = b.x, oz = b.z, oh = height(b);
    const back = meet ? 0.05 : air ? 1.68 : 1.26, span = air ? 2.12 : 1.78;
    const u = -sin3(a.yaw) * back, v = -cos3(a.yaw) * back, depth = clamp(u * sa + v * ca, -1.32, 1.48);
    let best = -Infinity, gx = a.x, gz = a.z;
    for (const side of [this.side, -this.side]) for (const offset of [0, -0.83, 0.8, -1.65, 1.65]) {
      const lateral = side * (span - 0.13 * abs3(offset)), rear = depth + offset;
      const x = a.x + ca * lateral + sa * rear, z = a.z - sa * lateral + ca * rear;
      const y = a.high ? skyY : surfaceAt(x, z, a.under), room = clearance(x, z, this.flight ? max3(y, height(a) - 0.22) : y, a.high, a.under, 1.6, this.flight);
      if (shore(x, z) > 61.1 || a.high && !this.flight && hypot3(x - summit[0], z - summit[1]) > 4.24) continue;
      const score2 = -abs3(offset) - 0.18 * hypot3(x - ox, z - oz) - max3(0, 0.91 - room) * 12 - (side === this.side ? 0 : 1.25) - abs3(y - base(a)) * 0.46;
      if (score2 > best) {
        best = score2;
        gx = x;
        gz = z;
      }
    }
    if (reset) {
      b.x = gx;
      b.z = gz;
      b.high = a.high;
      b.under = a.under;
      b.y = max3(0, height(a) - base(b));
      b.vx = b.vz = 0;
      stats.sceneResets++;
      return;
    }
    const gap = hypot3(gx - ox, gz - oz), top = this.flight ? 19.8 : 12.3;
    let tx = gx - ox, tz = gz - oz;
    if (air || gap < 0.76) b.detour = null;
    if (!air && gap > 0.92 && b.slow > 0.24 && this.clock >= (b.replan || 0)) {
      b.detour = route(b, [gx, gz], true);
      b.replan = this.clock + 0.8;
      b.slow = 0;
      stats.detours = (stats.detours || 0) + 1;
    }
    if (b.detour && hypot3(gx - b.detour[0][0], gz - b.detour[0][1]) > 3.6) b.detour = null;
    while (((_c = b.detour) == null ? void 0 : _c.length) > 1 && metric(b, b.detour.at(-1)) < 0.38) b.detour.pop();
    if (((_d = b.detour) == null ? void 0 : _d.length) > 1) {
      const [x, z] = b.detour.at(-1), r = min3(gap, 0.77) / max3(0.01, hypot3(x - ox, z - oz));
      tx = (x - ox) * r;
      tz = (z - oz) * r;
    } else if (!air && gap > 0.08) {
      const dir = Math.atan2(tx, tz), probe2 = min3(1.04, gap);
      let score2 = -Infinity;
      for (const angle2 of [0, 0.5, -0.5, 0.98, -0.98, 1.48, -1.48]) {
        const ux = sin3(dir + angle2), uz = cos3(dir + angle2), px = ox + probe2 * ux, pz = oz + probe2 * uz;
        const room = clearance(px, pz, surfaceAt(px, pz, a.under), false, a.under, 1.25);
        const rank = cos3(angle2) * 1.68 - 5 * max3(0, 0.84 - room) + 0.035 * ((b.vx || 0) * ux + (b.vz || 0) * uz);
        if (rank > score2) {
          score2 = rank;
          tx = gap * ux;
          tz = gap * uz;
        }
        if (!angle2 && room >= 0.88) break;
      }
    }
    const rate = min3(10, top / max3(1e-3, hypot3(tx, tz)));
    b.vx = damp(b.vx || 0, tx * rate, 24, dt);
    b.vz = damp(b.vz || 0, tz * rate, 24, dt);
    const step = top * dt;
    if (this.flight || b.floating) {
      const dx = b.vx * dt, dz = b.vz * dt;
      const y = surfaceAt(ox + dx, oz + dz), target = a.high ? max3(skyY, height(a) - 0.22) : this.flight ? max3(y, height(a) - 0.22) : y;
      const rise = clamp(damp(oh, target, 14, dt) - oh, -10 * dt, 10 * dt);
      const actual = flySweep(b, ox, oh, oz, dx, rise, dz, dt);
      b.floating = this.flight || actual > base(b) + (b.below ? 0.48 : 0.06);
      if (!b.floating) b.y = 0;
      b.slow = gap > 0.92 && gap - hypot3(gx - b.x, gz - b.z) < dt * 0.9 ? (b.slow || 0) + dt : 0;
    } else {
      move(b, b.vx * dt, b.vz * dt, dt, air || a.under !== b.under);
      const moved = hypot3(b.x - ox, b.z - oz);
      if (moved > step) {
        b.x = ox + (b.x - ox) * step / moved;
        b.z = oz + (b.z - oz) * step / moved;
      }
      b.slow = !air && gap > 0.92 && gap - hypot3(gx - b.x, gz - b.z) < dt * 0.9 ? (b.slow || 0) + dt : 0;
      b.high = a.high && hypot3(b.x - summit[0], b.z - summit[1]) <= 4.37;
      b.under = a.under;
      const floor2 = base(b), target = air ? max3(height(a) - 0.22, floor2) : floor2;
      const delta = clamp(damp(oh, target, 14, dt) - oh, -10 * dt, 10 * dt);
      b.y = oh + delta - floor2;
    }
    b.run = damp(b.run, clamp((gap - 0.06) * 1.8, 0, 1), 11, dt);
    const facing = gap > 0.34 ? Math.atan2(b.vx, b.vz) : a.yaw;
    b.yaw += angle(facing - b.yaw) * (1 - Math.exp(-dt * 9));
    const xz = hypot3(b.x - ox, b.z - oz), d = hypot3(xz, height(b) - oh);
    stats.frames++;
    stats.maxXZ = max3(stats.maxXZ, xz);
    stats.max3D = max3(stats.max3D, d);
    if (d > stats.threshold) stats.abrupt++;
  }
  step(dt) {
    var _a;
    const a = this.hero, s = this.save, keys = this.keys;
    this.clock += dt;
    this.messageTime -= dt;
    this.turnWait -= dt;
    this.stomp -= dt;
    this.rest -= dt;
    this.chill -= dt;
    this.joy = max3(0, this.joy - dt);
    this.pulse = max3(0, this.pulse - dt * 1.32);
    this.boost = max3(0, this.boost - dt);
    this.like = max3(0, this.like - dt);
    a.land = max3(0, a.land - 4 * dt);
    this.petTime = max3(0, this.petTime - dt);
    if (this.poi && metric(a, this.poi.target) > 3.1 && !this.guide) this.poi = null;
    if (!this.flight && !a.high) {
      for (const r of expansionRegions) if (!s.regionVisits.includes(r.id) && metric(a, [r.x, r.z]) < 3.2) {
        insert(s.regionVisits, r.id);
        recalc(s);
        this.mark("regionVisits");
        this.say(r.name + " \xB7 " + r.story, 2.2);
      }
    }
    if (this.action) {
      const o = this.action;
      o.t += dt;
      o.phase = clamp(o.t / o.duration, 0, 1);
      o.amount = smooth(o.t / 0.38) * smooth((o.duration - o.t) / 0.5);
      if (o.t >= o.duration) this.action = null;
    }
    this.framing = damp(this.framing, this.action || this.talk ? 1 : 0, 5, dt);
    if (this.talk) {
      this.companion(dt);
      return;
    }
    const keyYaw = (keys.ArrowLeft || 0) - (keys.ArrowRight || 0), keyPitch = (keys.ArrowDown || 0) - (keys.ArrowUp || 0);
    if (keyYaw || keyPitch) this.turnWait = 2;
    this.want += keyYaw * dt * 2.13;
    this.tilt = clamp(this.tilt + keyPitch * dt, -0.16, 1.09);
    this.yaw += angle(this.want - this.yaw) * (1 - Math.exp(-dt * (this.turnWait > 0 ? 13 : 5.7)));
    this.pitch = damp(this.pitch, this.tilt, 10, dt);
    let x = this.tx + (keys.KeyD || 0) - (keys.KeyA || 0), y = this.ty + (keys.KeyS || 0) - (keys.KeyW || 0);
    const climb = clamp(this.vertical + (keys.Space || keys.KeyR || 0) - (keys.KeyF || 0), -1, 1);
    if (hypot3(x, y) > 0.025 || climb) {
      this.stop();
      this.action = null;
    }
    let dx = x * cos3(this.yaw) + y * sin3(this.yaw), dz = -x * sin3(this.yaw) + y * cos3(this.yaw);
    let lift = climb || this.lift > 0 ? climb || 1 : 0, halt = false;
    this.lift = max3(0, this.lift - dt);
    if (this.guide) {
      const target = this.objective()[0], pick = stars.includes(target) || letters.includes(target);
      const range = pick ? 0.78 : this.poi ? 1.32 : target === summit || target === wind || spots.some((v) => v[0] === target) ? 1.07 : 1.83;
      if (this.target !== target || this.descent && !this.flight && metric(a, target) > 1.68) {
        this.target = target;
        this.descent = this.flight ? landingSpot(target, a.hat) : null;
        this.path = this.flight ? [this.descent] : route(a, target);
        this.stuck = 0;
      }
      while (this.path.length > 1 && metric(a, this.path[this.path.length - 1]) < 0.348) this.path.pop();
      const wp = this.path[this.path.length - 1];
      dx = wp[0] - a.x;
      dz = wp[1] - a.z;
      const dist = metric(a, this.descent || target);
      if (this.flight) {
        const destY = target === summit ? skyY : surfaceAt(target[0], target[1]);
        const above = height(a);
        if (dist >= max3(range, 2.3) && above < 16.4) {
          lift = 1;
          dx = dz = 0;
          halt = true;
        } else if (dist < 0.137) {
          dx = dz = 0;
          lift = -1;
          halt = true;
        } else lift = clamp((max3(16.7, destY + 2.65) - above) * 0.5, -0.7, 1);
      } else if (inSky(a, target) && dist < range) {
        this.guide = false;
        this.speed = 0;
        dx = dz = 0;
        this.dest = null;
        this.say("\u5230\u4E86 \xB7 " + (this.near() ? "\u70B9\u53F3\u4FA7\u300C" + this.near().name + "\u300D" : "\u63A5\u7740\u53BB\u4E0B\u4E00\u7AD9"), 1.7);
      } else {
        if (this.wp !== wp) {
          this.wp = wp;
          this.stuck = 0;
        }
        this.stuck += dt;
        if (this.stuck > 1.36) {
          this.stuck = 0;
          const dest = this.dest, daily = this.dailyTarget;
          this.launch();
          this.guide = true;
          this.dest = dest;
          this.dailyTarget = daily;
          this.say("\u4E58\u98CE\u8D8A\u8FC7\u8FD9\u91CC \xB7 \u63A8\u6447\u6746\u63A5\u624B");
        }
      }
      if (this.turnWait <= 0 && !halt && this.guide) {
        const focus = ((_a = this.path) == null ? void 0 : _a[max3(0, this.path.length - 4)]) || target;
        this.want = Math.atan2(a.x - focus[0], a.z - focus[1]);
      }
    }
    const intent = hypot3(dx, dz), len = max3(1e-4, intent), run = halt ? 0 : this.guide ? 1 : clamp(intent, 0, 1);
    this.speed = halt ? 0 : damp(this.speed, run, run > 0 ? 13 : 17, dt);
    if (!run && this.speed < 1e-3) this.speed = 0;
    this.idle = this.speed < 0.05 ? this.idle + dt : 0;
    const turn = len > 0.025 ? angle(Math.atan2(dx, dz) - a.yaw) : 0;
    const oldYaw = a.yaw;
    a.yaw += turn * (1 - Math.exp(-dt * (this.flight ? 8 : 19)));
    if (this.turnWait <= 0) {
      if (!this.guide && y < -0.63 && abs3(x) < 0.22) this.want += angle(a.yaw + PI2 - this.want) * dt * 0.86;
      this.tilt = damp(this.tilt, this.flight ? 0.34 : a.high ? 0.19 : 0.247, this.guide ? 1.58 : 0.45, dt);
    }
    const speed = this.flight ? this.boost ? 16.6 : 9.4 : (this.guide ? 6.62 : 5.08 + 8.3 * smooth(this.dash)) * (base(a) < 0.1 && !a.y ? 0.71 : 1);
    const stride = this.speed * dt * speed;
    this.dash = max3(0, this.dash - dt * 1.88);
    this.energy = clamp(this.energy + dt * 0.16, 0, 1);
    a.hat = !!s.wear[s.lead];
    const ox = a.x, oz = a.z, wasHigh = a.high;
    const edge = shore(ox, oz);
    if (edge > 60.35 && !(a.high && metric(a, summit) < 4.38)) {
      if (this.edgeTime <= 0) {
        this.say("\u6D77\u98CE\u53D8\u5927\u5566 \xB7 \u987A\u98CE\u56DE\u5C9B\u5427", 2.2);
        this.edgeTime = 4;
      }
    }
    this.edgeTime -= dt;
    if (stride > 1e-5 || edge > 60 || this.flight) {
      move(a, this.guide ? dx * stride / len : sin3(a.yaw) * stride, this.guide ? dz * stride / len : cos3(a.yaw) * stride, dt, !!this.bounces);
      let moved = hypot3(a.x - ox, a.z - oz);
      this.steps += moved * 2.83;
      s.distance += moved;
      if (this.flight) s.airDistance += moved;
      if (this.stomp <= 0 && !a.y && moved > dt * 0.57 && !this.flight) {
        this.stomp = 0.327 - 0.09 * this.speed;
        this.sound(base(a) < 0.08 ? "splash" : abs3(a.x) < 2 && abs3(a.z + 12) < 6 ? "stone" : "paw");
      }
    }
    this.high = a.high;
    if (!this.bounces && a.y > 0.025 && height(a) > support(a) + 0.02) {
      this.bounces = 1;
      if (wasHigh && !a.high) {
        this.gliding = this.flight = true;
        this.say("\u5DF2\u5C55\u5F00\u7FC5\u8180 \xB7 \u53EF\u81EA\u7531\u98DE\u884C");
      }
    }
    if (this.bounces) {
      if (this.flight) {
        s.airtime += dt;
        if (s.airtime >= 3 && !s.unlocked.includes(5)) this.award("\u5728\u4E91\u95F4\u6ED1\u7FD4", "star");
        if (climb < 0) this.lift = 0;
        a.dy = damp(a.dy, lift * (lift > 0 ? 7.45 : 6.3), lift ? 7.8 : 12, dt);
        if (!lift && abs3(a.dy) < 0.035) a.dy = 0;
        a.dy = min3(a.dy, max3(0, (28 - height(a)) * 2.3));
      } else a.dy = max3(-8, a.dy - dt * (a.dy > 0 ? 17.1 : 19.4));
      if (this.flight) {
        const h = height(a), before = a.dy;
        const y2 = flySweep(a, a.x, h, a.z, 0, before * dt, 0, dt);
        this.high = a.high;
        if (a.above && before > 0) {
          a.dy = 0;
          this.lift = 0;
        }
        if (before < 0 && (a.below || y2 <= base(a) + 2e-3)) {
          a.dy = 0;
          if (y2 <= base(a) + (a.below ? 0.49 : 0.034) || a.high) {
            a.y = max3(0, a.y);
            this.land();
          } else if (lift < 0 && this.guide) {
            this.want += 0.012;
          }
        }
      } else {
        const floor2 = base(a), limit = ceiling(a), platform = support(a);
        const cap = min3(limit, 28), at = height(a);
        if (at + a.dy * dt > cap && a.dy > 0) {
          a.dy = 0;
          this.lift = 0;
        }
        a.y = max3(0, a.y + a.dy * dt);
        if (height(a) <= platform + 1e-3 && a.dy <= 0 && (!this.flight || lift < 0 || at > platform + 1e-3)) {
          a.y = max3(0, platform - floor2);
          this.land();
        }
      }
    }
    a.pitch = damp(a.pitch, this.flight ? clamp(0.21 * this.speed - 0.05 * a.dy, -0.26, 0.45) : 0, 6, dt);
    a.bank = damp(a.bank, this.flight ? clamp(-(a.yaw - oldYaw) / dt * 0.091, -0.46, 0.46) : 0, 7, dt);
    if (this.flight && a.tiltScale < 1) {
      a.bank = clamp(a.bank, -0.07, 0.07);
      a.pitch = clamp(a.pitch, -0.08, 0.12);
    }
    this.companion(dt);
    if (this.game) updateGame(this, dt);
    if (a.high || a.under || this.flight) return;
    for (let i = 0; i < stars.length; i++) if (!s.stars.includes(i) && metric(a, stars[i]) < 1.11 && a.y < 2.1) {
      s.stars.push(i);
      this.award("\u661F\u5C51 " + s.stars.length + " / " + stars.length, "star");
    }
    for (let i = 0; i < letters.length; i++) if (!s.letters.includes(i) && metric(a, letters[i]) < 1.32 && a.y < 2.06) {
      s.letters.push(i);
      this.award("\u6536\u5230" + letters[i][2], "letter");
      if (i !== 0) this.say((s.lead ? ["", "\u6211\u5728\u8D1D\u58F3\u91CC\u542C\u89C1\u5B83\u56BC\u997C\u5E72\u7684\u58F0\u97F3\u3002", "\u5B83\u7ED9\u6211\u7559\u4E0B\u534A\u4E2A\u5915\u9633\uFF0C\u81EA\u5DF1\u5403\u4E86\u4E24\u4E2A\u86CB\u9EC4\u3002", "\u677E\u9488\u91CC\u8FD8\u6302\u7740\u4E00\u6839\u91D1\u6BDB\u3002"] : ["", "\u6211\u5728\u8D1D\u58F3\u91CC\u542C\u89C1\u56DE\u5BB6\u7684\u58F0\u97F3\u3002", "\u5C0F\u767D\u628A\u5927\u534A\u4E2A\u5915\u9633\u7559\u7ED9\u4E86\u6211\u3002", "\u677E\u6797\u91CC\u6709\u5C0F\u767D\u68B3\u8033\u6735\u7684\u6728\u68B3\u3002"])[i], 4);
    }
  }
};

}).call(this, __douyinInteractBridgeEnv.win, __douyinInteractBridgeEnv.loadDetail);

};
})(void 0, (typeof GameGlobal !== 'undefined' && GameGlobal || globalThis).dy).call(this);

export default module.exports;
