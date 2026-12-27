import {lines,env} from './voice.js'
const dog=new Image();dog.src='pup.png'
const ink='#573120',paper='#fff9e9',red='#cb492e',green='#267267',sin=Math.sin
const modes=['奶音','高音','大叔','困困'],toys=['骨头','牛奶','网球','口哨','关灯'],skins=['原装','蝴蝶结','小皇冠']
const say=['再摸摸嘛','我的脸要变成团子啦','哈哈哈，快住爪','耳朵痒痒的','抱我上去嘛','我就吃最后一块','还要一杯！','接住啦！','谁在叫我呀','晚安，梦里见','早呀，抱一下','我就眯一会儿']
export function room(detail){
 let player=null,app,S,c,t=0,start=-10,id=-1,clip='',audio=null,sleep=false,panel='',page=0,line=0,like=0,hits=[],next=12
 let X,Y,K
 function stop(){if(audio){audio.pause();audio=null}}
 function act(i){
  if(sleep&&i!==10)return
  stop();id=i;start=t;next=t+13;sleep=i===9
  clip=i===12?String(line+S.mode*12):'f'+i
  if(!player)player=new Audio();audio=player;audio.src='audio/'+clip+'.mp3';audio.currentTime=0;audio.loop=sleep
  const play=audio.play();if(play)play.catch(()=>{})
  if(i!==11){S.count++;S.changed();if([3,10].includes(S.count)||S.count%20===0)like=t+2.6}
 }
 function oval(x,y,w,h,color){c.fillStyle=color;c.beginPath();c.ellipse(x,y,w,h,0,0,Math.PI*2);c.fill()}
 function box(x,y,w,h,r,color){c.fillStyle=color;c.beginPath();c.roundRect(x-w/2,y-h/2,w,h,r);c.fill()}
 function stroke(a,b,x,y,w,color){c.strokeStyle=color;c.lineWidth=w;c.lineCap='round';c.beginPath();c.moveTo(a,b);c.lineTo(x,y);c.stroke()}
 function txt(s,x,y,n,color=ink,w=650){
  c.font='bold '+n+'px '+app.font;c.fillStyle=color;c.textAlign='center';c.textBaseline='middle';c.fillText(s,x,y,w)
 }
 function tap(x,y,w,h,f){hits.push({x,y,w,h,f})}
 function btn(s,x,y,w,h,f,bg=paper,fg=ink,n=28){
  box(x,y+6,w,h,Math.min(h/2,30),'#71351445');box(x,y,w,h,Math.min(h/2,30),bg);txt(s,x,y,n,fg,w-16);tap(x,y,w,h,f)
 }
 function heart(x,y,z){
  c.save();c.translate(x,y);c.scale(z,z);c.fillStyle='#f05755';c.beginPath();c.moveTo(0,16);c.bezierCurveTo(-46,-10,-10,-28,0,-11);c.bezierCurveTo(10,-28,46,-10,0,16);c.fill();c.restore()
 }
 function prop(i,x,y,z){
  c.save();c.translate(x,y);c.scale(z,z)
  if(i===0){c.rotate(-.48);box(0,0,56,21,6,'#d58937');for(const k of [-1,1])for(const j of [-1,1])oval(k*24,j*8,11,11,'#d58937');for(let k=-1;k<=1;k++)oval(k*10,0,2,2,ink)}
  if(i===1){box(0,3,37,49,9,'#78bcd9');box(0,-19,23,15,4,'#82bcde');box(0,-25,28,8,4,red);box(0,5,30,35,6,'#fff');heart(0,6,.44)}
  if(i===2){oval(0,0,27,27,'#8cac32');oval(-3,-4,23,22,'#b6d544');for(const k of [-1,1]){c.beginPath();c.arc(k*33,0,23,k>0?2.1:-1.05,k>0?4.19:1.05);c.strokeStyle=paper;c.lineWidth=4;c.stroke()}}
  if(i===3){c.rotate(-.4);box(9,-6,52,18,5,'#e85e46');oval(-9,2,22,22,'#eb6245');oval(-9,2,10,10,'#a73325');box(12,-13,10,5,2,ink)}
  if(i===4){box(0,17,32,8,4,ink);stroke(0,1,0,16,6,ink);oval(0,1,10,10,'#ffbc24');box(0,-10,42,27,9,sleep?'#f9b436':'#ff864b')}
  c.restore()
 }
 function background(){
  const g=c.createLinearGradient(0,-180,0,760);g.addColorStop(0,'#ffe3af');g.addColorStop(1,'#efa46b')
  box(340,300,4000,4000,0,g)
  for(let j=-12;j<22;j++)stroke(j*54,-800,j*54,680,16,'#fff8dd29')
  box(340,715,2600,88,0,'#b66c46');box(340,685,2600,26,0,'#ffdc9f')
  box(340,1480,3000,1500,0,'#d68754')
  for(let j=0;j<13;j++){let y=732+87*j;stroke(-800,y,1400,y,4,'#b86a47');stroke(-800,y+5,1400,y+5,4,'#f5ab70');for(let k=-4;k<5;k++)stroke(k*276+125*(j%2),y,k*276+125*(j%2),y+86,3,'#bd7149')}
  box(84,378,330,410,45,'#b56944');box(84,369,320,408,41,paper);box(84,367,290,377,32,sleep?'#445080':'#9bd7de')
  oval(119,322,41,41,'#fff4b7')
  for(let j=0;j<6;j++)oval(j*57-80,502+20*sin(j*7),57,52,j%2?'#a9cc78':'#83b982')
  box(84,368,15,394,5,paper);box(84,389,300,14,5,paper);box(84,566,364,24,9,paper)
  for(let j=0;j<4;j++)box(224+j*20,344,37,463-j*9,18,j%2?'#ed8a66':'#ffab80')
  if(!sleep){c.fillStyle='#fff5b439';c.beginPath();c.moveTo(-70,574);c.lineTo(205,574);c.lineTo(770,965);c.lineTo(320,965);c.fill()}
  for(let x of [558,720])stroke(x,625,x,760,21,ink)
  box(639,610,232,47,16,'#984e32');box(639,591,248,26,10,'#ffc085')
  prop(4,610,508,3)
  oval(610,478,133,130,'#ffec882d')
  oval(65,747,187,66,'#b45237');oval(65,724,187,72,'#e66c47');oval(65,717,154,43,'#ffcf9d');box(65,753,300,53,26,'#ff926b')
  oval(340,819,402,122,'#ac5942');oval(340,809,402,122,'#409b8e');oval(340,809,376,108,'#9bddbb');oval(340,809,362,100,'#5ab49c')
  if(sleep){box(340,400,4000,4000,0,'#241e53ac');const a=c.createRadialGradient(610,478,5,610,478,355);a.addColorStop(0,'#ffda79');a.addColorStop(1,'#ffb63300');oval(610,478,355,355,a)}
 }
 function pup(i,u,m){
  const laugh=i===2,bounce=laugh?Math.abs(sin(u*14))*23:i===4||i===7?Math.max(0,sin(Math.min(1,u*1.5)*Math.PI))*98:0
  oval(340,812,197,31,'#4b341c47')
  c.save();c.translate(340+(i===1?sin(u*40)*10:0),810-bounce);c.scale(1.36,1.36*(sleep?.89:.995+.009*sin(t*3)+m*.002));c.translate(-200,-400)
  const fur='#e3a749'
  c.save();c.translate(288,322);c.rotate(.6*sin(t*7));stroke(0,0,61,-29,29,fur);oval(62,-29,16,16,'#f7c572');c.restore()
  if(!dog.naturalWidth){c.restore();return}
  function slice(x,y,w,h,px=0,py=0,ang=0,dy=0){
   c.save();c.translate(px,py+dy);c.rotate(ang);c.translate(-px,-py)
   c.drawImage(dog,x*dog.naturalWidth/400,y*dog.naturalHeight/400,w*dog.naturalWidth/400,h*dog.naturalHeight/400,x,y,w,h);c.restore()
  }
  slice(0,216,400,112)
  for(let k of [-1,1])slice(k<0?0:200,328,200,72,200+k*61,328,laugh?k*.07*sin(u*13):0,laugh?-8*(1+k*sin(u*13)):0)
  oval(200,211,97,12,'#ecac58');c.save();c.translate(200,225);c.rotate(i===8?-.085:i===3?.12*sin(u*8):sleep?.065:.026*sin(t*2));c.translate(-200,-225)
  const raised=i===3||i===8
  if(!raised){slice(0,0,400,222)}else{c.save();c.beginPath();c.ellipse(200,132,147,110,0,0,Math.PI*2);c.clip();slice(0,64,400,150);c.restore()
  c.save();c.beginPath();c.moveTo(0,0);c.lineTo(400,0);c.lineTo(400,raised?36:205);c.lineTo(raised?306:360,raised?36:205);c.lineTo(338,149);c.lineTo(315,203);c.lineTo(280,220);c.lineTo(120,220);c.lineTo(85,203);c.lineTo(62,149);c.lineTo(raised?94:40,raised?36:205);c.lineTo(0,raised?36:205);c.clip();slice(0,0,400,220);c.restore()}
  if(raised)for(let k of [-1,1]){
   c.save();c.translate(200+k*119,79);c.rotate(-k*(i===8?.93:.28*(1+sin(u*15))));c.scale(k,1)
   c.beginPath();c.ellipse(25,35,34,65,-.44,0,Math.PI*2);c.clip();c.drawImage(dog,dog.naturalWidth*.70,0,dog.naturalWidth*.30,dog.naturalHeight*.45,-51,-80,120,180);c.restore()
  }
  for(let k of [-1,1]){
   const ex=200+k*42
   if(sleep||laugh||i===0||i===11||t%3.9<.14){oval(ex,150,14,13,'#f2bf71');stroke(ex-10,149,ex,153,5,'#371f19');stroke(ex,153,ex+10,149,5,'#371f19')}
   if(i===1)stroke(ex-k*10,126,ex+k*9,135,5,ink)
   oval(200+k*70,174,16,8,i===3?'#ef7965':'#f1916a88')
  }
  if(m||laugh||i===11){const h=laugh?22:i===11?16:4+m*2;oval(199,183+h*.54,18,h,'#421d19');oval(199,184+h,13,h*.42,'#fa8174')}
  if(i===6)oval(201+18*sin(u*8),189,10,11,'#ff8983')
  if(S.skin===2){c.fillStyle='#ffa613';c.beginPath();c.moveTo(155,36);for(let j=0;j<5;j++)c.lineTo(150+25*j,j%2?14:-17);c.lineTo(245,36);c.fill();oval(200,18,8,8,red)}
  c.restore()
  if(S.skin===1){for(const k of [-1,1])oval(200+k*24,232,24,19,green);oval(200,232,13,13,'#7dd8ae')}
  if(laugh){for(const k of [-1,1]){c.save();c.translate(200+k*106,289+k*7*sin(u*13));c.rotate(-k*.23);c.beginPath();c.ellipse(0,0,65,31,0,0,Math.PI*2);c.clip();c.drawImage(dog,176,485,230,106,-66,-33,132,66);c.restore()}}
  
  c.restore()
  if(i===0||i===3)for(let j=0;j<6;j++)heart(130+j*84,388-((u*130+j*60)%156),.75+.27*sin(t*7+j))
  if(i===5||i===6){prop(i-5,340,588-44*Math.abs(sin(u*6)),2);if(i===5)for(let j=0;j<12;j++)oval(340+sin(j*13)*90,549+(u*260+j*61)%164,6,5,'#c87631')}
  if(i===7)prop(2,96+244*Math.min(1,u),744-218*Math.abs(sin(Math.min(1,u)*4)),1.8)
  if(sleep)txt('Z z z',536,341+12*sin(t*3),50,paper)
 }
 function render(ctx){
  c=ctx;app.applyDesignTransform(c);const b=app.box||app.safe
  K=Math.min((b.right-b.left)/680,(b.bottom-b.top)/1150)
  X=(b.left+b.right)/2-340*K;Y=(b.top+b.bottom)/2-575*K
  c.translate(X,Y);c.scale(K,K);hits=[]
  const u=t-start,level=env[clip]||[],i=sleep||u<Math.max(1.85,level.length*.04+.18)?id:-1
  const m=i>=0&&!sleep?level[Math.floor((audio?audio.currentTime:u)*25)]||0:0
  background();pup(i,u,m)
  if(detail){
   btn('设置',76,56,128,86,()=>{panel='settings'})
   btn(sleep?'开灯':'学说话',565,56,201,86,()=>{if(sleep)act(10);else panel='talk'},red,paper,35)
   txt('亲密度  '+S.count,298,56,30,sleep?paper:ink,235)
  }else{
   txt('会说话的小金毛',340,65,76,ink,660)
  }
  const phrase=i===12?lines[line]:i>=0?say[i]:detail?'摸摸头，或者挠挠我的肚皮':'我不想上班，我想上沙发'
  box(340,182,636,102,48,'#a25c3540');box(340,175,636,102,48,paper)
  c.fillStyle=paper;c.beginPath();c.moveTo(300,212);c.lineTo(329,252);c.lineTo(354,212);c.fill()
  txt(phrase,340,173,37,ink,582)
  tap(340,540,551,562,(x,y)=>{if(sleep)act(10);else act(y>712?4:y>572?2:Math.abs(x-340)>160?3:y<423?0:1)})
  if(detail){
   if(like>t){box(340,877,388,61,30,green);txt('点赞支持小鸡毛呀',340,876,29,paper)}
   for(let j=0;j<5;j++){
    const x=78+131*j
    btn('',x,993,118,144,()=>act(sleep?10:j+5),j===4?'#ffe194':paper)
    prop(j,x,965,1.2);txt(sleep&&j===4?'开灯':toys[j],x,1030,27)
   }
   txt(sleep?'轻轻碰我就能叫醒我':'点学说话，听我用四种声音复读',340,1116,27,paper)
  }else{
   btn('听我说句话',340,958,486,108,()=>{line=2;act(12)},red,paper,40)
   txt('摸摸头  ·  揉耳朵  ·  挠肚皮',340,1062,32,ink)
  }
  if(!panel)return
  hits=[];box(340,575,4000,4000,0,'#331c1677');box(340,575,670,1088,55,'#fff0d7')
  btn('关闭',579,121,139,90,()=>panel='')
  if(panel==='talk'){
   txt('选一句让我学',218,121,42)
   modes.forEach((s,j)=>btn(s,103+j*158,255,146,98,()=>{S.mode=j;S.voiced=true;S.changed()},S.mode===j?green:paper,S.mode===j?paper:ink))
   lines.slice(page*4,page*4+4).forEach((s,j)=>btn(s,340,411+j*145,600,119,()=>{line=page*4+j;panel='';act(12)},paper,ink,32))
   btn('上一页',154,1006,221,101,()=>page=(page+2)%3);txt((page+1)+' / 3',340,1006,31);btn('下一页',526,1006,221,101,()=>page=(page+1)%3)
  }else{
   txt('成就装扮',199,121,46);txt('每次互动，亲密度加一',340,255,34,green)
   skins.forEach((s,j)=>{const need=[0,3,10][j],can=S.count>=need;btn(s+'    '+(S.skin===j?'穿戴中':can?'穿上':'还差 '+(need-S.count)+' 次'),340,420+175*j,590,127,()=>{if(can){S.skin=j;S.dressed=true;S.changed();panel=''}},S.skin===j?green:paper,S.skin===j?paper:ink,35)})
   txt('当前亲密度  '+S.count,340,976,34)
  }
 }
 return {mount(a){app=a;S=a.store},unmount:stop,cancelPress:stop,render,
 update(dt){t+=dt;if(detail&&!sleep&&!panel&&t>next){id=11;start=t;next=t+14;clip='f11';stop()};return true},
 onPointer(type,p){if(type!=='pointerdown'||!app.isPointInteractive(p))return
 const x=(p.x-X)/K,y=(p.y-Y)/K
 for(const h of hits)if(Math.abs(x-h.x)<h.w/2&&Math.abs(y-h.y)<h.h/2){h.f(x,y);break}}
 }
}
