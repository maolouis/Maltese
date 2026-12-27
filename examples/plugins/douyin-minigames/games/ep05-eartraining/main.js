/// <reference path="./.dy/dy.d.ts" />
// 《小鸡毛的乐理听音挑战》互动内容主入口（抖音小站 · 竖屏 Canvas 2D · G 系列 EP05）
//   - Feed 页（scenes/feed.js）与详情页（scenes/detail.js）共用一块画布、一份云端个人记录与声音引擎
//   - 平台主按钮进入详情（openplay.json customDetailEntryButton=false），本文件不调用 dy.enterDetail()
//   - 音频：只播放离线预制 audio/*.mp3（47 道完整听题音轨 + 5 个音效），不在运行时合成任何声音
//   - 云存档：dy.loadArchive / dy.saveArchive 保存个人最高记录（绝不伪造全站排行榜）
//   - 生命周期只用 dy.onLifecycleChange；布局统一走 dy.watchSafeArea()；首屏就绪用 dy.deferFeedReady()

import { createCloudProgress } from './cloud-progress.js';
import { createLayerCache } from './layer-cache.js';
import { pointerToCanvasUV } from './pointer-coordinates.js';
import { centeredBand, drawFittedText, isPointInteractive, placeCenteredHitbox, resolveSafeRegions, safeBox } from './safe-layout.js';

import { SKINS, SKIN_BY_ID } from './music.js';
import { createAudioEngine } from './audio-engine.js';
import { createSceneGuard } from './scene-guard.js';
import { createScene as createFeedScene } from './scenes/feed.js';

const ready = dy.deferFeedReady();

const TITLE = '小鸡毛的乐理听音挑战';
const W = 720;
const H = 1560;
const MIN_HIT = 88;
const DESIGN_BOUNDS = { left: 0, top: 0, right: W, bottom: H };
const ARCHIVE_VERSION = 1;
const MAX_STAT = 100000000;

// ---------------- 画布和坐标 ----------------
const canvas = document.createElement('canvas');
document.body.appendChild(canvas);
const view = { dpr: 0, scale: 1, ox: 0, oy: 0 };

function applyCanvasSize() {
  const nextDpr = Math.min(window.devicePixelRatio || 1, 2);
  const nextW = Math.max(1, Math.round(window.innerWidth * nextDpr));
  const nextH = Math.max(1, Math.round(window.innerHeight * nextDpr));
  if (view.dpr === nextDpr && canvas.width === nextW && canvas.height === nextH) return false;
  view.dpr = nextDpr;
  if (canvas.width !== nextW) canvas.width = nextW;
  if (canvas.height !== nextH) canvas.height = nextH;
  view.scale = Math.min(canvas.width / W, canvas.height / H);
  view.ox = (canvas.width - W * view.scale) / 2;
  view.oy = (canvas.height - H * view.scale) / 2;
  return true;
}

applyCanvasSize();
const ctx = canvas.getContext('2d');
let snapshot = null;
let lastSnapshot = undefined;
let wanted = 'feed';
let regions = null;
let box = null;
let fontRegular = 'sans-serif';
let fontBold = 'sans-serif';
let fontsReady = false;

function toDesign(x, y) {
  return { x: (x * view.dpr - view.ox) / view.scale, y: (y * view.dpr - view.oy) / view.scale };
}

function pointerToDesign(e) {
  const point = pointerToCanvasUV(e, canvas);
  if (!point) return null;
  return { x: (point.x * canvas.width - view.ox) / view.scale, y: (point.y * canvas.height - view.oy) / view.scale };
}

function designRect(rect) {
  const a = toDesign(rect.left, rect.top);
  const b = toDesign(rect.right, rect.bottom);
  return { left: a.x, top: a.y, right: b.x, bottom: b.y };
}

function viewportDesignRect() {
  return {
    left: -view.ox / view.scale,
    top: -view.oy / view.scale,
    right: (canvas.width - view.ox) / view.scale,
    bottom: (canvas.height - view.oy) / view.scale,
  };
}

function safeLayoutOptions() {
  return { transformRect: designRect, fallbackBounds: DESIGN_BOUNDS };
}

function computeRegions(scene = wanted) {
  return resolveSafeRegions(viewportDesignRect(), snapshot, scene, safeLayoutOptions());
}

function layoutBox(resolved = regions, scene = wanted) {
  return safeBox(resolved || computeRegions(scene), snapshot, scene, {
    ...safeLayoutOptions(),
    minWidth: MIN_HIT * 2,
    minHeight: MIN_HIT * 3,
  });
}

// ---------------- 声音引擎（离线 MP3 调度） ----------------
const audio = createAudioEngine(function () { return store.muted; });

// ---------------- 个人云存档（只存玩家自己的最高记录，不是排行榜） ----------------
function isStat(v) {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= MAX_STAT;
}

function createStore(onRestore) {
  const self = {
    v: ARCHIVE_VERSION,
    bestScore: 0,
    bestStreak: 0,
    modeBest: { interval: 0, chord: 0, progression: 0, challenge: 0 },
    totalCorrect: 0, cleared: 0,
    unlockedSkins: ['classic'],
    selectedSkin: 'classic',
    muted: false,
    _skinTouched: false,
    _muteTouched: false,
  };

  function hasSkin(id) {
    return self.unlockedSkins.indexOf(id) >= 0;
  }

  // 依据当前记录检查是否有新皮肤达标，返回本次新解锁的皮肤 id 列表
  function refreshUnlocks() {
    const fresh = [];
    for (let i = 0; i < SKINS.length; i++) {
      const skin = SKINS[i];
      if (hasSkin(skin.id)) continue;
      const ok = self[skin.stat] >= skin.target;
      if (ok) {
        self.unlockedSkins.push(skin.id);
        fresh.push(skin.id);
      }
    }
    return fresh;
  }

  function snapshotArchive() {
    return {
      v: ARCHIVE_VERSION,
      bestScore: self.bestScore,
      bestStreak: self.bestStreak,
      modeBest: {
        interval: self.modeBest.interval,
        chord: self.modeBest.chord,
        progression: self.modeBest.progression,
        challenge: self.modeBest.challenge,
      },
      totalCorrect: self.totalCorrect, cleared:self.cleared,
      unlockedSkins: self.unlockedSkins.slice(),
      selectedSkin: self.selectedSkin,
      muted: self.muted === true,
    };
  }

  function restoreArchive(raw) {
    // 严格校验整份存档：字段非法直接抛错，由 createCloudProgress 丢弃该存档、不写回
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('存档格式无效');
    if (raw.v !== ARCHIVE_VERSION) throw new Error('存档版本不匹配');
    if (!isStat(raw.bestScore) || !isStat(raw.bestStreak) || !isStat(raw.totalCorrect)) throw new Error('存档数值无效');
    if (!raw.modeBest || typeof raw.modeBest !== 'object') throw new Error('缺少模式记录');
    const modes = ['interval', 'chord', 'progression', 'challenge'];
    for (let i = 0; i < modes.length; i++) {
      if (!isStat(raw.modeBest[modes[i]])) throw new Error('模式记录无效');
    }
    if (!Array.isArray(raw.unlockedSkins)) throw new Error('皮肤记录无效');
    const restoredSkins = [];
    for (let i = 0; i < raw.unlockedSkins.length; i++) {
      const id = raw.unlockedSkins[i];
      if (typeof id !== 'string' || !SKIN_BY_ID[id]) throw new Error('皮肤记录无效');
      if (restoredSkins.indexOf(id) < 0) restoredSkins.push(id);
    }
    let restoredMuted = false;
    if (typeof raw.muted === 'boolean') restoredMuted = raw.muted;
    let restoredSkin = 'classic';
    if (typeof raw.selectedSkin === 'string' && SKIN_BY_ID[raw.selectedSkin]) restoredSkin = raw.selectedSkin;

    // 合并：数值取最大、皮肤取并集，本局已经动过的选择保持本地
    self.bestScore = Math.max(self.bestScore, raw.bestScore);
    self.bestStreak = Math.max(self.bestStreak, raw.bestStreak);
    self.totalCorrect = Math.max(self.totalCorrect, raw.totalCorrect);
    for (let i = 0; i < modes.length; i++) {
      const k = modes[i];
      self.modeBest[k] = Math.max(self.modeBest[k], raw.modeBest[k]);
    }
    if(isStat(raw.cleared) && raw.cleared<=6) self.cleared=Math.max(self.cleared,raw.cleared);
    // Recompute entitlements from achievements, including legacy saves.
    refreshUnlocks();
    if (!self._skinTouched && hasSkin(restoredSkin)) self.selectedSkin = restoredSkin;
    if (!self._muteTouched) self.muted = restoredMuted;
    refreshUnlocks();
    if (self.cleared===raw.cleared && self.selectedSkin === raw.selectedSkin && self.muted === restoredMuted &&
        self.bestScore === raw.bestScore && self.bestStreak === raw.bestStreak && self.totalCorrect === raw.totalCorrect &&
        self.modeBest.interval === raw.modeBest.interval && self.modeBest.chord === raw.modeBest.chord &&
        self.modeBest.progression === raw.modeBest.progression && self.modeBest.challenge === raw.modeBest.challenge) {
      // 云端内容与本局一致，无需回写
    } else {
      cloud.changed();
    }
    onRestore?.();
  }

  const cloud = createCloudProgress(snapshotArchive, restoreArchive);

  function touch() {
    cloud.changed();
  }

  return {
    get muted() { return self.muted; },
    get selectedSkin() { return self.selectedSkin; },
    get bestScore() { return self.bestScore; },
    get bestStreak() { return self.bestStreak; },
    get totalCorrect() { return self.totalCorrect; },
    get modeBest() { return self.modeBest; },
    get unlockedSkins() { return self.unlockedSkins; },
    hasSkin: hasSkin,
    get cleared(){return self.cleared;},
    pass(n){self.cleared=Math.max(self.cleared,n);refreshUnlocks();touch();},
    start: function () { return cloud.start(); },
    snapshotArchive: snapshotArchive,
    // 答对一题：更新累计答对、最高连对、当前模式最高分与综合最高分；返回新解锁皮肤列表
    recordCorrect: function (mode, modeScore, streakAfter) {
      self.totalCorrect += 1;
      if (streakAfter > self.bestStreak) self.bestStreak = streakAfter;
      if (mode === 'challenge') {
        if (modeScore > self.modeBest.challenge) {
          self.modeBest.challenge = modeScore;
          self.bestScore = self.modeBest.challenge;
        }
      } else if (modeScore > self.modeBest[mode]) {
        self.modeBest[mode] = modeScore;
      }
      const fresh = refreshUnlocks();
      touch();
      onRestore?.();
      return fresh;
    },
    selectSkin: function (id) {
      if (!hasSkin(id)) return false;
      if (self.selectedSkin === id) return true;
      self.selectedSkin = id;
      self._skinTouched = true;
      touch();
      onRestore?.();
      return true;
    },
    toggleMute: function () {
      self.muted = !self.muted;
      self._muteTouched = true;
      audio.stop();
      touch();
      onRestore?.();
      return self.muted;
    },
    setMuted: function (m) {
      if (self.muted === !!m) return;
      self.muted = !!m;
      self._muteTouched = true;
      audio.stop();
      touch();
      onRestore?.();
    },
  };
}

const store = createStore(function () { invalidate(); });

let lastVibrateAt = 0;

const app = {
  title: TITLE,
  W: W,
  H: H,
  canvas: canvas,
  store: store,
  audio: audio,
  selfDrawnDetail: false,
  createLayerCache: createLayerCache,
  get dpr() { return view.dpr || 1; },
  get font() { return fontRegular; },
  get fontBold() { return fontBold; },
  get fontsReady() { return fontsReady; },
  get box() { return box; },
  get safe() { return (regions || computeRegions(wanted)).safe; },
  centeredBand(yTop, yBottom) {
    return centeredBand(yTop, yBottom, regions || computeRegions(wanted));
  },
  placeCenteredHitbox(spec) {
    return placeCenteredHitbox({ minHeight: MIN_HIT, ...spec, hardMinWidth: spec.hardMinWidth ?? spec.minWidth ?? MIN_HIT }, regions || computeRegions(wanted));
  },
  drawFittedText,
  isPointInteractive(point, options) {
    return isPointInteractive(point, regions || computeRegions(wanted), snapshot, wanted, options);
  },
  invalidate,
  vibrate() {
    if (typeof dy.vibrateShort !== 'function') return;
    const now = performance.now();
    if (now - lastVibrateAt < 70) return;
    lastVibrateAt = now;
    dy.vibrateShort({});
  },
  applyDesignTransform(target) {
    target.setTransform(view.scale, 0, 0, view.scale, view.ox, view.oy);
  },
  // 静音开关（Feed 与详情页共用）：切换、清音、轻震、重绘
  toggleMute() {
    const nowMuted = store.toggleMute();
    app.vibrate();
    invalidate();
    return nowMuted;
  },
};

// ---------------- 场景按需加载和切换 ----------------
function loadDetailModule() {
  return import('./scenes/detail.js');
}

const loaded = { feed: createFeedScene };
let active = null;
let activeName = '';
let switching = null;
let loadFailed = false;
let readyCalled = false;
let detailPreloaded = false;
let paused = true;
let last = 0;
let frameId = null;

function currentViewportInput() {
  return {winWidth:window.innerWidth, winHeight:window.innerHeight, snapshot};
}
const sceneGuard = createSceneGuard({
  onFallbackToDetail() {
    switchScene('detail');
    invalidate();
  }
});

function prefetchDetailIfFeed() {
  if (detailPreloaded || paused || activeName !== 'feed' || wanted !== 'feed') return;
  detailPreloaded = true;
  loadDetailModule()
    .then(function (mod) { if (mod.prepareScene) return mod.prepareScene(); return mod.createScene; })
    .then(function (createScene) { loaded.detail = createScene; })
    .catch(function (err) {
      detailPreloaded = false;
      console.warn('[scene] 详情分包预加载失败', err);
    });
}

function render() {
  if (paused) return;
  if (active) {
    active.render(ctx);
  } else {
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = '#FBEBCF';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
  }
  if (wanted !== 'detail' || activeName === wanted || !box) return;
  app.applyDesignTransform(ctx);
  ctx.fillStyle = '#FBEBCF';
  ctx.fillRect(box.left, box.bottom - MIN_HIT, box.right - box.left, MIN_HIT);
  ctx.fillStyle = '#6B4423';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = '28px ' + fontRegular;
  ctx.fillText(loadFailed ? '详情加载失败，点此重试' : '正在加载详情…', (box.left + box.right) / 2, box.bottom - MIN_HIT / 2);
}

function markReady() {
  if (readyCalled || paused || !active || activeName !== wanted || !box) return;
  readyCalled = true;
  ready();
  sceneGuard.markReady(currentViewportInput());
  setTimeout(function () {
    void store.start();
    prefetchDetailIfFeed();
    loadFonts().catch(function (err) { console.warn('[font] 中文字体加载失败', err); });
  }, 0);
}

function switchScene(name) {
  const sceneChanged = name !== wanted;
  if (sceneChanged) {
    active?.cancelPress?.();
    loadFailed = false;
    invalidate();
  }
  wanted = name;
  if (sceneChanged || !regions) {
    regions = computeRegions(wanted);
    box = layoutBox(regions, wanted);
  }
  if (switching || name === activeName || loadFailed) return;
  if (loaded[name]) {
    if (active) active.unmount();
    active = loaded[name]();
    activeName = name;
    active.mount(app);
    render();
    markReady();
    invalidate();
    return;
  }
  if (active && activeName !== name) {
    active.unmount();
    active = null;
    activeName = '';
    render();
  }
  switching = loadDetailModule()
    .then(async function (mod) {
      if (mod.prepareScene) await mod.prepareScene();
      return mod.createScene;
    })
    .then(function (createScene) { loaded[name] = createScene; })
    .catch(function (err) {
      console.warn('[scene] 加载失败', name, err);
      if (wanted === name) {
        loadFailed = true;
        invalidate();
      }
    })
    .then(function () {
      switching = null;
      switchScene(wanted);
    });
}

function relayout(sizeChanged) {
  const snapshotChanged = snapshot !== lastSnapshot;
  const nextRegions = computeRegions(wanted);
  const nextBox = layoutBox(nextRegions, wanted);
  const sameBox = nextBox === box || (nextBox && box &&
    nextBox.left === box.left && nextBox.top === box.top &&
    nextBox.right === box.right && nextBox.bottom === box.bottom);
  regions = nextRegions;
  lastSnapshot = snapshot;
  if (!sizeChanged && !snapshotChanged && sameBox) return;
  box = nextBox;
  if (active && typeof active.onLayout === 'function') active.onLayout(sizeChanged);
  if (active) {
    render();
    markReady();
  }
}

function resize() {
  const sizeChanged = applyCanvasSize();
  if (!safeAreaSub?.supportsChanges) snapshot = dy.refreshSafeArea();
  relayout(sizeChanged);
  sceneGuard.onViewportChange(currentViewportInput());
}

// ---------------- 输入：只交给当前场景 ----------------
['pointerdown', 'pointermove', 'pointerup', 'pointercancel'].forEach(function (type) {
  canvas.addEventListener(type, function (e) {
    const point = pointerToDesign(e);
    if (paused || !point) return;
    if (loadFailed && wanted === 'detail' && box && type === 'pointerup' &&
        point.x >= box.left && point.x <= box.right && point.y >= box.bottom - MIN_HIT && point.y <= box.bottom) {
      loadFailed = false;
      switchScene(wanted);
      invalidate();
    } else if (active && activeName === wanted) {
      active.onPointer(type, point, e);
      if (type !== 'pointermove') invalidate();
    }
  });
});
window.addEventListener('resize', resize);
let safeAreaSub = null;

function invalidate() {
  if (paused || frameId !== null) return;
  last = performance.now();
  frameId = requestAnimationFrame(frame);
}

function frame(now) {
  frameId = null;
  if (paused) return;
  const dt = Math.min(0.05, Math.max(0, (now - last) / 1000));
  last = now;
  const animating = active?.update && active.update(dt) !== false;
  render();
  markReady();
  if (animating && frameId === null) frameId = requestAnimationFrame(frame);
}

async function loadOneFont(path, family) {
  // 优先使用 SDK 注入的字体加载；浏览器预览环境退回 FontFace
  try {
    const injected = dy.loadFont?.(path);
    if (injected) return injected;
  } catch (err) { /* 继续尝试 FontFace */ }
  if (typeof FontFace === 'function' && document.fonts) {
    const face = await new FontFace(family, 'url(' + path + ')').load();
    document.fonts.add(face);
    return face.family;
  }
  return null;
}

let fontLoading = null;
function loadFonts() {
  if (fontLoading) return fontLoading;
  fontLoading = Promise.all([
    loadOneFont('fonts/NotoSansSC-Regular.ttf', 'MalteseMusicR'),
    loadOneFont('fonts/NotoSansSC-Bold.ttf', 'MalteseMusicB'),
  ]).then(function (families) {
    if (families[0]) fontRegular = JSON.stringify(families[0]) + ', "Microsoft YaHei", sans-serif';
    if (families[1]) fontBold = JSON.stringify(families[1]) + ', "Microsoft YaHei", sans-serif';
    if (families[0] || families[1]) {
      fontsReady = true;
      
      invalidate();
    }
  }).catch(function (err) {
    fontLoading = null;
    throw err;
  });
  return fontLoading;
}

// ---------------- 启动 ----------------
if (typeof dy.setPreferredFramesPerSecond === 'function') dy.setPreferredFramesPerSecond(60);
safeAreaSub = dy.watchSafeArea(function (next) {
  snapshot = next;
  relayout(applyCanvasSize());
  sceneGuard.onViewportChange(currentViewportInput());
});
window.addEventListener('pagehide', function (event) {
  if (event && event.persisted) return;
  sceneGuard.dispose();
  safeAreaSub?.unsubscribe();
});
dy.onLifecycleChange(function (state) {
  const decision = sceneGuard.onLifecycle(state, currentViewportInput());
  paused = decision.paused;
  if (paused) {
    active?.cancelPress?.();
    audio.stop();
    if (frameId !== null) cancelAnimationFrame(frameId);
    frameId = null;
    return;
  }
  if (state.type === 'show') {
    void store.start();
    // 回到前台后在下一帧恢复绘制循环（invalidate 内部幂等）
    requestAnimationFrame(function () { invalidate(); });
  }
  switchScene(decision.targetScene || 'feed');
  if (readyCalled && state.type === 'show') setTimeout(prefetchDetailIfFeed, 0);
  invalidate();
});