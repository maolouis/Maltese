import {getLevel,getSkin} from '../rs-data.js';
import {createRun,dogHopOffset,drainEvents,hopRun,steerRun,updateRun} from '../rs-run.js';
import {profile} from '../rs-profile.js';
import {audio} from '../rs-audio.js';
import {clearFx,createFx,dogScreenPos,drawArrowIcon,drawWorld,emitCrumble,emitGem,emitHit,emitLand,emitPad,emitWin,rr,updateFx} from '../rs-draw.js';
var FALLBACK_BOX = { left: 144, top: 234, right: 576, bottom: 1170 };
var LEVEL1 = getLevel(1);
function feedLayout(app) {
  const box = app.box || FALLBACK_BOX;
  const cx = (box.left + box.right) / 2;
  const bw = box.right - box.left;
  return {
    box: box,
    cx,
    bw,
    titleY: box.top + 48,
    subY: box.top + 116,
  };
}
export function createScene() {
  let app = null;
  let run = null;
  const fx = createFx();
  let time = 0;
  let overT = 0;
  let feedSkinId = "jimao";
  let down = null;
  let bgmStarted = false;
  const steerFlash = { dir: 0, t: 0 };
  function startRun() {
    run = createRun(1, { auto: true });
    if (bgmStarted) audio.playBgm("bgm_sky", true);
    overT = 0;
    clearFx(fx);
  }
  function handleEvents(evs) {
    const skin = getSkin(feedSkinId);
    const hopY = dogHopOffset(run);
    const dp = dogScreenPos(run, hopY);
    for (let i = 0; i < evs.length; i++) {
      const e = evs[i];
      if (e.type === "gem") {
        audio.play("gem");
        emitGem(fx, dp.x, dp.y - 116, skin, e.kind === "bone");
      } else if (e.type === "pad") {
        audio.play("pad");
        emitPad(fx, dp.x, 906, skin.glow);
        app && app.vibrate();
      } else if (e.type === "land") {
        emitLand(fx, dp.x, 902, "rgba(255,255,255,0.9)");
      } else if (e.type === "crumble") {
        audio.play("crumble");
        emitCrumble(fx, dp.x, 898);
      } else if (e.type === "hit") {
        audio.play("hit");
        emitHit(fx, dp.x, dp.y);
        app && app.vibrate();
      } else if (e.type === "fall") {
        audio.play("fall");
      } else if (e.type === "finish") {
        audio.play("win");
        emitWin(fx, ["#ff6b6b", "#ffd93d", "#6bffb5", "#5bc8ff", "#b78cff", "#ffffff"]);
        app && app.vibrate();
      }
    }
  }
  function doSteer(dir, p) {
    steerRun(run, dir);
    hopRun(run);
    audio.play("hop");
    steerFlash.dir = dir;
    steerFlash.t = 1.35;
    const dp = dogScreenPos(run, dogHopOffset(run));
    for (let i = 0; i < 5; i++) {
      fx.sparks.push({ x: dp.x + (Math.random() - 0.5) * 40, y: dp.y + 40 + Math.random() * 20, vx: (Math.random() - 0.5) * 170, vy: -60 - Math.random() * 120, life: 0, max: 0.34, size: 7 + Math.random() * 4, color: "#ffffff", grav: 200, kind: "dot", rot: 0, vr: 0 });
    }
    if (p) {
      for (let i = 0; i < 5; i++) {
        const a = Math.PI * 2 * i / 5;
        fx.sparks.push({ x: p.x, y: p.y, vx: Math.cos(a) * 120, vy: Math.sin(a) * 120, life: 0, max: 0.3, size: 7, color: "#ffffff", grav: 0, kind: "dot", rot: 0, vr: 0 });
      }
    }
    if (app) app.vibrate();
  }
  return {
    mount(mounted) {
      app = mounted;
      time = 0;
      down = null;
      feedSkinId = profile.selectedSkin;
      bgmStarted = false;
      startRun();
    },
    unmount() {
      app = null;
      down = null;
      if (bgmStarted) {
        audio.stopBgm();
        bgmStarted = false;
      }
    },
    onLayout() {
      down = null;
    },
    cancelPress() {
      down = null;
    },
    onHide() {
      down = null;
    },
    onShow() {
    },
    update(dt) {
      if (!app) return true;
      time += dt;
      if (steerFlash.t > 0) steerFlash.t = Math.max(0, steerFlash.t - dt);
      updateRun(run, audio.syncStep(run, dt));
      handleEvents(drainEvents(run));
      updateFx(fx, dt, run, getSkin(feedSkinId));
      if (run.state === "over") {
        overT += dt;
        if (overT >= (run.outcome === "win" ? 1.1 : 0.45)) startRun();
      } else {
        overT = 0;
      }
      return true;
    },
    render(ctx) {
      if (!app) return;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.fillStyle = "#79ccff";
      ctx.fillRect(0, 0, ctx.canvas.width, ctx.canvas.height);
      app.applyDesignTransform(ctx);
      const lay = feedLayout(app);
      const font2 = app.font;
      const skin = getSkin(feedSkinId);
      drawWorld(ctx, {
        level: LEVEL1,
        run,
        skin,
        fx,
        time,
        font: font2,
        hopY: dogHopOffset(run),
        seed: feedSkinId === "xiaobai" ? 1.4 : 0.3
      });
      const titleSize = Math.max(56, Math.min(92, Math.floor((lay.bw - 8) / 5)));
      ctx.save();
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.lineJoin = "round";
      ctx.font = titleSize + "px " + font2;
      ctx.lineWidth = 16;
      ctx.strokeStyle = "rgba(20,84,196,0.95)";
      ctx.strokeText("滚动的小狗", lay.cx, lay.titleY);
      ctx.lineWidth = 6;
      ctx.strokeStyle = "#2f7cf0";
      ctx.strokeText("滚动的小狗", lay.cx, lay.titleY);
      ctx.fillStyle = "#ffffff";
      ctx.fillText("滚动的小狗", lay.cx, lay.titleY);
      ctx.restore();
      const tw = 0.55 + 0.45 * Math.abs(Math.sin(time * 3));
      ctx.fillStyle = "rgba(255,244,170," + tw.toFixed(3) + ")";
      star4(ctx, lay.cx - titleSize * 2.56, lay.titleY - 26, 16, ctx.fillStyle);
      star4(ctx, lay.cx + titleSize * 2.56, lay.titleY + 18, 12, ctx.fillStyle);
      const subW = Math.min(lay.bw, 402);
      ctx.fillStyle = "rgba(255,255,255,0.78)";
      rr(ctx, lay.cx - subW / 2, lay.subY - 27, subW, 54, 27);
      ctx.fill();
      ctx.fillStyle = "#0e4a8f";
      app.drawFittedText(ctx, "点屏幕左 / 右 切道 · 躲开障碍", lay.cx, lay.subY, subW - 30, 44, {
        fontSize: 30,
        minFontSize: 22,
        fontFamily: font2,
        maxLines: 1
      });
      const hintW = Math.min(lay.bw, 452);
      const hintY = lay.box.bottom - 60;
      ctx.fillStyle = "rgba(12,32,76,0.52)";
      rr(ctx, lay.cx - hintW / 2, hintY - 27, hintW, 54, 27);
      ctx.fill();
      ctx.fillStyle = "#ffffff";
      app.drawFittedText(ctx, "点屏幕左 / 右 切道 · 踩跳板飞跃缺口", lay.cx, hintY, hintW - 28, 44, {
        fontSize: 27,
        minFontSize: 20,
        fontFamily: font2,
        maxLines: 1
      });
      if (steerFlash.t > 0) {
        const sf = steerFlash;
        const a = Math.min(1, (1.35 - sf.t) / 0.07, sf.t / 0.34);
        const fx2 = sf.dir < 0 ? 104 : 616;
        const fy = 1128;
        const fr = 58;
        ctx.globalAlpha = Math.max(0, a);
        ctx.fillStyle = "rgba(18,40,96,0.46)";
        ctx.beginPath();
        ctx.arc(fx2, fy, fr, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = "rgba(255,255,255,0.32)";
        ctx.beginPath();
        ctx.arc(fx2, fy, fr - 12, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = "#ffffff";
        ctx.lineWidth = 7;
        ctx.beginPath();
        ctx.arc(fx2, fy, fr - 3.5, 0, Math.PI * 2);
        ctx.stroke();
        drawArrowIcon(ctx, fx2 + sf.dir * 3, fy, 58, sf.dir, "#ffffff");
        ctx.globalAlpha = 1;
      }
    },
    onPointer(type, p) {
      if (!app || !app.box || !p) return;
      if (type === "pointerdown") {
        audio.unlock();
        down = { x: p.x, y: p.y, t: performance.now() };
        return;
      }
      if (type === "pointercancel") {
        down = null;
        return;
      }
      if (type !== "pointerup" || !down) return;
      const d = down;
      down = null;
      if (Math.hypot(p.x - d.x, p.y - d.y) > 30 || performance.now() - d.t > 600) return;
      if (!app.isPointInteractive(p)) return;
      if (!bgmStarted) {
        bgmStarted = true;
        audio.setMuted(!!profile.muted);
        audio.playBgm("bgm_sky", true, run.t);
      }
      const lay = feedLayout(app);
      doSteer(p.x < lay.cx ? -1 : 1, p);
    }
  };
}
function star4(ctx, cx, cy, r, color) {
  const k = 0.28;
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.moveTo(cx, cy - r);
  ctx.lineTo(cx + r * k, cy - r * k);
  ctx.lineTo(cx + r, cy);
  ctx.lineTo(cx + r * k, cy + r * k);
  ctx.lineTo(cx, cy + r);
  ctx.lineTo(cx - r * k, cy + r * k);
  ctx.lineTo(cx - r, cy);
  ctx.lineTo(cx - r * k, cy - r * k);
  ctx.closePath();
  ctx.fill();
}
