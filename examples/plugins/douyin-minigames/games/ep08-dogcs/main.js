/// <reference path="./.dy/dy.d.ts" />
// 《小狗CS：小鸡毛VS小白》入口：引擎 + 云存档 + 离线音频 + Feed/Detail 双场景调度
import { createSceneGuard } from './scene-guard.js';
import { createEngine } from './engine.js';
import { createArchive } from './archive.js';
import { Sound } from './audio.js';
import { createFeed } from './scenes/feed.js';
import { pointerToCanvasUV } from './pointer-coordinates.js';

const ready = dy.deferFeedReady();
if (typeof dy.setPreferredFramesPerSecond === 'function') dy.setPreferredFramesPerSecond(60);
const canvas = document.getElementById('game');
const engine = createEngine(canvas);
const archive = createArchive();
Sound.init(archive.state.muted);
archive.onChange(() => {
  Sound.setMuted(archive.state.muted);
});
const shared = { archive: archive, sound: Sound };

let wanted = 'feed';
let active = null;
let activeName = '';
let snapshot = null;
let detail = null;
let detailLoading = null;
let loadFailed = false;
let feed = null;
let paused = true;
let readySent = false;
let fontDone = false;
let last = performance.now();
let animTime = last / 1000;
let frameId = null;
let disposed = false;
let safeAreaSub = null;

function loadingPainter(ctx, L) {
  const f = L.font || 'sans-serif';
  const cx = L.w / 2;
  const cy = L.h / 2;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = 'rgba(255,255,255,0.92)';
  ctx.font = '900 22px ' + f;
  ctx.fillText(loadFailed ? '加载失败 · 点屏幕重试' : '小狗们正在赶来…', cx, cy);
  ctx.font = '700 13px ' + f;
  ctx.fillStyle = 'rgba(255,255,255,0.75)';
  ctx.fillText(loadFailed ? '点击任意位置重新加载' : '积木箱竞技场准备中', cx, cy + 30);
}

// ============================================================ 布局 / 场景调度
function applyLayout() {
  engine.layout(snapshot, wanted);
  if (active && activeName === wanted) active.onLayout?.();
  engine.markHud(true);
}

function unmountActive() {
  if (!active) return;
  const prev = active;
  active = null;
  activeName = '';
  prev.unmount?.();
  engine.setPainter(null);
  if (prev === detail && typeof dy !== 'undefined') {
    dy.disposePlatform?.({ sceneOnly: true });
  }
}

function mountScene(scene, name) {
  if (active === scene && activeName === name) return;
  unmountActive();
  active = scene;
  activeName = name;
  scene.mount?.();
}

function ensureDetail() {
  if (detail) return Promise.resolve(detail);
  if (!detailLoading) {
    detailLoading = import('./scenes/detail.js')
      .then((m) => m.createDetail(shared, engine))
      .then((scene) => {
        detail = scene;
        return scene;
      })
      .catch((err) => {
        console.warn('[小狗CS] 详情加载失败', err);
        throw err;
      })
      .finally(() => {
        detailLoading = null;
      });
  }
  return detailLoading;
}

function syncScene() {
  if (wanted === 'feed') {
    if (!feed) feed = createFeed(shared, engine);
    mountScene(feed, 'feed');
    return;
  }
  if (detail) {
    mountScene(detail, 'detail');
    return;
  }
  // 详情分包未就绪：立即卸载旧 Feed，显示加载提示
  if (active) unmountActive();
  engine.setPainter(loadingPainter);
  engine.markHud(true);
  if (loadFailed) return;
  ensureDetail().then((scene) => {
    if (wanted === 'detail' && scene && detail) mountScene(detail, 'detail');
  }).catch(() => {
    if (wanted === 'detail' && !detail) {
      loadFailed = true;
      engine.setPainter(loadingPainter);
      engine.markHud(true);
    }
  });
}

// ============================================================ 生命周期
// 宿主安全区使用窗口坐标，战斗画布的旋转仅在 game.js 内处理。
function viewport(){
  const winWidth=window.innerWidth,winHeight=window.innerHeight;
  return {winWidth,winHeight,snapshot};
}
const guard=createSceneGuard({onFallbackToDetail(){
  if(disposed||paused||wanted!=='feed')return;
  wanted='detail';
  loadFailed=false;
  applyLayout();
  syncScene();
  scheduleFrame();
}});
function onLifecycle(state) {
  const decision=guard.onLifecycle(state,viewport());
  const wasPaused = paused;
  paused = decision.paused;
  const next = decision.targetScene || 'feed';
  const sceneChanged = next !== wanted;
  if (sceneChanged) {
    wanted = next;
    loadFailed = false;
  }
  if (paused) {
    if (frameId !== null) cancelAnimationFrame(frameId);
    frameId = null;
    active?.onHide?.();
    Sound.onHide();
    archive.onHide();
    return;
  }
  if (wasPaused) last = performance.now();
  if (sceneChanged || activeName !== wanted) {
    applyLayout();
    syncScene();
  } else if (wasPaused) {
    active?.onShow?.();
    Sound.onShow();
    archive.onShow();
  }
  scheduleFrame();
}

const onResize = () => {
  if (safeAreaSub && safeAreaSub.supportsChanges && typeof dy.refreshSafeArea === 'function') {
    try { snapshot = dy.refreshSafeArea(); } catch (e) {}
  }
  guard.onViewportChange(viewport());
  if (wanted) applyLayout();
};
window.addEventListener('resize', onResize);

try {
  safeAreaSub = dy.watchSafeArea((next) => {
    snapshot = next;
    guard.onViewportChange(viewport());
    if (wanted) applyLayout();
  });
} catch (e) {
  console.warn('[小狗CS] watchSafeArea 不可用', e);
}

dy.onLifecycleChange(onLifecycle);

// ============================================================ 输入
function makePointerHandler(type) {
  return (event) => {
    if (paused || disposed) return;
    if (wanted === 'detail' && !detail) {
      if (type === 'pointerdown' && loadFailed) {
        loadFailed = false;
        syncScene();
      }
      return;
    }
    if (!active || activeName !== wanted) return;
    const uv = pointerToCanvasUV(event, canvas);
    if (!uv) return;
    if (type === 'pointerdown') {
      try { canvas.setPointerCapture(event.pointerId); } catch (e) {}
    }
    active.input?.(type, uv.x * engine.width, uv.y * engine.height, event);
  };
}
for (const type of ['pointerdown', 'pointermove', 'pointerup', 'pointercancel']) {
  canvas.addEventListener(type, makePointerHandler(type));
}

// ============================================================ 字体
async function loadFont() {
  const path = 'fonts/GameFont.ttf';
  let family = null;
  try {
    if (typeof dy.loadFont === 'function') family = dy.loadFont(path);
  } catch (e) {
    family = null;
  }
  if (!family && typeof FontFace === 'function' && document.fonts) {
    const face = await new FontFace('GameFont', 'url(' + path + ')').load();
    document.fonts.add(face);
    family = face.family;
  }
  if (family) {
    engine.setFont(JSON.stringify(family) + ', sans-serif');
    engine.markHud(true);
  }
}

function beginFont() {
  const done = () => { fontDone = true; };
  loadFont().then(done, (err) => {
    console.warn('[font] 中文字体加载失败', err);
    done();
  });
  setTimeout(done, 2500);
}
beginFont();

// ============================================================ 帧循环
function scheduleFrame() {
  if (!paused && !disposed && frameId === null) frameId = requestAnimationFrame(frame);
}

function frame(now) {
  frameId = null;
  if (paused || disposed) return;
  const elapsed = Math.max(0, (now - last) / 1000);
  last = now;
  animTime += elapsed;
  const dt = Math.min(0.05, elapsed);
  if (active && activeName === wanted) active.update?.(animTime, dt);
  engine.flushHud(now);
  engine.render();
  if (!readySent && active && activeName === wanted && fontDone) {
    readySent = true;
    guard.markReady(viewport());
    try { ready(); } catch (e) { console.warn('[ready]', e); }
    if (wanted === 'feed') {
      setTimeout(() => {
        if (wanted === 'feed' && !detail && !detailLoading && !paused) {
          ensureDetail().then((scene) => {
            if (wanted === 'detail' && scene && detail) {
              applyLayout();
              mountScene(detail, 'detail');
            }
          }).catch(() => {});
        }
      }, 40);
    }
  }
  scheduleFrame();
}

// ============================================================ 释放
function dispose() {
  if (disposed) return;
  disposed = true;
  guard.dispose();
  if (frameId !== null) {
    cancelAnimationFrame(frameId);
    frameId = null;
  }
  paused = true;
  window.removeEventListener('resize', onResize);
  safeAreaSub?.unsubscribe?.();
  safeAreaSub = null;
  active?.unmount?.();
  active = null;
  activeName = '';
  if (detail) {
    detail.dispose?.();
    detail = null;
  }
  if (feed) {
    feed.dispose?.();
    feed = null;
  }
  archive.onHide();
  archive.flush?.();
  Sound.onHide?.();
  engine.dispose();
  if (typeof dy !== 'undefined') dy.disposePlatform?.({ sceneOnly: false });
}

window.addEventListener('pagehide', (event) => {
  if (event && event.persisted) return;
  dispose();
});
window.addEventListener('pageshow', (event) => {
  if (!event || !event.persisted || disposed) return;
  paused = false;
  last = performance.now();
  scheduleFrame();
});

// 启动即异步读云存档（不阻塞首帧；读回后 archive.onChange 会触发 HUD 刷新）
archive.load().then(() => {
  Sound.setMuted(archive.state.muted);
  engine.markHud(true);
}).catch(() => {});
