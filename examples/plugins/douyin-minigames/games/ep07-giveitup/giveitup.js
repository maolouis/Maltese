// EP07《永不言弃·小狗版》核心规则、关卡谱面、皮肤解锁与个人云存档。
// 纯逻辑模块，不直接碰 DOM/Canvas/Audio；Feed 与详情页共用同一份 game 状态。

export const LEAD_IN_BEATS = 0;       // 预备拍改为可玩的平柱
export const PERFECT_MS = 80;         // PERFECT 判定：±80ms
export const GOOD_EARLY_MS = 556;     // GOOD 提前量
export const GOOD_LATE_MS = 145;      // GOOD 延迟量（也是障碍未点击的判负宽限）

const LEVEL_IDS = ['morning', 'coffee', 'weekend','rush','night','sunrise'];
const SKIN_IDS = ['jimao', 'xiaobai', 'caramel', 'devil', 'lemon', 'diamond'];

function parseChart(str) {
  return Array.from(str, function (ch) {
    if (ch === 'T') return { type: 'step' };
    if (ch === 'X') return { type: 'spike' };
    if (ch === 'F') return { type: 'pit' };
    return { type: 'safe' };
  });
}

// S=安全白顶柱 T=升高台阶 X=红尖刺 F=悬空火坑
const CHART_MORNING = parseChart(
  'SSSTSSXS' + 'SSTTSSXS' + 'SSSSSSSS' + 'XSSSTSSS' + 'SSSFSSTS' + 'SSXSSTSS' + 'SFSSTSSS'
);
const CHART_COFFEE = parseChart(
  'SSTSSTSS' + 'STSXSSTS' + 'SSTTSSXS' + 'SSSFSTSS' + 'STSSXSTS' + 'STSFSSTS' + 'SSTXSTSS' + 'SSFSSTSS'
);
const CHART_WEEKEND = parseChart(
  'SSTSTSSS' + 'SXSTSFSS' + 'TSSXSTST' + 'SSFSTSXS' + 'STTSSFST' + 'SXSSTSFS' + 'TSTSXSTS' + 'SFSTSSXS' + 'TSSFSTSS'
);

export const LEVELS = [
  {
    id: 'morning', no: 1, name: '早八起床', shortName: '第1关 · 早八起床',
    bpm: 108, tag: '温和热身', desc: '节奏清楚，跟着鼓点蹦过第一道尖刺',
    accent: '#FF7A4D', accent2: '#FFD23F', soft: '#FFE2D2', deep: '#C9502B',
    chart: CHART_MORNING,
  },
  {
    id: 'coffee', no: 2, name: '咖啡续命', shortName: '第2关 · 咖啡续命',
    bpm: 120, tag: '台阶+尖刺连跳', desc: '连续台阶接红尖刺，踩点要又准又稳',
    accent: '#D9793A', accent2: '#2FB7A8', soft: '#F6E1CA', deep: '#9D4E1C',
    chart: CHART_COFFEE,
  },
  {
    id: 'weekend', no: 3, name: '周末狂欢', shortName: '第3关 · 周末狂欢',
    bpm: 132, tag: '高速变奏挑战', desc: '132 BPM 高速变奏，火坑尖刺轮番上阵',
    accent: '#E6497E', accent2: '#7A5CFF', soft: '#FFE0EC', deep: '#B2275A',
    chart: CHART_WEEKEND,
  },
];

const patterns=[
 ['SSTSXSST','SXSTTSSX','STXSSFTS','TSSXSTXS'],
 ['STTXSSXS','XSTXSFTS','TSTTXSXS','SXFTSTXS'],
 ['STTXSXFT','XSTTXSFX','TXSFTXST','TFSXSXTS'],
 ['TXFTSXTX','XTTFXSTX','FTXSTXFX','XSTTXFTX']
];
for(const [i,name] of ['晚高峰','不眠夜','追日出'].entries()){
  const chart=[];
  for(let n=0;n<12;n++){
    const pool=patterns[i+(n>=8?1:0)];
    chart.push(...parseChart(pool[(n+Math.floor(n/4)+i)%4]));
  }
  chart.splice(0,3,...parseChart("SSS"));   LEVELS.push({id:LEVEL_IDS[i+3],no:i+4,name,shortName:'第'+(i+4)+'关 · '+name,
    bpm:144+12*i,chart,tempos:[[144,152,156],[156,168,168],[168,168,184]][i]});
}
export const endless={id:'endless',bpm:120,tempos:[120,136,152,168,184]};
export function position(r,now){
  return r.epochBeat+(now-r.epochTime)/r.periodMs;
}
function extend(r){
  const pool=patterns[Math.min(3,Math.floor(r.total/32))];
  const chunk=parseChart(pool[Math.floor(Math.random()*4)]);
  for(const b of chunk){
    const i=r.total++;
    r.beats[i]={...b,state:'pending',height:b.type==='step'?1+(r.beats[i-1]?.height||0):0};
  }
}
const counters={jumps:0,restarts:0,flawless:0,endlessBest:0,endlessScore:0};
export const SKINS = [
  { id: 'jimao', name: '经典小鸡毛', tag: '奶油爪印', cond: '默认解锁', card: '垂耳 · 红项圈' },
  { id: 'xiaobai', name: '软萌小白', tag: '云朵脚印', cond: '连踩 5 次', card: '圆耳' },
  { id: 'caramel', name: '焦糖小熊狗', tag: '焦糖爪印', cond: '第 1 关进度 ≥ 40%', card: '焦糖色 · 蜂蜜项圈' },
  { id: 'devil', name: '小恶魔酷狗', tag: '恶魔梅花印', cond: '累计挑战 ≥ 5 次', card: '紫夜 · 红角小翅膀' },
  { id: 'lemon', name: '荧光柠檬狗', tag: '荧光脚印', cond: '连续精准 3 次', card: '荧光墨镜 · 青项圈' },
  { id: 'diamond', name: '钻石不败之王', tag: '钻石星印', cond: '通关任意 1 关', card: '冰晶皇冠 · 钻石蹄' },
];

const SKIN_MAP = {};
SKINS.forEach(function (s) { SKIN_MAP[s.id] = s; });
export function getSkin(id) { return SKIN_MAP[id] || SKIN_MAP.jimao; }
export function getLevel(id) { return LEVELS.find(function (l) { return l.id === id; }) || LEVELS[0]; }

function defaultRecord() {
  return {
    ...counters, levelProgress: Object.fromEntries(LEVEL_IDS.map(id=>[id,0])),
    levelBestScore: Object.fromEntries(LEVEL_IDS.map(id=>[id,0])),
    bestScore: 0,
    bestCombo: 0, bestPerfect: 0,
    totalAttempts: 0,
    clearedLevels: [],
    unlockedSkins: ['jimao'],
    selectedSkin: 'jimao',
    muted: false,
  };
}

function cloneRecord(r) {
  return {
    ...r, version:3, levelProgress:{...r.levelProgress},levelBestScore:{...r.levelBestScore},
    bestScore: r.bestScore,
    bestCombo: r.bestCombo, bestPerfect: r.bestPerfect,
    totalAttempts: r.totalAttempts,
    clearedLevels: r.clearedLevels.slice(),
    unlockedSkins: SKIN_IDS.filter(function (id) { return r.unlockedSkins.indexOf(id) >= 0; }),
    selectedSkin: r.selectedSkin,
    muted: !!r.muted,
  };
}

// 校验整份云档，任何字段不合法都抛错（由 createCloudProgress 接住，保留内存进度不覆盖云档）
function validateRecord(rec) {
  if (!rec || typeof rec !== 'object' || Array.isArray(rec)) throw new Error('云档格式无效');
  const bad = function (msg) { throw new Error('云档字段无效：' + msg); };
  if (!rec.levelProgress || typeof rec.levelProgress !== 'object' || Array.isArray(rec.levelProgress)) bad('levelProgress');
  const lp = {};
  for (const id of LEVEL_IDS) {
    const v = rec.levelProgress[id] ?? (LEVEL_IDS.indexOf(id)>=3?0:undefined);
    if (!Number.isSafeInteger(v) || v < 0 || v > 100) bad('levelProgress.' + id);
    lp[id] = v;
  }
  const lbs = Object.fromEntries(LEVEL_IDS.map(id=>[id,0]));
  if (rec.levelBestScore != null) {
    if (typeof rec.levelBestScore !== 'object' || Array.isArray(rec.levelBestScore)) bad('levelBestScore');
    for (const id of LEVEL_IDS) {
      const v = rec.levelBestScore[id];
      if (v != null && (!Number.isSafeInteger(v) || v < 0)) bad('levelBestScore.' + id);
      lbs[id] = v == null ? 0 : v;
    }
  }
  const nums = ['bestScore', 'bestCombo', 'totalAttempts'];
  for (const k of nums) {
    if (!Number.isSafeInteger(rec[k]) || rec[k] < 0) bad(k);
  }
  if (!Array.isArray(rec.clearedLevels)) bad('clearedLevels');
  const cleared = [];
  for (const id of rec.clearedLevels) {
    if (LEVEL_IDS.indexOf(id) < 0) bad('clearedLevels item');
    if (cleared.indexOf(id) < 0) cleared.push(id);
  }
  if (!Array.isArray(rec.unlockedSkins)) bad('unlockedSkins');
  const unlocked = ['jimao'];
  for (const id of rec.unlockedSkins) {
    if (SKIN_IDS.indexOf(id) < 0) bad('unlockedSkins item');
    if (unlocked.indexOf(id) < 0) unlocked.push(id);
  }
  if (SKIN_IDS.indexOf(rec.selectedSkin) < 0) bad('selectedSkin');
  if (typeof rec.muted !== 'boolean') bad('muted');
  return {
    ...Object.fromEntries(Object.keys(counters).map(k=>{
      const value=rec[k]??0;
      if(!Number.isSafeInteger(value)||value<0)bad(k);
      return [k,value];
    })),
    levelProgress: lp,
    levelBestScore: lbs,
    bestScore: rec.bestScore,
    bestCombo: rec.bestCombo, bestPerfect: Number.isSafeInteger(rec.bestPerfect) ? rec.bestPerfect : 0,
    totalAttempts: rec.totalAttempts,
    clearedLevels: cleared,
    unlockedSkins: unlocked,
    selectedSkin: rec.selectedSkin,
    muted: rec.muted,
  };
}

function computeUnlocked(r) {
  const out = ['jimao'];
  if (r.bestCombo >= 5) out.push('xiaobai');
  if (r.levelProgress.morning >= 40) out.push('caramel');
  if (r.totalAttempts >= 5) out.push('devil');
  if (r.bestPerfect >= 3) out.push('lemon');
  if (r.clearedLevels.length >= 1) out.push('diamond');
  return SKIN_IDS.filter(function (id) { return out.indexOf(id) >= 0; });
}

const record = defaultRecord();
const touched = { selectedSkin: false, muted: false };
const hooks = { invalidate: null, vibrate: null, cloudChanged: null };

export const game = {
  record: record,
  mode: 'lobby',          // lobby | playing | fail | clear
  levelIndex: 0,
  run: null,
  events: [],
  LEAD_IN_BEATS: LEAD_IN_BEATS,
  PERFECT_MS: PERFECT_MS,
  GOOD_EARLY_MS: GOOD_EARLY_MS,
  GOOD_LATE_MS: GOOD_LATE_MS,

  setHooks(h) {
    hooks.invalidate = h.invalidate || null;
    hooks.vibrate = h.vibrate || null;
    hooks.cloudChanged = h.cloudChanged || null;
  },

  emit(ev) {
    game.events.push(ev);
    if (game.events.length > 48) game.events.splice(0, game.events.length - 48);
  },

  drainEvents() {
    if (!game.events.length) return [];
    const out = game.events.slice();
    game.events.length = 0;
    return out;
  },

  persist() {
    if (hooks.cloudChanged) hooks.cloudChanged();
    if (hooks.invalidate) hooks.invalidate();
  },

  snapshot() {
    return cloneRecord(record);
  },

  validateSnapshot(rec) {
    return validateRecord(rec);
  },

  // 云档合并：读取并校验完整内容后，与读档期间玩家的操作合并（取最大值 / 并集，保留玩家刚做的选择）
  restore(rec, markDirty) {
    const cloud = validateRecord(rec);
    const before = JSON.stringify(cloneRecord(record));

    for (const id of LEVEL_IDS) {
      record.levelProgress[id] = Math.max(record.levelProgress[id], cloud.levelProgress[id]);
      record.levelBestScore[id] = Math.max(record.levelBestScore[id], cloud.levelBestScore[id]);
    }
    record.bestScore = Math.max(record.bestScore, cloud.bestScore);
    record.bestCombo = Math.max(record.bestCombo, cloud.bestCombo);
    record.bestPerfect = Math.max(record.bestPerfect, cloud.bestPerfect);

    record.totalAttempts += cloud.totalAttempts;
    for(const k of Object.keys(counters)) record[k]=k.startsWith('endless')?Math.max(record[k],cloud[k]):record[k]+cloud[k];
    for (const id of cloud.clearedLevels) {
      if (record.clearedLevels.indexOf(id) < 0) record.clearedLevels.push(id);
    }
    record.clearedLevels = LEVEL_IDS.filter(function (id) { return record.clearedLevels.indexOf(id) >= 0; });

    const mergedUnlocked = computeUnlocked(record).concat(cloud.unlockedSkins,record.unlockedSkins);
    const beforeUnlocked = record.unlockedSkins.slice();
    record.unlockedSkins = SKIN_IDS.filter(function (id) { return mergedUnlocked.indexOf(id) >= 0; });

    if (!touched.selectedSkin) {
      if (record.unlockedSkins.indexOf(cloud.selectedSkin) >= 0) record.selectedSkin = cloud.selectedSkin;
    }
    if (record.unlockedSkins.indexOf(record.selectedSkin) < 0) record.selectedSkin = 'jimao';
    if (!touched.muted) record.muted = cloud.muted;

    const after = JSON.stringify(cloneRecord(record));
    const newly = record.unlockedSkins.filter(function (id) { return beforeUnlocked.indexOf(id) < 0; });
    if (before !== after) {
      for (const id of newly) game.emit({ type: 'unlock', skin: id });
      if (markDirty) markDirty();
      if (hooks.invalidate) hooks.invalidate();
    }
  },

  // 根据当前记录补齐解锁并产出解锁事件
  collectUnlocks() {
    const should = computeUnlocked(record);
    const newly = [];
    for (const id of should) {
      if (record.unlockedSkins.indexOf(id) < 0) {
        record.unlockedSkins.push(id);
        newly.push(id);
      }
    }
    record.unlockedSkins = SKIN_IDS.filter(function (id) { return record.unlockedSkins.indexOf(id) >= 0; });
    return newly;
  },

  isUnlocked(id) {
    return record.unlockedSkins.indexOf(id) >= 0;
  },

  selectedSkinId() {
    return record.unlockedSkins.indexOf(record.selectedSkin) >= 0 ? record.selectedSkin : 'jimao';
  },

  selectSkin(id) {
    if (SKIN_IDS.indexOf(id) < 0) return false;
    if (!game.isUnlocked(id)) {
      game.emit({ type: 'locked', skin: id });
      return false;
    }
    if (record.selectedSkin === id) return true;
    record.selectedSkin = id;
    touched.selectedSkin = true;
    game.emit({ type: 'skin', skin: id });
    game.persist();
    return true;
  },

  toggleMute() {
    record.muted = !record.muted;
    touched.muted = true;
    game.emit({ type: 'mute', muted: record.muted });
    game.persist();
    return record.muted;
  },

  selectLevel(index) {
    const i = Math.max(0, Math.min(LEVELS.length - 1, index | 0));
    if (game.levelIndex !== i) {
      game.levelIndex = i;
      return true;
    }
    return false;
  },

  enterLobby() {
    game.mode = 'lobby';
    game.run = null;
  },

  beatTime(run, i) {
    return run.epochTime+(i-run.epochBeat)*run.periodMs;
  },

  // All gameplay decisions use this single monotonic audio clock. The bundled
  // MP3 starts at the same wall-clock anchor as the lead-in countdown.
  audioTime(run, now) {
    if (!run) return 0;
    if (run.paused) return run.audioTime || 0;
    return Math.max(0, (now - run.audioEpochAt));
  },

  // 开始 / 重开某一关：首拍直接前进
  startLevel(index, now, infinite=false) {
    if(game.mode==='fail') record.restarts++;
    const idx = Math.max(0, Math.min(LEVELS.length - 1, index == null ? game.levelIndex : index | 0));
    game.levelIndex = idx;
    const level = infinite?endless:LEVELS[idx];
    const periodMs = 60000 / level.bpm;
    let height = 0;
    const beats = (level.chart||parseChart("SSSTSSXS")).map(function (b, i) {
      height = b.type === 'step' ? height+1 : 0;
      return { height, type: b.type, state: 'pending', judgeDelta: 0, beatIndex: i };
    });
    const run = {
      infinite,epochTime:now,epochBeat:0,tempos:level.tempos,
      levelIndex: idx,
      levelId: level.id,
      periodMs: periodMs,
      startAt: now + LEAD_IN_BEATS * periodMs,
      total: beats.length,
      beats: infinite?{...beats}:beats,
      cursor: 0,
      passed: 0,
      score: 0,
      combo: 0,
      maxCombo: 0,
      perfects: 0,
      goods: 0,
      autos: 0,
      progress: 0,
      fail: null,
      paused: false,
      pauseReason: '',
      pausedAt: 0,
      lastCount: 99,
      clearedAt: 0,
      failedAt: 0,
      lastTapAt: 0,
      lastTapHit: false,
      lastTapGrade: '',
      lastJudgeAt: 0,
      lastJudgeGrade: '',
      lastLandAt: 0,
      lastLandBeat: -1,
      finishedAttempt: false,
      audioEpochAt: now,
      audioTime: 0,
      lastBeatIndex: -1,
    };
    if(infinite)while(run.total<32)extend(run);
    record.totalAttempts += 1;
    const unlocks = game.collectUnlocks();
    game.mode = 'playing';
    game.run = run;
    game.emit({ type: 'start', levelIndex: idx, attempts: record.totalAttempts });
    for (const id of unlocks) game.emit({ type: 'unlock', skin: id });
    game.persist();
    return run;
  },

  // 第 i 段从柱 i 飞向柱 i+1。触摸只认一次，后半拍可以预订下一段。
  tapJump(now) {
    game.update(now);
    const r = game.run;
    if (!r || game.mode !== 'playing' || r.paused) return;
    let t = position(r,now);
    let i = Math.floor(t);
    const phase = t-i;
    const current=r.beats[i], upcoming=r.beats[i+1];
    if (!current) return;
    if (upcoming && upcoming.type!=='safe' && (1-phase)*r.periodMs<=GOOD_EARLY_MS &&
        (current.type==='safe' || (current.state!=='pending' && phase>.32))) i++;
    else if (phase>.62 && current.type==='safe') i++;
    let b = r.beats[i];
    if (!b || b.state !== 'pending') return;
    const delta = (t-i)*r.periodMs;
    if (delta > GOOD_LATE_MS && b.type !== 'safe') return;
    b.state = Math.abs(delta)<=PERFECT_MS ? 'perfect':'good';
    b.jumpAt = Math.max(0,t-i);
    record.jumps++;game.emit({type:'jump'});
  },

  update(now) {
    const r = game.run;
    if (!r || r.paused || game.mode !== 'playing') return;
    let t = position(r,now);
    while(r.cursor < r.total) {
      if(r.infinite && r.total-r.cursor<24)extend(r);
      if(r.tempos && r.cursor===r.epochBeat+32 && r.cursor/32<r.tempos.length){
        r.epochBeat+=32;r.epochTime+=32*r.periodMs;
        const bpm=r.tempos[r.cursor/32];
        r.periodMs=60000/bpm;
        t=position(r,now);
        game.emit({type:'tempo',bpm,offset:Math.max(0,now-r.epochTime)/1000});
      }
      const i=r.cursor, b=r.beats[i], hazard=b.type!=='safe';
      if (hazard && b.state==='pending' && t-i>=0.43) {
        game.failRun(b.type, game.beatTime(r,i+.43),i);
        return;
      }
      if(t<i+1) return;
      r.cursor++;
      r.passed=r.cursor;
      r.progress=Math.floor(100*r.cursor/r.total);
      r.score+=10;
      r.maxCombo=r.cursor;
      record.bestCombo=Math.max(record.bestCombo,r.cursor);
      if(hazard) {
        const perfect=b.state==='perfect';
        r.combo=perfect?r.combo+1:0;
        record.bestPerfect=Math.max(record.bestPerfect,r.combo);
        if(perfect) r.perfects++; else r.goods++;
        r.score+=perfect?120:60;
        r.lastJudgeGrade=b.state;
        r.lastJudgeAt=i+1;
      }
      if(r.infinite){
        delete r.beats[r.cursor-10];
        record.endlessBest=Math.max(record.endlessBest,r.cursor);
        record.endlessScore=Math.max(record.endlessScore,r.score);
        if(r.cursor%8===0)game.persist();
      }else record.levelProgress[r.levelId]=Math.max(record.levelProgress[r.levelId],r.progress);
      game.emit({type:'land'});
      if(game.collectUnlocks().length) game.persist();
    }
    game.clearRun(now);
  },

  failRun(reason, now, beatIndex) {
    const run = game.run;
    if (!run) return;
    const progress = Math.max(0, Math.min(99, Math.floor(beatIndex / run.total * 100)));
    run.passed = beatIndex;
    run.progress = progress;
    run.combo = 0;
    run.paused = false;
    run.failedAt = now;
    run.fail = { beatIndex: beatIndex, reason: reason, at: now, progress: progress };
    const lid = run.levelId;
    if(!run.infinite){record.levelProgress[lid] = Math.max(record.levelProgress[lid], progress);
    record.levelBestScore[lid] = Math.max(record.levelBestScore[lid], run.score);
    record.bestScore = Math.max(record.bestScore, run.score);
    }game.mode = 'fail';
    game.emit({
      type: 'fail', reason: reason, beat: beatIndex, progress: progress,
      score: run.score, combo: run.maxCombo, levelBest: record.levelProgress[lid],
    });
    const unlocks = game.collectUnlocks();
    for (const id of unlocks) game.emit({ type: 'unlock', skin: id });
    game.persist();
  },

  clearRun(now) {
    const run = game.run;
    if (!run || game.mode !== 'playing') return;
    run.passed = run.total;
    run.progress = 100;
    if(!run.goods)record.flawless++;
    run.score += 300;
    run.clearedAt = now;
    run.paused = false;
    const lid = run.levelId;
    record.levelProgress[lid] = 100;
    record.levelBestScore[lid] = Math.max(record.levelBestScore[lid], run.score);
    record.bestScore = Math.max(record.bestScore, run.score);
    if (record.clearedLevels.indexOf(lid) < 0) record.clearedLevels.push(lid);
    record.clearedLevels = LEVEL_IDS.filter(function (id) { return record.clearedLevels.indexOf(id) >= 0; });
    game.mode = 'clear';
    game.emit({
      type: 'clear', levelIndex: run.levelIndex, levelId: lid, score: run.score,
      perfects: run.perfects, goods: run.goods, maxCombo: run.maxCombo,
      hasNext: run.levelIndex < LEVELS.length - 1,
    });
    const unlocks = game.collectUnlocks();
    for (const id of unlocks) game.emit({ type: 'unlock', skin: id });
    game.persist();
  },

  pauseRun(now, reason) {
    const run = game.run;
    if (game.mode !== 'playing' || !run || run.paused) return false;
    run.paused = true;
    run.pauseReason = reason || 'manual';
    run.pausedAt = now;
    game.emit({ type: 'pause', reason: run.pauseReason });
    return true;
  },

  resumeRun(now) {
    const run = game.run;
    if (game.mode !== 'playing' || !run || !run.paused) return false;
    const reason = run.pauseReason || 'manual';
    run.epochTime+=Math.max(0,now-run.pausedAt);
    run.startAt += Math.max(0, now - run.pausedAt);
    run.audioEpochAt += Math.max(0, now - run.pausedAt);
    run.paused = false;
    run.pausedAt = 0;
    run.pauseReason = '';
    game.emit({ type: 'resume', reason: reason });
    return true;
  },

  // 切后台：只自动暂停正在进行的局，回前台自动接着跑
  onHide(now) {
    if (game.mode === 'playing' && game.run && !game.run.paused) {
      game.pauseRun(now, 'hide');
      return true;
    }
    return false;
  },

  onShow(now) {
    if (game.mode === 'playing' && game.run && game.run.paused && game.run.pauseReason === 'hide') {
      game.resumeRun(now);
      return true;
    }
    return false;
  },

  // 离开详情页（切回 Feed）：进行中的局暂停保留，结算页回到大厅
  leaveDetail(now) {
    if (game.mode === 'playing' && game.run && !game.run.paused) {
      game.pauseRun(now, 'leave');
    } else if (game.mode === 'fail' || game.mode === 'clear') {
      game.enterLobby();
    }
  },

  retry(now) {
    if (game.mode !== 'fail' && game.mode !== 'clear') return null;
    return game.startLevel(game.levelIndex, now, game.run.infinite);
  },

  nextLevel(now) {
    if (game.mode !== 'clear') return null;
    if (game.levelIndex < LEVELS.length - 1) return game.startLevel(game.levelIndex + 1, now);
    game.enterLobby();
    return null;
  },

  clearedCount() {
    return record.clearedLevels.length;
  },
};

