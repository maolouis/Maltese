import {wrappedByDefault} from './confections.js'
import {newPet,pet,letGo,movePet} from './pet-motion.js'
import {vent,clamp,dragFilling,flowStep} from './rupture.js'
import {SquishSound as audio} from './squishy-audio.js'
export const BUBBLE_COUNT=20,BUBBLE_RADIUS=.092
export function bubbleLocal(i){return {x:(i%4-1.5)*.205,y:(Math.floor(i/4)-2)*.168+.01}}
export const toys=['paw','gold','white','mochi','gummy','cheese','toast','daifuku','pudding','bubble','yolk','salt','yam','nut','mint','pads','peach','berry']
export const names=['雪绒山楂','摸摸小金毛','摸摸小白','可可华夫挞','香芋橙橙','爆浆奶酪','辣酱脆脆面','樱花草莓大福','焦糖布丁','彩虹气泡纸','流心咸蛋黄','海盐薄巧','爆浆烤红薯','榛果三重奏','抹茶生巧','青柠爪爪','樱桃双子','蓝莓冰露']
export const skins=[
 ['原色','totalSquish',0,'基础款','#b69175'],
 ['樱花','pets',3,'摸毛','#f1889c'],
 ['薄荷','broken',1,'碎壳','#56bca0'],
 ['蓝莓','totalSquish',30,'解压','#809be5'],
 ['紫藤','pets',50,'摸毛','#b18bdf'],
 ['蜂蜜','broken',10,'碎壳','#efa32b']]
export const stats={totalSquish:0,broken:0,pets:0,bestCombo:0,bestCalmScore:0}
export const S={index:1,time:0,skin:0,muted:false,vibration:true,down:false,pressure:0,relax:0,dx:0,dy:0,x:0,y:0}
let save=()=>{},chose=false,soundChanged=false,vibChanged=false
export const dog=()=>S.index===1||S.index===2
export const crust=()=>!dog()&&S.index!==9
export function reset(i=S.index){
 audio.stopEffects();audio.setToy(i)
 Object.assign(S,newPet(),{kind:i,wrapped:wrappedByDefault(i),otherSide:null,flip:0,anchor:0,anchorY:0,screenX:0,screenY:0,originX:0,originY:0,
  handX:0,handY:0,swirlX:0,swirlY:0,revision:0,opening:false,index:i,held:0,active:null,drift:0,hits:[],pieces:[],pull:0,speed:0,target:0,pinch:0,mix:0,notice:0,damage:0,goal:0,pressure:0,relax:0,down:false,x:0,y:0,dx:0,dy:0,popped:Array(20).fill(false),popAt:[],fresh:1,part:'',stroke:0})
}
// Both sides of the waffle remember their own openings and filling.
export function turnOver(){
 if(S.index!==3||S.down)return
 const state={}
 for(const key of ['damage','goal','mix','swirlX','swirlY','hits','pieces'])state[key]=S[key]
 Object.assign(S,S.otherSide||{damage:0,goal:0,mix:0,swirlX:0,swirlY:0,hits:[],pieces:[]})
 S.otherSide=state;S.kind=S.kind===3?18:3;audio.setFace(S.kind);S.flip=1;S.revision++
 S.active=null;S.pressure=0;S.pull=S.target=0
 audio.play('tick')
}
export function setting(i){
 if(i===-1){soundChanged=true;S.muted=!S.muted;audio.setMuted(S.muted)}
 else if(i===-2){vibChanged=true;S.vibration=!S.vibration}
 else if(stats[skins[i][1]]>=skins[i][2]){chose=true;S.skin=i}
 else return
 save();audio.play('tick')
}
function count(key){stats[key]++;save()}
function pop(){
 for(let i=0;i<20;i++){
  const p=bubbleLocal(i)
  if(!S.popped[i]&&Math.hypot(S.x-p.x,S.y-p.y)<.103){
   S.popped[i]=true;S.popAt[i]=S.time;audio.play('pop',i);count('totalSquish');return true
  }
 }
}
export const blocks=()=>[11,14].includes(S.index)

export function fracture(x,y,buzz){
 if(!crust()||!S.down)return
 const track=vent(S,x,y,blocks())
 if(track){
  audio.play(track,S.active)
  buzz()
 }
 return track==='snap'
}
export function touch(x,y,start,buzz,screenX=x,screenY=y){
 const du=start?0:x-S.x,dv=start?0:y-S.y,dist=Math.hypot(du,dv)
 if(start){
  S.down=true;S.held=S.stroke=S.dx=S.dy=0;S.anchor=x;S.anchorY=y
  S.originX=screenX;S.originY=screenY;S.next=.55;S.active=null
 }else{
  S.dx=clamp(du*24,1);S.dy=clamp(dv*24,1)
  S.stroke+=dist
  if(crust()){
   S.target=clamp((screenX-S.originX)*.56,.19)
   dragFilling(S,du,dv,dist,blocks())
  }
 }
 S.screenX=screenX;S.screenY=screenY;S.x=x;S.y=y
 if(S.index===9){if(pop()){buzz();if(S.popped.every(Boolean))finish()}return}
 if(start){count('totalSquish');S.pressure=Math.max(dog()?.28:.32,S.pressure)}
 if(dog()){
  pet(S,start,du,dv)
  if(start||S.stroke>.29){count('pets');S.stroke=0;buzz()}
  audio.play(start?'pat':'rub')
  S.relax=1
  return
 }
 const speed=Math.min(1,dist*38)
 if(S.wrapped&&(start||dist>.001))audio.play('film',speed)
 // A press begun on filling stays a knead all the way across the bag. A
 // fresh square can be broken in a sweep only if the sweep began on shell.
 if(start)S.opening=fracture(x,y,buzz)
 else if(S.opening&&(blocks()&&S.stroke>.115||[0,17,13].includes(S.index)&&S.stroke>.198&&S.held<.39)){
  fracture(x,y,buzz);S.stroke=0
 }else if(!blocks()&&S.stroke>.115&&S.active){
  pressMore(.6);S.stroke=0
 }
 if(!start&&dist>.001&&S.active)audio.play('goo',speed)
}
function pressMore(amount=1){
 if(!S.active)return
 S.active.want=Math.min(blocks()?2.3:7,S.active.want+(blocks()?.45:amount))
 if(!blocks())S.goal=Math.min(1,S.goal+.145)
}
function finish(){count('broken');S.notice=2.2}
export function release(silent=false){
 if(S.down&&dog()){
  letGo(S,silent)
  if(!silent&&S.held>.35)audio.play('air')
 }
 S.down=false;S.target=S.pinch=0;S.active=null;S.opening=false
}
export function step(dt,buzz){
 S.flip=Math.max(0,(S.flip||0)-dt*5.6);S.time+=dt;S.notice=Math.max(0,S.notice-dt);S.fresh=Math.max(0,S.fresh-dt*3)
 S.speed+=((S.target-S.pull)*195-19*S.speed)*dt;S.pull+=S.speed*dt
 const rate=dog()?(S.down?6:3.7):(S.down?8:5)
 S.pressure+=((S.down?1:0)-S.pressure)*(1-Math.exp(-dt*rate))
 S.dx*=Math.exp(-dt*6);S.dy*=Math.exp(-dt*6)
 if(S.down)S.held+=dt
 if(dog()){
  movePet(S,dt)
  if(S.down){
   if(S.held>.38)audio.play('hum')
   S.relax=1
  }else S.relax=Math.max(0,S.relax-dt*.88)
  return
 }
 if(!crust())return
 if(S.down&&S.held>S.next&&S.goal<1){
  S.next+=.57
  pressMore()
  audio.play('goo')
 }
 const old=S.damage
 S.damage=Math.min(S.goal,old+dt*1.3)
 if(old<1&&S.damage===1)finish()
 flowStep(S,dt,audio)
}
export function flowing(){
 return Math.abs(S.handX)+Math.abs(S.handY)>.001||S.hits.some(h=>S.time-h.t<1.66||h.want-h.mass>.005||Math.abs(h.flow)+Math.abs(h.vertical)+h.stretch*60>.95)
}
export const Squish={
 init(){reset(1)},onHide(){release(true)},onShow(){},setSaveHook(fn){save=fn},
 snapshot(){return {v:2,...stats,skin:S.skin,muted:S.muted,vibration:S.vibration}},
 restore(r){
  if(!r||typeof r!=='object'||Array.isArray(r))throw Error('无效云档')
  // Reject a damaged archive atomically so it can never be overwritten by defaults.
  for(const k in stats){
   if(r[k]!==undefined&&(!Number.isSafeInteger(r[k])||r[k]<0))throw Error('无效云档计数')
  }
  for(const k in stats){
   if(r[k]===undefined)continue
   stats[k]=k.startsWith('best')?Math.max(stats[k],r[k]):Math.min(Number.MAX_SAFE_INTEGER,stats[k]+r[k])
  }
  if(!chose&&Number.isInteger(r.skin)&&skins[r.skin]&&stats[skins[r.skin][1]]>=skins[r.skin][2])S.skin=r.skin
  if(!soundChanged)audio.setMuted(S.muted=r.muted===true)
  if(!vibChanged)S.vibration=r.vibration!==false
 }
}

