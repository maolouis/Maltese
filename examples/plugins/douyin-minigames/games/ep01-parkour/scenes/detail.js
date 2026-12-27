// 详情场景 v2：竖屏满幅复古掌机版「小狗跑酷 v2」
//   - 上半屏 70% 为无黑边、满幅放大的跑酷世界（昼夜切换、皮肤穿戴、公平纯地面/纯空中障碍）
//   - 下半屏为完整复古按键台（慢 / 快 / B滑铲 / A跳跃 / START暂停 / 音效开）
// 设置内查看成就和穿戴。
export function createScene() {
  let app = null;
  let activeBtns = new Map();
  let stagePress = null;
  let uiHot = [];

  function drawRR(ctx, x, y, w, h, r, fill, stroke, lw) {
    const rad = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, rad);
    if (fill) { ctx.fillStyle = fill; ctx.fill(); }
    if (stroke) { ctx.strokeStyle = stroke; ctx.lineWidth = lw || 3; ctx.stroke(); }
  }

  function isDown(id) {
    for (const v of activeBtns.values()) if (v === id) return true;
    return false;
  }

  function computeLayout() {
    const box = app.box;
    const safe = app.safe || box;
    const bw = box.right - box.left;
    const bh = box.bottom - box.top;
    const cx = (box.left + box.right) / 2;

    const deckPadB = Math.max(14, Math.min(28, (app.H || 1560) - box.bottom > 0 ? 12 : 24));
    const deckH = Math.max(290, Math.min(344, bh * 0.275));
    const deckTop = box.bottom - deckH;
    const stageTop = 0;
    const stageH = Math.max(420, deckTop - stageTop);
    const groundY = Math.round(deckTop - Math.max(108, Math.min(168, stageH * 0.165)));

    const utilY = deckTop + 18;
    const utilH = 74;
    const padX = box.left + 18;
    const innerW = bw - 36;
    const startW = Math.min(196, innerW * 0.30);
    const muteW = Math.min(176, innerW * 0.27);
    const utilBtns = [
      { id: 'pause', x: padX, y: utilY, w: startW, h: utilH },
      { id: 'mute', x: box.right - 18 - muteW, y: utilY, w: muteW, h: utilH },
    ];

    const mainTop = utilY + utilH + 22;
    const mainH = Math.max(126, Math.min(182, deckTop + deckH - deckPadB - mainTop));
    const gap = 14;
    const leftPairW = Math.min(276, innerW * 0.42);
    const slowW = (leftPairW - gap) / 2;
    const btnSlow = { id: 'slow', x: padX, y: mainTop + Math.max(0, (mainH - 136) / 2), w: slowW, h: Math.min(mainH, 136) };
    const btnFast = { id: 'fast', x: padX + slowW + gap, y: btnSlow.y, w: slowW, h: btnSlow.h };

    const abAvailW = Math.min(340, innerW - leftPairW - 28);
    const aSize = Math.max(118, Math.min(mainH, 162, abAvailW * 0.54));
    const bSize = Math.max(108, Math.min(mainH - 10, 138, abAvailW * 0.44));
    const btnJump = {
      id: 'jump',
      x: box.right - 18 - aSize,
      y: mainTop + (mainH - aSize) / 2,
      w: aSize, h: aSize,
      round: true,
    };
    const btnSlide = {
      id: 'slide',
      x: btnJump.x - 16 - bSize,
      y: mainTop + (mainH - bSize) / 2 + 4,
      w: bSize, h: bSize,
      round: true,
    };

    const deckBtns = [btnSlow, btnFast, btnSlide, btnJump, ...utilBtns];

    return {
      box, safe, bw, bh, cx,
      deckTop, deckH, deckPadB,
      stageTop, stageH, groundY,
      hudTop: Math.max(safe.top + 14, 152),
      deckBtns,
      brandCx: (utilBtns[0].x + utilBtns[0].w + utilBtns[1].x) / 2,
      brandCy: utilY + utilH / 2,
    };
  }

  function hitExpanded(r, p, minSize) {
    const cx = r.x + r.w / 2, cy = r.y + r.h / 2;
    const hw = Math.max(r.w, minSize) / 2;
    const hh = Math.max(r.h, minSize) / 2;
    return p.x >= cx - hw && p.x <= cx + hw && p.y >= cy - hh && p.y <= cy + hh;
  }

  function hitDeckBtn(L, p) {
    for (const b of L.deckBtns) {
      if (hitExpanded(b, p, 88)) return b;
    }
    return null;
  }

  function hitUiHot(p) {
    for (let i = uiHot.length - 1; i >= 0; i--) {
      const h = uiHot[i];
      if (h.expand ? hitExpanded(h, p, 88) : (p.x >= h.x && p.x <= h.x + h.w && p.y >= h.y && p.y <= h.y + h.h)) {
        return h.id;
      }
    }
    return null;
  }

  function drawHud(ctx, L) {
    const G = app.game;
    const S = G.S;
    const font = app.font || 'GameFont, sans-serif';
    const y = L.hudTop;
    const h = 56;
    const bw = L.bw;
    const padX = L.box.left + 16;
    const rEdge = L.box.right - 16;
    const pad4 = (n) => String(Math.max(0, Math.floor(n))).padStart(4, '0');

    // 第 1 行左：汉堡计数
    const leftW = Math.min(200, bw * 0.34);
    drawRR(ctx, padX, y + 4, leftW, h, 20, 'rgba(51,38,30,0.22)', null, 0);
    drawRR(ctx, padX, y, leftW, h, 20, 'rgba(255,248,232,0.96)', '#33261e', 4);
    const burger = G.getBurgerTile();
    if (burger) ctx.drawImage(burger, padX + 10, y + 11, 36, 32);
    ctx.save();
    ctx.textBaseline = 'middle';
    ctx.font = 'bold 25px ' + font;
    ctx.fillStyle = '#d94836';
    ctx.textAlign = 'left';
    ctx.fillText(pad4(S.score), padX + 52, y + h / 2 + 1);
    ctx.font = 'bold 17px ' + font;
    ctx.fillStyle = '#8b684d';
    ctx.textAlign = 'right';
    ctx.fillText('汉堡', padX + leftW - 12, y + h / 2 + 1);
    ctx.restore();

    // 第 1 行右：最高分
    const rightW = Math.min(198, bw * 0.33);
    const rx = rEdge - rightW;
    drawRR(ctx, rx, y + 4, rightW, h, 20, 'rgba(51,38,30,0.22)', null, 0);
    drawRR(ctx, rx, y, rightW, h, 20, 'rgba(255,248,232,0.96)', S.newRecord ? '#eb4a3b' : '#33261e', 4);
    ctx.save();
    ctx.textBaseline = 'middle';
    ctx.font = 'bold 19px ' + font;
    ctx.fillStyle = S.newRecord ? '#eb4a3b' : '#8b684d';
    ctx.textAlign = 'left';
    ctx.fillText(S.newRecord ? '★高' : '最高', rx + 12, y + h / 2 + 1);
    ctx.font = 'bold 25px ' + font;
    ctx.fillStyle = S.newRecord ? '#d94836' : '#33261e';
    ctx.textAlign = 'right';
    ctx.fillText(pad4(Math.max(S.best, S.score)), rx + rightW - 12, y + h / 2 + 1);
    ctx.restore();

    // 第 1 行中：速度档 慢 / 中 / 快
    const gw = Math.min(192, Math.max(132, rx - (padX + leftW) - 16));
    const gx = L.cx - gw / 2;
    drawRR(ctx, gx, y + 4, gw, h, 20, 'rgba(51,38,30,0.22)', null, 0);
    drawRR(ctx, gx, y, gw, h, 20, 'rgba(255,248,232,0.94)', '#33261e', 4);
    const sw = (gw - 14) / 3;
    ['慢', '中', '快'].forEach((lbl, i) => {
      const act = S.gear === i;
      const sx = gx + 7 + i * sw;
      if (act) {
        drawRR(ctx, sx, y + 8, sw, h - 16, 14, i === 2 ? '#eb4a3b' : (i === 0 ? '#4fa6e8' : '#ffc94d'), null, 0);
      }
      ctx.save();
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.font = 'bold 23px ' + font;
      ctx.fillStyle = act ? (i === 1 ? '#33261e' : '#ffffff') : 'rgba(51,38,30,0.48)';
      ctx.fillText(lbl, sx + sw / 2, y + h / 2 + 1);
      ctx.restore();
    });

    const y2=y+h+12, achH=44;
    // 第 2 行右：黑夜模式状态/倒计时
    const np = (S.nightMix || 0) > 0.5 || S.wantNight;
    const nightW = Math.min(238, bw * 0.45);
    const nx = rEdge - nightW;
    drawRR(ctx, nx, y2, nightW, achH, 16, np ? 'rgba(26,38,80,0.92)' : 'rgba(255,248,232,0.92)', np ? '#ffd23e' : '#33261e', 3);
    ctx.save();
    if (np) {
      ctx.fillStyle = '#ffe58a'; ctx.beginPath(); ctx.arc(nx + 24, y2 + 22, 9, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = '#1a2650'; ctx.beginPath(); ctx.arc(nx + 28, y2 + 19, 7.5, 0, Math.PI * 2); ctx.fill();
    } else {
      ctx.fillStyle = '#ffb020'; ctx.beginPath(); ctx.arc(nx + 24, y2 + 22, 8.5, 0, Math.PI * 2); ctx.fill();
    }
    ctx.textBaseline = 'middle';
    ctx.font = 'bold 19px ' + font;
    ctx.fillStyle = np ? '#ffe58a' : '#33261e';
    ctx.textAlign = 'left';
    ctx.fillText(np ? '黑夜模式进行中' : ('距黑夜 ' + G.nextNightGap(S.score) + ' 分'), nx + 40, y2 + 23);
    ctx.restore();

    const y3=y2, chipX=padX;
    if (S.combo >= 2 && S.comboT > 0 && !S.crashing) {
      drawRR(ctx, chipX, y3, 136, 34, 17, '#ffd23e', '#33261e', 3);
      ctx.save();
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.font = 'bold 20px ' + font;
      ctx.fillStyle = '#33261e';
      ctx.fillText('连击 x' + S.combo, chipX + 68, y3 + 18);
      ctx.restore();
    }

    // 新手提示：前 5.5 秒区分跳/趴
    if (S.time < 5.5 && S.state === 'playing' && !S.crashing) {
      const hw = Math.min(bw - 40, 420);
      const hy = L.deckTop - 52;
      drawRR(ctx, L.cx - hw / 2, hy, hw, 38, 19, 'rgba(24,34,26,0.68)', null, 0);
      ctx.save();
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.font = 'bold 20px ' + font;
      ctx.fillStyle = '#fff6da';
      ctx.fillText('跳过花盆 · 趴下躲小鸟和气球', L.cx, hy + 20);
      ctx.restore();
    }

    // 开跑 GO!
    if (S.bannerT > 0 && !S.crashing) {
      const k = 1 - S.bannerT / 0.85;
      const sc = k < 0.25 ? 0.6 + (k / 0.25) * 0.55 : 1.15 - Math.min(0.1, (k - 0.25) * 0.14);
      ctx.save();
      ctx.translate(L.cx, L.groundY - 210);
      ctx.scale(sc, sc);
      ctx.globalAlpha = Math.min(1, S.bannerT * 4);
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.font = '900 104px ' + font;
      ctx.lineJoin = 'round';
      ctx.lineWidth = 18;
      ctx.strokeStyle = '#33261e';
      ctx.strokeText('GO!', 0, 0);
      ctx.fillStyle = '#ffd23e';
      ctx.fillText('GO!', 0, 0);
      ctx.restore();
    }
  }

  function drawAchToasts(ctx, L) {
    const G = app.game;
    const S = G.S;
    if (S.showAch || S.state !== 'playing' || S.crashing || !G.ACH_TOASTS.length) return;
    const t = G.ACH_TOASTS[0], y = L.hudTop + 126;
    ctx.save();
    ctx.globalAlpha = Math.max(0, Math.min(1,t.t*7,(t.life-t.t)*4));
    drawRR(ctx,L.cx-128,y,256,44,22,'#33261e',null,0);
    ctx.textAlign='center'; ctx.textBaseline='middle'; ctx.font='bold 22px '+app.font;
    ctx.fillStyle='#ffe08a'; ctx.fillText('新解锁 · '+t.skin,L.cx,y+22);
    ctx.restore();
  }

  function drawSettingsIcon(ctx,L) {
    const x=L.box.right-54, y=L.hudTop+34;
    ctx.save(); ctx.translate(x,y);
    drawRR(ctx,-34,-34,68,68,34,'#fff8e8',null,0);
    ctx.fillStyle='#49352b';
    for(let i=0;i<8;i++){ ctx.rotate(Math.PI/4); ctx.fillRect(-4,-22,8,9); }
    ctx.beginPath(); ctx.arc(0,0,17,0,Math.PI*2); ctx.fill();
    ctx.fillStyle='#fff8e8'; ctx.beginPath(); ctx.arc(0,0,8,0,Math.PI*2); ctx.fill();
    ctx.restore();
    uiHot.push({id:'settings',x:x-40,y:y-40,w:80,h:80});
  }

  function drawSelectOverlay(ctx, L) {
    const G = app.game;
    const S = G.S;
    const t = G.getTime();
    const font = app.font || 'GameFont, sans-serif';

    const titleY = Math.max(L.hudTop + 88, 250);
    ctx.save();
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.font = '900 80px ' + font;
    ctx.lineJoin = 'round'; ctx.lineWidth = 15; ctx.strokeStyle = '#33261e';
    ctx.strokeText('小狗跑酷', L.cx, titleY);
    ctx.fillStyle = '#ffd23e';
    ctx.fillText('小狗跑酷', L.cx, titleY);
    ctx.restore();

    const cardGap = 22;
    const cardW = Math.min(282, (L.bw - 52 - cardGap) / 2);
    const cardH = Math.min(260, Math.max(210, (L.groundY - titleY - 252)));
    const cardY = titleY + 90;
    const x0 = L.cx - (cardW * 2 + cardGap) / 2;
    ['xiaobai', 'jimao'].forEach((key, i) => {
      const sel = S.char === key;
      const isJim = key === 'jimao';
      const x = x0 + i * (cardW + cardGap);
      const y = cardY - (sel ? 8 : 0);
      drawRR(ctx, x, y + 8, cardW, cardH, 28, 'rgba(51,38,30,0.22)', null, 0);
      drawRR(ctx, x, y, cardW, cardH, 28,
        isJim ? (sel ? '#fff0ca' : '#fff8e8') : (sel ? '#e6f6ff' : '#f4fbff'),
        sel ? '#eb4a3b' : '#33261e', sel ? 7 : 4.5);

      const pw = isJim ? 172 : 118;
      drawRR(ctx, x + (cardW - pw) / 2, y + 16, pw, 40, 20, sel ? '#eb4a3b' : '#33261e', null, 0);
      ctx.save();
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.font = 'bold 24px ' + font;
      ctx.fillStyle = '#fff8ea';
      ctx.fillText(isJim ? '小鸡毛' : '小白', x + cardW / 2, y + 37);
      ctx.restore();

      G.drawSkinWrapOn(ctx, key, S.skin || 'default', 'idle', t + (isJim ? 0.5 : 0), x + cardW / 2, y + cardH - 19, Math.min(182, cardH - 78));


      uiHot.push({ id: 'card_' + key, x, y, w: cardW, h: cardH });
    });

    const sw = Math.min(390, L.bw - 80);
    const sh = 82;
    const sx = L.cx - sw / 2;
    const sy = Math.min(L.groundY - 176, cardY + cardH + 24);
    const pulse = 0.5 + 0.5 * Math.sin(t * 6);
    drawRR(ctx, sx, sy + 7, sw, sh, 41, 'rgba(51,38,30,0.32)', null, 0);
    drawRR(ctx, sx, sy, sw, sh, 41, '#eb4a3b', '#33261e', 5.5);
    drawRR(ctx, sx + 22, sy + 11, sw - 44, 16, 8, 'rgba(255,255,255,' + (0.20 + pulse * 0.2).toFixed(2) + ')', null, 0);
    ctx.save();
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.font = '900 38px ' + font;
    ctx.lineJoin = 'round'; ctx.lineWidth = 6; ctx.strokeStyle = '#33261e';
    ctx.strokeText('开始跑酷 ▶', L.cx, sy + sh / 2 + 2);
    ctx.fillStyle = '#fff8ea';
    ctx.fillText('开始跑酷 ▶', L.cx, sy + sh / 2 + 2);
    ctx.restore();
    uiHot.push({ id: 'start', x: sx, y: sy, w: sw, h: sh });

    drawSettingsIcon(ctx,L);
    if (S.best > 0) {
      drawRR(ctx, L.box.left + 16, L.hudTop, 174, 46, 23, 'rgba(255,248,232,0.92)', '#33261e', 3.5);
      ctx.save();
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.font = 'bold 23px ' + font;
      ctx.fillStyle = '#33261e';
      ctx.fillText('最高 ' + String(S.best).padStart(4, '0'), L.box.left + 103, L.hudTop + 24);
      ctx.restore();
    }
  }

  function drawModalButton(ctx, x, y, w, h, label, bg, fg, id) {
    const font = app.font || 'GameFont, sans-serif';
    drawRR(ctx, x, y + 6, w, h, h / 2, 'rgba(51,38,30,0.28)', null, 0);
    drawRR(ctx, x, y, w, h, h / 2, bg, '#33261e', 4.5);
    ctx.save();
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.font = 'bold 28px ' + font;
    ctx.fillStyle = fg;
    ctx.fillText(label, x + w / 2, y + h / 2 + 1);
    ctx.restore();
    uiHot.push({ id, x, y, w, h, expand: true });
  }

  function drawPausedOverlay(ctx, L) {
    const font = app.font || 'GameFont, sans-serif';
    ctx.fillStyle = 'rgba(24,18,12,0.48)';
    ctx.fillRect(0, 0, app.W, app.H);
    const cw = Math.min(540, L.bw - 48);
    const ch = 416;
    const cx = L.cx - cw / 2;
    const cy = Math.max(L.hudTop + 30, (L.deckTop - ch) / 2);
    drawRR(ctx, cx, cy + 10, cw, ch, 36, 'rgba(20,14,8,0.32)', null, 0);
    drawRR(ctx, cx, cy, cw, ch, 36, '#fff7e6', '#33261e', 6);
    ctx.save();
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.font = '900 48px ' + font;
    ctx.fillStyle = '#33261e';
    ctx.fillText('暂停中', L.cx, cy + 68);
    ctx.font = 'bold 24px ' + font;
    ctx.fillStyle = '#7a5c44';
    ctx.fillText('按住高跳/滑铲', L.cx, cy + 120);
    ctx.restore();
    const bw = (cw - 76) / 2;
    drawModalButton(ctx, cx + 28, cy + 172, bw, 88, '继续跑', '#ffc94d', '#33261e', 'pause_resume');
    drawModalButton(ctx, cx + 48 + bw, cy + 172, bw, 88, '重开', '#eb4a3b', '#fff8ea', 'pause_restart');
    drawModalButton(ctx, cx + 28, cy + 284, cw - 56, 88, '换角色', '#4fa6e8', '#ffffff', 'pause_select');
    drawSettingsIcon(ctx,L);
  }

  function drawGameOverOverlay(ctx, L) {
    const G = app.game;
    const S = G.S;
    const font = app.font || 'GameFont, sans-serif';
    ctx.fillStyle = 'rgba(24,18,12,0.52)';
    ctx.fillRect(0, 0, app.W, app.H);
    const cw = Math.min(580, L.bw - 38);
    const ch = 480;
    const cx = L.cx - cw / 2;
    const cy = Math.max(L.hudTop + 14, (L.deckTop - ch) / 2);
    drawRR(ctx, cx, cy + 10, cw, ch, 36, 'rgba(20,14,8,0.32)', null, 0);
    drawRR(ctx, cx, cy, cw, ch, 36, '#fff7e6', '#33261e', 6);

    G.drawSkinWrapOn(ctx, S.char, S.skin || 'default', S.newRecord ? 'win' : 'crash', S.newRecord ? S.overT : 10, cx + 114, cy + 176, 142, { clamp: !S.newRecord });
    const reasonMap = { planter: '撞上了花盆', bush: '撞进了灌木丛', stump: '撞上了木桩', bird: '被小鸟撞到啦', balloon: '撞上大气球啦' };
    const line = S.newRecord ? '太能跑了！又破纪录！' : ('翻车原因：' + (reasonMap[S.crashKind] || '不小心绊倒啦'));
    ctx.save();
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.font = '900 50px ' + font;
    ctx.lineJoin = 'round'; ctx.lineWidth = 8; ctx.strokeStyle = '#33261e';
    ctx.strokeText(S.newRecord ? '新纪录！' : '翻车啦！', cx + cw * 0.63, cy + 78);
    ctx.fillStyle = S.newRecord ? '#ffb020' : '#ff6b5e';
    ctx.fillText(S.newRecord ? '新纪录！' : '翻车啦！', cx + cw * 0.63, cy + 78);
    ctx.font = 'bold 23px ' + font;
    ctx.fillStyle = '#33261e';
    ctx.fillText(line, cx + cw * 0.63, cy + 132);
    ctx.font = 'bold 20px ' + font;
    ctx.fillStyle = '#7a5c44';
    ctx.fillText('累计摔倒 ' + (G.META.deaths || 0) + ' 次', cx + cw * 0.63, cy + 168);
    ctx.restore();

    drawRR(ctx, cx + 28, cy + 206, cw - 56, 76, 22, '#fff1d3', '#33261e', 4);
    ctx.save();
    ctx.textBaseline = 'middle';
    ctx.font = 'bold 26px ' + font;
    ctx.fillStyle = '#33261e';
    ctx.textAlign = 'left';
    ctx.fillText('本局 ' + String(S.score).padStart(4, '0'), cx + 54, cy + 245);
    ctx.textAlign = 'right';
    ctx.fillStyle = S.newRecord ? '#d94836' : '#33261e';
    ctx.fillText('最高 ' + String(S.best).padStart(4, '0'), cx + cw - 54, cy + 245);
    ctx.restore();

    // 解锁提示条
    if (S.runUnlocks && S.runUnlocks.length) {
      drawRR(ctx, cx + 28, cy + 296, cw - 56, 46, 23, '#ffe08a', '#b87800', 3);
      let names = S.runUnlocks.slice(0, 2).map((id) => G.ACH_MAP[id].name).join('、');
      if (S.runUnlocks.length > 2) names += ' 等';
      ctx.save();
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.font = 'bold 20px ' + font;
      ctx.fillStyle = '#5a3b00';
      ctx.fillText('新解锁 ' + S.runUnlocks.length + ' 项：' + names, L.cx, cy + 320);
      ctx.restore();
    }

    const bw = (cw - 76) / 2;
    drawModalButton(ctx, cx + 28, cy + 358, bw, 88, '再来一局', S.newRecord ? '#ffb020' : '#eb4a3b', S.newRecord ? '#33261e' : '#fff8ea', 'again');
    drawModalButton(ctx, cx + 48 + bw, cy + 358, bw, 88, '换个角色', '#4fa6e8', '#ffffff', 'reselect');
    drawSettingsIcon(ctx,L);
  }

  function drawAchPanel(ctx, L) {
    const G = app.game;
    const S = G.S;
    const t = G.getTime();
    const font = app.font || 'GameFont, sans-serif';
    uiHot = [];

    ctx.fillStyle = 'rgba(14,20,38,0.72)';
    ctx.fillRect(0, 0, app.W, app.H);
    if(S.achTab==='settings'){
      const w=Math.min(520,L.bw-44), x=L.cx-w/2, y=(L.hudTop+L.box.bottom-560)/2;
      drawRR(ctx,x,y,w,560,36,'#fff7e6',null,0);
      ctx.save(); ctx.textAlign='center'; ctx.textBaseline='middle';
      ctx.fillStyle='#33261e'; ctx.font='900 38px '+font;
      ctx.fillText('设置',L.cx,y+60); ctx.restore();
      const rows=[
        ['settings_sound','音效 · '+(G.Sound.muted?'关':'开'),'#e1f2ff'],
        ['settings_tap','点屏跳跃 · '+(S.tapJump?'开':'关'),'#e1f2ff'],
        ['ach_tab_skins','皮肤衣橱 / 成就解锁','#ffdb74'],
        ['ach_close','返回','#fff8eb']
      ];
      rows.forEach(([id,title,bg],i)=>drawModalButton(ctx,x+38,y+116+105*i,w-76,80,title,bg,'#33261e',id));
      return;
    }

    const cw = Math.min(620, L.bw - 20);
    const ch = Math.min(1000, L.box.bottom - L.hudTop - 24);
    const cx = L.cx - cw / 2;
    const cy = (L.hudTop + L.box.bottom - ch) / 2;
    drawRR(ctx, cx, cy + 8, cw, ch, 30, 'rgba(10,12,24,0.38)', null, 0);
    drawRR(ctx, cx, cy, cw, ch, 30, '#fff7e6', '#33261e', 5.5);

    // 顶栏标题 + 关闭按钮
    ctx.save();
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    ctx.font = '900 30px ' + font;
    ctx.fillStyle = '#33261e';
    ctx.fillText('成就 · 皮肤衣橱', cx + 26, cy + 40);
    ctx.font = 'bold 21px ' + font;
    ctx.fillStyle = '#d94836';
    ctx.fillText('已解锁 ' + G.achUnlockedCount() + '/10', cx + 270, cy + 41);
    ctx.restore();

    const closeBtn = { id: 'ach_close', x: cx + cw - 70, y: cy + 16, w: 50, h: 46, expand: true };
    drawRR(ctx, closeBtn.x, closeBtn.y, closeBtn.w, closeBtn.h, 14, '#ff6b5e', '#33261e', 3.5);
    ctx.save();
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.font = 'bold 26px ' + font;
    ctx.fillStyle = '#fff6e4';
    ctx.fillText('✕', closeBtn.x + closeBtn.w / 2, closeBtn.y + closeBtn.h / 2 + 1);
    ctx.restore();
    uiHot.push(closeBtn);

    // 页签：皮肤衣橱 | 成就图鉴
    const tabY = cy + 74;
    const t1 = S.achTab === 'skins';
    const tabW = Math.min(180, (cw - 64) / 2.6);
    drawRR(ctx, cx + 24, tabY, tabW, 46, 23, t1 ? '#ff6b5e' : '#fff3da', '#33261e', 3.5);
    ctx.save();
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.font = 'bold 22px ' + font;
    ctx.fillStyle = t1 ? '#fff6e4' : '#33261e';
    ctx.fillText('皮肤衣橱', cx + 24 + tabW / 2, tabY + 24);
    ctx.restore();
    uiHot.push({ id: 'ach_tab_skins', x: cx + 24, y: tabY, w: tabW, h: 46, expand: true });

    const tab2X = cx + 36 + tabW;
    drawRR(ctx, tab2X, tabY, tabW, 46, 23, !t1 ? '#ff6b5e' : '#fff3da', '#33261e', 3.5);
    ctx.save();
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.font = 'bold 22px ' + font;
    ctx.fillStyle = !t1 ? '#fff6e4' : '#33261e';
    ctx.fillText('成就图鉴', tab2X + tabW / 2, tabY + 24);
    ctx.restore();
    uiHot.push({ id: 'ach_tab_ach', x: tab2X, y: tabY, w: tabW, h: 46, expand: true });

    // 底部翻页区预留
    const footH = 104;
    const bodyTop = tabY + 60;
    const bodyH = Math.max(260, cy + ch - footH - bodyTop);
    const pg = t1 ? S.achPage : S.achPageNo;

    if (t1) {
      const who = S.previewChar || S.char;
      const swap = { id:'preview_swap', x:cx+cw-192, y:tabY, w:168, h:46, expand:true };
      drawRR(ctx,swap.x,swap.y,swap.w,46,23,'#b7efec','#392938',3);
      ctx.save();
      ctx.textAlign='center'; ctx.textBaseline='middle'; ctx.font='bold 21px '+font;
      ctx.fillStyle='#214444';
      ctx.fillText(who==='jimao'?'切换看小白':'切换看小鸡毛',swap.x+84,tabY+24);
      ctx.restore(); uiHot.push(swap);
      const cardW=(cw-62)/2, cardH=(bodyH-20)/3;
      const colors=['#ffeed9','#ffe1dc','#ffdfeb','#e5f6cd','#ffebc8','#ddedff','#ffe2ed','#ffe9c6','#d6f7f6','#ebe1ff','#ffedab'];
      for(let i=0;i<6;i++){
        const idx=pg*6+i, sid=G.SKIN_ORDER[idx];
        if(!sid) break;
        const sk=G.SKINS[sid], equipped=S.skin===sid, unlocked=G.isSkinUnlocked(sid);
        const x=cx+24+(i%2)*(cardW+14), y=bodyTop+Math.floor(i/2)*(cardH+10);
        const mid=x+cardW/2;
        drawRR(ctx,x,y,cardW,cardH,21,colors[idx],equipped?'#138361':'#624336',equipped?5:2.7);
        ctx.save(); ctx.textAlign='center'; ctx.textBaseline='middle';
        ctx.fillStyle='#422b28';ctx.font='900 23px '+font;
        ctx.fillText(sk.name,mid,y+17);
        const size=Math.min(172,(cardH-63)/.89);
        const base=y+cardH-37;
        ctx.fillStyle='rgba(93,53,53,.12)';ctx.beginPath();ctx.ellipse(mid,base,size*.26,4,0,0,6.284);ctx.fill();
        G.drawSkinWrapOn(ctx,who,sid,'run',2.1/14,mid-size*(who==='jimao'?.107:.024),base+.09*size,size);
        drawRR(ctx,x+10,y+cardH-32,cardW-20,26,13,equipped?'#138361':unlocked?'#287baa':'rgba(255,255,255,.8)',null,0);
        ctx.font='bold 19px '+font;ctx.fillStyle=unlocked?'white':'#593b36';
        const a=G.ACH_LIST.find(item=>item.rewardSkin===sid);
        const progress=a ? '  '+Math.min(a.goal,G.achCur(a))+'/'+a.goal : '';
        ctx.fillText(equipped?'已穿戴':unlocked?'点击换装':sk.hint.replace('解锁','')+progress,mid,y+cardH-18,cardW-25);
        ctx.restore();
        uiHot.push({ id: 'skin_' + sid, x, y, w: cardW, h: cardH });
      }
    } else {
      // 成就图鉴：5 行/页
      const rowH = Math.min(96, (bodyH - 4 * 12) / 5);
      for (let r = 0; r < 5; r++) {
        const ai = pg * 5 + r;
        const a = G.ACH_LIST[ai];
        if (!a) continue;
        const x2 = cx + 22, w2 = cw - 44;
        const y2 = bodyTop + r * (rowH + 12);
        const done = !!G.META.ach[a.id];

        drawRR(ctx, x2, y2, w2, rowH, 16, done ? '#fff3cf' : '#f3efe6', done ? '#d99b16' : '#b8b0a2', done ? 3.5 : 2.5);
        ctx.beginPath(); ctx.arc(x2 + 28, y2 + rowH / 2, 16, 0, Math.PI * 2);
        ctx.fillStyle = done ? '#ffb020' : '#cfc8bb'; ctx.fill();
        ctx.save();
        ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.font = 'bold 18px ' + font;
        ctx.fillStyle = done ? '#5a3b00' : '#6e675d';
        ctx.fillText(done ? '★' : String(ai + 1), x2 + 28, y2 + rowH / 2 + 1);

        ctx.textAlign = 'left';
        ctx.font = 'bold 21px ' + font;
        ctx.fillStyle = '#33261e';
        ctx.fillText(a.name, x2 + 54, y2 + rowH * 0.34);
        ctx.font = 'bold 18px ' + font;
        ctx.fillStyle = '#5c4e40';
        ctx.fillText(a.desc, x2 + 54, y2 + rowH * 0.70);
        ctx.restore();

        if (done) {
          if (S.skin === a.rewardSkin) {
            ctx.save(); ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
            ctx.font = 'bold 19px ' + font; ctx.fillStyle = '#2b8a3e';
            ctx.fillText('穿戴中·' + G.SKINS[a.rewardSkin].name, x2 + w2 - 16, y2 + rowH / 2); ctx.restore();
          } else {
            const eb = { id: 'aequip_' + a.id, x: x2 + w2 - 96, y: y2 + rowH / 2 - 22, w: 82, h: 44, expand: true };
            drawRR(ctx, eb.x, eb.y, eb.w, eb.h, 14, '#37b24d', '#226e31', 2.5);
            ctx.save(); ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
            ctx.font = 'bold 20px ' + font; ctx.fillStyle = '#ffffff';
            ctx.fillText('装备', eb.x + eb.w / 2, eb.y + eb.h / 2 + 1); ctx.restore();
            uiHot.push(eb);
          }
        } else {
          const cur = Math.min(a.goal, G.achCur(a));
          ctx.save(); ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
          ctx.font = 'bold 20px ' + font; ctx.fillStyle = '#8c5a2b';
          ctx.fillText(cur + '/' + a.goal, x2 + w2 - 18, y2 + rowH * 0.35);
          ctx.font = 'bold 16px ' + font; ctx.fillStyle = '#8c857a';
          ctx.fillText('送「' + G.SKINS[a.rewardSkin].name + '」', x2 + w2 - 18, y2 + rowH * 0.70);
          ctx.restore();
        }
      }
    }

    // 底部提示 + 翻页按钮
    const fy = cy + ch - 78;
    const prevB = { id: 'ach_page_prev', x: cx + cw - 190, y: fy, w: 58, h: 52, expand: true };
    const nextB = { id: 'ach_page_next', x: cx + cw - 82, y: fy, w: 58, h: 52, expand: true };
    drawRR(ctx, prevB.x, prevB.y, prevB.w, prevB.h, 14, '#5bb8ec', '#33261e', 3);
    drawRR(ctx, nextB.x, nextB.y, nextB.w, nextB.h, 14, '#5bb8ec', '#33261e', 3);
    ctx.save();
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.font = 'bold 22px ' + font; ctx.fillStyle = '#102a3d';
    ctx.fillText('◀', prevB.x + prevB.w / 2, prevB.y + prevB.h / 2);
    ctx.fillText('▶', nextB.x + nextB.w / 2, nextB.y + nextB.h / 2);
    ctx.fillStyle = '#33261e';
    ctx.fillText((pg + 1) + '/2', cx + cw - 107, fy + 27);
    ctx.restore();
    uiHot.push(prevB, nextB);

    const hint = (S.skinHint && S.skinHintT > 0) ? S.skinHint : (t1 ? '点卡片换装 · 两只小狗同步穿戴' : '达成即解锁皮肤');
    ctx.save();
    ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
    ctx.font = 'bold 18px ' + font;
    ctx.fillStyle = '#5a3b00';
    ctx.fillText(hint, cx + 24, fy + 16, cw - 224);
    ctx.font = 'bold 16px ' + font;
    ctx.fillStyle = 'rgba(51,38,30,0.6)';
    ctx.fillText('右上关闭 · 右下翻页', cx + 24, fy + 43);
    ctx.restore();
  }

  function drawDeck(ctx, L) {
    const font = app.font || 'GameFont, sans-serif';
    const S = app.game.S;
    const muted = app.game.Sound.muted;

    drawRR(ctx, -40, L.deckTop, (app.W || 720) + 80, (app.H || 1560) - L.deckTop + 200, 0, '#f3e7cf', null, 0);
    ctx.fillStyle = '#33261e';
    ctx.fillRect(-40, L.deckTop, (app.W || 720) + 80, 6);
    ctx.fillStyle = '#fff9ec';
    ctx.fillRect(-40, L.deckTop + 6, (app.W || 720) + 80, 5);

    for (const b of L.deckBtns) {
      const pressed = isDown(b.id);
      const offY = pressed ? 5 : 0;

      if (b.id === 'pause') {
        const lbl = '暂停';
        drawRR(ctx, b.x, b.y + 6, b.w, b.h, 24, '#33261e', null, 0);
        drawRR(ctx, b.x, b.y + offY, b.w, b.h - 4, 24, S.state === 'paused' && !S.showAch ? '#7bd678' : '#ffc94d', '#33261e', 4.5);
        ctx.save();
        ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.font = 'bold 25px ' + font;
        ctx.fillStyle = '#33261e';
        ctx.fillText(lbl, b.x + b.w / 2, b.y + offY + (b.h - 4) / 2 + 1);
        ctx.restore();
      } else if (b.id === 'mute') {
        drawRR(ctx, b.x, b.y + 6, b.w, b.h, 24, '#33261e', null, 0);
        drawRR(ctx, b.x, b.y + offY, b.w, b.h - 4, 24, muted ? '#e2d7c5' : '#fff8ea', '#33261e', 4.5);
        ctx.save();
        ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.font = 'bold 25px ' + font;
        ctx.fillStyle = muted ? '#7b6a58' : '#33261e';
        ctx.fillText(muted ? '静音中' : '音效 开', b.x + b.w / 2, b.y + offY + (b.h - 4) / 2 + 1);
        ctx.restore();
      } else if (b.id === 'slow' || b.id === 'fast') {
        const isSlow = b.id === 'slow';
        const activeGear = !S.showAch && ((isSlow && S.gear === 0) || (!isSlow && S.gear === 2));
        const bg = activeGear ? (isSlow ? '#7ac5f0' : '#ff907a') : '#fff8ea';
        drawRR(ctx, b.x, b.y + 7, b.w, b.h, 26, '#33261e', null, 0);
        drawRR(ctx, b.x, b.y + offY, b.w, b.h - 5, 26, bg, '#33261e', 4.5);
        ctx.save();
        ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.font = '900 34px ' + font;
        ctx.fillStyle = '#33261e';
        ctx.fillText(isSlow ? '◀ 慢' : '快 ▶', b.x + b.w / 2, b.y + offY + b.h * 0.40);
        ctx.font = 'bold 20px ' + font;
        ctx.fillStyle = '#5c4636';
        ctx.fillText(activeGear ? '当前' : '', b.x + b.w / 2, b.y + offY + b.h * 0.72);
        ctx.restore();
      } else if (b.id === 'slide' || b.id === 'jump') {
        const isJump = b.id === 'jump';
        const bg = isJump ? (pressed ? '#ff6454' : '#eb4a3b') : (pressed ? '#6ec0f8' : '#4fa6e8');
        const cx = b.x + b.w / 2;
        const cy = b.y + b.h / 2;
        const r = b.w / 2;
        ctx.beginPath(); ctx.arc(cx, cy + 7, r, 0, Math.PI * 2);
        ctx.fillStyle = '#33261e'; ctx.fill();
        ctx.beginPath(); ctx.arc(cx, cy + offY, r - 2, 0, Math.PI * 2);
        ctx.fillStyle = bg; ctx.fill();
        ctx.lineWidth = 5; ctx.strokeStyle = '#33261e'; ctx.stroke();
        ctx.beginPath(); ctx.arc(cx, cy + offY - r * 0.14, r * 0.72, Math.PI * 1.15, Math.PI * 1.85);
        ctx.strokeStyle = 'rgba(255,255,255,0.38)'; ctx.lineWidth = 6; ctx.lineCap = 'round'; ctx.stroke();

        ctx.save();
        ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.font = '900 ' + (isJump ? 44 : 36) + 'px ' + font;
        ctx.fillStyle = '#ffffff';
        ctx.fillText(isJump ? 'A' : 'B', cx, cy + offY - r * 0.16);
        ctx.font = 'bold ' + (isJump ? 26 : 23) + 'px ' + font;
        ctx.fillStyle = '#fff9ee';
        ctx.fillText(isJump ? '跳跃' : '滑铲', cx, cy + offY + r * 0.34);
        ctx.restore();
      }
    }

    ctx.save(); ctx.textAlign='center'; ctx.textBaseline='middle';
    ctx.font='bold 21px '+font; ctx.fillStyle='#6c5644';
    ctx.fillText('按住高跳/滑铲',L.brandCx,L.brandCy); ctx.restore();
  }

  function draw(ctx) {
    const box = app.box;
    if (!box) return;
    uiHot = [];
    const L = computeLayout();
    const S = app.game.S;

    app.applyDesignTransform(ctx);
    const vp = {
      x: -240, y: -240,
      w: (app.W || 720) + 480,
      h: app.H + 480,
    };
    app.game.renderWorldFull(ctx, vp, {
      groundY: L.groundY,
      scale: L.bw / 400,
      dogX: L.box.left + 152,
      showEntities: S.state !== 'select',
      showDog: S.state !== 'select',
      forceDay: S.state === 'select',
      sunX: L.box.left + 72,
      sunY: Math.max(L.hudTop + 68, 226),
    });

    if (S.state === 'select') drawSelectOverlay(ctx, L);
    else {
      if(S.state==='playing') drawHud(ctx,L);
      if (S.state === 'paused' && !S.showAch) drawPausedOverlay(ctx, L);
      else if (S.state === 'gameover' && !S.showAch) drawGameOverOverlay(ctx, L);
    }

    drawAchToasts(ctx, L);
    if (S.showAch) drawAchPanel(ctx, L);
    else if(S.state==='playing') drawDeck(ctx,L);
  }

  return {
    mount(hostApp) {
      app = hostApp;
      activeBtns.clear();
      stagePress = null;
      app.game.init();
    },
    unmount() {
      activeBtns.clear();
      stagePress = null;
      app?.game.hold('jump', false);
      app?.game.hold('slide', false);
      app = null;
    },
    onLayout() {
      activeBtns.clear();
      stagePress = null;
    },
    cancelPress() {
      activeBtns.clear();
      stagePress = null;
      app?.game.hold('jump', false);
      app?.game.hold('slide', false);
    },
    update(dt) {
      if (!app) return false;
      app.game.update(dt);
      return true;
    },
    render(ctx) { if (app) draw(ctx); },
    onPointer(type, p, e) {
      if (!app || !app.box || !p) return;
      const L = computeLayout();
      if (type === 'pointerdown') {
        app.game.Sound.unlock();
        const b = !app.game.S.showAch && app.game.S.state==='playing' && hitDeckBtn(L,p);
        if (b) {
          activeBtns.set(e.pointerId, b.id);
          if (b.id === 'jump') { app.game.press('jump'); app.game.hold('jump', true); }
          else if (b.id === 'slide') { app.game.press('slide'); app.game.hold('slide', true); }
          else if (b.id === 'slow') app.game.press('slow');
          else if (b.id === 'fast') app.game.press('fast');
          else if (b.id === 'pause') app.game.press('start');
          else if (b.id === 'mute') app.game.press('mute');
          app.vibrate?.();
          app.invalidate();
          return;
        }
        const hot = hitUiHot(p);
        if (hot) {
          activeBtns.set(e.pointerId, 'hot:' + hot);
          app.game.execHot(hot);
          app.invalidate();
          return;
        }
        if (app.game.S.state === 'playing' && !app.game.S.crashing && !app.game.S.showAch && app.game.S.tapJump && p.y < L.deckTop) {
          stagePress = e.pointerId;
          app.game.press('jump');
          app.game.hold('jump', true);
          app.invalidate();
        }
      } else if (type === 'pointerup' || type === 'pointercancel') {
        const bid = activeBtns.get(e.pointerId);
        if (bid) {
          activeBtns.delete(e.pointerId);
          if (bid === 'jump' && !isDown('jump') && stagePress === null) app.game.hold('jump', false);
          if (bid === 'slide' && !isDown('slide')) app.game.hold('slide', false);
          app.invalidate();
        }
        if (stagePress === e.pointerId) {
          stagePress = null;
          if (!isDown('jump')) app.game.hold('jump', false);
          app.invalidate();
        }
      }
    },
  };
}

