import {PvzSound as sound} from './pvz-audio.js'
export const cards=[
 // 名称、阳光、冷却、耐久、间隔、伤害
 ['阳光',50,3,155,6,0],['骨头',100,3,175,1.25,28],['连发',175,5,185,1.45,29],
 ['冰缓',125,4,175,1.55,21],['肉盾',75,7,1100,0,0],['爆竹',225,24,0,0,0],
 ['双阳',125,5,165,6,0],['夜菇',25,4,120,5,0],['三线',225,6,180,1.6,23],['机枪',275,7,190,1.6,24],
 ['高墙',150,10,2300,0,0],['地雷',25,9,90,0,0],['火辣',125,14,0,0,0],['穿透',175,5,160,1.8,38],['追星',150,5,150,1.4,26]]
export const skills=['每6秒产25','单发骨头','双发齐射','减速55%持续4秒','吸收伤害','全场清除','每6秒产50','夜间每5秒产35，白天10','相邻三路齐射','四连发','拦截跳跃与绕后','3秒后触发范围爆炸','清除整行','贯穿整行','自动追击最前敌人']
export const shovel=cards.length, endless=15
export const chapters=['白昼草坪','夜晚庭院','雨夜天台']
export const climate=['每6秒日照 +25','无日照，夜菇增产','每12秒闪电 +50']
export const zone=s=>s.level===endless?Math.floor((s.wave-1)/3)%3:Math.floor(s.level/5)
export const monsters=[['早八闹钟',110,26,38],['路障焦虑',205,22,45],['铁桶加班',350,18,58],['催稿冲锋',145,49,45],['DDL巨人',920,16,108],['门禁守卫',420,15,50],['周报狂魔',225,19,54],['跳槽达人',165,32,43],['橄榄球员',370,40,70],['开会领导',310,17,45],['挖坑同事',160,24,40]]
export const tactics=['匀速前进','锥帽护体','铁桶重甲','快速冲刺','重击防线','正面伤害减半，怕穿透','半血后移速翻倍','跳过首只小狗','首次撞击扣血250','召唤两只早八','潜行至中场，怕高墙']
export const stages=['早八打卡','临时开会','加班申请','夺命连催','周五突袭','决战DDL','熄灯留守','月下周报','跳槽风波','夜班冲刺','天台阵雨','挖坑现场','雷暴加急','全员返工','下班决战','加班地狱']
export const skins=['原味','薄荷结','草莓花','海军帽','星光冠','魔法帽','天使环']
export const goals=['通过第1关','通过第3关','通过第6关','无尽挺过3波','无尽挺过8波','全车通关','累计击退30只','累计击退300只','种下10只犬','种下100只犬','单局1500分','单局5000分']
export const locks=[-1,8,0,6,5,1,3]
export const archive={clear:0,endless:0,bestScore:0,kills:0,dogs:0,perfect:0,skin:0,muted:false,badges:[]}
let save=()=>{}, touched=false
export function record(){
 const a=archive
 ;[a.clear>=1,a.clear>=3,a.clear>=6,a.endless>=3,a.endless>=8,a.perfect,a.kills>=30,a.kills>=300,a.dogs>=10,a.dogs>=100,a.bestScore>=1500,a.bestScore>=5000].forEach((v,i)=>{
 if(v&&!a.badges.includes(i))a.badges.push(i)
 })
 save()
}
export const unlocked=i=>i===0||archive.badges.includes(locks[i])
export function preference(key,value){
 touched=true;archive[key]=value;sound.muted=archive.muted;sound.applyGain();save()
}
export const game={
 init(){},Sound:sound,S:{get best(){return archive.bestScore}},
 snapshotPrefs:()=>({...archive,skins:skins.filter((_,i)=>unlocked(i))}),
 setSaveHook:fn=>save=fn,
 restorePrefs(a){
 if(!a)return
 for(const k of ['clear','endless','bestScore','kills','dogs','perfect']){
 if(Number.isSafeInteger(a[k])&&a[k]>=0)archive[k]=['kills','dogs'].includes(k)?archive[k]+a[k]:Math.max(archive[k],a[k])
 }
 archive.clear=Math.min(endless,archive.clear)
 if(Array.isArray(a.badges))archive.badges=[...new Set([...archive.badges,...a.badges.filter(i=>Number.isInteger(i)&&goals[i])])]
 if(!touched){
 archive.skin=unlocked(a.skin)?a.skin:0
 sound.muted=archive.muted=a.muted===true;sound.applyGain()
 }
 record()
 },
 handleAppShow(){sound.onShow()}
}
export const X=c=>162+c*112,Y=r=>174+r*98
export function setup(level,demo=false){
 const s={level,demo,time:0,wave:1,total:level===endless?Infinity:3+Math.floor(level/5),next:1,spawn:0,
 dogs:[],foes:[],shots:[],effects:[],cars:[50,50,50,50,50],cd:cards.map(()=>0),
 bank:0,sun:level>=5?425:325,sky:level>=10&&level<15?12:6,score:0,speed:1,selected:1,tip:level<5?'点卡片，再点草坪部署 • 阳光自动入账':climate[zone({level,wave:1})],ttl:7,result:''}
 if(!demo){
 const initial=[[0,0,0],[4,0,0]]
 if(level===0)initial.push([0,1,1],[4,1,3])
 for(const [r,c,k] of initial)s.dogs.push({r,c,k,hp:cards[k][3],next:5,born:-1})
 sound.unlock();sound.startBgm();sound.play('start')}
 return s
}
function cue(s,n){if(!s.demo)sound.play(n)}
function hint(s,msg){s.tip=msg;s.ttl=1.6;cue(s,'bad')}
function effect(s,x,y,text,color='#fff'){s.effects.push({x,y,text,color,t:.72})}
export function choose(s,k){
 if(s.cd[k]>0)return hint(s,'冷却中 • '+Math.ceil(s.cd[k])+' 秒')
 if(cards[k]&&s.sun<cards[k][1])return hint(s,'阳光不足 • 还差 '+(cards[k][1]-s.sun))
 s.selected=k;cue(s,'ui')
}
function hit(s,e,dmg){
 if(e.hp<=0)return
 e.hp-=dmg;e.flash=.1
 if(e.hp>0)return
 s.score+=50+([0,40,90,65,450][e.k]??110)
 effect(s,e.x,Y(e.r),'+'+(50+([0,40,90,65,450][e.k]??110)))
 cue(s,'kill')
 if(!s.demo){archive.kills++;archive.bestScore=Math.max(s.score,archive.bestScore);record()}
}
export function plant(s,r,c){
 const k=s.selected,p=s.dogs.find(u=>u.r===r&&u.c===c)
 if(k===shovel){
 if(!p)return hint(s,'请点已有小狗回收')
 s.dogs.splice(s.dogs.indexOf(p),1)
 const n=Math.floor(cards[p.k][1]/2);s.sun+=n;effect(s,X(c),Y(r),'+'+n);cue(s,'shovel');s.selected=-1;return
 }
 if(!cards[k])return hint(s,'先选上方卡片')
 if(p&&k!==5&&k!==12)return hint(s,'这里已有小狗')
 const [,price,cd,hp]=cards[k]
 if(s.sun<price||s.cd[k]>0)return choose(s,k)
 s.sun-=price;s.cd[k]=cd;s.selected=-1;s.ttl=0
 if(k===5||k===12){
 for(const e of s.foes)if(k===5||e.r===r)hit(s,e,Infinity)
 for(let i=0;i<5;i++)if(k===5||i===r)effect(s,X(c),Y(i),'爆！','#ffd441')
 cue(s,'roar');return
 }
 s.dogs.push({r,c,k,hp,next:k===0?5:0,born:s.time})
 effect(s,X(c),Y(r),'-'+price,'#ffe474');cue(s,'plant')
 if(!s.demo){archive.dogs++;record()}
}
export function spawn(s,k,r,x=1150){
 const hp=monsters[k][1]*(1+(s.level===endless?.12*(s.wave-1):.035*s.level))
 s.foes.push({k,r,x,hp,max:hp,ice:0,flash:0,buried:k===10})
 cue(s,k===4?'boss':'wave')
}
function finish(s,result){
 s.result=result
 if(s.demo)return
 sound.stopBgm();cue(s,result)
 if(result==='win'){
 archive.clear=Math.max(archive.clear,s.level+1)
 if(s.cars.every(x=>x===50))archive.perfect=1
 }
 record()
}
export function count(s){return Math.min(48,4+(s.level===endless?6:s.level)+s.wave)}
function dispatch(s){
 const i=s.spawn++,w=s.wave,l=s.level===endless?Math.min(15,4+w):s.level
 const pool=[0,1,2,3,5,6,7,8,9,10].slice(0,Math.min(l+1,l<11?9:10))
 const boss=l>=4&&i===count(s)-1&&(w===s.total||s.level===endless&&w%3===0)
 const k=boss?4:pool[(i+w+Math.floor(i/4))%pool.length]
 spawn(s,k,(i*2+w+1+l)%5)
 s.next=Math.max(.54,3.2-.115*l-.18*w)
}
export function step(s,dt){
 if(s.result)return
 s.time+=dt;s.ttl-=dt
 s.cd=s.cd.map(t=>Math.max(0,t-dt))
 const weather=zone(s)
 if(weather!==1&&(s.sky-=dt)<=0){
 const n=weather?50:25;s.sun+=n;s.sky=weather?12:6;effect(s,58,75,'+'+n)
 }
 if(!s.demo&&(s.next-=dt)<=0&&s.spawn<count(s))dispatch(s)
 for(const p of s.dogs){
 const [,,,,interval,dmg]=cards[p.k],x=X(p.c)
 if(p.k===11&&s.time-p.born>=3&&s.foes.some(e=>e.hp>0&&!e.buried&&e.r===p.r&&Math.abs(e.x-x)<64)){
 p.hp=0;for(const e of s.foes)if(e.r===p.r&&Math.abs(e.x-x)<125)hit(s,e,800)
 effect(s,x,Y(p.r),'爆！');cue(s,'roar');continue
 }
 if(!interval||(p.next-=dt)>0)continue
 if(!dmg){
 const n=p.k===6?50:p.k===7?(weather?35:10):25
 s.sun+=n;effect(s,x,Y(p.r),'+'+n,'#fff095');cue(s,'produce')
 }else{
 const rows=p.k===8?[p.r-1,p.r,p.r+1].filter(r=>r>=0&&r<5):[p.r]
 const target=s.foes.filter(e=>!e.buried&&e.hp>0&&(p.k===14||rows.includes(e.r)&&e.x>=x-8)).sort((a,b)=>a.x-b.x)[0]
 if(!target)continue
 for(const r of rows)for(let j=0;j<(p.k===2?2:p.k===9?4:1);j++)
 s.shots.push({x:x+22,delay:j*.12,r,ice:p.k===3,dmg,pierce:p.k===13?new Set():null,target:p.k===14?target:null})
 cue(s,p.k===3?'ice':'shoot');p.fire=.2
 }
 p.next=interval
 }
 for(const a of s.shots){
 if(a.delay>0&&(a.delay-=dt)>0)continue
 if(a.target){
 const e=a.target,dx=e.x-a.x,dy=Y(e.r)-Y(a.r),len=Math.hypot(dx,dy)
 if(len<35||e.hp<=0){hit(s,e,a.dmg);a.x=2000;continue}
 a.x+=dx/len*390*dt;a.r+=dy/len*390*dt/98;continue
 }
 a.x+=390*dt
 for(const e of s.foes){
 if(e.buried||e.hp<=0||e.r!==a.r||Math.abs(e.x-a.x)>=39||a.pierce?.has(e))continue
 if(a.ice)e.ice=4
 hit(s,e,e.k===5&&!a.pierce?a.dmg/2:a.dmg);cue(s,'hit')
 if(a.pierce)a.pierce.add(e)
 else{a.x=2000;break}
 }
 }
 s.shots=s.shots.filter(a=>a.x<1190)
 for(let r=0;r<5;r++)if(s.cars[r]>50&&s.cars[r]<1280)s.cars[r]+=650*dt
 for(const e of s.foes){
 if(e.hp<=0)continue
 e.ice-=dt;e.flash-=dt
 const [, ,v,bite]=monsters[e.k],p=s.dogs.find(p=>p.hp>0&&(!e.buried||p.k===10)&&p.r===e.r&&e.x-X(p.c)<65&&e.x>=X(p.c)-8)
 if(e.buried&&(e.x<=600||p))e.buried=false
 if(e.k===9&&!e.used&&e.x<950){
 e.used=true;for(const d of [-1,1])spawn(s,0,(e.r+d+5)%5,e.x+55)
 }
 if(p&&e.k===7&&!e.used&&p.k!==10){e.used=true;e.x=X(p.c)-48}
 else if(p){if(e.k===8&&!e.used){p.hp-=250;e.used=true}p.hp-=bite*dt;cue(s,'bite')}
 else e.x-=v*dt*(e.buried?2.5:e.k===6&&e.hp<e.max/2?2:1)*(e.ice>0?.45:1)*(1+(s.level===endless?s.wave*.035:s.level*.018))
 if(e.x<=98&&s.cars[e.r]===50){s.cars[e.r]++;cue(s,'cart')}
 if(s.cars[e.r]>50&&s.cars[e.r]<1280&&e.x<s.cars[e.r]+55)hit(s,e,Infinity)
 if(e.x<28&&e.hp>0)return finish(s,'lose')
 }
 s.dogs=s.dogs.filter(p=>p.hp>0)
 for(const p of s.dogs)p.fire=Math.max(0,(p.fire||0)-dt)
 s.foes=s.foes.filter(e=>e.hp>0)
 s.effects=s.effects.filter(a=>(a.t-=dt)>0)
 if(!s.demo&&s.spawn===count(s)&&!s.foes.length){
 if(s.wave===s.total)return finish(s,'win')
 if(s.level===endless){archive.endless=Math.max(archive.endless,s.wave);record()}
 s.wave++;s.sky=zone(s)===2?12:6;s.spawn=0;s.next=2;s.sun+=75;s.ttl=2;s.tip='守住了！奖励 75 阳光'
 }
}

