// 滚动的小狗 · 单局跑酷逻辑（Feed 自动演示与详情页手动闯关共用）
import {
  getLevel, getChart, obstacleLaneAt, arcHeight,
  DOG_R, DOG_REST_Y, AIR_BEATS, LANE_SPEED, LANES, ROW_D,
} from './rs-data.js';

function laneX(lane) { return (lane - 2) * 1.12; }

function isLaneSafe(run, rowIdx, lane) {
  const row = run.chart.rows[rowIdx];
  if (!row || row.finish || row.fly) return true;
  if (!row.floors[lane]) return false;
  for (let k = 0; k < row.obs.length; k++) {
    const o = row.obs[k];
    if (o.kind === 'block' || o.kind === 'pillar') {
      if (o.lane === lane) return false;
    } else {
      const p = obstacleLaneAt(o, rowIdx);
      if (Math.abs(p - lane) < 0.85) return false;
    }
  }
  return true;
}

function safeLanesAt(run, rowIdx) {
  const out = [];
  for (let l = 0; l < LANES; l++) if (isLaneSafe(run, rowIdx, l)) out.push(l);
  return out;
}

function futureScore(run, rowIdx, lane) {
  // 评估选道 lane 后，后面 1~4 行是否仍然有可在拍点内到达的安全落点
  const c = run.chart;
  let score = 0;
  for (let k = 1; k <= 4; k++) {
    const j = rowIdx + k;
    if (j >= c.finishRow) break;
    const row = c.rows[j];
    if (!row || row.fly || row.finish) continue;
    const reach = k * 3.1;
    if (row.pad >= 0) {
      score += Math.abs(row.pad - lane) <= reach ? 1.4 : -30;
      continue;
    }
    const safe = safeLanesAt(run, j);
    if (!safe.length) continue;
    let nearest = 9;
    let hit = false;
    for (let s = 0; s < safe.length; s++) {
      const d = Math.abs(safe[s] - lane);
      if (d < nearest) nearest = d;
      if (safe[s] === lane) hit = true;
    }
    if (nearest > reach) score -= 30;
    else score += hit ? 1.1 : 0.15;
  }
  return score;
}

// 自动驾驶（Feed 演示）：逐行规划——先保证下一行一定安全，再用后 4 行的可达性挑最优泳道
function autoSteer(run) {
  const c = run.chart;
  let r = run.rowsCrossed + 1;
  while (r < c.finishRow && c.rows[r].fly) r++;
  if (r >= c.finishRow) return;
  const row = c.rows[r];
  if (!row) return;
  if (row.pad >= 0) {
    if (run.targetLane !== row.pad) run.targetLane = row.pad;
    return;
  }
  const safe = safeLanesAt(run, r);
  if (!safe.length) return;
  // 当前目标安全且后续可达时保持不动，避免抖动
  if (safe.indexOf(run.targetLane) >= 0 && futureScore(run, r, run.targetLane) > -10) return;
  let best = run.targetLane;
  let bestScore = -1e9;
  for (let s = 0; s < safe.length; s++) {
    const l = safe[s];
    const sc = -Math.abs(l - run.targetLane) * 1.0 - Math.abs(l - run.laneFloat) * 0.06 + futureScore(run, r, l);
    if (sc > bestScore) { bestScore = sc; best = l; }
  }
  run.targetLane = best;
}

export function resetRun(run, opts) {
  opts = opts || {};
  if (opts.auto != null) run.auto = !!opts.auto;
  if(run.level.endless && run.t)run.chart=getChart(run.levelId);
  run.stage=1;
  run.trackT=0;
  run.distance=0;
  run.padRow=-1;
  run.bpm=run.level.bpm;
  run.beat=60/run.bpm;
  run.t = 0;
  run.beatNow = 0;
  run.state = 'running';
  run.outcome = '';
  run.endT = 0;
  run.celebrate = 0;
  run.laneFloat = 2;
  run.prevLane = 2;
  run.targetLane = 2;
  run.baseY = 0;
  run.jumping = false;
  run.jumpStartBeat = -1;
  run.roll = 0;
  run.squash = 1;
  run.tilt = 0;
  run.hopT = -1;
  run.score = 0;
  run.gems = 0;
  run.rowsCrossed = -1;
  run.progress = 0;
  run.taken = {};
  run.crumbled = {};
  run.events.length = 0;
  run.shake = 0;
  run.flash = 0;
  run.failRow = -1;
  run.failLane = -1;
  run.failKind = '';
  run.committed = false;
  return run;
}

export function createRun(levelId, opts) {
  const level = getLevel(levelId);
  const chart = getChart(level.id);
  const beat = 60 / level.bpm;
  const run = {
    levelId: level.id, level: level, chart: chart, beat: beat, bpm: level.bpm,
    speed: ROW_D / beat, auto: !!(opts && opts.auto), events: [],
  };
  return resetRun(run, opts);
}

export function steerRun(run, dir) {
  if (!run || run.state !== 'running') return false;
  const next = Math.max(0, Math.min(LANES - 1, run.targetLane + dir));
  if (next === run.targetLane) return false;
  run.targetLane = next;
  return true;
}

export function hopRun(run) {
  if (!run || run.state !== 'running') return;
  if (run.hopT < 0) run.hopT = 0;
}

export function dogHopOffset(run) {
  if (run.hopT < 0) return 0;
  const u = run.hopT / 0.34;
  if (u <= 0 || u >= 1) return 0;
  return 4 * 0.5 * u * (1 - u);
}

export function dogWorldY(run) {
  return DOG_REST_Y + run.baseY + dogHopOffset(run);
}

function fail(run, kind, row, lane, obs) {
  run.state = kind === 'fall' ? 'falling' : 'hit';
  run.outcome = kind;
  run.endT = 0;
  run.failRow = row;
  run.failLane = lane;
  run.failKind = obs ? obs.kind : kind;
  run.shake = kind === 'hit' ? 0.5 : 0.22;
  run.flash = kind === 'hit' ? 0.32 : 0.16;
  run.events.push({ type: kind, row: row, lane: lane, x: laneX(lane), obsKind: run.failKind });
}

function crossRow(run, i) {
  const row = run.chart.rows[i];
  const lane = Math.max(0, Math.min(LANES - 1, Math.round(run.laneFloat)));
  const air = run.baseY;
  if (i >= run.chart.finishRow) {
    run.rowsCrossed = i;
    run.state = 'won';
    run.outcome = 'win';
    run.celebrate = 0;
    run.progress = 100;
    run.score += 30;
    run.events.push({ type: 'finish', row: i, lane: lane, x: laneX(lane) });
    return;
  }
  // 1) 地板：悬空断层在落地状态下踩空
  if (!row.floors[lane]) {
    if (air < 0.45) { fail(run, 'fall', i, lane, null); return; }
  } else if (air < 0.35 && row.crumble[lane]) {
    run.crumbled[i] = run.beatNow;
    run.events.push({ type: 'crumble', row: i, lane: lane, x: laneX(lane) });
  }
  // 3) 障碍：矮障碍可被跳板腾空越过，立柱 / 激光只能靠走位躲避
  for (let k = 0; k < row.obs.length; k++) {
    const o = row.obs[k];
    const ol = obstacleLaneAt(o, i);
    if (Math.abs(run.laneFloat - ol) < 0.62) {
      if (o.kind === 'block' || o.kind === 'mover') {
        if (DOG_REST_Y + air - DOG_R < 0.86) { fail(run, 'hit', i, lane, o); return; }
      } else {
        fail(run, 'hit', i, lane, o);
        return;
      }
    }
  }
  // 4) 骨头钻石：同泳道且高度接近即可拾取（跳板弧线上也有空中钻石）
  for (let k = 0; k < row.gems.length; k++) {
    const g = row.gems[k];
    if (run.taken[g.id] || g.lane !== lane) continue;
    if (Math.abs(DOG_REST_Y + air - g.y) < 1.15) {
      run.taken[g.id] = true;
      run.gems++;
      run.score += 5;
      run.events.push({ type: 'gem', row: i, lane: g.lane, y: g.y, kind: g.kind, id: g.id, x: laneX(g.lane) });
    }
  }
  run.rowsCrossed = i;
  run.score += 2;
  run.progress = Math.min(99, Math.floor((i / run.chart.finishRow) * 100));
}


// Clip the lane segment to the pad's time window before checking lateral overlap.
export function sweepPad(a,b,x,y,i,lane){
  if(b<i-.40 || a>i+.40)return false;
  const dx=y-x;
  const left=b>a?x+dx*Math.max(0,(i-.40-a)/(b-a)):x;
  const right=b>a?x+dx*Math.min(1,(i+.40-a)/(b-a)):y;
  return Math.min(left,right)<=lane+.84 && Math.max(left,right)>=lane-.84;
}
function checkPads(run,a,x){
  for(let i=Math.max(0,Math.ceil(a-.4));i<=run.beatNow+.4;i++){
    const lane=run.chart.rows[i]?.pad;
    if(!(lane>=0)||i===run.padRow||run.jumping||!sweepPad(a,run.beatNow,x,run.laneFloat,i,lane))continue;
    run.padRow=i;
    run.jumping=true;
    // Anchor the arc to the chart so both gap rows clear even on early contact.
    run.jumpStartBeat=run.beatNow;
    run.squash=1.2;
    run.events.push({type:'pad',row:i,lane,x:laneX(lane)});
  }
}
export function updateRun(run,dt,inputDt=dt){
  const count=Math.max(1,Math.ceil(dt/.05));
  for(let i=0;i<count;i++)advance(run,dt/count,inputDt/count);
  return run.state;
}
function advance(run, dt, inputDt) {
  if (run.state === 'running') {
    run.t += dt;
    const a=run.beatNow,x=run.laneFloat;
    run.beatNow+=dt/run.beat;
    run.trackT+=dt;
    if(run.level.endless){
      const track=getLevel(run.stage);
      const length=track.beats*run.beat;
      if(run.trackT>=length){
        run.trackT-=length;
        run.stage=Math.min(5,run.stage+1);
        const next=getLevel(run.stage);
        run.bpm=next.bpm;
        run.beat=60/run.bpm;
        run.speed=ROW_D/run.beat;
        run.beatNow+=run.trackT*(run.bpm-track.bpm)/60;
        run.lastClock=-1;
        if(next!==track)run.events.push({type:'track',key:next.bgm});
      }
      run.distance=Math.floor(run.beatNow*ROW_D);
      run.chart.extend(Math.floor(a),run.stage,run.taken,run.crumbled);
    }
    if (run.auto) autoSteer(run);
    const diff = run.targetLane - run.laneFloat;
    const step = (run.levelId>=4 ? 15 : LANE_SPEED) * dt;
    if (!run.auto) run.laneFloat += diff * (1 - Math.exp(-inputDt * (30 + Math.min(16, Math.abs(diff)*9))));
    else if (Math.abs(diff) <= step) run.laneFloat = run.targetLane;
    else run.laneFloat += (diff > 0 ? 1 : -1) * step;
    checkPads(run,a,x);
    if (run.jumping) {
      const u = (run.beatNow - run.jumpStartBeat) / (run.padRow + AIR_BEATS - run.jumpStartBeat);
      if (u >= 1) {
        run.jumping = false;
        run.baseY = 0;
        run.squash = 0.76;
        run.events.push({ type: 'land', lane: Math.round(run.laneFloat), x: laneX(Math.round(run.laneFloat)) });
      } else {
        run.baseY = arcHeight(u * AIR_BEATS);
      }
    } else {
      run.baseY = 0;
    }
    let guard = 0;
    while (run.state === 'running' && run.rowsCrossed + 1 <= run.chart.finishRow && run.beatNow >= run.rowsCrossed + 1) {
      crossRow(run, run.rowsCrossed + 1);
      if (++guard > 12) break;
    }
    run.roll += dt * 7.4;
    if (run.hopT >= 0) {
      run.hopT += dt;
      if (run.hopT > 0.34) run.hopT = -1;
    }
  } else if (run.state === 'won') {
    run.celebrate += dt;
    run.roll += dt * 5.2;
    if (run.celebrate >= 1.25) run.state = 'over';
  } else if (run.state === 'falling') {
    run.endT += dt;
    run.baseY -= dt * (2.6 + run.endT * 15);
    run.roll += dt * 10;
    if (run.endT >= 0.95) run.state = 'over';
  } else if (run.state === 'hit') {
    run.endT += dt;
    run.roll += dt * 3.5;
    if (run.endT >= 0.85) run.state = 'over';
  }
  const k = Math.min(1, dt * 12);
  run.squash += (1 - run.squash) * k;
  const vx = (run.laneFloat - run.prevLane) / Math.max(inputDt, 0.001);
  run.prevLane = run.laneFloat;
  const targetTilt = Math.max(-0.24, Math.min(0.24, vx * 0.03));
  run.tilt += (targetTilt - run.tilt) * (1 - Math.exp(-inputDt * 17));
  if (run.shake > 0) run.shake = Math.max(0, run.shake - dt);
  if (run.flash > 0) run.flash = Math.max(0, run.flash - dt);
  return run.state;
}

export function drainEvents(run) {
  if (!run.events.length) return run.events;
  const out = run.events.slice();
  run.events.length = 0;
  return out;
}
