// 场景切换防护状态机（方案 B）：
// 1. 维护 confirmedScene 与 fallbackScene，阻止 onShow(null) / init(null) 在已入详情后盲目退回 Feed；
// 2. 宿主漏发或晚发 sceneChange('detail') 时，仅在「容器过渡信号 + 安全区显著扩大 + 避让区大幅减少/消失」
//    同时成立并持续 900ms 后兜底切入详情；清屏模式仅右侧避让区消失时不触发；
// 3. 一旦收到宿主明确的 sceneChange('feed' | 'detail')，立即取消待执行兜底，以宿主信号为准。

export const DEFAULT_FALLBACK_DELAY_MS = 900;
export const DEFAULT_HIDE_SHOW_WINDOW_MS = 6000;

function isExplicitScene(scene) {
  return scene === 'feed' || scene === 'detail';
}

export function measureViewport(winWidth, winHeight, snapshot) {
  const w = Number.isFinite(winWidth) && winWidth > 0 ? winWidth : 0;
  const h = Number.isFinite(winHeight) && winHeight > 0 ? winHeight : 0;
  const sa = snapshot && snapshot.safeArea ? snapshot.safeArea : null;
  const avoids = Array.isArray(snapshot && snapshot.avoidAreas) ? snapshot.avoidAreas : [];

  const safeWidth = sa ? Math.max(0, sa.right - sa.left) : 0;
  const safeHeight = sa ? Math.max(0, sa.bottom - sa.top) : 0;
  const insetLeft = sa ? Math.max(0, sa.left) : 0;
  const insetTop = sa ? Math.max(0, sa.top) : 0;
  const insetRight = sa && w > 0 ? Math.max(0, w - sa.right) : 0;
  const insetBottom = sa && h > 0 ? Math.max(0, h - sa.bottom) : 0;

  let avoidAreaTotal = 0;
  let hasRightLargeAvoid = false;
  let hasBottomLargeAvoid = false;
  for (let i = 0; i < avoids.length; i++) {
    const r = avoids[i];
    if (!r) continue;
    const rw = Math.max(0, r.right - r.left);
    const rh = Math.max(0, r.bottom - r.top);
    if (rw <= 0 || rh <= 0) continue;
    avoidAreaTotal += rw * rh;
    if (w > 0 && r.right >= w * 0.85 && r.left >= w * 0.55 && rh >= Math.min(120, h * 0.15)) {
      hasRightLargeAvoid = true;
    }
    if (h > 0 && r.bottom >= h * 0.8 && r.top >= h * 0.55 && rw >= Math.min(160, w * 0.35)) {
      hasBottomLargeAvoid = true;
    }
  }

  // 宿主横屏可能沿用 portrait 标记，按实际窗口短边和长边对齐安全区。
  const landscape = w && h ? w > h : snapshot?.deviceOrientation === 'landscape';
  return {
    winWidth: w,
    winHeight: h,
    hasSnapshot: !!sa,
    safeWidth: landscape ? safeHeight : safeWidth,
    safeHeight: landscape ? safeWidth : safeHeight,
    insetLeft: landscape ? insetTop : insetLeft,
    insetTop: landscape ? insetLeft : insetTop,
    insetRight: landscape ? insetBottom : insetRight,
    insetBottom: landscape ? insetRight : insetBottom,
    avoidCount: avoids.length,
    avoidAreaTotal,
    hasRightLargeAvoid: landscape ? hasBottomLargeAvoid : hasRightLargeAvoid,
    hasBottomLargeAvoid: landscape ? hasRightLargeAvoid : hasBottomLargeAvoid,
  };
}

function normalizeViewport(input) {
  if (!input) return null;
  if (typeof input.hasSnapshot === 'boolean') return input;
  return measureViewport(input.winWidth, input.winHeight, input.snapshot);
}

function isMoreConstrained(next, base) {
  if (!next || !next.hasSnapshot) return false;
  if (!base || !base.hasSnapshot) return true;
  const nextArea = next.safeWidth * next.safeHeight;
  const baseArea = base.safeWidth * base.safeHeight;
  return (
    nextArea < baseArea * 0.95 ||
    next.insetBottom > base.insetBottom + 20 ||
    next.avoidCount > base.avoidCount ||
    next.avoidAreaTotal > base.avoidAreaTotal * 1.15
  );
}

export function createSceneGuard(options = {}) {
  const fallbackDelayMs = options.fallbackDelayMs ?? DEFAULT_FALLBACK_DELAY_MS;
  const hideShowWindowMs = options.hideShowWindowMs ?? DEFAULT_HIDE_SHOW_WINDOW_MS;
  const setTimer = options.setTimeout || setTimeout;
  const clearTimer = options.clearTimeout || clearTimeout;
  const now = options.now || (() => Date.now());
  const warn = options.warn || ((...args) => console.warn(...args));
  const onFallbackToDetail = options.onFallbackToDetail || (() => {});

  let confirmedScene = null;
  let fallbackScene = null;
  let currentScene = null;
  let paused = true;
  let readyCalled = false;
  let feedBaseline = null;
  let latestViewport = null;
  let sawHide = false;
  let lastHideShowAt = null;
  let fallbackTimer = null;

  function cancelPendingFallback() {
    if (fallbackTimer !== null) {
      clearTimer(fallbackTimer);
      fallbackTimer = null;
    }
  }

  function hasWindowSizeChanged(next, base) {
    if (!next || !base) return false;
    const dw = Math.abs(next.winWidth - base.winWidth);
    const dh = Math.abs(next.winHeight - base.winHeight);
    const winWChanged = base.winWidth > 0 && (dw >= 24 || dw / base.winWidth >= 0.05);
    const winHChanged = base.winHeight > 0 && (dh >= 40 || dh / base.winHeight >= 0.05);
    return winWChanged || winHChanged;
  }

  function hasFreshHideShow() {
    return lastHideShowAt !== null && now() - lastHideShowAt <= hideShowWindowMs;
  }

  function captureOrRefineBaseline(vp) {
    if (!vp || !vp.hasSnapshot) return;
    if (!readyCalled || paused || currentScene !== 'feed' || fallbackScene !== null) return;
    if (!feedBaseline) {
      feedBaseline = vp;
      return;
    }
    if (fallbackTimer !== null || hasFreshHideShow() || hasWindowSizeChanged(vp, feedBaseline)) return;
    if (isMoreConstrained(vp, feedBaseline)) {
      feedBaseline = vp;
    }
  }

  function inspectFallbackCondition(vp) {
    if (paused || !readyCalled || currentScene !== 'feed') return null;
    if (confirmedScene === 'detail' || fallbackScene === 'detail') return null;
    if (!feedBaseline || !feedBaseline.hasSnapshot || !vp || !vp.hasSnapshot) return null;

    const hideShow = hasFreshHideShow();
    const winChanged = hasWindowSizeChanged(vp, feedBaseline);
    if (!hideShow && !winChanged) return null;

    const heightRatio = feedBaseline.safeHeight > 0
      ? (vp.safeHeight - feedBaseline.safeHeight) / feedBaseline.safeHeight
      : 0;
    const widthRatio = feedBaseline.safeWidth > 0
      ? (vp.safeWidth - feedBaseline.safeWidth) / feedBaseline.safeWidth
      : 0;
    const bottomRelease = feedBaseline.insetBottom - vp.insetBottom;
    const rightRelease = feedBaseline.insetRight - vp.insetRight;

    const safeExpanded =
      heightRatio >= 0.12 ||
      widthRatio >= 0.12 ||
      bottomRelease >= 80 ||
      rightRelease >= 80;
    if (!safeExpanded) return null;

    const avoidReduced =
      feedBaseline.avoidCount === 0
        ? false
        : vp.avoidCount === 0 ||
          (feedBaseline.avoidAreaTotal > 0 && vp.avoidAreaTotal <= feedBaseline.avoidAreaTotal * 0.5) ||
          (vp.avoidCount < feedBaseline.avoidCount &&
            (feedBaseline.avoidAreaTotal <= 0 || vp.avoidAreaTotal <= feedBaseline.avoidAreaTotal * 0.65)) ||
          (feedBaseline.hasBottomLargeAvoid && !vp.hasBottomLargeAvoid);
    if (!avoidReduced) return null;

    return {
      hideShow,
      winChanged,
      heightRatio: Number(heightRatio.toFixed(3)),
      widthRatio: Number(widthRatio.toFixed(3)),
      bottomRelease: Math.round(bottomRelease),
      rightRelease: Math.round(rightRelease),
      avoidBefore: feedBaseline.avoidCount,
      avoidAfter: vp.avoidCount,
    };
  }

  function evaluateFallback() {
    const match = inspectFallbackCondition(latestViewport);
    if (!match) {
      cancelPendingFallback();
      return false;
    }
    if (fallbackTimer !== null) return true;
    fallbackTimer = setTimer(function () {
      fallbackTimer = null;
      const confirmedMatch = inspectFallbackCondition(latestViewport);
      if (!confirmedMatch) return;
      fallbackScene = 'detail';
      currentScene = 'detail';
      sawHide = false;
      lastHideShowAt = null;
      const detail = {
        metrics: confirmedMatch,
        baseline: feedBaseline,
        current: latestViewport,
      };
      warn(
        '[scene-guard] fallback to detail after ' + fallbackDelayMs + 'ms:',
        'hideShow=' + confirmedMatch.hideShow,
        'winChanged=' + confirmedMatch.winChanged,
        'dH=' + confirmedMatch.heightRatio,
        'dW=' + confirmedMatch.widthRatio,
        'bottomRelease=' + confirmedMatch.bottomRelease,
        'rightRelease=' + confirmedMatch.rightRelease,
        'avoids=' + confirmedMatch.avoidBefore + '->' + confirmedMatch.avoidAfter
      );
      onFallbackToDetail(detail);
    }, fallbackDelayMs);
    return true;
  }

  function onViewportChange(viewportInput) {
    const vp = normalizeViewport(viewportInput);
    if (!vp) return;
    latestViewport = vp;
    captureOrRefineBaseline(vp);
    evaluateFallback();
  }

  function markReady(viewportInput) {
    const vp = normalizeViewport(viewportInput);
    if (vp) latestViewport = vp;
    readyCalled = true;
    captureOrRefineBaseline(latestViewport);
    evaluateFallback();
  }

  function onLifecycle(state, viewportInput) {
    const vp = normalizeViewport(viewportInput);
    if (vp) latestViewport = vp;

    const explicit = isExplicitScene(state && state.scene) ? state.scene : null;
    const type = state && state.type;
    const prevScene = currentScene;
    paused = !(state && state.visible);

    if (paused) {
      cancelPendingFallback();
      if (type === 'scene' && explicit) {
        confirmedScene = explicit;
        fallbackScene = null;
        currentScene = explicit;
      }
      if ((currentScene === 'feed' || currentScene === null) && readyCalled) {
        sawHide = true;
      }
      return { paused: true, targetScene: currentScene, sceneChanged: false, source: 'hide' };
    }

    // 明确的宿主 sceneChange 或 init 明确场景，完全以宿主为准并立即取消兜底
    if (type === 'scene' && explicit) {
      cancelPendingFallback();
      confirmedScene = explicit;
      fallbackScene = null;
      currentScene = explicit;
      sawHide = false;
      lastHideShowAt = null;
      if (explicit === 'detail') {
        feedBaseline = null;
      } else {
        if (prevScene === 'detail') feedBaseline = null;
        captureOrRefineBaseline(latestViewport);
      }
      return { paused: false, targetScene: currentScene, sceneChanged: currentScene !== prevScene, source: 'host-scene' };
    }

    if (type === 'init' && explicit) {
      cancelPendingFallback();
      confirmedScene = explicit;
      fallbackScene = null;
      currentScene = explicit;
      sawHide = false;
      lastHideShowAt = null;
      if (explicit === 'feed') captureOrRefineBaseline(latestViewport);
      else feedBaseline = null;
      return { paused: false, targetScene: currentScene, sceneChanged: currentScene !== prevScene, source: 'host-init' };
    }

    // onShow 携带明确的 detail 场景（非兜底）
    if (type === 'show' && explicit === 'detail') {
      cancelPendingFallback();
      confirmedScene = 'detail';
      fallbackScene = null;
      currentScene = 'detail';
      sawHide = false;
      lastHideShowAt = null;
      feedBaseline = null;
      return { paused: false, targetScene: currentScene, sceneChanged: currentScene !== prevScene, source: 'host-show-detail' };
    }

    // onShow / init 且 scene == null，或 onShow 携带残留缓存 'feed'（SDK 在漏发 sceneChange('detail') 时仍缓存旧值）
    if (currentScene === 'detail') {
      cancelPendingFallback();
      sawHide = false;
      return {
        paused: false,
        targetScene: 'detail',
        sceneChanged: false,
        source: fallbackScene === 'detail' ? 'keep-fallback-detail' : 'keep-detail',
      };
    }

    if (explicit === 'feed') {
      confirmedScene = 'feed';
    }
    if (currentScene === null) {
      currentScene = 'feed';
    }

    if (type === 'show' && sawHide) {
      lastHideShowAt = now();
      sawHide = false;
    }

    captureOrRefineBaseline(latestViewport);
    evaluateFallback();

    return {
      paused: false,
      targetScene: currentScene,
      sceneChanged: currentScene !== prevScene,
      source: explicit ? 'show-feed' : 'default-feed',
    };
  }

  function getState() {
    return {
      confirmedScene,
      fallbackScene,
      currentScene,
      paused,
      readyCalled,
      hasBaseline: !!feedBaseline,
      fallbackPending: fallbackTimer !== null,
      feedBaseline,
    };
  }

  function dispose() {
    cancelPendingFallback();
  }

  return {
    onLifecycle,
    onViewportChange,
    markReady,
    getState,
    dispose,
  };
}
