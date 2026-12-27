import {unproject} from './bag-pose.js'
import {wetAt} from './liquid.js'
import {edible} from './confections.js'
import {S,stats,skins,turnOver,flowing,names,reset,dog,crust,step,touch,release,setting} from './squishy-core.js'
import {rrPath,photos} from './squishy-art.js'
import {bag,product} from './bag.js'
const groups=[[10,11,13,12],[1,2,15,5,8,6],[0,7,16,17],[14,3,4,9]]
const order=[1,2,...groups.flat().filter(i=>i!==1&&i!==2)]
const ink='#663f3d'
export function createScene(feed=false){
 let app,panel='',buttons=[],pointer,L,tab=0,second,span
 function layout(){
  const b=app.box||{left:80,right:640,top:240,bottom:1340}
  const w=b.right-b.left,h=b.bottom-b.top
  L={cx:(b.left+b.right)/2,cy:(b.top+b.bottom)/2-20,w,h,bar:b.bottom-60,
   size:Math.min(710,(h-300)*.96,w*1.02)}
 }
 let lastBuzz=-1
 function buzz(){if(S.vibration&&S.time-lastBuzz>.22){app.vibrate();lastBuzz=S.time}}
 let pending
 function input(type,pt,e){
  if(!feed){handle(type,pt,e);return}
  // Feed is tap-only. Do not react to a scroll, cancellation or long press.
  if(type==='pointerdown'){
   pending=pending?null:{pt,id:e.pointerId,at:performance.now()}
  }else if(pending&&e.pointerId===pending.id){
   if(Math.hypot(pt.x-pending.pt.x,pt.y-pending.pt.y)>22||type==='pointercancel')pending=null
   else if(type==='pointerup'){
    const start=pending
    pending=null
    if(performance.now()-start.at<460){
     handle('pointerdown',start.pt,e)
     handle('pointerup',pt,e)
    }
   }
  }
 }
 function handle(type,pt,e){
  const x=(pt.x-L.cx)/L.size,y=(pt.y-L.cy)/L.size
  const q=dog()?{x,y}:unproject(S,x,y)
  const tx=S.index===9?q.x/.875:q.x,ty=S.index===9?q.y/.875:q.y
  if(S.down&&e.pointerId!==pointer){
   if(!crust())return
   if(type==='pointerdown'&&second==null&&app.isPointInteractive(pt)&&Math.max(Math.abs(x),Math.abs(y))<.48){second=e.pointerId;span=Math.hypot(x-S.screenX,y-S.screenY)}
   if(second===e.pointerId){
    if(type==='pointermove')S.pinch=Math.max(-.6,Math.min(.6,Math.hypot(x-S.screenX,y-S.screenY)-span))
    else if(type!=='pointerdown'){second=null;S.pinch=0}
   }
   return
  }
  if(type==='pointerdown'){
   if(!app.isPointInteractive(pt))return
   if(S.down)return
   const b=buttons.find(q=>Math.abs(pt.x-q.x)<q.w/2&&Math.abs(pt.y-q.y)<q.h/2)
   if(b){b.run();layout();app.invalidate();return}
   if(panel){panel='';return}
   if(dog()?Math.abs(tx-S.dragX*.41)>.436||Math.abs(ty-S.dragY*.41)>.45:
      crust()?!edible(S.kind,tx*1000,ty*1000)&&!wetAt(S,tx*1000,ty*1000):Math.hypot(tx,ty)>.55)return
   pointer=e.pointerId
   second=null
   if(!feed)try{app.canvas.setPointerCapture(pointer)}catch{}
   touch(tx,ty,true,buzz,x,y)
  }else if(pointer===e.pointerId&&S.down){
   if(type==='pointermove'){
    touch(tx,ty,false,buzz,x,y)
   }else {release(type==='pointercancel');second=pointer=null}
  }
 }
 function render(c){
  app.applyDesignTransform(c)
  const {cx,cy,bar,w,h,size}=L
  c.fillStyle='#ecd1b2';c.fillRect(-3000,-3000,7000,8000)
  if(photos.oak){
   c.save();c.translate(360,780);c.rotate(.43)
   c.drawImage(photos.oak,-920,-1840,1840,3680);c.restore()
   if(photos.sun)c.drawImage(photos.sun,-500,-1040,1720,3640)
  }
  buttons=[]
  function box(x,y,w,h,color,r=25){
   rrPath(c,x-w/2,y-h/2,w,h,r);c.fillStyle=color;c.fill()
  }
  function label(t,x,y,n=27,color=ink){
   c.fillStyle=color;c.textAlign='center';c.textBaseline='middle';c.font=n+'px '+app.font;c.fillText(t,x,y)
  }
  function hit(x,y,w,h,run){buttons.push({x,y,w,h,run})}
  bag(c,cx,cy,size,app.font)
  if(!panel){
   const y=cy+20-h/2+61,unit=Math.min(98,w*.172),n=Math.min(25,w*.048)
   const head=cx-w*.085
   label((dog()?'':S.kind===18?'反面  ·  ':S.kind===3?'正面  ·  ':S.wrapped?'袋装  ·  ':'')+String(order.indexOf(S.index)+1).padStart(2,'0')+' / 18',head,y-26,n*.72)
   label(names[S.index],head,y+14,n*(dog()?1.13:1.26))
   const control=(x,y,width,t,fn,green=false)=>{
    box(x,y+4,width,unit*.79,'#57371d1f',39)
    box(x,y,width,unit*.79,green?'#245f50':'#fffbf1',39)
    label(t,x,y,n,green?'#ffffff':'#23574c')
    hit(x,y,width,Math.max(88,unit),fn)
   }
   control(cx-w*.406,y,unit,'图鉴',()=>{tab=groups.findIndex(g=>g.includes(S.index));panel='toys'})
   control(cx+w*.212,y,unit,S.vibration?'震动':'已关',()=>{setting(-2);buzz()},S.vibration)
   control(cx+w*.406,y,unit,'设置',()=>panel='settings')
   function again(i){reset(i);S.notice=2.2;app.sound.play(S.wrapped&&crust()?'film':'soft')}
   if(!dog()){
    const small=w*.204
    control(cx-w*.39,bar,small,'上一个',()=>again(order[(order.indexOf(S.index)+17)%18]))
    control(cx-w*.16,bar,small,'重捏',()=>{const wrap=S.wrapped;reset();S.wrapped=wrap;S.notice=2.2;app.sound.play('soft')})
    control(cx+w*.07,bar,small,S.wrapped?'去袋':'装袋',()=>{S.wrapped=!S.wrapped;app.sound.play(crust()?'film':'tick')})
    control(cx+w*.345,bar,w*.29,'下一个 →',()=>again(order[(order.indexOf(S.index)+1)%18]),true)
    const tips={0:'轻点一颗，再推开奶心',4:'把橙汁推到芋泥里',6:'顺着面条揉开辣酱',9:'试试一颗颗按破',13:'点开糖衣，找出小榛子',15:'轻推小爪里的青柠珠',17:'滑动果珠，抹开蓝莓冰'}
    if(S.index===3){
     const flipY=bar-96
     if(h/2+20-size*.45>197)control(cx,flipY,unit*1.66,'翻面',turnOver)
     else control(cx+w*.16,y+95,unit*1.25,'翻面',turnOver)
     if(S.notice>0)label('点赞支持小鸡毛呀',cx-w*.30,flipY,n*.71)
    }else label(S.notice>0?'点赞支持小鸡毛呀':tips[S.index]||(feed?'轻点脆壳，挤出流心':'轻按脆壳，顺手揉开'),cx,bar-100,n*1.02)
    return
   }
   control(cx-w*.239,bar,w*.34,dog()?'还原':'重捏',()=>again(S.index))
   control(cx+w*.194,bar,w*.43,'下一个 →',()=>again(order[(order.indexOf(S.index)+1)%order.length]),true)
   label(S.notice>0?'点赞支持小鸡毛呀':dog()?(feed?'轻拍脑袋，摸摸小耳朵':'按住随手拉，揉揉小耳朵'):S.index===9?'试试一颗颗按破':feed?'点哪儿，哪儿就流心':'按住挤出流心，左右揉开',cx,bar-104,n*1.035)
   return
  }
  c.fillStyle='#4a28284d';c.fillRect(-3000,-3000,7000,8000)
  const settings=panel==='settings',width=Math.min(610,w),row=Math.min(112,(h-120)/(settings?8:10)),height=(settings?8:10)*row
  const top=cy+20-height/2
  box(cx,top+height/2,width,height,'#fffaf3',46)
  label(settings?'设置':'捏捏图鉴',cx,top+row*.56,34)
  label('×',cx+width/2-52,top+row*.53,43)
  hit(cx+width/2-52,top+row*.5,95,row,()=>panel='')
  if(settings){
   for(let i=0;i<2;i++){
    const x=cx+(i-.5)*width*.46,y=top+row*1.51,on=i?S.vibration:!S.muted
    box(x,y,width*.43,row*.76,on?'#d5f0e5':'#eee7df')
    label((i?'震动':'声音')+(on?' 开':' 关'),x,y)
    hit(x,y,width*.43,row*.87,()=>setting(-1-i))
   }
   label('小狗皮肤  ·  成就解锁花饰',cx,top+row*2.47,25,'#936653')
   skins.forEach(([name,key,n,goal,col],i)=>{
    const y=top+(3.32+i*.81)*row,done=stats[key]>=n
    box(cx,y,width-42,row*.74,i===S.skin?'#ffe2d5':'#f6efe9')
    box(cx-width*.375,y,28,28,col,14)
    label(name,cx-width*.235,y,26)
    label(i===S.skin?'已穿戴':done?'穿戴':goal+' '+stats[key]+'/'+n,cx+width*.194,y,24,done?ink:'#906e60')
    hit(cx,y,width-42,row*.79,()=>setting(i))
   })
  }else{
   const a=width*.232
   ;['脆皮','奶糯','果香','混搭'].forEach((t,j)=>{
    const x=cx+(j-1.5)*a,y=top+row*1.44
    box(x,y,a*.93,row*.72,j===tab?'#245f50':'#f2e7d6',34)
    label(t,x,y,Math.min(26,a*.25),j===tab?'#fff':ink)
    hit(x,y,a,row*.91,()=>tab=j)
   })
   groups[tab].forEach((i,j)=>{
    const x=cx+(j%2-.5)*width*.46,y=top+(3.24+Math.floor(j/2)*2.62)*row
    box(x,y,width*.433,row*2.48,i===S.index?'#cde6d9':'#f3e6d3')
    const z=Math.min(width*.396,row*1.98)
    c.save();c.translate(x,y-row*.28);c.scale(z/1000,z/1000);product(c,i,true)

    c.restore()
    label(names[i],x,y+row*.87,Math.min(26,width*.055,row*.38))
    hit(x,y,width*.44,row*2.5,()=>{reset(i);panel='';app.sound.play(S.wrapped&&crust()?'film':'soft')})
   })
  }
 }
 return {mount(a){app=a;layout()},onLayout:layout,cancelPress(){pending=null;pointer=second=null;release(true)},unmount(){this.cancelPress()},onPointer:input,update(dt){step(dt,buzz);return S.flip>0||S.notice>0||Math.abs(S.speed)+Math.abs(S.pull)>.0001||S.relax>0||S.animating||S.down||S.pressure>.002||S.fresh>0||S.damage<S.goal||flowing()||S.popAt.some(t=>S.time-t<.22)},render}
}

