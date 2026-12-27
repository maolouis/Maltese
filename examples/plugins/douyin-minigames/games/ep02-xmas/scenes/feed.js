// Feed 页（按需加载）。按 container.md 的 Feed 规范：
//   - 只用独立单击，禁止双击、快速连击、拖动、滑动、长按（玩家上下滑是翻到下一条）
//   - 点一下马上有反馈（分数、波纹），不弹窗、不出 Toast、不展开面板
//   - 按钮和文字都在 app.box 里（安全区避开宿主的互动列和跳转按钮）；背景铺满全屏
//   - 详情主按钮沿用本游戏的 UI 风格，模板只示例布局、按压反馈与点击接入

const TAP_SLOP = 22; // 手指移动超过这么多（逻辑像素）就不算点按，兼顾高刷屏滚指与上下滑翻页
const TAP_TIME = 750; // 按住超过这么久（毫秒）就不算点按，避免真机跨进程排队拉长误判
const MAX_RIPPLES = 12; // 限制波纹数量上限，避免高频连点或暂停恢复期间无界累积
const PRESS_RIPPLE_DURATION = 0.24;
const HIT_RIPPLE_DURATION = 0.45;
// 自绘入口宽度硬下限（88 触控下限基础上留出折行两字空间）；超下限时原位居中并允许文字折行不压缩变形
const ENTRY_MIN_WIDTH = 96;

export function createScene() {
  let app = null;
  let press = null; // 正在按的手指和按下时命中的靶标
  let ripples = [];
  let pulse = 0;
  let cachedBox = null;
  let cachedMetrics = null;

  function metrics() {
    const box = app.box;
    const safe = app.safe || box;
    if (cachedBox === box && cachedMetrics) return cachedMetrics;
    const safeWidth = safe.right - safe.left;
    const safeHeight = safe.bottom - safe.top;
    // 顶部标题与副标题按外层安全区 Y 区间取满宽居中带，不被下方 Feed 右侧互动列连累挤窄
    const titleY = safe.top + safeHeight * 0.1;
    const subY = safe.top + safeHeight * 0.2;
    const cx = (safe.left + safe.right) / 2;
    const headerBand = typeof app.centeredBand === 'function'
      ? app.centeredBand(safe.top, subY + 40)
      : { left: safe.left, top: safe.top, right: safe.right, width: safeWidth, cx };
    const k = Math.min(1, headerBand.width / 520, safeHeight / 640);
    const r = Math.max(60, Math.min(110 * k, safeWidth / 3));
    const placeHit = typeof app.placeCenteredHitbox === 'function'
      ? (opts) => app.placeCenteredHitbox(opts)
      : ({ width, height, preferredY, bottomGap = 0 }) => {
          const w = Math.min(width, safeWidth);
          const h = Math.min(height, safeHeight);
          const cy = Math.max(safe.top + h / 2, Math.min(preferredY, safe.bottom - bottomGap - h / 2));
          return { x: cx - w / 2, y: cy - h / 2, width: w, height: h, cx, cy };
        };
    const entry = app.selfDrawnDetail ? (() => {
      const eBox = placeHit({
        width: Math.min(280, safeWidth - 16),
        height: 88,
        preferredY: safe.bottom - 44 - 36,
        // 收窄下限只取触控下限与最短文案所需宽，窄屏优先原位收窄并切短文案，而非纵向跳位
        hardMinWidth: ENTRY_MIN_WIDTH,
        minHeight: 88,
        bottomGap: 36,
      });
      return { left: eBox.x, top: eBox.y, width: eBox.width, height: eBox.height };
    })() : null;
    const playBottomGap = entry ? Math.max(24, safe.bottom - entry.top + 8) : 24;
    // 可点击靶标按自身 Y 区间独立避让 safeArea/avoidAreas 并高优先级保持水平居中
    const hit = placeHit({
      width: r * 2,
      height: r * 2,
      preferredY: safe.top + safeHeight * 0.6,
      hardMinWidth: 120,
      minHeight: 120,
      bottomGap: playBottomGap,
    });
    const finalR = Math.min(hit.width, hit.height) / 2;
    cachedBox = box;
    cachedMetrics = {
      box,
      headerBand,
      titleY,
      subY,
      k,
      target: { x: hit.cx, y: hit.cy, r: finalR },
      entry,
    };
    return cachedMetrics;
  }

  function hitTarget(p, target) {
    return Math.hypot(p.x - target.x, p.y - target.y) <= target.r;
  }

  function hitEntry(p, entry) {
    return entry && p.x >= entry.left && p.x <= entry.left + entry.width &&
      p.y >= entry.top && p.y <= entry.top + entry.height;
  }

  function pushRipple(x, y, kind) {
    if (ripples.length >= MAX_RIPPLES) ripples.shift();
    ripples.push({ x, y, t: 0, kind });
  }

  return {
    mount(hostApp) {
      app = hostApp;
      press = null;
      ripples.length = 0;
      pulse = 0;
      cachedBox = null;
      cachedMetrics = null;
    },

    // 切走时清掉进行中的触点与动画对象
    unmount() {
      press = null;
      ripples.length = 0;
      pulse = 0;
      cachedBox = null;
      cachedMetrics = null;
      app = null;
    },

    onLayout(sizeChanged) {
      if (sizeChanged) press = null;
      cachedBox = null;
      cachedMetrics = null;
    },

    cancelPress() {
      press = null;
    },

    update(dt) {
      if (pulse > 0) pulse = Math.max(0, pulse - dt * 4.5);
      for (let i = ripples.length - 1; i >= 0; i--) {
        const rp = ripples[i];
        rp.t += dt;
        const duration = rp.kind === 'press' ? PRESS_RIPPLE_DURATION : HIT_RIPPLE_DURATION;
        if (rp.t >= duration) ripples.splice(i, 1);
      }
      return pulse > 0 || ripples.length > 0;
    },

    // 只认点按：按下瞬间（~22ms）立刻给按压高亮和轻波纹，确认抬起且未滑动再 +1、震动并扩散命中波纹，
    // 这样上下滑翻页触发 pointermove/pointercancel 时不会误计分、误震动或劫持 Feed 翻页。
    onPointer(type, p, e) {
      if (!app) return;
      if (type === 'pointerdown') {
        if (app.box && (!press || e.timeStamp - press.time > TAP_TIME)) {
          const { target, entry } = metrics();
          const hit = hitEntry(p, entry) ? 'entry' : hitTarget(p, target) ? 'target' : null;
          if (hit) {
            press = { id: e.pointerId, x: e.clientX, y: e.clientY, time: e.timeStamp, moved: false, hit, target, entry };
            if (hit === 'target') pushRipple(target.x, target.y, 'press');
            app.invalidate();
          }
        }
        return;
      }
      if (!press || e.pointerId !== press.id) return;
      if (!press.moved && Math.hypot(e.clientX - press.x, e.clientY - press.y) > TAP_SLOP) {
        press.moved = true;
        app.invalidate();
      }
      let action;
      // 安全区可在按下和抬手之间更新，抬手仍按按下时的命中范围确认。
      if (type === 'pointerup' && !press.moved && e.timeStamp - press.time <= TAP_TIME) {
        if (press.hit === 'entry' && hitEntry(p, press.entry)) action = 'enter-detail';
        if (press.hit === 'target' && hitTarget(p, press.target)) {
          app.store.addScore(1);
          pulse = 1;
          if (app.box) {
            const { target } = metrics();
            pushRipple(target.x, target.y, 'hit');
          }
          app.vibrate();
        }
      }
      if (type === 'pointerup' || type === 'pointercancel') {
        press = null;
        app.invalidate();
      }
      return action;
    },

    render(ctx) {
      if (!app) return;
      // 背景铺满全屏：用四段不透明色带替代每帧 createLinearGradient，
      // 既避免安卓 Krypton 跨帧缓存渐变失效导致的残影，也避免每帧创建原生渐变对象加重 GC。
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      const cw = app.canvas.width;
      const ch = app.canvas.height;
      const y1 = Math.floor(ch * 0.25);
      const y2 = Math.floor(ch * 0.5);
      const y3 = Math.floor(ch * 0.75);
      ctx.fillStyle = '#101218';
      ctx.fillRect(0, 0, cw, y1);
      ctx.fillStyle = '#13161f';
      ctx.fillRect(0, y1, cw, y2 - y1);
      ctx.fillStyle = '#151a25';
      ctx.fillRect(0, y2, cw, y3 - y2);
      ctx.fillStyle = '#181e2c';
      ctx.fillRect(0, y3, cw, ch - y3);
      if (!app.box) return;

      // 标题按顶部无冲突行宽居中，可点击靶标与自绘入口按自身 Y 区间安全避让并高优先级保持居中
      const { headerBand, titleY, subY, k, target, entry } = metrics();
      const font = app.font;
      app.applyDesignTransform(ctx);
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';

      ctx.fillStyle = '#ffffff';
      ctx.font = 50 * k + 'px ' + font;
      ctx.fillText(app.title, headerBand.cx, titleY, headerBand.width);
      ctx.fillStyle = 'rgba(255,255,255,0.72)';
      ctx.font = 30 * k + 'px ' + font;
      ctx.fillText('点中间的圆 +1（最高 ' + app.store.best + '）', headerBand.cx, subY, headerBand.width);

      for (let i = 0; i < ripples.length; i++) {
        const rp = ripples[i];
        const isPress = rp.kind === 'press';
        const duration = isPress ? PRESS_RIPPLE_DURATION : HIT_RIPPLE_DURATION;
        const progress = Math.min(1, rp.t / duration);
        const alpha = (isPress ? 0.55 : 1) * (1 - progress);
        ctx.strokeStyle = 'rgba(37, 244, 238, ' + alpha.toFixed(2) + ')';
        ctx.lineWidth = (isPress ? 4 : 6) * (1 - progress) + 1;
        ctx.beginPath();
        ctx.arc(rp.x, rp.y, target.r + progress * (isPress ? 34 : 60) * k, 0, Math.PI * 2);
        ctx.stroke();
      }

      const pressed = press?.hit === 'target' && !press.moved;
      const r = target.r * (pressed ? 0.91 : 1 + pulse * 0.07);
      ctx.fillStyle = pressed ? 'rgba(37, 244, 238, 0.36)' : 'rgba(37, 244, 238, 0.14)';
      ctx.beginPath();
      ctx.arc(target.x, target.y, r, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = pressed ? '#7efbf7' : '#25f4ee';
      ctx.lineWidth = pressed ? 9 : 6;
      ctx.stroke();

      ctx.fillStyle = '#ffffff';
      ctx.font = 88 * k + 'px ' + font;
      ctx.fillText(String(app.store.score), target.x, target.y, target.r * 1.8);

      if (entry) {
        const entryPressed = press?.hit === 'entry' && !press.moved;
        // 示例仅演示接入。成品请按游戏主题自由设计按钮外观与更有吸引力的文案（不要照抄占位矩形与「进入详情」），复用 entry 布局与热区。
        ctx.fillStyle = entryPressed ? '#25f4ee' : '#17434b';
        ctx.fillRect(entry.left, entry.top, entry.width, entry.height);
        ctx.strokeStyle = '#25f4ee';
        ctx.lineWidth = 3;
        ctx.strokeRect(entry.left + 2, entry.top + 2, entry.width - 4, entry.height - 4);
        ctx.fillStyle = entryPressed ? '#101218' : '#ffffff';
        // 无变形绘制：支持折行与等比缩字，不传 fillText maxWidth 避免压扁字形
        app.drawFittedText(ctx, '进入详情', entry.left + entry.width / 2, entry.top + entry.height / 2, entry.width - 20, entry.height - 12, {
          fontSize: 36,
          minFontSize: 24,
          fontFamily: font,
          lineHeight: 1.15,
          maxLines: 2,
        });
      }
    },
  };
}
