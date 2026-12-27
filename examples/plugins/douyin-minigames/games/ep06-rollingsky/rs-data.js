// 滚动的小狗 · 关卡与皮肤数据（纯逻辑，不依赖 DOM，可被 Feed / 详情页共用）
// 跑道：5 条泳道，每拍前进 1 行（ROW_D 世界单位）；第 i 行在开跑后第 i 拍被踩到，
// 因此谱面里每个障碍 / 跳板 / 宝石都与离线 BGM 的节拍严格对齐。

export const LANES = 5;
export const ROW_D = 3.6;          // 每拍行距（世界单位）
export const TILE_W = 1.12;        // 单条泳道宽度
export const TILE_HALF_Z = 1.72;   // 地板块纵向半长（行距 3.6，留 0.16 缝隙）
export const DOG_R = 0.6;          // 小狗半径（世界单位）
export const DOG_REST_Y = 0.7;     // 落地时小狗中心高度
export const AIR_BEATS = 2.4;      // 踩跳板后腾空拍数
export const JUMP_PEAK = 2.1;      // 跳板腾跃峰值高度
export const LANE_SPEED = 8.0;     // 换道速度（泳道/秒）
export const LANE_COL = [0, 1, 2, 3, 4];

export const LEVELS = [
  {
    id: 1, key: 'sky', name: '晴空云端', tag: '新手友好', bpm: 132, beats: 96, finishRow: 88,
    desc: '白云软垫 · 阳光弹跳', bgm: 'bgm_sky', c1: '#2f9bff', c2: '#8fe6ff', ink: '#0e3b6b',
  },
  {
    id: 2, key: 'sunset', name: '晚霞糖果', tag: '进阶节奏', bpm: 148, beats: 112, finishRow: 104,
    desc: '珊瑚橘紫 · 甜心滑步', bgm: 'bgm_sunset', c1: '#ff6f86', c2: '#ffb86b', ink: '#6b1f3a',
  },
  {
    id: 3, key: 'cyber', name: '赛博星夜', tag: '高燃挑战', bpm: 164, beats: 128, finishRow: 120,
    desc: '深蓝霓虹 · 电光疾驰', bgm: 'bgm_cyber', c1: '#7d5cff', c2: '#2df0ff', ink: '#120a4a',
  },
  {id:4,key:'sunset',name:'流光回廊',bpm:176,beats:144,finishRow:132,bgm:'bgm_bach'},
  {id:5,key:'cyber',name:'雷霆终曲',bpm:188,beats:176,finishRow:164,bgm:'bgm_fate'},
  {id:6,key:'sky',name:'无限模式',bpm:132,bgm:'bgm_sky',endless:true},
];

// 6 款小狗皮肤：颜色、耳朵、配饰与拖尾流光样式
export const SKINS = [
  {
    id: 'jimao', name: '经典小鸡毛', short: '小鸡毛', unlockText: '默认解锁', trail: 'cream',
    body: ['#ffe9a6', '#f6a93a'], belly: '#fff4d2', ear: '#d9852b', cheek: '#ff9d8a', eye: '#3b2414',
    nose: '#5b3417', glow: '#ffe08a', acc: 'collar', trailColors: ['#fff3c4', '#ffd76b', '#ffb347', '#ffe9a6'],
  },
  {
    id: 'xiaobai', name: '软萌小白', short: '小白', unlockText: '累计收集 3 颗骨头钻石', trail: 'cloud',
    body: ['#ffffff', '#dcecff'], belly: '#ffffff', ear: '#cfe0f6', cheek: '#ffb6cb', eye: '#33405c',
    nose: '#6a6a7a', glow: '#dff1ff', acc: 'none', trailColors: ['#ffffff', '#e3f4ff', '#c4e6ff', '#f4fbff'],
  },
  {
    id: 'strawberry', name: '草莓软糖狗', short: '草莓软糖', unlockText: '第 1 关进度达 50%', trail: 'heart',
    body: ['#ffd6e0', '#ff8ba7'], belly: '#fff1f5', ear: '#ff6f93', cheek: '#ff5c88', eye: '#5a2030',
    nose: '#8a2c48', glow: '#ff9ebb', acc: 'strawberry', trailColors: ['#ff9ebb', '#ff5c8a', '#ffd1e0', '#ff7096'],
  },
  {
    id: 'peach', name: '晚霞蜜桃狗', short: '晚霞蜜桃', unlockText: '通关第 1 关', trail: 'gold',
    body: ['#ffe3c4', '#ff9e78'], belly: '#fff2e6', ear: '#ff8a5c', cheek: '#ff6f7c', eye: '#4d2414',
    nose: '#8c4224', glow: '#ffc56b', acc: 'peach', trailColors: ['#ffd070', '#ff9b54', '#ff7a6b', '#ffe6a8'],
  },
  {
    id: 'neon', name: '霓虹电音狗', short: '霓虹电音', unlockText: '累计收集 30 颗骨头钻石', trail: 'neon',
    body: ['#3a4cc4', '#171c5c'], belly: '#4a63e8', ear: '#25e8ff', cheek: '#ff4fd8', eye: '#e9fdff',
    nose: '#0b1030', glow: '#35e9ff', acc: 'headphones', trailColors: ['#2df0ff', '#8a5bff', '#ff45d8', '#4dfcff'],
  },
  {
    id: 'star', name: '星空皇冠王者', short: '星空王者', unlockText: '得分达 200 或通关第 3 关', trail: 'rainbow',
    body: ['#5a4bc4', '#211a5e'], belly: '#7566e6', ear: '#ffd76b', cheek: '#ff86c8', eye: '#fff6c9',
    nose: '#2a1d5c', glow: '#ffe27a', acc: 'crown', trailColors: ['#ff6b6b', '#ffd93d', '#6bffb5', '#5bc8ff', '#b78cff'],
  },
];

export function getLevel(id) {
  for (let i = 0; i < LEVELS.length; i++) if (LEVELS[i].id === id) return LEVELS[i];
  return LEVELS[0];
}
export function getSkin(id) {
  for (let i = 0; i < SKINS.length; i++) if (SKINS[i].id === id) return SKINS[i];
  return SKINS[0];
}

// ---------------- 障碍运动（数据与自动驾驶共用同一套公式） ----------------
export function obstacleLaneAt(o, beat) {
  if (o.kind === 'mover') {
    const mid = (o.a + o.b) / 2;
    const amp = (o.b - o.a) / 2;
    return mid + amp * Math.sin((beat / o.period) * Math.PI * 2 + (o.phase || 0));
  }
  if (o.kind === 'laser') {
    const mid = (o.a + o.b) / 2;
    const amp = (o.b - o.a) / 2;
    return mid + amp * Math.sin((beat / o.period) * Math.PI * 2 + (o.phase || 0));
  }
  return o.lane;
}

// ---------------- 谱面生成 ----------------
function mulberry32(seed) {
  let a = seed | 0;
  return function () {
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffle(arr, rng) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const t = arr[i]; arr[i] = arr[j]; arr[j] = t;
  }
  return arr;
}

function stepLaneTo(st, from, lo, hi, allowed) {
  const cands = [];
  const deltas = [-1, 0, 1];
  const weights = [0.44, 0.14, 0.42];
  let total = 0;
  for (let i = 0; i < deltas.length; i++) {
    const l = from + deltas[i];
    if (l < lo || l > hi) continue;
    if (allowed && allowed.indexOf(l) < 0) continue;
    cands.push({ l: l, w: weights[i] });
    total += weights[i];
  }
  if (!cands.length) return from;
  let r = st.rng() * total;
  for (let i = 0; i < cands.length; i++) {
    r -= cands[i].w;
    if (r <= 0) return cands[i].l;
  }
  return cands[cands.length - 1].l;
}

function addGem(st, rowIdx, lane, y, kind) {
  if (rowIdx < 0 || rowIdx >= st.rows.length) return;
  const row = st.rows[rowIdx];
  for (let i = 0; i < row.gems.length; i++) if (row.gems[i].lane === lane) return;
  row.gems.push({ lane: lane, y: y, kind: kind || (st.gemsTotal % 3 === 2 ? 'bone' : 'diamond'), id: st.gemsTotal });
  st.gemsTotal++;
}

function pClean(st, n, o) {
  o = o || {};
  const range = o.range || [1, 3];
  const gemEvery = o.gemEvery == null ? 1 : o.gemEvery;
  for (let i = 0; i < n; i++) {
    st.cur = stepLaneTo(st, st.cur, range[0], range[1], null);
    if (i % gemEvery === 0) addGem(st, st.c, st.cur, 0.98);
    st.c++;
  }
}

function pBlocks(st, n, o) {
  o = o || {};
  const hazards = o.hazards || 1;
  const range = o.range || [1, 3];
  const pillars = o.pillars || 0;
  const gemEvery = o.gemEvery == null ? 2 : o.gemEvery;
  for (let i = 0; i < n; i++) {
    st.cur = stepLaneTo(st, st.cur, range[0], range[1], null);
    const row = st.rows[st.c];
    const others = shuffle([0, 1, 2, 3, 4].filter(function (l) { return l !== st.cur; }), st.rng);
    const k = Math.min(hazards, 3);
    for (let j = 0; j < k; j++) {
      const lane = others[j];
      if (j === 0 && pillars > 0 && st.rng() < pillars) row.obs.push({ kind: 'pillar', lane: lane });
      else row.obs.push({ kind: 'block', lane: lane });
    }
    if (i % gemEvery === gemEvery - 1 || gemEvery === 1) addGem(st, st.c, st.cur, 0.98);
    st.c++;
  }
}

function pGap(st, n, o) {
  o = o || {};
  const w = o.w == null ? 1 : o.w;
  const crumble = !!o.crumble;
  const range = o.range || [0, 4];
  const gemEvery = o.gemEvery == null ? 1 : o.gemEvery;
  for (let i = 0; i < n; i++) {
    st.cur = stepLaneTo(st, st.cur, range[0], range[1], null);
    const row = st.rows[st.c];
    for (let l = 0; l < LANES; l++) {
      if (Math.abs(l - st.cur) <= w) {
        if (crumble) row.crumble[l] = 1;
      } else {
        row.floors[l] = 0;
      }
    }
    if (i % gemEvery === 0) addGem(st, st.c, st.cur, 0.98, 'diamond');
    st.c++;
  }
}

export function arcHeight(k) {
  const u = k / AIR_BEATS;
  if (u < 0 || u > 1) return 0;
  return 4 * JUMP_PEAK * u * (1 - u);
}

function pPad(st, n, o) {
  o = o || {};
  st.cur = stepLaneTo(st, st.cur, 1, 3, null);
  const p = st.c;
  // 保证跳板的前一行在跳板泳道上也安全，玩家/自动驾驶可以在最后一拍切进跳板
  const prev = st.rows[p - 1];
  if (prev) {
    prev.obs = prev.obs.filter(function (ob) {
      if (ob.kind === 'mover' || ob.kind === 'laser') return false;
      return Math.abs(ob.lane - st.cur) >= 1;
    });
    prev.floors[st.cur] = 1;
    prev.crumble[st.cur] = 0;
    prev.pad = -1;
  }
  const row = st.rows[p];
  row.pad = st.cur;
  row.floors = [1, 1, 1, 1, 1];
  for (let k = 1; k <= 2; k++) {
    const rr = st.rows[p + k];
    rr.floors = [0, 0, 0, 0, 0];
    rr.fly = true;
    rr.pad = -1;
    addGem(st, p + k, st.cur, DOG_REST_Y + arcHeight(k), 'diamond');
  }
  const landing=st.rows[p+3];
  st.cur=st.cur>=2 ? st.cur-1 : st.cur+1;
  landing.floors=landing.floors.map((_,l)=>Number(Math.abs(l-st.cur)<=1));
  landing.crumble[st.cur]=1;
  addGem(st,p+3,st.cur,.98,'bone');
  st.c = p + 4;
}

const MOVER_BANDS = [[0, 1], [3, 4], [1, 2], [2, 3]];

function pMovers(st, n, o) {
  o = o || {};
  const period = o.period || 4;
  const gemEvery = o.gemEvery == null ? 2 : o.gemEvery;
  const cands = MOVER_BANDS.filter(function (bd) {
    return st.cur < bd[0] || st.cur > bd[1];
  });
  // 优先两格宽的安全区（band 贴边），其次窄安全区
  cands.sort(function (x, y) { return (x[0] + (4 - x[1])) - (y[0] + (4 - y[1])); });
  const pickFrom = st.rng() < 0.72 ? cands.slice(0, Math.max(1, cands.length - 1)) : cands;
  const band = pickFrom[Math.floor(st.rng() * pickFrom.length) % pickFrom.length];
  const allowed = [];
  for (let l = 0; l < LANES; l++) if (l < band[0] || l > band[1]) allowed.push(l);
  for (let i = 0; i < n; i++) {
    st.cur = stepLaneTo(st, st.cur, 0, 4, allowed);
    const row = st.rows[st.c];
    row.obs.push({ kind: 'mover', lane: band[0], a: band[0], b: band[1], period: period, phase: 0 });
    if (i % gemEvery === 0) addGem(st, st.c, st.cur, 0.98);
    st.c++;
  }
}

function pLasers(st, n, o) {
  o = o || {};
  const period = o.period || 5;
  const phase = o.phase || 0;
  const gemEvery = o.gemEvery == null ? 2 : o.gemEvery;
  for (let i = 0; i < n; i++) {
    const j = st.c;
    const laser = { kind: 'laser', lane: 2, a: .05, b: 3.95, mid: 2, amp: 1.95, period: period, phase: phase };
    let best = -1;
    let bestScore = 1e9;
    for (let l = 0; l < LANES; l++) {
      const d = Math.abs(l - (2 + 1.95 * Math.sin((j / period) * Math.PI * 2 + phase)));
      if (d < 1.05) continue;
      const move = Math.abs(l - st.cur);
      const score = move * 2 + (l === st.cur ? -0.2 : 0) + (l < 0 || l > 4 ? 100 : 0);
      if (score < bestScore) { bestScore = score; best = l; }
    }
    if (best >= 0) st.cur = best;
    const row = st.rows[j];
    row.obs.push(laser);
    if (i % gemEvery === 0) addGem(st, j, st.cur, 0.98, 'diamond');
    st.c++;
  }
}

const DIRECTORS = {
  1: [
    ['clean', 4, {}],
    ['blocks', 8, { hazards: 1, gemEvery: 2 }],
    ['gap', 4, { w: 1 }],
    ['blocks', 4, { hazards: 1, gemEvery: 2 }],
    ['pad', 1, {}],
    ['blocks', 4, { hazards: 1, gemEvery: 2 }],
    ['blocks', 10, { hazards: 2, gemEvery: 2 }],
    ['gap', 4, { w: 1, crumble: true }],
    ['blocks', 4, { hazards: 2, gemEvery: 2 }],
    ['pad', 1, {}],
    ['movers', 6, { period: 4, gemEvery: 2 }],
    ['blocks', 4, { hazards: 2, gemEvery: 2 }],
    ['blocks', 6, { hazards: 2, pillars: 0.25, gemEvery: 2 }],
    ['gap', 8, { w: 1 }],
    ['pad', 1, {}],
    ['blocks', 6, { hazards: 1, gemEvery: 1 }],
    ['clean', 4, {}],
  ],
  2: [
    ['clean', 3, {}],
    ['blocks', 6, { hazards: 2, gemEvery: 2 }],
    ['gap', 4, { w: 1 }],
    ['movers', 5, { period: 3, gemEvery: 2 }],
    ['pad', 1, {}],
    ['blocks', 6, { hazards: 2, gemEvery: 2 }],
    ['lasers', 5, { period: 5, phase: 0.2 }],
    ['gap', 5, { w: 1, crumble: true }],
    ['blocks', 6, { hazards: 2, gemEvery: 2 }],
    ['pad', 1, {}],
    ['gap', 6, { w: 1 }],
    ['movers', 6, { period: 4, gemEvery: 2 }],
    ['blocks', 6, { hazards: 2, pillars: 0.3, gemEvery: 2 }],
    ['lasers', 6, { period: 5, phase: 0.45 }],
    ['pad', 1, {}],
    ['gap', 6, { w: 1, crumble: true }],
    ['blocks', 8, { hazards: 2, gemEvery: 2 }],
    ['gap', 6, { w: 1 }],
    ['blocks', 8, { hazards: 1, gemEvery: 1 }],
  ],
  3: [
    ['clean', 3, {}],
    ['blocks', 6, { hazards: 2, gemEvery: 2 }],
    ['lasers', 6, { period: 5, phase: 0 }],
    ['gap', 5, { w: 1 }],
    ['pad', 1, {}],
    ['movers', 6, { period: 3, gemEvery: 2 }],
    ['blocks', 6, { hazards: 2, pillars: 0.4, gemEvery: 2 }],
    ['gap', 6, { w: 1, crumble: true }],
    ['lasers', 6, { period: 4, phase: 0.25 }],
    ['pad', 1, {}],
    ['blocks', 8, { hazards: 3, gemEvery: 2 }],
    ['gap', 6, { w: 1 }],
    ['movers', 8, { period: 3, gemEvery: 2 }],
    ['lasers', 8, { period: 5, phase: 0.6 }],
    ['pad', 1, {}],
    ['gap', 8, { w: 1, crumble: true }],
    ['blocks', 10, { hazards: 2, pillars: 0.35, gemEvery: 2 }],
    ['gap', 8, { w: 1 }],
    ['blocks', 8, { hazards: 2, gemEvery: 2 }],
  ],
};


// Each phrase ends on solid ground. Keep only nearby rows in endless mode.
function phrase(st,tier){
  const n=st.c;
  for(let j=0;j<32;j++) st.rows[n+j]={floors:[1,1,1,1,1],crumble:[0,0,0,0,0],pad:-1,gems:[],obs:[],fly:false,finish:false};
  pBlocks(st,6,{hazards:Math.min(tier,3),pillars:tier*.1,gemEvery:1});
  pMovers(st,4,{period:5-tier*.56,gemEvery:1});
  pPad(st);
  pGap(st,6,{w:tier>=5?0:1,crumble:true});
  pLasers(st,4,{period:6-tier*.6,phase:st.rng()});
  if(tier>=4)pPad(st);else pClean(st,4);
  pBlocks(st,4,{hazards:tier>=5?3:2,pillars:.4,gemEvery:1});
}
export function endlessChart(){
  const rows=[];
  const st={rows,c:0,cur:2,gemsTotal:0,rng:mulberry32(6006)};
  const chart={rows,finishRow:Infinity,extend(i,tier,taken,crumbled){
    while(st.c<i+24)phrase(st,tier);
    while(first<i-8){
      for(const g of rows[first].gems)delete taken[g.id];
      delete crumbled[first];
      delete rows[first++];
    }
  }};
  let first=0;
  chart.extend(0,1,{},{});
  for(let i=0;i<4;i++)rows[i].obs=[];
  return chart;
}
const CHART_CACHE = {};

export function buildChart(level) {
  const rows = [];
  for (let i = 0; i < level.beats; i++) {
    rows.push({ floors: [1, 1, 1, 1, 1], crumble: [0, 0, 0, 0, 0], pad: -1, gems: [], obs: [], fly: false, finish: false });
  }
  const st = { c: 0, cur: 2, rows: rows, finishRow: level.finishRow, rng: mulberry32(level.id * 7919 + 1301), gemsTotal: 0 };
  if(level.id>=4){
    pClean(st,4);
    while(st.c<level.finishRow)phrase(st,level.id);
  }
  const director = DIRECTORS[level.id] || [];
  for (let i = 0; i < director.length; i++) {
    const d = director[i];
    const kind = d[0], n = d[1], o = d[2];
    if(kind==='blocks' && st.c>=level.finishRow-22){
      // Alternating gates with a marked path, one lane per beat.
      let dir=st.cur>=2?-1:1;
      for(let j=0;j<n;j++,st.c++){
        if(st.cur<=1)dir=1;
        if(st.cur>=3)dir=-1;
        st.cur+=dir;
        const row=rows[st.c];
        row.crumble[st.cur]=1;
        for(let l=0;l<5;l++){
          if(l===st.cur)continue;
          if(l===0||l===4){row.floors[l]=0;continue;}
          if(j%2===0&&l===(st.cur<2?3:1))continue;
          row.obs.push({kind:'block',lane:l});
        }
        if(j%2===0)row.obs.push({kind:'mover',a:st.cur<2?3:0,b:st.cur<2?4:1,period:2,phase:Math.PI/2*(st.cur<2?-1:1)+st.c*Math.PI,lane:st.cur<2?3:1});
        addGem(st,st.c,st.cur,.98,'bone');
      }
    }
    else if (kind === 'clean') pClean(st, n, o);
    else if (kind === 'blocks') pBlocks(st, n, {...o,hazards: o.hazards+(level.id>1||st.c>24?1:0),gemEvery:1});
    else if (kind === 'gap') pGap(st, n, o);
    else if (kind === 'pad') pPad(st, n, o);
    else if (kind === 'movers') pMovers(st, n, o);
    else if (kind === 'lasers') pLasers(st, n, o);
  }
  const finishRow = level.finishRow;
  rows[finishRow].finish = true;
  rows[finishRow].pad = -1;
  for (let i = finishRow; i < rows.length; i++) {
    rows[i].floors = [1, 1, 1, 1, 1];
    rows[i].crumble = [0, 0, 0, 0, 0];
  }
  let pads = 0, crumbles = 0, blocks = 0, pillars = 0, movers = 0, lasers = 0, gapTiles = 0;
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (r.pad >= 0) pads++;
    for (let l = 0; l < 5; l++) { if (r.crumble[l]) crumbles++; if (!r.floors[l]) gapTiles++; }
    for (let j = 0; j < r.obs.length; j++) {
      const k = r.obs[j].kind;
      if (k === 'block') blocks++; else if (k === 'pillar') pillars++; else if (k === 'mover') movers++; else if (k === 'laser') lasers++;
    }
  }
  return {
    levelId: level.id, rows: rows, finishRow: finishRow, beats: level.beats, builtTo: st.c,
    gemsTotal: st.gemsTotal, pads: pads, crumbles: crumbles, blocks: blocks, pillars: pillars, movers: movers, lasers: lasers, gapTiles: gapTiles,
  };
}

export function getChart(levelId) {
  if(getLevel(levelId).endless)return endlessChart();
  if (!CHART_CACHE[levelId]) CHART_CACHE[levelId] = buildChart(getLevel(levelId));
  return CHART_CACHE[levelId];
}
