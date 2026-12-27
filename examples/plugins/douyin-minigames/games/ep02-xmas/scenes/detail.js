// 详情模块在 Feed 首屏上报后预加载，宿主切到详情时读取关卡并挂载场景。
// 从 Feed 进来是同一个互动内容实例，接着用 Feed 的分数；从详情页冷启动时从开局玩起。按 container.md 的详情页规范：
//   - 安全区里可以拖动：拖着光球收集能量点，点一下也能把光球挪过去
//   - 场地在 app.box 里，box 外起手的触点不接（那里是宿主的返回、个人主页手势和右下角音乐开关）
//   - 不放业务弹窗、Toast、Tips、底栏、Tab 栏；反馈直接画在画布里

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

let initialOrbs;

export async function prepareScene() {
  const response = await fetch('detail/assets/arena.json');
  if (!response.ok) throw new Error('详情关卡数据读取失败');
  ({ initialOrbs } = await response.json());
}

export function createScene() {
  let app = null;
  let bgCache = null;
  let arena = { x: 0, y: 0, w: 0, h: 0 };
  const player = { x: 0, y: 0, r: 52 };
  let orbs = [];
  let effects = [];
  let dragId = null; // 正在拖的手指
  let combo = 0;
  let comboTimer = 0;
  let hint = '';

  function layout() {
    const box = app.box;
    if (!box) return;
    const header = Math.min(168, (box.bottom - box.top) * 0.2);
    arena = { x: box.left, y: box.top + header, w: box.right - box.left, h: box.bottom - box.top - header };
    player.r = Math.min(52, arena.w / 6, arena.h / 8);
    player.x = clamp(player.x || arena.x + arena.w / 2, arena.x + player.r, arena.x + arena.w - player.r);
    player.y = clamp(player.y || arena.y + arena.h / 2, arena.y + player.r, arena.y + arena.h - player.r);
    orbs.forEach(function (o) {
      o.x = clamp(o.x, arena.x + o.r, arena.x + arena.w - o.r);
      o.y = clamp(o.y, arena.y + o.r, arena.y + arena.h - o.r);
    });
  }

  function inArena(p) {
    return p.x >= arena.x && p.x <= arena.x + arena.w && p.y >= arena.y && p.y <= arena.y + arena.h;
  }

  function spawnOrb() {
    const bonus = Math.random() < 0.25;
    const r = Math.min(bonus ? 38 : 34, arena.w / 8);
    let x = 0;
    let y = 0;
    for (let attempt = 0; attempt < 6; attempt++) {
      x = arena.x + r + Math.random() * Math.max(1, arena.w - 2 * r);
      y = arena.y + r + Math.random() * Math.max(1, arena.h - 2 * r);
      if (Math.hypot(x - player.x, y - player.y) > player.r + r + 80) break; // 别刷在光球身上
    }
    orbs.push({ x: x, y: y, r: r, value: bonus ? 3 : 1, bonus: bonus, phase: Math.random() * Math.PI * 2 });
  }

  function moveTo(p) {
    player.x = clamp(p.x, arena.x + player.r, arena.x + arena.w - player.r);
    player.y = clamp(p.y, arena.y + player.r, arena.y + arena.h - player.r);
    for (let i = orbs.length - 1; i >= 0; i--) {
      const o = orbs[i];
      if (Math.hypot(player.x - o.x, player.y - o.y) > player.r + o.r) continue;
      combo += 1;
      comboTimer = 2.6;
      const gain = o.value * (combo >= 5 ? 2 : 1);
      app.store.addScore(gain);
      hint = combo >= 2 ? '连击 x' + combo + '，+' + gain : '收集 +' + gain;
      effects.push({ x: o.x, y: o.y, text: '+' + gain, color: o.bonus ? '#ffd166' : '#25f4ee', t: 0 });
      if (effects.length > 24) effects.splice(0, effects.length - 24);
      orbs.splice(i, 1);
      spawnOrb();
      app.vibrate();
    }
  }

  return {
    mount(hostApp) {
      app = hostApp;
      bgCache = app.createLayerCache();
      dragId = null;
      combo = 0;
      comboTimer = 0;
      effects = [];
      player.x = 0;
      player.y = 0;
      layout();
      orbs = [];
      if (app.box) for (let i = 0; i < initialOrbs; i++) spawnOrb();
      hint = app.store.score > 0 ? '接着 Feed 的 ' + app.store.score + ' 分，拖动光球收集能量' : '拖动光球收集能量，点一下也能挪过去';
    },

    // 切后台或切页时释放进行中的拖动触点，避免恢复后锁死
    cancelPress() {
      dragId = null;
    },

    // 切走时清掉进行中的触点与离屏静态层缓存
    unmount() {
      dragId = null;
      bgCache?.dispose();
      bgCache = null;
      app = null;
    },

    onLayout() {
      dragId = null;
      layout();
      bgCache?.invalidate();
      if (app.box && orbs.length === 0) for (let i = 0; i < initialOrbs; i++) spawnOrb();
    },

    update(dt) {
      if (comboTimer > 0) {
        comboTimer -= dt;
        if (comboTimer <= 0) combo = 0;
      }
      for (const o of orbs) o.phase += dt * 3;
      for (let i = effects.length - 1; i >= 0; i--) {
        effects[i].t += dt;
        effects[i].y -= dt * 70;
        if (effects[i].t >= 0.6) effects.splice(i, 1);
      }
    },

    onPointer(type, p, e) {
      if (!app || !app.box) return;
      if (type === 'pointerdown') {
        if (inArena(p)) {
          // 场内新按下直接接管 dragId，防止宿主手势截断丢 pointercancel 后锁死拖动。
          dragId = e.pointerId;
          moveTo(p);
        }
        return;
      }
      if (e.pointerId !== dragId) return;
      if (type === 'pointermove') moveTo(p);
      else dragId = null; // pointerup、pointercancel
    },

    render(ctx) {
      if (!app) return;
      // 静态背景与场地边框缓存在离屏画布，每帧通过 drawImage 直接恢复，避免拖动时重复绘制背景色带与圆角描边。
      const cw = app.canvas.width;
      const ch = app.canvas.height;
      const logicalW = Math.max(1, window.innerWidth || Math.round(cw / app.dpr));
      const logicalH = Math.max(1, window.innerHeight || Math.round(ch / app.dpr));
      if (bgCache) {
        bgCache.resize(logicalW, logicalH, app.dpr);
        if (bgCache.dirty) {
          bgCache.render(ctx, function (bctx) {
            const bw = bgCache.canvas.width;
            const bh = bgCache.canvas.height;
            bctx.setTransform(1, 0, 0, 1, 0, 0);
            bctx.fillStyle = '#0f172a';
            bctx.fillRect(0, 0, bw, bh);
            bctx.fillStyle = '#13203b';
            bctx.fillRect(0, bh * 0.42, bw, bh * 0.58);
            bctx.fillStyle = '#162544';
            bctx.fillRect(0, bh * 0.72, bw, bh * 0.28);
            if (app.box) {
              app.applyDesignTransform(bctx);
              bctx.fillStyle = 'rgba(255, 255, 255, 0.05)';
              roundRect(bctx, arena.x, arena.y, arena.w, arena.h, 28);
              bctx.fill();
              bctx.strokeStyle = 'rgba(37, 244, 238, 0.28)';
              bctx.lineWidth = 3;
              bctx.stroke();
            }
          }, null, null);
        } else {
          bgCache.restore(ctx, null);
        }
      } else {
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.fillStyle = '#0f172a';
        ctx.fillRect(0, 0, cw, ch);
        ctx.fillStyle = '#13203b';
        ctx.fillRect(0, ch * 0.42, cw, ch * 0.58);
        ctx.fillStyle = '#162544';
        ctx.fillRect(0, ch * 0.72, cw, ch * 0.28);
      }
      if (!app.box) return;

      const box = app.box;
      const font = app.font;
      const cx = (box.left + box.right) / 2;
      const width = box.right - box.left;
      const header = arena.y - box.top;
      app.applyDesignTransform(ctx);
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';

      ctx.fillStyle = '#ffffff';
      ctx.font = Math.min(46, header * 0.3) + 'px ' + font;
      ctx.fillText('得分 ' + app.store.score + '   最高 ' + app.store.best, cx, box.top + header * 0.35, width);
      ctx.fillStyle = 'rgba(255,255,255,0.72)';
      ctx.font = Math.min(26, header * 0.18) + 'px ' + font;
      ctx.fillText(hint, cx, box.top + header * 0.72, width);

      if (!bgCache) {
        ctx.fillStyle = 'rgba(255, 255, 255, 0.05)';
        roundRect(ctx, arena.x, arena.y, arena.w, arena.h, 28);
        ctx.fill();
        ctx.strokeStyle = 'rgba(37, 244, 238, 0.28)';
        ctx.lineWidth = 3;
        ctx.stroke();
      }

      for (const o of orbs) {
        const bob = Math.sin(o.phase) * 4;
        ctx.fillStyle = o.bonus ? '#ffd166' : '#fe2c55';
        ctx.beginPath();
        ctx.arc(o.x, o.y + bob, o.r, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = o.bonus ? '#1b1b1b' : '#ffffff';
        ctx.font = o.r * 0.75 + 'px ' + font;
        ctx.fillText('+' + o.value, o.x, o.y + bob);
      }

      ctx.fillStyle = dragId !== null ? 'rgba(37, 244, 238, 0.32)' : 'rgba(37, 244, 238, 0.18)';
      ctx.beginPath();
      ctx.arc(player.x, player.y, player.r + 14, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = '#25f4ee';
      ctx.beginPath();
      ctx.arc(player.x, player.y, player.r, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = '#0f172a';
      ctx.font = player.r * 0.6 + 'px ' + font;
      ctx.fillText(combo >= 2 ? 'x' + combo : '拖我', player.x, player.y);

      for (const ef of effects) {
        ctx.globalAlpha = Math.max(0, 1 - ef.t / 0.6);
        ctx.fillStyle = ef.color;
        ctx.font = '34px ' + font;
        ctx.fillText(ef.text, ef.x, ef.y);
      }
      ctx.globalAlpha = 1;
    },
  };
}
