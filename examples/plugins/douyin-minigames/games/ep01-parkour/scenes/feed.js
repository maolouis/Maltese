// Feed 场景：满幅蓝天草地实时跑酷舞台，小狗放大 2.4 倍在跑道上欢快奔跑！
//   - Feed 只做独立单击（切换小白/小鸡毛、点击屏幕让小狗试跳）
//   - 标题/角色卡按 safeArea 与居中带排布，避开右侧互动栏与底部平台「进入详情」按钮

export function createScene() {
  let app = null;
  let press = null;
  let ripples = [];
  let feedJumpY = 0;
  let feedJumpVy = 0;
  let hitCards = [];

  function drawRR(ctx, x, y, w, h, r, fill, stroke, lw) {
    const rad = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, rad);
    if (fill) { ctx.fillStyle = fill; ctx.fill(); }
    if (stroke) { ctx.strokeStyle = stroke; ctx.lineWidth = lw || 3; ctx.stroke(); }
  }

  function layoutFeed(box, safe) {
    const vw = app.W || 720;
    const vh = app.H || 1560;
    const topY = Math.max(safe.top + 36, 178);
    // 顶部标题在安全居中带
    const band = app.centeredBand ? app.centeredBand(topY, topY + 132) : { left: box.left + 20, right: box.right - 20 };
    const cx = (band.left + band.right) / 2;
    const bw = Math.max(280, band.right - band.left - 24);
    const titleY = topY + 42;
    const subY = titleY + 64;

    // 角色切换大卡片（位于天空下半段，绝不挡住底部跑道和平台「进入详情」按钮）
    const cardW = Math.min(246, (bw - 26) / 2);
    const cardH = 224;
    const cardGap = 24;
    const cardY = subY + 46;
    const groupW = cardW * 2 + cardGap;
    const x0 = cx - groupW / 2;
    const cards = [
      { key: 'xiaobai', x: x0, y: cardY, w: cardW, h: cardH },
      { key: 'jimao', x: x0 + cardW + cardGap, y: cardY, w: cardW, h: cardH },
    ];

    // 跑道位置：位于角色卡下方、平台主按钮「进入详情」上方！
    const groundY = Math.max(cardY + cardH + 225, Math.min(box.bottom - 205, vh * 0.65));
    return { vw, vh, cx, titleY, subY, cards, groundY, hintY: groundY + 108 };
  }

  function draw(ctx) {
    const box = app.box;
    if (!box) return;
    const safe = app.safe || box;
    const L = layoutFeed(box, safe);

    // 满幅背景直绘（铺满真实屏幕四边，不留黑边或小框）
    app.applyDesignTransform(ctx);
    const vp = {
      x: -240, y: -240,
      w: L.vw + 480,
      h: L.vh + 480,
    };
    app.game.renderWorldFull(ctx, vp, {
      groundY: L.groundY,
      scale: 1.85,
      showEntities: false,
      showDog: true,
      dogX: L.cx,
      dogSize: 204,
      idleRun: true,
      feedJumpY: feedJumpY,
      shake: false,
      sunX: Math.max(box.left + 64, L.cx - 266),
      sunY: L.titleY - 2,
    });

    // 顶部柔和文字阴影保护条（不遮蓝天，提升顶部状态栏和标题对比度）
    const font = app.font || 'GameFont, sans-serif';
    ctx.save();
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.font = '900 78px ' + font;
    ctx.lineJoin = 'round';
    ctx.lineWidth = 14;
    ctx.strokeStyle = '#33261e';
    ctx.strokeText('小狗跑酷', L.cx, L.titleY);
    ctx.fillStyle = '#ffd23e';
    ctx.fillText('小狗跑酷', L.cx, L.titleY);

    ctx.font = 'bold 28px ' + font;
    ctx.lineWidth = 7;
    ctx.strokeStyle = 'rgba(255,250,236,0.95)';
    ctx.strokeText('跑到 50 分 · 进入黑夜模式', L.cx, L.subY);
    ctx.fillStyle = '#33261e';
    ctx.fillText('跑到 50 分 · 进入黑夜模式', L.cx, L.subY);
    ctx.restore();

    // 角色切换卡片（大、萌、清晰，直接点选切换跑道上的小狗）
    const cur = app.game.S.char;
    const sk = app.game.S.skin || 'default';
    const t = app.game.getTime();
    hitCards = [];
    L.cards.forEach((c) => {
      const sel = (cur === c.key);
      const isJim = (c.key === 'jimao');
      const cy = c.y - (sel ? 8 : 0);
      hitCards.push({ key: c.key, x: c.x, y: cy, w: c.w, h: c.h });

      // 实体阴影（不用 shadowBlur 保证性能）
      drawRR(ctx, c.x, cy + 8, c.w, c.h, 28, 'rgba(51,38,30,0.22)', null, 0);
      drawRR(ctx, c.x, cy, c.w, c.h, 28,
        isJim ? (sel ? '#fff2d0' : '#fff8e8') : (sel ? '#e8f6ff' : '#f4fbff'),
        sel ? '#eb4a3b' : '#33261e', sel ? 7 : 4);

      // 顶部名牌胶囊
      const pw = isJim ? 156 : 112;
      drawRR(ctx, c.x + (c.w - pw) / 2, cy + 14, pw, 36, 18, sel ? '#eb4a3b' : '#33261e', null, 0);
      ctx.save();
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.font = 'bold 22px ' + font;
      ctx.fillStyle = '#fff8ea';
      ctx.fillText(isJim ? '小鸡毛' : '小白', c.x + c.w / 2, cy + 33);
      ctx.restore();

      // 大号动态小狗精灵（穿戴当前皮肤）
      app.game.drawSkinWrapOn(ctx, c.key, sk, 'idle', t + (isJim ? 0.5 : 0), c.x + c.w / 2, cy + c.h - 12, 154);

    });

    // 跑道下方轻提示（留在绿草地上、平台「进入详情」按钮上方）
    ctx.save();
    const hintText = '点小狗试跳 · 点下方进入详情开跑';
    const hw = Math.min(box.right - box.left - 110, 396);
    drawRR(ctx, L.cx - hw / 2, L.hintY - 24, hw, 48, 24, 'rgba(255,248,236,0.94)', '#33261e', 3);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.font = 'bold 21px ' + font;
    ctx.fillStyle = '#33261e';
    ctx.fillText(hintText, L.cx, L.hintY + 1);
    ctx.restore();

    // 点击水波纹反馈
    for (const rp of ripples) {
      const a = Math.max(0, 1 - rp.t / 0.5);
      ctx.save();
      ctx.beginPath();
      ctx.arc(rp.x, rp.y, 20 + rp.t * 150, 0, Math.PI * 2);
      ctx.strokeStyle = 'rgba(255,224,138,' + a.toFixed(3) + ')';
      ctx.lineWidth = 6;
      ctx.stroke();
      ctx.restore();
    }
  }

  return {
    mount(hostApp) {
      app = hostApp;
      press = null;
      ripples = [];
      feedJumpY = 0;
      feedJumpVy = 0;
    },
    unmount() { press = null; ripples = []; app = null; },
    onLayout() { press = null; },
    cancelPress() { press = null; },
    update(dt) {
      if (!app) return false;
      app.game.update(dt);
      if (feedJumpY > 0 || feedJumpVy > 0) {
        feedJumpY += feedJumpVy * dt;
        feedJumpVy -= 1050 * dt;
        if (feedJumpY <= 0) { feedJumpY = 0; feedJumpVy = 0; }
      }
      for (let i = ripples.length - 1; i >= 0; i--) {
        ripples[i].t += dt;
        if (ripples[i].t > 0.5) ripples.splice(i, 1);
      }
      return true;
    },
    render(ctx) { if (app) draw(ctx); },
    onPointer(type, p, e) {
      if (!app || !app.box || !p) return;
      if (type === 'pointerdown') {
        if (!app.isPointInteractive || app.isPointInteractive(p)) {
          press = { id: e.pointerId, x: e.clientX, y: e.clientY, time: e.timeStamp, px: p.x, py: p.y };
        }
      } else if (type === 'pointerup' || type === 'pointercancel') {
        if (!press || press.id !== e.pointerId) return;
        const pr = press;
        press = null;
        if (type === 'pointercancel') return;
        const moved = Math.hypot(e.clientX - pr.x, e.clientY - pr.y);
        if (moved > 26 || e.timeStamp - pr.time > 700) return;
        app.game.Sound.unlock();
        if (ripples.length > 10) ripples.shift();
        ripples.push({ x: p.x, y: p.y, t: 0 });
        for (const c of hitCards) {
          if (p.x >= c.x && p.x <= c.x + c.w && p.y >= c.y && p.y <= c.y + c.h) {
            app.game.selectChar(c.key);
            feedJumpY = 4; feedJumpVy = 360;
            app.game.Sound.jump();
            app.invalidate();
            return;
          }
        }
        // 点空白处 / 跑道让小狗蹦起来
        if (feedJumpY <= 2) {
          feedJumpVy = 470;
          app.game.Sound.jump();
        }
        app.invalidate();
      }
    },
  };
}
