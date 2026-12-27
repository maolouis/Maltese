import {game, position, LEVELS, SKINS} from './giveitup.js';
import {Sound} from './sound.js';
import {drawDog,drawPaw,drawSpark,drawMusicNote,fillRR} from './art.js';

const ink='#22233c', mint='#42e4bb', gold='#ffca54', red='#ff485f', white='#fffefa';
const pi=Math.PI;
const clamp=x=>Math.max(0,Math.min(1,x));
const courses=LEVELS.map(l=>{
  let h=0;
  return [0,...l.chart.map(b=>h=b.type==='step'?h+1:0)];
});

export function trackScene(feed){
  let app,ctx,buttons=[],press,awards=false,settings=false,now=0;
  function box(x,y,w,h,r,color){fillRR(ctx,x,y,w,h,r,color)}
  function dot(x,y,r,color,ry=r){
    ctx.fillStyle=color;ctx.beginPath();ctx.ellipse(x,y,r,ry,0,0,pi*2);ctx.fill();
  }
  function poly(color,...pts){
    ctx.fillStyle=color;ctx.beginPath();
    for(let i=0;i<pts.length;i+=2)ctx.lineTo(pts[i],pts[i+1]);
    ctx.closePath();ctx.fill();
  }
  function label(s,x,y,size,color=ink,align='center'){
    ctx.fillStyle=color;ctx.font='bold '+size+'px '+app.font;
    ctx.textAlign=align;ctx.textBaseline='middle';ctx.fillText(s,x,y);
  }
  function button(x,y,w,h,s,action,color=ink,size=32){
    buttons.push({x,y,w:Math.max(w,88),h:Math.max(h,88),action});
    box(x-w/2,y-h/2+5,w,h,h/2,'#30274432');
    box(x-w/2,y-h/2,w,h,h/2,color);
    label(s,x,y,size,color===ink?white:ink);
  }
  function start(i,infinite=false){
    const r=game.startLevel(i,performance.now(),infinite);
    Sound.playBgm(r.tempos?'pulse'+r.tempos[0]:r.levelId);
  }
  function events(){
    for(const e of game.drainEvents()){
      if(e.type==='tempo')Sound.playBgm('pulse'+e.bpm,e.offset);
      if(e.type==='land'||e.type==='jump')Sound.playSfx(e.type);
      if(e.type==='fail'||e.type==='clear'){
        Sound.stopBgm();Sound.playSfx(e.type);app.vibrate();
      }
    }
  }
  function input(p){
    const b=buttons.find(b=>Math.abs(b.x-p.x)<=b.w/2&&Math.abs(b.y-p.y)<=b.h/2);
    if(b){b.action();Sound.playSfx('button')}
    else if(game.mode==='playing'&&!game.run.paused)game.tapJump(performance.now());
    events();
  }
  function background(v,base,d,t){
    const g=ctx.createLinearGradient(0,v.top,0,v.bottom);
    g.addColorStop(0,['#96d9f7','#ffc7b7','#bdbafa','#ffab87','#9192e8','#ffbf84','#7ee2ce'][game.run?.infinite?6:game.levelIndex]);
    g.addColorStop(.62,'#fff3d6');g.addColorStop(1,'#ffb68e');
    ctx.fillStyle=g;ctx.fillRect(v.left,v.top,v.right-v.left,v.bottom-v.top);
    const sun=v.right-(v.right-v.left)*.21;
    dot(sun,base-1.8*d,d*1.11,'#fff8c746');dot(sun,base-1.8*d,d*.88,'#fff9d9');
    for(let i=-1;i<8;i++){
      const x=v.left+d*(i*2.5-(t*.04)%2.5), y=base-d*(1.32+(i*i%5)*.38);
      dot(x,y,d*.53,'#ffffff88',d*.08);dot(x-.09*d,y-.07*d,d*.21,'#ffffff88',d*.15);
      drawSpark(ctx,x+d*.71,y-.46*d,d*.062,white,.9);
    }
    for(let j=0;j<2;j++)for(let i=-1;i<11;i++){
      const x=v.left+(i*1.45-(t*(.07+j*.06))%1.45)*d;
      const y=base+d*(.8+j*.42+.17*Math.sin(i*3.7));
      dot(x,y,d*1.24,j?'#efad91':'#f9d1ad',d*1.18);
    }
  }

  function wardrobe(b,k){
    const r=game.record;
    button(b.left+100*k,b.top+48*k,190*k,76*k,'返回',()=>settings=false,white);
    button(b.right-120*k,b.top+48*k,220*k,76*k,r.muted?'声音  关':'声音  开',()=>{
      game.toggleMute();Sound.setMuted(r.muted);
    },white);
    button(b.cx-110*k,b.top+48*k,260*k,76*k,'小狗换装',()=>awards=false,awards?white:ink,30*k);
    button(b.cx+125*k,b.top+48*k,180*k,76*k,'成就',()=>awards=true,awards?ink:white,30*k);
    if(awards){
      const rows=[['闯关达人',r.clearedLevels.length,6],['连踩解锁小白',r.bestCombo,5],['无尽长跑',r.endlessBest,100],
        ['百次跳跃',r.jumps,100],['失败重开',r.restarts,5],['全精准通关',r.flawless,1],
        ['无尽得分',r.endlessScore,3000],['精准解锁柠檬狗',r.bestPerfect,3],['解锁换装',r.unlockedSkins.length,6]];
      const cw=b.width/3,ch=(b.height-110*k)/3;
      rows.forEach(([name,n,goal],i)=>{
        const x=b.left+cw*(i%3+.5),y=b.top+110*k+ch*(Math.floor(i/3)+.5);
        box(x-cw/2+9*k,y-ch/2+7*k,cw-18*k,ch-14*k,22*k,n>=goal?mint:white);
        label(name,x,y-21*k,32*k);label((n>=goal?'已达成  ':'')+n+' / '+goal,x,y+23*k,26*k);
      });
      return;
    }
    const stats=[['默认',1,1],['连踩',r.bestCombo,5],['第1关',r.levelProgress.morning,40],
      ['挑战',r.totalAttempts,5],['精准解锁柠檬狗',r.bestPerfect,3],['通关',r.clearedLevels.length,1]];
    const cw=b.width/3,ch=(b.height-110*k)/2;
    SKINS.forEach((s,i)=>{
      const x=b.left+cw*(i%3+.5),y=b.top+110*k+ch*(Math.floor(i/3)+.5);
      const on=game.selectedSkinId()===s.id,ok=game.isUnlocked(s.id);
      const [title,n,total]=stats[i];
      const f=Math.min(1,n/total);
      const w=cw-20*k,h=ch-16*k;
      box(x-w/2,y-h/2,w,h,28*k,on?mint:ok?white:'#ffffffb8');
      const tx=x+w*.135;
      drawDog(ctx,s.id,x-w*.31,y+h*.26,Math.min(h*.56,w*.29),{noShadow:true});
      label(s.name,tx,y-h*.25,31*k);
      label(i?title+' '+Math.min(n,total)+'/'+total+(i===2?'%':''):title,tx,y,25*k);
      if(ok){
        label(on?'穿着中':'点击换装',tx,y+h*.26,25*k,on?ink:'#007b68');
        buttons.push({x,y,w,h,action:()=>game.selectSkin(s.id)});
      }else{
        box(tx-w*.22,y+h*.24,w*.44,10*k,5*k,'#dad8d8');
        if(f)box(tx-w*.22,y+h*.24,w*.44*f,10*k,5*k,'#159c8a');
      }
    });
  }

  function render(c){
    ctx=c;buttons=[];app.applyDesignTransform(c);
    const b=app.box||app.safe,v=app.viewport;
    const k=Math.min(b.width/1230,b.height/550);
    const r=game.run,l=LEVELS[game.levelIndex],heights=courses[game.levelIndex];
    const playing=game.mode==='playing',lobby=game.mode==='lobby';
    const clock=r?(r.paused?r.pausedAt:r.fail?r.fail.at:r.clearedAt||performance.now()):0;
    const t=r?Math.max(0,Math.min(r.total,position(r,clock))):0;
    const i=Math.floor(t),u=t-i,beat=r?.beats[i];
    const d=Math.min(b.width/8.6,b.height*(lobby ? .297:.245)),x=b.left+b.width*.19;
    const base=b.bottom-b.height*.19;
    background(v,base,d,t);
    if(settings){wardrobe(b,k);return}
    const height=j=>lobby?0:r?.infinite?r.beats[j-1]?.height||0:heights[j]||0;
    const top=j=>base-height(j)*d*.38;
    const px=j=>x+(j-t)*d;
    const bounce=Math.sin(pi*clamp(u/.19));
    const pulse=.5+.5*Math.cos(2*pi*t);
    const next=[i,i+1].find(j=>r?.beats[j]&&r.beats[j].type!=='safe'&&r.beats[j].state==='pending'&&(j===i||!beat||beat.type==='safe'||u>.32));
    const active=playing&&!r.paused;
    const focus=active?next:undefined;
    for(let j=Math.max(-3,i-5);j<=Math.min(i+17,r?.total??heights.length-1);j++){
      const a=px(j),land=j===i,done=j<=i,mark=focus===j-1;
      const y=top(j)+(land?bounce*d*.044:0),w=.74*d;
      const cap=done?mint:mark?gold:white;
      const bottom=v.bottom-y+2;
      box(a-w/2,y,w,bottom,0,ink);
      box(a-w*.39,y,w*.17,bottom,0,'#383957');
      box(a+w*.28,y,w*.15,bottom,0,'#181a30');
      dot(a,y+d*.1,w/2,ink,d*.116);
      dot(a,y+.065*d,w*.485,done?'#0caa94':mark?'#ef844e':'#adb0c8',d*.096);
      dot(a,y,w*.5,ink,d*.122);dot(a,y,w*.465,cap,d*.092);
      if(done&&j>=0)drawPaw(ctx,a,y+.31*d,d*.28,mint,-.15,.94);
      if(mark){
        const rad=d*(.24+pulse*.13);
        ctx.strokeStyle='#ff7944';ctx.lineWidth=5*k;
        ctx.beginPath();ctx.arc(a,y-.32*d,rad,0,2*pi);ctx.stroke();
        dot(a,y-.32*d,d*.083,'#ff7742');
      }
      const kind=(r?r.beats:l.chart)[j]?.type;
      if(!lobby&&(kind==='spike'||kind==='pit')){
        const mid=a+d/2,sy=Math.min(top(j),top(j+1));
        const tip=sy-d*.52;
        poly(ink,mid-d*.205,sy+.13*d,mid,tip,mid+d*.205,sy+.13*d);
        poly(red,mid-d*.159,sy+.09*d,mid,tip+.091*d,mid+d*.159,sy+.09*d);
        poly('#ff9290',mid-d*.13,sy+.035*d,mid,tip+.13*d,mid,sy+.035*d);
        if(active && j<=i+2 && !(j===i && beat?.state!=='pending'))label('!',mid,tip-.14*d,d*.25,'#df2f51');
      }
    }
    // 前 10% 留给落地回弹，角色与柱顶保持同一水平坐标。
    const f=clamp((u-.10)/.90),arc=4*f*(1-f);
    const high=beat&&beat.state!=='pending';
    const lift=high?clamp((u-Math.max(.1,beat.jumpAt))/(1-Math.max(.1,beat.jumpAt))):0;
    const rise=.235*arc+.71*4*lift*(1-lift);
    const dogY=top(i)+(top(i+1)-top(i))*(height(i+1)>height(i)&&!high?0:f)-d*rise+bounce*d*.044;
    const dogX=x+(f-u)*d;
    if(active&&u<.43){
      ctx.strokeStyle='rgba(10,162,150,'+(1-u/.43)+')';ctx.lineWidth=5*k;
      ctx.beginPath();ctx.ellipse(px(i),top(i),d*(.37+u),d*(.14+u/3),0,0,pi*2);ctx.stroke();
      for(let q of [-1,1])for(let z=1;z<=3;z++)
        dot(px(i)+q*d*(.21+u*z*.36),top(i)-d*Math.sin(u*7)*z*.075,d*.031*(1-u/.43),ink);
    }
    const skin=game.selectedSkinId();
    const combo=r?.combo||0;
    const expression=r?.fail?'fail':combo>=8?'star':combo>=3?'smile':'idle';
    drawDog(ctx,skin,dogX,dogY,d*(lobby?1.1:.78),{
      mood:skin==='jimao'||skin==='xiaobai'?expression:'idle',pulse,
      noShadow:true,air:high&&lift>.09&&lift<.91?1:0,scaleY:1-.075*bounce,scaleX:1+.04*bounce
    });

    const cy=b.top+49*k;
    if(lobby){
      label('永不言弃',b.cx,b.top+105*k,86*k);
      label(app.turned?'横屏玩  ·  轻点跳高':'小狗版  /  自动前进  ·  轻点跳高',b.cx,b.top+183*k,32*k);
      button(b.right-86*k,cy,164*k,76*k,'设置',()=>{settings=true;awards=false},white);
      button(b.cx-122*k,b.top+272*k,268*k,92*k,'开始挑战',()=>start(game.levelIndex),ink,36*k);
      button(b.cx+154*k,b.top+272*k,240*k,92*k,'无尽模式',()=>start(game.levelIndex,true),mint,34*k);
      button(b.left+135*k,cy,260*k,76*k,l.shortName,()=>game.levelIndex=(game.levelIndex+1)%LEVELS.length,white,27*k);

      return;
    }
    if(active){
      if(r.infinite){
        label('无尽  '+r.passed+' 柱    '+r.score+' 分    '+Math.round(60000/r.periodMs)+' BPM',b.cx,cy,32*k);
      }else{
      const w=b.width*.45;
      box(b.cx-w/2,cy-10*k,w,20*k,10*k,'#ffffffbb');
      if(t>0)box(b.cx-w/2,cy-10*k,Math.max(12*k,w*t/r.total),20*k,10*k,ink);
      dot(b.cx-w/2+w*t/r.total,cy,14*k,ink);
      label(r.progress+'%',b.cx+w/2+62*k,cy,30*k);
      label(l.no+' / '+LEVELS.length,b.left+60*k,cy,28*k);}
      button(b.right-68*k,cy,130*k,74*k,'暂停',()=>{game.pauseRun(performance.now(),'manual');Sound.pauseBgm(false)},white,29*k);
      let guide='';
      if(focus!=null){
        const h=r.beats[focus].type;
        guide=h==='step'?(height(focus)?'再点一下':'轻点跳上'):'点一下跨过！';
      }else if(t<2)guide='自动踩点前进';
      else if(r.beats[i+1] && r.beats[i+1].state!=='pending')guide='好！';
      else if(high)guide=beat.state==='perfect'?'精准！':'好！';
      else if(height(i)>0&&i<14)guide='下阶不用点';
      else if(r.lastJudgeAt&&t-r.lastJudgeAt<.63)guide=r.lastJudgeGrade==='perfect'?'精准！':'好！';
      if(guide){
        const gx=b.cx+65*k,gy=b.top+136*k;
        box(gx-168*k,gy-42*k,336*k,84*k,42*k,focus!=null?gold:ink);
        label(guide,gx,gy,39*k,focus!=null?ink:white);
      }
      return;
    }
    const pause=r.paused,clear=game.mode==='clear';
    const title=pause?'暂停':r.infinite?'无尽挑战结束':clear?'通关！':r.fail.reason==='step'?'高台前轻点跳上':'红刺前轻点跨过';
    box(b.cx-392*k,b.top+20*k,784*k,384*k,42*k,'#fffefaee');
    label(title,b.cx,b.top+95*k,60*k);
    label(r.infinite?'本局 '+r.passed+' 柱  '+r.score+' 分    最佳 '+game.record.endlessBest+' 柱  '+game.record.endlessScore+' 分':'进度 '+r.progress+'%   /   得分 '+r.score+'   /   最高 '+game.record.bestScore,b.cx,b.top+178*k,30*k);
    button(b.cx-117*k,b.top+284*k,320*k,96*k,pause?'继续挑战':clear&&l.no<LEVELS.length?'下一关':'再来一次',()=>{
      if(pause){game.resumeRun(performance.now());Sound.resumeBgm()}
      else start(clear&&l.no<LEVELS.length?l.no:game.levelIndex,r.infinite);
    });
    if(!pause)label('点赞支持作者哦',b.cx,b.top+368*k,27*k,'#73546a');
    button(b.cx+166*k,b.top+284*k,190*k,96*k,'返回',()=>{Sound.stopBgm();game.enterLobby()},white);
  }
  return {
    mount(a){app=a},unmount(){press=null},cancelPress(){press=null},
    update(){game.update(performance.now());events();return true},
    render,
    onPointer(type,p,e){
      if(e.isPrimary===false)return;
      if(type==='pointercancel'){press=null;return}
      if(type==='pointerdown'){
        if(!app.isPointInteractive(p))return;
        if(feed)press={...p,time:performance.now()};
        else input(p);
      }else if(type==='pointerup'&&press){
        const down=press;press=null;
        if(performance.now()-down.time<420&&Math.hypot(p.x-down.x,p.y-down.y)<32&&app.isPointInteractive(p))input(p);
      }else if(press&&Math.hypot(p.x-press.x,p.y-press.y)>=32)press=null;
    }
  };
}

