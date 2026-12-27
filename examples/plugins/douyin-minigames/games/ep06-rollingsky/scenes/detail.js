import { controls } from '../rs-control.js';
import { LEVELS, getLevel, getSkin } from '../rs-data.js';
import { createRun, updateRun, drainEvents, dogHopOffset } from '../rs-run.js';
import {
  profile, selectSkin, selectLevel, toggleMuted, commitRun, skinProgressHint,
} from '../rs-profile.js';
import { audio } from '../rs-audio.js';
import {
  createFx, clearFx, updateFx, drawWorld, drawDog, drawBackground, drawLevelBadge, 
  drawCrownIcon, drawStar4,  drawSpeakerIcon, drawPauseIcon, 
  emitGem, emitPad, emitHit, emitWin, emitLand, emitCrumble,
  dogScreenPos, rr,
} from '../rs-draw.js';

const FALLBACK_BOX = { left: 86, top: 234, right: 634, bottom: 1404 };
const CONFETTI = {
  sky: ['#ff6b6b', '#ffd93d', '#6bffb5', '#5bc8ff', '#b78cff', '#ffffff'],
  sunset: ['#ffd93d', '#ff8a5c', '#ff5c8a', '#ffe6a2', '#b78cff', '#ffffff'],
  cyber: ['#2df0ff', '#ff45d8', '#ffe27a', '#8a5bff', '#ffffff'],
};

function inside(p, r) {
  return p.x >= r.x && p.x <= r.x + r.w && p.y >= r.y && p.y <= r.y + r.h;
}
function lobbySkin() {
  const s = getSkin(profile.selectedSkin);
  return profile.unlockedSkins.indexOf(s.id) >= 0 ? s : getSkin('jimao');
}


const skins=['jimao','xiaobai','strawberry','peach','neon','star'];
function menu(box){
  const {left:x,top:y}=box,w=box.right-x,h=box.bottom-y;
  function rect(u,v,a,b){return {x:x+w*u,y:y+h*v,w:w*a,h:h*b};}
  return {x,y,w,h,cx:x+w/2, settings:rect(.75,.01,.25,.076),back:rect(0,.01,.24,.074),
    start:rect(.085,.88,.83,.1),cards:LEVELS.map((_,i)=>rect(.04+(i%2)*.47,.414+Math.floor(i/2)*.15,.45,.133)),
    modes:[0,1,2].map(i=>rect(.325*i,.119,.31,.071)),minus:rect(.01,.212,.19,.067),plus:rect(.8,.212,.19,.067),
    calibrate:rect(.01,.303,.48,.07),sound:rect(.51,.303,.48,.07),
    cells:skins.map((_,i)=>rect(0,.477+i*.087,1,.078))};
}
function playLayout(box) {
  const L = box.left, R = box.right, T = box.top, B = box.bottom;
  const bw = R - L;
  const cx = (L + R) / 2;
  const pauseBtn = { x: L, y: T, w: 88, h: 88 };
  const muteBtn = { x: R - 88, y: T, w: 88, h: 88 };
  const bar = { x: L + 102, y: T + 27, w: bw - 204, h: 34 };

  return {pauseBtn,muteBtn,bar,cx,B};
}
function pauseLayout(box) {
  const bw = box.right - box.left;
  const cx = (box.left + box.right) / 2;
  const w = Math.min(bw - 24, 460), h = 520;
  const x = cx - w / 2;
  const y = box.top + Math.max(0, (box.bottom - box.top - h) / 2);
  const padX = 42;
  return {
    card: { x: x, y: y, w: w, h: h }, cx: cx,
    contBtn: { x: x + padX, y: y + 176, w: w - padX * 2, h: 94 },
    restartBtn: { x: x + padX, y: y + 284, w: w - padX * 2, h: 88 },
    hallBtn: { x: x + padX, y: y + 386, w: w - padX * 2, h: 88 },
  };
}

function resultLayout(box) {
  const bw = box.right - box.left;
  const cx = (box.left + box.right) / 2;
  const cw = Math.min(bw - 8, 512);
  const hasNext = !!(result && result.won && result.levelId < 5);
  const hasBanner = !!(result && result.newlyUnlocked.length > 0);
  const ch = hasBanner ? 880 : 790;
  const top = box.top + Math.max(0, ((box.bottom - box.top) - ch) / 2);
  const card = { x: cx - cw / 2, y: top, w: cw, h: ch };
  const pad = 26;
  const hallBtn = { x: card.x + pad, y: top + ch - pad - 84, w: cw - pad * 2, h: 84 };
  let againBtn = null, nextBtn = null;
  if (hasNext) {
    const w2 = (cw - pad * 2 - 14) / 2;
    nextBtn = { x: card.x + pad, y: hallBtn.y - 12 - 94, w: w2, h: 94 };
    againBtn = { x: card.x + pad + w2 + 14, y: hallBtn.y - 12 - 94, w: w2, h: 94 };
  } else {
    againBtn = { x: card.x + pad, y: hallBtn.y - 12 - 94, w: cw - pad * 2, h: 94 };
  }
  return { card: card, cx: cx, againBtn: againBtn, nextBtn: nextBtn, hallBtn: hallBtn, hasNext: hasNext, hasBanner: hasBanner, bannerY: top + 604 };
}

// ---------------- 绘制小工具 ----------------
function label(ctx, app, str, x, cy, maxW, size, fill, stroke, align) {
  ctx.save();
  ctx.textAlign = align || 'center';
  ctx.textBaseline = 'middle';
  ctx.lineJoin = 'round';
  let s = size;
  ctx.font = s + 'px ' + app.font;
  while (s > 16 && ctx.measureText(str).width > maxW) {
    s -= 2;
    ctx.font = s + 'px ' + app.font;
  }
  if (stroke) {
    ctx.lineWidth = Math.max(4, s * 0.2);
    ctx.strokeStyle = stroke;
    ctx.strokeText(str, x, cy);
  }
  ctx.fillStyle = fill;
  ctx.fillText(str, x, cy);
  ctx.restore();
}

function drawBtn(ctx, app, r, text, style) {
  const gold = style === 'gold', blue = style === 'blue';
  const base = gold ? '#ff9d1e' : (blue ? '#2f7cf0' : 'rgba(46,74,128,0.14)');
  ctx.fillStyle = gold ? 'rgba(255,170,40,0.35)' : (blue ? 'rgba(60,130,255,0.28)' : 'rgba(46,74,128,0.08)');
  rr(ctx, r.x - 3, r.y - 3, r.w + 6, r.h + 6, r.h / 2 + 3);
  ctx.fill();
  ctx.fillStyle = base;
  rr(ctx, r.x, r.y, r.w, r.h, r.h / 2);
  ctx.fill();
  if (gold || blue) {
    ctx.fillStyle = gold ? 'rgba(255,242,180,0.55)' : 'rgba(190,228,255,0.42)';
    rr(ctx, r.x + 8, r.y + 5, r.w - 16, r.h * 0.4, r.h * 0.2);
    ctx.fill();
    ctx.strokeStyle = gold ? '#fff3cf' : '#cfe8ff';
    ctx.lineWidth = 3;
    rr(ctx, r.x + 2, r.y + 2, r.w - 4, r.h - 4, r.h / 2 - 2);
    ctx.stroke();
  } else {
    ctx.strokeStyle = 'rgba(40,74,140,0.35)';
    ctx.lineWidth = 3;
    rr(ctx, r.x + 2, r.y + 2, r.w - 4, r.h - 4, r.h / 2 - 2);
    ctx.stroke();
  }
  const size = Math.min(46, Math.floor(r.h * 0.46));
  if (gold) label(ctx, app, text, r.x + r.w / 2, r.y + r.h / 2 + 1, r.w - 44, size, '#ffffff', '#b45800');
  else if (blue) label(ctx, app, text, r.x + r.w / 2, r.y + r.h / 2 + 1, r.w - 44, size, '#ffffff', '#123f8f');
  else label(ctx, app, text, r.x + r.w / 2, r.y + r.h / 2 + 1, r.w - 44, Math.min(size, 40), '#2a4b8f', null);
}

function drawRoundIconBtn(ctx, r, pressed) {
  ctx.fillStyle = pressed ? 'rgba(20,44,100,0.62)' : 'rgba(8,20,56,0.42)';
  rr(ctx, r.x, r.y, r.w, r.h, 28);
  ctx.fill();
  ctx.strokeStyle = 'rgba(255,255,255,0.5)';
  ctx.lineWidth = 3;
  rr(ctx, r.x + 2, r.y + 2, r.w - 4, r.h - 4, 26);
  ctx.stroke();
}


let phase='lobby',result=null;
export function createScene() {
  let app = null;
  let run = null;
  let playSkinId = 'jimao';
  const fx = createFx();
  let time = 0;
  let pausedT = 0;
  let down = null;
  let tap = null;
  let drag = null;

  function boxOf() { return (app && app.box) || FALLBACK_BOX; }

  function startLevel(id) {
    const lv = getLevel(id);
    selectLevel(lv.id);
    playSkinId = lobbySkin().id;
    run = createRun(lv.id, { auto: false });
    clearFx(fx);
    result = null;
    drag = null; tap = null; down = null; pausedT = 0;
    phase = 'playing';
    audio.unlock();
    audio.setMuted(!!profile.muted);
    audio.play('ui');
    audio.playBgm(lv.bgm, true);
    if (app) app.vibrate();
  }


  function pauseGame() {
    if (phase !== 'playing') return;
    phase = 'paused';
    pausedT = 0;
     drag = null; tap = null;
    audio.pauseBgm();
    audio.play('ui');
  }

  function resumeGame() {
    if (phase !== 'paused') return;
    phase = 'playing';
    audio.resumeBgm();
    audio.play('ui');
  }

  function backToLobby() {
    phase = 'lobby';
    run = null;
    result = null;
     drag = null; tap = null; down = null;
    clearFx(fx);
    audio.stopBgm();
    audio.play('ui');
  }

  function toggleMute() {
    audio.unlock();
    const m = toggleMuted();
    audio.setMuted(m);
    audio.play('ui');
    if (app) app.vibrate();
  }

  function finishRun() {
    if (!run || run.committed) return;
    run.committed = true;
    const res = commitRun(run.levelId, run);
    result = {
      res: res, outcome: run.outcome, progress: run.progress, score: run.score, gems: run.gems,
      levelId: run.levelId, won: res.won, newlyUnlocked: res.newlyUnlocked.slice(),
    };
    phase = 'result';
     drag = null; tap = null;
    audio.stopBgm();
    if (res.newlyUnlocked.length) {
      audio.play('unlock');
      if (app) app.vibrate();
    }
  }

  function handleEvents(evs) {
    const skin = getSkin(playSkinId);
    const hopY = dogHopOffset(run);
    const dp = dogScreenPos(run, hopY);
    for (let i = 0; i < evs.length; i++) {
      const e = evs[i];
      if(e.type==='track') audio.playBgm(e.key,true);
      else if (e.type === 'gem') {
        audio.play('gem');
        emitGem(fx, dp.x, dp.y - 116, skin, e.kind === 'bone');
      } else if (e.type === 'pad') {
        audio.play('pad');
        emitPad(fx, dp.x, 906, skin.glow);
        if (app) app.vibrate();
      } else if (e.type === 'land') {
        emitLand(fx, dp.x, 902, 'rgba(255,255,255,0.9)');
      } else if (e.type === 'crumble') {
        audio.play('crumble');
        emitCrumble(fx, dp.x, 898);
      } else if (e.type === 'hit') {
        audio.play('hit');
        emitHit(fx, dp.x, dp.y);
        if (app) app.vibrate();
      } else if (e.type === 'fall') {
        audio.play('fall');
        if (app) app.vibrate();
      } else if (e.type === 'finish') {
        audio.play('win');
        emitWin(fx, CONFETTI[run.level.key] || CONFETTI.sky);
        if (app) app.vibrate();
      }
    }
  }

  const ctl=controls(window);
  let settings=false;
  function handleLobbyTap(p){
    const m=menu(boxOf());
    if(!settings){
      if(inside(p,m.settings))settings=true;
      else if(inside(p,m.start))startLevel(profile.selectedLevel);
      else m.cards.forEach((r,i)=>{if(inside(p,r))selectLevel(i+1)});
      return;
    }
    if(inside(p,m.back))settings=false;
    else if(inside(p,m.sound))toggleMute();
    else if(inside(p,m.calibrate))ctl.calibrate();
    else if(inside(p,m.minus)||inside(p,m.plus))ctl.gain=Math.max(.6,Math.min(1.6,Math.round(ctl.gain*10+(inside(p,m.plus)?1:-1))/10));
    else {
      m.modes.forEach((r,i)=>{if(inside(p,r))ctl.choose(i)});
      m.cells.forEach((r,i)=>{if(inside(p,r)&&selectSkin(skins[i]))audio.play('ui')});
    }
  }
  // ---- 指针分发 ----
  return {
    mount(mounted) {
      app = mounted;
      time = 0;
      phase = 'lobby';
      run = null;
      result = null;
      clearFx(fx);
      down = null; tap = null; drag = null;
      audio.setMuted(!!profile.muted);
      audio.stopBgm();
    },
    unmount() {
      ctl.choose(0);
      audio.stopBgm();
      app = null;
      down = null; tap = null; drag = null; 
    },
    onLayout() { down = null; tap = null; drag = null;  },
    cancelPress() {
      down = null; tap = null; drag = null; 
    },
    onHide() {
      down = null; tap = null; drag = null; 
      if (phase === 'playing' && run && run.state === 'running') pauseGame();
    },
    onShow() {},
    update(dt) {
      if (!app) return true;
      time += dt;
      ctl.tick(phase==='playing'?run:null,dt,!!drag);
      if (phase === 'lobby') return true;
      if (phase === 'paused') { pausedT += dt; return true; }
      if (phase === 'result') { updateFx(fx, dt, null, getSkin(playSkinId)); return true; }

      updateRun(run,audio.syncStep(run,dt),dt);
      handleEvents(drainEvents(run));
      updateFx(fx, dt, run, getSkin(playSkinId));
      if (run.state === 'over') finishRun();
      return true;
    },
    render(ctx) {
      if (!app) return;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.fillStyle = '#0e1330';
      ctx.fillRect(0, 0, ctx.canvas.width, ctx.canvas.height);
      app.applyDesignTransform(ctx);
      const box = boxOf();
      if (phase === 'lobby' || !run) { renderLobby(ctx, box); return; }
      const skin = getSkin(playSkinId);
      drawWorld(ctx, {
        level: run.level, run: run, skin: skin, fx: fx, time: time, font: app.font,
        hopY: dogHopOffset(run), seed: 1.1,
      });
      if (phase === 'result') { renderResult(ctx, box); return; }
      renderHud(ctx, box);
      if (phase === 'paused') renderPause(ctx, box);
    },
    onPointer(type, p) {
      if (!app || !p) return;
      const box = boxOf();
      if (type === 'pointerdown') audio.unlock();
      if (type === 'pointercancel') {
        down = null; tap = null; drag = null; 
        return;
      }
      if (phase === 'lobby') {
        if (type === 'pointerdown') { down = { x: p.x, y: p.y }; return; }
        if (type !== 'pointerup' || !down) return;
        const d = down; down = null;
        if (!app.box) return;
        if (Math.hypot(p.x - d.x, p.y - d.y) > 34 || !app.isPointInteractive(p)) return;
        handleLobbyTap(p);
        app.invalidate();
        return;
      }
      if (phase === 'paused' || phase === 'result') {
        if (type === 'pointerdown') { down = { x: p.x, y: p.y }; return; }
        if (type !== 'pointerup' || !down) return;
        const d = down; down = null;
        if (Math.hypot(p.x - d.x, p.y - d.y) > 34 || !app.isPointInteractive(p)) return;
        if (phase === 'paused') {
          const lay = pauseLayout(box);
          if (inside(p, lay.contBtn)) resumeGame();
          else if (inside(p, lay.restartBtn)) startLevel(run.levelId);
          else if (inside(p, lay.hallBtn)) backToLobby();
        } else if (phase === 'result' && result) {
          const lay = resultLayout(box);
          if (inside(p, lay.againBtn)) startLevel(result.levelId);
          else if (lay.nextBtn && inside(p, lay.nextBtn)) startLevel(Math.min(5, result.levelId + 1));
          else if (inside(p, lay.hallBtn)) backToLobby();
        }
        app.invalidate();
        return;
      }
      // ---- playing ----
      const lay = playLayout(box);
      if (type === 'pointerdown') {
        down = null;
        if (inside(p, lay.pauseBtn) || inside(p, lay.muteBtn)) {
          tap = { hud: true, x: p.x, y: p.y };
          return;
        }

        drag={x:p.x};
      } else if(drag&&(type==='pointermove'||type==='pointerup')){
        ctl.slide(run,p.x-drag.x);
        drag.x=p.x;
      }
      if (type === 'pointerup') {
        if (tap && tap.hud && Math.hypot(p.x - tap.x, p.y - tap.y) < 34) {
          if (inside(p, lay.pauseBtn)) pauseGame();
          else if (inside(p, lay.muteBtn)) toggleMute();
        }
        tap = null; down = null; drag = null;
        app.invalidate();
      }
    },
  };


  function renderLobby(ctx,box){
    const m=menu(box), {x,y,cx,w,h}=m;
    drawBackground(ctx,getLevel(profile.selectedLevel).key,time);
    const txt=(t,X,Y,W,S,color='#173467',align='center')=>label(ctx,app,t,X,Y,W,S,color,null,align);
    function panel(r,active){
      ctx.fillStyle=active?'#fff2c4':'rgba(255,255,255,.94)';
      rr(ctx,r.x,r.y,r.w,r.h,22);ctx.fill();
      if(active){ctx.strokeStyle='#ffae32';ctx.lineWidth=5;ctx.stroke()}
    }
    if(settings){
      drawBtn(ctx,app,m.back,'返回','blue');
      label(ctx,app,'设置',cx,y+h*.047,w*.42,46,'white','#203967');
      m.modes.forEach((r,i)=>drawBtn(ctx,app,r,['触控滑动','陀螺仪','滑动+陀螺仪'][i],ctl.mode===i?'gold':'blue'));
      drawBtn(ctx,app,m.minus,'-','blue');drawBtn(ctx,app,m.plus,'+','blue');
      label(ctx,app,'灵敏度  '+Math.round(ctl.gain*100)+'%',cx,y+h*.246,w*.52,33,'white','#203967');
      drawBtn(ctx,app,m.calibrate,'水平校准',ctl.ready?'gold':'blue');
      drawBtn(ctx,app,m.sound,profile.muted?'声音关':'声音开','blue');
      label(ctx,app,ctl.message,cx,y+h*.402,w,26,'white','#203967');
      label(ctx,app,'成就衣柜',cx,y+h*.448,w,32,'white','#203967');
      m.cells.forEach((r,i)=>{
        const sk=getSkin(skins[i]),on=sk.id===profile.selectedSkin, open=profile.unlockedSkins.includes(sk.id);
        panel(r,on);
        drawDog(ctx,x+w*.091,r.y+r.h*.5,r.h*.41,sk,{time,seed:i});
        txt(sk.name,x+w*.19,r.y+r.h*.29,w*.53,28,'#183c76','left');
        txt(sk.unlockText,x+w*.19,r.y+r.h*.72,w*.57,22,'#36537b','left');
        txt(on?'使用中':open?'穿戴':skinProgressHint(sk.id).replace('当前 ',''),x+w*.87,r.y+r.h*.5,w*.226,23,open?'#aa5413':'#415880');
      });
      return;
    }
    drawBtn(ctx,app,m.settings,'设置','blue');
    label(ctx,app,'滚动的小狗',cx,y+h*.145,w*.94,79,'white','#234886');
    for(let i=0;i<2;i++){
      const X=cx+(i?1:-1)*w*.177,Y=y+h*.299;
      ctx.fillStyle='rgba(18,44,106,.19)';rr(ctx,X-w*.124,Y+h*.076,w*.248,14,7);ctx.fill();
      drawDog(ctx,X,Y+5*Math.sin(3*time+i),Math.min(w*.163,h*.089),getSkin(skins[i]),{time,seed:i});
    }
    m.cards.forEach((r,i)=>{
      const lv=LEVELS[i],on=lv.id===profile.selectedLevel;
      panel(r,on);
      const mid=r.x+r.w*.5;
      txt(lv.endless?lv.name:lv.id+' · '+lv.name,mid,r.y+r.h*.25,r.w*.91,Math.min(31,r.h*.24),'#183c76');
      txt(lv.endless?'逐段加速':lv.bpm+' BPM · '+['小星星','欢乐颂','致爱丽丝','前奏曲','命运'][i],mid,r.y+r.h*.54,r.w*.92,Math.min(23,r.h*.19),'#36537b');
      txt(lv.endless?profile.endlessDistance+'米 · '+profile.endlessScore+'分':profile.bestProgress[i+1]+'%',mid,r.y+r.h*.79,r.w*.87,Math.min(24,r.h*.19),'#874300');
    });
    drawBtn(ctx,app,m.start,'开始游戏','gold');
  }
  function renderHud(ctx, box) {
    const lay = playLayout(box);
    const font = app.font;
    // 顶栏：暂停 / 进度条 / 静音
    drawRoundIconBtn(ctx, lay.pauseBtn, false);
    drawPauseIcon(ctx, lay.pauseBtn.x + 44, lay.pauseBtn.y + 44, 34, '#ffffff');
    drawRoundIconBtn(ctx, lay.muteBtn, false);
    drawSpeakerIcon(ctx, lay.muteBtn.x + 44, lay.muteBtn.y + 44, 46, '#ffffff', !!profile.muted);
    const bar = lay.bar;
    ctx.fillStyle = 'rgba(8,20,56,0.48)';
    rr(ctx, bar.x, bar.y, bar.w, bar.h, 17); ctx.fill();
    ctx.strokeStyle = 'rgba(255,255,255,0.45)';
    ctx.lineWidth = 2.5;
    rr(ctx, bar.x + 1.25, bar.y + 1.25, bar.w - 2.5, bar.h - 2.5, 16); ctx.stroke();
    const pct = run.progress || 0;
    if (pct > 0) {
      const fw = Math.max(bar.h, bar.w * pct / 100);
      ctx.fillStyle = '#ffd23c';
      rr(ctx, bar.x + 2, bar.y + 2, Math.min(bar.w - 4, fw - 4), bar.h - 4, 15); ctx.fill();
      ctx.fillStyle = 'rgba(255,255,255,0.5)';
      rr(ctx, bar.x + 10, bar.y + 5, Math.max(4, Math.min(bar.w - 4, fw - 4) - 20), 8, 4); ctx.fill();
    }
    label(ctx, app, run.level.endless?run.distance+'米 · '+run.bpm+' BPM':pct + '%', bar.x + bar.w / 2, bar.y + bar.h / 2 + 1, bar.w - 24, 30, '#ffffff', 'rgba(10,22,52,0.75)');


    if(run.t<2.2)label(ctx,app,ctl.mode===1?'左右倾斜':'左右滑动',lay.cx,lay.B-65,380,34,'white','#233568');
  }
  function renderPause(ctx, box) {
    const lay = pauseLayout(box);
    const font = app.font;
    ctx.fillStyle = 'rgba(6,10,34,0.62)';
    ctx.fillRect(-800, -800, 2320, 3160);
    const c = lay.card;
    ctx.fillStyle = '#f4f9ff';
    rr(ctx, c.x, c.y, c.w, c.h, 38); ctx.fill();
    ctx.strokeStyle = '#7fb4ff';
    ctx.lineWidth = 5;
    rr(ctx, c.x + 2.5, c.y + 2.5, c.w - 5, c.h - 5, 36); ctx.stroke();
    label(ctx, app, '已暂停', lay.cx, c.y + 70, c.w - 80, 60, '#1d3f8a', null);
    ctx.fillStyle = '#6b7da0';
    app.drawFittedText(ctx, '进度、得分和音乐都帮你暂停好了', lay.cx, c.y + 128, c.w - 70, 40, { fontSize: 28, minFontSize: 20, fontFamily: font, maxLines: 1 });
    drawBtn(ctx, app, lay.contBtn, '继续游戏', 'gold');
    drawBtn(ctx, app, lay.restartBtn, '重新开始', 'blue');
    drawBtn(ctx, app, lay.hallBtn, '返回大厅', 'ghost');
  }

  // ---------------- 渲染：结算 ----------------
  function renderResult(ctx, box) {
    const lay = resultLayout(box);
    const font = app.font;
    const res = result.res;
    const lv = getLevel(result.levelId);
    ctx.fillStyle = 'rgba(6,10,34,0.66)';
    ctx.fillRect(-800, -800, 2320, 3160);
    const c = lay.card;
    // 卡片
    ctx.fillStyle = '#fffaf0';
    rr(ctx, c.x, c.y, c.w, c.h, 40); ctx.fill();
    ctx.strokeStyle = result.won ? '#ffb100' : '#8fb8ff';
    ctx.lineWidth = 6;
    rr(ctx, c.x + 3, c.y + 3, c.w - 6, c.h - 6, 38); ctx.stroke();
    // 顶部标题底板（内嵌圆角条，不裁切任何内容）
    ctx.fillStyle = result.won ? '#ffe7a8' : '#dceaff';
    rr(ctx, c.x + 30, c.y + 22, c.w - 60, 104, 32); ctx.fill();
    ctx.strokeStyle = result.won ? 'rgba(255,178,30,0.6)' : 'rgba(120,160,240,0.55)';
    ctx.lineWidth = 3;
    rr(ctx, c.x + 31.5, c.y + 23.5, c.w - 63, 101, 31); ctx.stroke();
    // 标题
    let title = '撞到障碍啦', tcol = '#e2536b';
    if (result.won) { title = '通关啦！'; tcol = '#f08a00'; }
    else if (result.outcome === 'fall') { title = '哎呀，摔跤了'; tcol = '#3f66d0'; }
    label(ctx, app, title, lay.cx, c.y + 75, c.w - 170, 62, tcol, '#ffffff');
    if (result.won) {
      drawCrownIcon(ctx, c.x + 66, c.y + 72, 28, '#ffc23c', '#fff0b0', '#b87a08');
      drawStar4(ctx, c.x + c.w - 64, c.y + 58, 16 + Math.sin(time * 6) * 3, '#ffc23c');
      drawStar4(ctx, c.x + c.w - 88, c.y + 92, 10 + Math.cos(time * 5) * 2, '#ff9ec4');
    }
    // 关卡名
    ctx.fillStyle = '#7b88a8';
    app.drawFittedText(ctx, lv.endless?'无限模式 · '+run.bpm+' BPM':'第 ' + lv.id + ' 关 · ' + lv.name + ' · ' + lv.bpm + ' BPM', lay.cx, c.y + 152, c.w - 70, 40, { fontSize: 29, minFontSize: 20, fontFamily: font, maxLines: 1 });

    // 本局进度
    ctx.fillStyle = '#8a96b4';
    app.drawFittedText(ctx, '点赞支持作者哦', lay.cx, c.y + 204, c.w - 80, 36, { fontSize: 28, minFontSize: 20, fontFamily: font, maxLines: 1 });
    const big = lv.endless?res.distance+'米':result.progress + '%';
    label(ctx, app, big, lay.cx, c.y + 278, c.w - 120, 92, result.won ? '#f08a00' : '#2a4b8f', '#ffffff');
    ctx.fillStyle = '#5d6f93';
    app.drawFittedText(ctx, '历史最高 ' + res.progress + (lv.endless?'米':'%') + (res.newBestProgress ? '  ·  新纪录！' : ''), lay.cx, c.y + 346, c.w - 70, 40, { fontSize: 30, minFontSize: 21, fontFamily: font, maxLines: 1 });

    // 三列数据
    const cols = [
      { k: '本局得分', v: String(result.score) },
      { k: '最高分', v: String(res.bestScore) },
      { k: '骨头钻石', v: String(result.gems) },
    ];
    const cw3 = (c.w - 52) / 3;
    for (let i = 0; i < 3; i++) {
      const x = c.x + 26 + cw3 * i + cw3 / 2;
      ctx.fillStyle = 'rgba(46,74,128,0.07)';
      rr(ctx, c.x + 26 + cw3 * i + 5, c.y + 388, cw3 - 10, 96, 22); ctx.fill();
      ctx.fillStyle = '#7b88a8';
      app.drawFittedText(ctx, cols[i].k, x, c.y + 418, cw3 - 18, 34, { fontSize: 26, minFontSize: 18, fontFamily: font, maxLines: 1 });
      label(ctx, app, cols[i].v, x, c.y + 458, cw3 - 22, 42, '#1d2f5c', null);
    }
    // 新纪录小徽章
    const badges = [];
    if (res.firstClear) badges.push({ t: '首次通关', c: '#ffb100' });
    if (res.newBestProgress && !res.firstClear) badges.push({ t: lv.endless?'距离新高':'进度新高', c: '#ff9f43' });
    if (res.newBestScore) badges.push({ t: '得分新高', c: '#4f8ff7' });
    if (res.newBestGems) badges.push({ t: '钻石新高', c: '#2fb8d6' });
    if (badges.length) {
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      let bw2 = 0;
      const widths = [];
      ctx.font = '26px ' + font;
      for (let i = 0; i < badges.length; i++) { const w = ctx.measureText(badges[i].t).width + 34; widths.push(w); bw2 += w + 10; }
      bw2 -= 10;
      let bx = lay.cx - bw2 / 2;
      for (let i = 0; i < badges.length; i++) {
        ctx.fillStyle = badges[i].c;
        rr(ctx, bx, c.y + 500, widths[i], 40, 20); ctx.fill();
        ctx.fillStyle = '#ffffff';
        ctx.fillText(badges[i].t, bx + widths[i] / 2, c.y + 521);
        bx += widths[i] + 10;
      }
    }

    // 新皮肤解锁横幅
    if (lay.hasBanner) {
      const names = [];
      for (let i = 0; i < result.newlyUnlocked.length; i++) names.push(getSkin(result.newlyUnlocked[i]).name);
      const bx = c.x + 24, bw3 = c.w - 48, by = lay.bannerY - 52, bh = 104;
      ctx.fillStyle = '#fff1c2';
      rr(ctx, bx, by, bw3, bh, 26); ctx.fill();
      ctx.strokeStyle = '#ffb100';
      ctx.lineWidth = 4;
      rr(ctx, bx + 2, by + 2, bw3 - 4, bh - 4, 24); ctx.stroke();
      const tw = 0.5 + 0.5 * Math.abs(Math.sin(time * 4));
      drawStar4(ctx, bx + 36, by + bh / 2, 20 + tw * 5, '#ffb100');
      ctx.fillStyle = '#c26a00';
      app.drawFittedText(ctx, '新皮肤解锁！', bx + bw3 / 2 + 12, by + 32, bw3 - 90, 40, { fontSize: 32, minFontSize: 24, fontFamily: font, maxLines: 1 });
      ctx.fillStyle = '#5a3c06';
      app.drawFittedText(ctx, (names.length>2?names.length+'款皮肤':names.join('、')) + ' 已放入衣柜', bx + bw3 / 2 + 12, by + 72, bw3 - 76, 38, { fontSize: 28, minFontSize: 20, fontFamily: font, maxLines: 1 });
      for (let i = 0; i < 5; i++) {
        const a = 0.35 + 0.65 * Math.abs(Math.sin(time * 5 + i * 1.3));
        drawStar4(ctx, bx + bw3 - 30 - (i % 2) * 36, by + 14 + (i % 3) * 14, 10 + (i % 3) * 3, 'rgba(255,180,40,' + a.toFixed(3) + ')');
      }
    }

    // 按钮
    if (lay.hasNext) {
      drawBtn(ctx, app, lay.nextBtn, '下一关', 'gold');
      drawBtn(ctx, app, lay.againBtn, '再来一局', 'blue');
    } else {
      drawBtn(ctx, app, lay.againBtn, '再来一局', 'gold');
    }
    drawBtn(ctx, app, lay.hallBtn, '返回大厅', 'ghost');
  }
}