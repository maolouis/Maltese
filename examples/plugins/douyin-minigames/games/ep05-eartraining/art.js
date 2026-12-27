import {SKINS,SKIN_BY_ID,stages,drawQuestion,deck} from './music.js';

const ink='#173e38', green='#007d65', mid='#516f67', paper='#faf8ef', gold='#ffce65';
const images={};
function load(app){
 for(const skin of SKINS){
  const img=new Image();
  img.onload=()=>{images[skin.id]=img;app.invalidate();};
  img.src='host'+skin.file+'.png';
 }
}
export function challenge(feed){
 let app,level=0,index=0,right=0,score=0,streak=0,heard=false,pick=-1;
 let hints=1,clue='';
 function hint(){
  if(!hints||pick>=0)return;
  if(!heard){notice='先点波纹听题哦';return;}
  hints--;
  const [name,desc]=q.choices[q.answer];
  const guide={
   '大二度':'像顺着音阶向上走一步','纯八度':'同一个音名，换到更高一层',
   '大三和弦':'听中间的音，色彩偏亮','小三和弦':'听中间的音，色彩偏暗',
   '1564':'开头是主和弦，最后停在四级','1645':'第二个和弦偏暗，最后停在五级',
   '4536251':'从四级出发，最后回家','卡农进行':'先听开头四个根音 1 5 6 3',
   '王道进行':'前两步从四级走到五级','小四级借用':'同一个根音上，明亮转暗',
   '回转进行':'听后半段，从二级走向五级','大调终止':'最后落在明亮的主和弦',
   '小调终止':'最后落在偏暗的主和弦','副属回转':'听第二个和弦，六级变成属七',
   '连续解决':'从三级属七开始，最后回到主音',
   '大七':'最高音离上方根音只差半音','小七':'小三和弦上叠加小七度','属七':'大三和弦上叠加小七度',
   '减七':'听一层层等距的小三度','挂四':'三音被四音替代，悬着没落下'
  };
  clue=guide[name]||('注意听：'+desc);
 }
 let order=[],baseline=0,q,phase='quiz',wardrobe=false,hits=[],armed=-1,clock=0,notice='';
 function next(){
  app.audio.stop();
  if(index===0||feed)order=deck(level);
  q=drawQuestion(level,order[feed?0:index]);
  if(index===0)hints=1;
  clue='';heard=false;pick=-1;notice='';phase='quiz';
 }
 function listen(){
  app.store.setMuted(false);
  notice='';
  heard=app.audio.play(q.sound,{onEnd:()=>app.invalidate(),onError:()=>{heard=false;notice='再点一次听题';app.invalidate();}});
 }
 function answer(i){
  if(!heard){notice='先点波纹听题哦';return;}
  app.audio.stop();
  pick=i;
  const ok=i===q.answer;
  app.audio.playSfx(ok?'correct':'wrong');
  if(ok){
   right++;score+=20+level*5;streak++;
   if(!feed){
    const fresh=app.store.recordCorrect('challenge',score,streak);
    if(fresh.length)notice='解锁了'+SKIN_BY_ID[fresh[0]].name;
   }
  }else streak=0;
  if(!feed){
   const [,count,goal]=stages[level];
   if(right+count-index-1<goal)phase='fail';
   else if(index+1===count){app.store.pass(level+1);phase=level===stages.length-1?'win':'pass';}
  }
 }
 function render(c){
  hits=[];
  c.setTransform(1,0,0,1,0,0);
  c.fillStyle=paper;c.fillRect(0,0,app.canvas.width,app.canvas.height);
  app.applyDesignTransform(c);
  const b=app.box,x=(b.left+b.right)/2,w=Math.min(660,b.right-b.left-26);
  const h=Math.min(b.bottom-b.top-26,1220),top=(b.bottom+b.top-h)/2;
  const y=f=>top+f*h;
  const unit=Math.min(w/620,h/930);
  const store=app.store;
  function rect(cx,cy,width,height,r,color){
   const l=cx-width/2,t=cy-height/2;
   c.fillStyle=color;c.beginPath();
   c.moveTo(l+r,t);c.arcTo(l+width,t,l+width,t+height,r);
   c.arcTo(l+width,t+height,l,t+height,r);c.arcTo(l,t+height,l,t,r);c.arcTo(l,t,l+width,t,r);c.fill();
  }
  function label(str,cx,cy,size,color=ink,max=w,bold=true){
   c.font=(bold?'bold ':'')+Math.round(size*unit)+'px '+(bold?app.fontBold:app.font);
   c.textAlign='center';c.textBaseline='middle';c.fillStyle=color;
   c.fillText(str,cx,cy,max);
  }
  function dog(id,cx,cy,size){
   const im=images[id];if(!im)return;
   const k=size/Math.max(im.width,im.height);
   c.drawImage(im,cx-im.width*k/2,cy-im.height*k/2,im.width*k,im.height*k);
  }
  function hit(cx,cy,width,height,action){
   hits.push({cx,cy,width,height,action});
  }
  function button(str,f,action){
   const ht=Math.min(112,h*.115);
   rect(x,y(f),w*.86,ht,ht/2,green);
   label(str,x,y(f),36,'white',w*.78);hit(x,y(f),w*.86,Math.max(ht,88),action);
  }
  const [title,count,goal]=stages[level];
  if(wardrobe){
   label('设置  /  成就皮肤',x,y(.05),36);
   SKINS.forEach((skin,i)=>{
    const cx=x+(i%2?1:-1)*w*.25,cy=y(.205+.19*Math.floor(i/2));
    const open=store.hasSkin(skin.id);
    rect(cx,cy,w*.47,h*.17,22,store.selectedSkin===skin.id?'#bcead7':'white');
    dog(skin.id,cx,cy-h*.038,h*.084);
    label(skin.name,cx,cy+h*.021,25,ink,w*.43);
    const status=open?(store.selectedSkin===skin.id?'已穿戴':'点击穿戴'):
     (skin.stat==='cleared'?'通关'+skin.hint:skin.hint)+'  '+store[skin.stat]+'/'+skin.target;
    label(status,cx,cy+h*.058,21,open?green:mid,w*.43,false);
    hit(cx,cy,w*.47,h*.17,()=>{if(open){store.selectSkin(skin.id);wardrobe=false;}});
   });
   button('返回答题',.944,()=>{wardrobe=false;});return;
  }
  if(phase!=='quiz'){
   const fail=phase==='fail',pass=phase==='pass';
   rect(x,y(.5),w,h*.84,44,'#e5e9dc');
   rect(x,y(.493),w,h*.84,44,'white');
   label('第 '+(level+1)+' 关  /  '+title,x,y(.15),30,mid);
   dog(store.selectedSkin,x,y(.30),h*.19);
   label(fail?'挑战失败':pass?'本关通过':'六关全过！',x,y(.465),59,fail?'#b74330':green);
   label('答对 '+right+' 题   ·   过关需要 '+goal+' 题',x,y(.55),31);
   label('本题答案  '+q.choices[q.answer][0],x,y(.617),29,mid);
   label('得分 '+score+'    最高 '+store.bestScore,x,y(.70),32,green);
   label('点赞支持小鸡毛呀',x,y(.955),26,mid,w*.8,false);
   button(pass?'进入下一关':fail?'重试本关':'再来一轮',.81,()=>{
    if(pass){level++;baseline=score;}
    else if(fail){score=baseline;streak=0;}
    else level=baseline=score=streak=0;
    index=right=0;next();
   });return;
  }
  label(feed?'听音挑战  /  试玩':'第 '+(level+1)+' 关  /  共 6 关',x-w*.29,y(.055),30,green,w*.41);
  if(feed)label('听音程',x+w*.31,y(.055),29,mid);
  else{
   rect(x+w*.34,y(.055),w*.24,76*unit,38*unit,'#e3eee6');
   label('设置',x+w*.34,y(.055),28,ink);
   hit(x+w*.34,y(.055),w*.24,92,()=>{app.audio.stop();wardrobe=true;});
  }
  if(!feed)for(let i=0;i<count;i++){
   rect(x+w*.92*((i+.5)/count-.5),y(.128),w*.92/count-8,12,6,
     i<index?green:i===index?gold:'#dfe4da');
  }
  label(q.prompt,x,y(.21),50,ink,w*.98);
  label(feed?'小鸡毛的乐理听音挑战':title+'   ·   已对 '+right+' 题，答对 '+goal+' 题过关',x,y(.278),28,mid,w*.96,false);
  const playing=app.audio.isPlaying(),cy=y(.472),cx=x+w*.215;
  const partner=store.selectedSkin==='xiaobai'?'classic':'xiaobai';
  dog(partner,x-w*.394,cy+h*.034,Math.min(h*.146,w*.20));
  dog(store.selectedSkin,x-w*.155,cy,Math.min(h*.209,w*.252));
  const radius=Math.min(h*.112,w*.171);
  for(let j=2;j>=0;j--){
   const r=radius*(1+j*(.15+(playing?.043*Math.sin(clock*8):0)));
   rect(cx,cy,r*2,r*2,r,['#007d65','#b6e8d3','#def1e4'][j]);
  }
  [23,49,73,38,59,32,19].forEach((v,i)=>{
   const a=v*(playing?.78+.28*Math.sin(clock*12+i):.83)*radius/100;
   rect(cx+(i-3)*radius*.154,cy-radius*.19,radius*.085,a,radius*.04,'white');
  });
  label(playing?'播放中':heard?'再听':'听题',cx,cy+radius*.42,30,'white',radius*1.45);
  hit(cx,cy,radius*2.5,radius*2.5,listen);
  const answered=pick>=0,n=q.choices.length;
  const message=answered?(pick===q.answer?'答对啦！':'答案是 '+q.choices[q.answer][0]):notice||clue;
  label(message||(heard?'选出你听到的答案':'点波纹听题，可重复播放'),x,y(.652),28,answered&&pick!==q.answer?'#ac402c':mid,w*.96);
  const cw=w/n-12,ch=h*.167;
  q.choices.forEach(([name,hint],i)=>{
   const a=x+(i-(n-1)/2)*w/n,yy=y(.785);
   const correct=answered&&i===q.answer,bad=answered&&!correct&&pick===i;
   rect(a,yy+6,cw,ch,25,correct?green:bad?'#cd7565':'#d7dfd4');
   rect(a,yy,cw,ch,25,correct?'#bcf2d9':bad?'#ffe0d6':'white');
   label(name,a,yy-ch*.13,n===2?38:31,ink,cw*.9);
   label(hint,a,yy+ch*.18,25,mid,cw*.88,false);
   if(!answered)hit(a,yy,cw,ch,()=>answer(i));
  });
  if(answered)button(feed?'再试一题':notice?notice+' · 下一题':'下一题',.94,()=>{index++;next();});
  else if(!feed){
   label('得分 '+score+'    ·    最高 '+store.bestScore,x-w*.165,y(.946),26,mid,w*.60);
   const bx=x+w*.325,by=y(.946),bh=h*.09;
   rect(bx,by,w*.30,bh,bh/2,hints?'#ffdf94':'#e5e9dc');
   label(hints?'提示 ×1':'提示已用',bx,by,27,hints?ink:mid,w*.27);
   if(hints)hit(bx,by,w*.30,bh,hint);
  }
  else label('戴上耳机，试试你的耳朵',x,y(.946),26,mid);
 }
 function locate(p){
  return hits.findIndex(r=>Math.abs(p.x-r.cx)<=r.width/2&&Math.abs(p.y-r.cy)<=r.height/2);
 }
 return {
  mount(a){app=a;if(!q){load(a);next();}},
  unmount(){armed=-1;app.audio.stop();},
  cancelPress(){armed=-1;},
  update(dt){clock+=dt;return app.audio.isPlaying();},
  render,
  onPointer(type,p){
   if(type==='pointerdown'){app.audio.unlock();armed=locate(p);}
   if(type==='pointercancel')armed=-1;
   if(type==='pointerup'){
    const i=armed;armed=-1;
    if(i>=0&&locate(p)===i)hits[i].action();app.invalidate();
   }
  }
 };
}
