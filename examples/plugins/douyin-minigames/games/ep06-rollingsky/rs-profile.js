// 滚动的小狗 · 个人云存档（dy.loadArchive / dy.saveArchive 读写的同一份快照）
// 只记录当前玩家自己的最高纪录与收藏，不请求外网、不伪造全站排行榜。
import { LEVELS, SKINS, getLevel, getSkin } from './rs-data.js';

function defaultProfile() {
  return {
    v: 1,
    bestProgress: { 1: 0, 2: 0, 3: 0,4:0,5:0 },
    endlessDistance:0,endlessScore:0,   // 每关最高进度百分比 0–100
    bestScore: 0,                          // 最高分（任意关卡单局）
    bestGems: 0,                           // 单局最多收集骨头钻石
    totalGems: 0,                          // 累计收集骨头钻石
    clearedLevels: [],                     // 已通关关卡 id
    unlockedSkins: ['jimao'],   // 已解锁皮肤
    selectedSkin: 'jimao',
    selectedLevel: 1,
    muted: false,
  };
}

export const profile = defaultProfile();
const touched = { skin: false, muted: false, level: false };
let saveHook = null;

export function setSaveHook(fn) { saveHook = fn || null; }
export function notifyChange() { if (saveHook) saveHook(); }
export function resetTouchedForTest() { touched.skin = false; touched.muted = false; touched.level = false; }

function isValidSkin(id) { return SKINS.some(function (s) { return s.id === id; }); }
function isValidLevel(id) { return LEVELS.some(function (l) { return l.id === id; }); }
function pct(v) {
  const n = Math.floor(Number(v));
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(100, n));
}
function count(v) {
  const n = Math.floor(Number(v));
  if (!Number.isFinite(n) || n < 0) return 0;
  return n;
}

// 达标解锁：返回“按当前纪录应当解锁”的皮肤 id 列表
export function earnedSkins(p) {
  const out = ['jimao'];
  if(p.totalGems>=3) out.push('xiaobai');
  if (p.bestProgress[1] >= 50) out.push('strawberry');
  if (p.bestProgress[1] >= 100) out.push('peach');
  if (p.totalGems >= 30) out.push('neon');
  if (p.bestScore >= 200 || p.bestProgress[3] >= 100) out.push('star');
  return out;
}

function mergeUnlocks(p) {
  const before = p.unlockedSkins.slice();
  const earned = earnedSkins(p);
  for (let i = 0; i < earned.length; i++) {
    if (p.unlockedSkins.indexOf(earned[i]) < 0) p.unlockedSkins.push(earned[i]);
  }
  return p.unlockedSkins.filter(function (id) { return before.indexOf(id) < 0; });
}

export function isSkinUnlocked(id) { return profile.unlockedSkins.indexOf(id) >= 0; }
export function canEarnSkin(id) { return earnedSkins(profile).indexOf(id) >= 0; }

export function skinProgressHint(id) {
  if(id==='xiaobai')return profile.totalGems+' / 3';
  // 给未解锁皮肤卡片用的进度提示（纯展示，短句）
  if (id === 'strawberry') return '当前 ' + profile.bestProgress[1] + '% / 50%';
  if (id === 'peach') return '当前 ' + profile.bestProgress[1] + '% / 100%';
  if (id === 'neon') return '当前 ' + profile.totalGems + ' / 30';
  if (id === 'star') return '当前 ' + profile.bestScore + ' / 200';
  return '';
}

export function snapshotProfile() {
  return {
    v: 1,
    bestProgress: {...profile.bestProgress},
    endlessDistance:profile.endlessDistance,endlessScore:profile.endlessScore,
    bestScore: profile.bestScore,
    bestGems: profile.bestGems,
    totalGems: profile.totalGems,
    clearedLevels: profile.clearedLevels.slice(),
    unlockedSkins: profile.unlockedSkins.slice(),
    selectedSkin: profile.selectedSkin,
    selectedLevel: profile.selectedLevel,
    muted: !!profile.muted,
  };
}

// 校验并合并云档：最高进度取大、最高分取大、钻石累计取大、通关/皮肤取并集；
// 读档到达前玩家已经动过的选择（皮肤/静音/选关）保留玩家当前选择。
export function restoreProfile(rec) {
  if (!rec || typeof rec !== 'object' || Array.isArray(rec)) return false;
  let ok = false;
  for(const key of ['endlessScore','endlessDistance']){
    if(count(rec[key])>profile[key]){profile[key]=count(rec[key]);ok=true;}
  }
  if (rec.bestProgress && typeof rec.bestProgress === 'object') {
    for (let i = 0; i < LEVELS.length; i++) {
      const id = LEVELS[i].id;
      if (rec.bestProgress[id] != null) {
        const v = pct(rec.bestProgress[id]);
        if (v > profile.bestProgress[id]) { profile.bestProgress[id] = v; ok = true; }
      }
    }
  }
  if (rec.bestScore != null) {
    const v = count(rec.bestScore);
    if (v > profile.bestScore) { profile.bestScore = v; ok = true; }
  }
  if (rec.bestGems != null) {
    const v = count(rec.bestGems);
    if (v > profile.bestGems) { profile.bestGems = v; ok = true; }
  }
  if (rec.totalGems != null) {
    const v = count(rec.totalGems);
    if (v > profile.totalGems) { profile.totalGems = v; ok = true; }
  }
  if (Array.isArray(rec.clearedLevels)) {
    for (let i = 0; i < rec.clearedLevels.length; i++) {
      const id = Number(rec.clearedLevels[i]);
      if (isValidLevel(id) && !getLevel(id).endless && profile.clearedLevels.indexOf(id) < 0) { profile.clearedLevels.push(id); ok = true; }
    }
  }
  // 进度 100% 视同已通关
  for (let i = 0; i < LEVELS.length; i++) {
    const id = LEVELS[i].id;
    if (profile.bestProgress[id] >= 100 && profile.clearedLevels.indexOf(id) < 0) profile.clearedLevels.push(id);
  }
  if (Array.isArray(rec.unlockedSkins)) {
    for (let i = 0; i < rec.unlockedSkins.length; i++) {
      const id = rec.unlockedSkins[i];
      if (earnedSkins(profile).includes(id) && profile.unlockedSkins.indexOf(id) < 0) { profile.unlockedSkins.push(id); ok = true; }
    }
  }
  if (!touched.skin && isValidSkin(rec.selectedSkin) && profile.unlockedSkins.indexOf(rec.selectedSkin) >= 0) {
    if (profile.selectedSkin !== rec.selectedSkin) { profile.selectedSkin = rec.selectedSkin; ok = true; }
  }
  if (!touched.level && isValidLevel(Number(rec.selectedLevel))) {
    const id = Number(rec.selectedLevel);
    if (profile.selectedLevel !== id) { profile.selectedLevel = id; ok = true; }
  }
  if (!touched.muted && typeof rec.muted === 'boolean') {
    if (profile.muted !== rec.muted) { profile.muted = rec.muted; ok = true; }
  }
  mergeUnlocks(profile);
  // 云档里选中的皮肤若因此变得可用则采用
  if (!touched.skin && isValidSkin(rec.selectedSkin) && profile.unlockedSkins.indexOf(rec.selectedSkin) >= 0) {
    profile.selectedSkin = rec.selectedSkin;
  }
  if (!isValidSkin(profile.selectedSkin) || profile.unlockedSkins.indexOf(profile.selectedSkin) < 0) profile.selectedSkin = 'jimao';
  return ok;
}

export function selectSkin(id) {
  if (!isValidSkin(id) || profile.unlockedSkins.indexOf(id) < 0) return false;
  touched.skin = true;
  if (profile.selectedSkin === id) return true;
  profile.selectedSkin = id;
  notifyChange();
  return true;
}

export function selectLevel(id) {
  const n = Number(id);
  if (!isValidLevel(n)) return false;
  touched.level = true;
  if (profile.selectedLevel === n) return true;
  profile.selectedLevel = n;
  notifyChange();
  return true;
}

export function toggleMuted() {
  touched.muted = true;
  profile.muted = !profile.muted;
  notifyChange();
  return profile.muted;
}

// 结算入库：合并本局成绩，返回本局带来的新纪录与新解锁皮肤
export function commitRun(levelId, run) {
  const id = getLevel(levelId).id;
  const progressPct = Math.max(0, Math.min(100, Math.floor(run.progress || 0)));
  const score = Math.max(0, Math.floor(run.score || 0));
  const gems = Math.max(0, Math.floor(run.gems || 0));
  const won = run.state === 'over' && run.outcome === 'win';
  const endless=!!getLevel(id).endless;
  const distance=count(run.distance);
  const prevBestProgress = endless?profile.endlessDistance:profile.bestProgress[id];
  const oldEndlessScore=profile.endlessScore;
  if(endless){
    profile.endlessDistance=Math.max(distance,prevBestProgress);
    profile.endlessScore=Math.max(score,oldEndlessScore);
  }
  const prevBestScore = profile.bestScore;
  const prevBestGems = profile.bestGems;
  const prevTotalGems = profile.totalGems;
  const prevCleared = profile.clearedLevels.indexOf(id) >= 0;
  const beforeUnlocked = profile.unlockedSkins.slice();

  const newBestProgress = (endless?distance:progressPct) > prevBestProgress;
  if (!endless && newBestProgress) profile.bestProgress[id] = progressPct;
  if (!endless && (won || progressPct >= 100)) {
    profile.bestProgress[id] = 100;
    if (profile.clearedLevels.indexOf(id) < 0) profile.clearedLevels.push(id);
  }
  const newBestScore = score > prevBestScore;
  if (newBestScore) profile.bestScore = score;
  const newBestGems = gems > prevBestGems;
  if (newBestGems) profile.bestGems = gems;
  profile.totalGems = prevTotalGems + gems;
  const newlyUnlocked = mergeUnlocks(profile);
  if (!isValidSkin(profile.selectedSkin) || profile.unlockedSkins.indexOf(profile.selectedSkin) < 0) profile.selectedSkin = 'jimao';
  notifyChange();
  return {
    levelId: id,
    progress: endless?profile.endlessDistance:profile.bestProgress[id],distance,
    runProgress: progressPct,
    newBestProgress: newBestProgress || (won && !prevCleared),
    prevBestProgress: prevBestProgress,
    score: score,
    bestScore: endless?profile.endlessScore:profile.bestScore,
    newBestScore: endless?score>oldEndlessScore:newBestScore,
    gems: gems,
    bestGems: profile.bestGems,
    newBestGems: newBestGems,
    totalGems: profile.totalGems,
    newlyUnlocked: newlyUnlocked,
    firstClear: won && !prevCleared,
    won: won,
    prevUnlockedCount: beforeUnlocked.length,
  };
}

export function skinById(id) { return getSkin(id); }
