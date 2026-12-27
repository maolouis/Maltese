import {circle,poly,rr,drawBoneIcon,renderEnemyArt,drawSunflowerBackdrop} from './pvz-sprites.js'
import {X,Y,archive,cards,monsters,stages,zone,shovel,endless,climate,setup,spawn,step} from './pvz-engine.js'
export const ink='#253f36',cream='#fff8da',gold='#ffcf53',green='#246350'
const dogs=['snow','honey'].map(n=>{const i=new Image();i.src=n+'.png';return i})
const enemies=[]
export function box(g,x,y,w,h,bg=cream,r=15,stroke='',lw=3){
 rr(g,x,y,w,h,r);g.fillStyle=bg;g.fill()
 if(stroke){g.strokeStyle=stroke;g.lineWidth=lw;g.stroke()}
}
export function txt(g,str,x,y,size=24,color=ink){
 g.textAlign='center';g.textBaseline='middle';g.font='900 '+size+'px GameFont,sans-serif';g.fillStyle=color;g.fillText(String(str),x,y)
}
function oval(g,x,y,w,h,color){g.beginPath();g.ellipse(x,y,w,h,0,0,Math.PI*2);g.fillStyle=color;g.fill()}
// Keep each sticker anchored to the muzzle of the original PNG.
function hurtFace(g,k,honey,critical){
 g.save()
 g.translate(honey?9:2.8,honey?-15:-14)
 const dark='#211911',blue='#50dafa',variant=k%3
 g.lineCap='round';g.lineJoin='round'
 function line(...pts){
  g.beginPath();g.moveTo(pts[0],pts[1])
  for(let i=2;i<pts.length;i+=2)g.lineTo(pts[i],pts[i+1])
  g.strokeStyle=dark;g.lineWidth=2.4;g.stroke()
 }
 function drop(x,y){
  g.beginPath();g.moveTo(x,y);g.bezierCurveTo(x-13,y+18,x+13,y+18,x,y)
  g.fillStyle=blue;g.fill();g.strokeStyle='#18507a';g.lineWidth=1.5;g.stroke()
  circle(g,x-1,y+9,1.4,'white')
 }
 oval(g,0,0,13,8.6,honey?'#e9cb9b':'white')
 for(const j of [-1,1]){
  const x=j*8
  if(!critical){
   line(j*4,-7+(variant===1?3:0),j*11,variant===1?-8:-4)
   if(variant===2)line(j*5,-1,j*11,-1)
   else circle(g,x,-1,2,dark)
  }else if(variant===0){
   line(j*11,-6,j*5,-2,j*11,1);drop(x,1)
  }else if(variant===1){
   circle(g,x,-3,5,'white',dark,1.8);circle(g,x,-3,2,dark)
  }else{
   line(x-3,-6,x+3,0);line(x+3,-6,x-3,0)
  }
 }
 if(critical){
  oval(g,0,6,variant===2?8:5,variant===2?4:6,dark)
  oval(g,0,8,3.4,2,'#fa7069')
  if(variant===1)for(let j=0;j<2;j++)line(-18-j*6,-11,-22-j*7,-20)
  if(variant===2)drop(-16,-11)
 }else{
  circle(g,0,0,2.1,dark);line(-6,6,-3,3,0,5,3,3,6,6)
  drop(-17,-12)
 }
 g.restore()
}
export function dog(g,k,x,y,z=1,skin=archive.skin,health=1){
 g.save();g.translate(x,y);g.scale(z,z)
 const honey=[1,2,8,9,13,14].includes(k),im=dogs[+honey]
 oval(g,0,34,40,8,'#193c3338')
 if(k>=6){
 const tint=['#ffc139','#b889ed','#39cfac','#e35f48','#7697b3','#505669','#ff6546','#569ff5','#ffc552'][k-6]
 if(k===6)for(const j of [-1,1])drawSunflowerBackdrop(g,j*22,-13,20,0)
 else if(k===7){oval(g,0,-22,41,23,tint);for(let j=-1;j<=1;j++)circle(g,j*20,-35,5,cream)}
 else if(k===10){box(g,-42,-42,84,81,tint,10,ink);for(let j=-1;j<=1;j++)box(g,j*30-9,-47,18,12,cream,3,ink)}
 else {circle(g,0,0,40,tint,ink,3)}
 }
 if(k===0)drawSunflowerBackdrop(g,0,-7,34,0)
 if(k===4)box(g,-44,-32,88,69,'#ffb558',24,'#814822')
 if(k===3)for(let j=-1;j<=1;j+=2)poly(g,[[0,32],[j*43,-20],[j*37,32]],'#9af3ff','#337692',3)
 if(k===2)circle(g,0,0,39,'#ff8652','#a54329',3)
 if(k===5){
 for(let i=-1;i<=1;i++){box(g,i*21-10,-19+Math.abs(i)*9,20,48,'#f24c35',6,'#8a3027');box(g,i*21-9,-7+Math.abs(i)*9,18,9,gold)}
 txt(g,'✦',0,-29,34,'#ff8c23')
 }else{
 if(im.width && im.height){
 const w=72*im.width/im.height
 g.drawImage(im,-w/2,-36,w,72)
 if(health<=.6)hurtFace(g,k,honey,health<=.3)
 }
 if(honey)drawBoneIcon(g,26,15,30,14,-.47)
 if(k>=6){
 box(g,-41,9,32,29,ink,10)
 txt(g,['双','月','三','四','盾','雷','火','穿','星'][k-6],-25,23,21,gold)
 }
 if(skin===1)poly(g,[[-14,4],[14,16],[14,4],[-14,16]],'#62eed3',ink,2)
 if(skin===2){for(let a=0;a<6.2;a+=1.05)circle(g,-18+9*Math.cos(a),-29+9*Math.sin(a),6,'#ff6888');circle(g,-18,-29,6,gold)}
 if(skin===3){box(g,-19,-44,38,15,'#284e8d',7,ink);box(g,-22,-34,44,6,cream,3,ink,2)}
 if(skin===4)poly(g,[[-18,-29],[-23,-49],[-10,-40],[0,-55],[10,-40],[23,-49],[18,-29]],gold,'#844f21',2)
 if(skin===5){poly(g,[[-19,-32],[8,-59],[16,-31]],'#905bdd',ink,2);box(g,-25,-36,50,8,'#c59af7',4,ink,2)}
 if(skin===6){oval(g,0,-43,23,7,gold);oval(g,0,-43,17,3,cream)}
 }
 g.restore()
}
export function foe(g,k,x,y,z=1){
 g.save();g.translate(x,y);g.scale(z,z)
 oval(g,0,35,38,8,'#18332344')
 if([1,2,5,7,8,10].includes(k)){
 const suit=k===8?'#df5349':'#694c91',mint='#87d5a5'
 for(const j of [-1,1]){
 box(g,j*12-10,25,19,13,ink,6)
 box(g,j*12-14,32,21,9,'#674c40',5,ink)
 }
 box(g,-23,-6,47,38,suit,9,ink)
 poly(g,[[-10,4],[10,4],[0,22]],cream)
 poly(g,[[0,7],[-6,20],[0,27],[6,20]],'#fa6043',ink,1.6)
 box(g,-43,10,29,12,mint,6,ink)
 box(g,13,9,17,18,mint,7,ink)
 box(g,-32,-35,63,46,mint,16,ink)
 for(const j of [-1,1]){circle(g,j*15-2,-15,10,cream,ink,2);circle(g,j*15-5,-14,4,ink)}
 box(g,-14,-3,23,9,ink,4);box(g,-10,-3,6,5,cream,1)
 for(let j=0;j<3;j++)box(g,15+j*4,-2-j*2,2,5,ink,1)
 }else{
 if(!enemies[k])enemies[k]=renderEnemyArt(['alarm','ghost','ddl','fish','monday','ghost','ddl','fish','monday','alarm','ghost'][k]);g.drawImage(enemies[k],-43,-43,86,90)
 }
 if(k===5){box(g,-47,-24,27,64,'#89acc7',7,ink);for(let i=0;i<3;i++)box(g,-43+i*8,-20,4,56,cream)}
 if(k===6){box(g,-40,8,63,32,cream,3,ink);txt(g,'周报',-9,24,19)}
 if(k===7)poly(g,[[-49,39],[-17,-44],[-11,-43],[-43,40]],gold,ink,2)
 if(k===8){box(g,-33,-45,66,17,'#f2643a',12,ink);box(g,-6,-45,12,17,cream)}
 if(k===9){poly(g,[[-24,-23],[-31,-44],[-9,-32],[0,-49],[10,-32],[28,-44],[23,-23]],gold,ink);box(g,-34,11,68,26,ink);txt(g,'开会',0,24,19,cream)}
 if(k===10){box(g,-33,-43,66,15,gold,8,ink);circle(g,0,-36,8,cream,ink)}
 if(k===1){poly(g,[[-26,-29],[0,-54],[26,-29]],'#ff822a',ink,3);box(g,-12,-39,24,6,cream)}
 if(k===2){box(g,-25,-49,50,20,'#96a5bf',6,ink);box(g,-28,-33,56,7,'#ecf6ff',4,ink)}
 if(k===3)for(let j=0;j<3;j++)box(g,33,j*10-8,22-j*5,4,cream)
 g.restore()
}
function hp(g,x,y,f,col){
 box(g,x-30,y,60,8,ink,4);box(g,x-28,y+2,56*f,4,col,2)
}
export function field(g,s){
 const t=zone(s),palette=[['#93d36b','#a9df78','#548956'],['#486799','#577eb0','#243462'],['#6b879a','#809eae','#2f526e']][t]
 box(g,0,120,1200,500,palette[2],20)
 box(g,6,125,91,490,'#f2c684',15)
 for(let r=0;r<5;r++){
 const y=Y(r)
 for(let c=0;c<9;c++){
 const x=X(c)
 box(g,x-55,y-48,110,96,palette[(r+c)%2],7)
 for(let j=0;j<4;j++){
 const a=x-49+(c*53+r*29+j*23)%92,b=y-39+(c*16+r*33+j*29)%76
 if(t===2){const h=(b+s.time*118)%76;box(g,a,y-45+h,2,12,'#d8fbff88',1)}
 else if(t===1){circle(g,a,b,2,'#ffe492');circle(g,a,b,5,'#ffe49233')}
 else poly(g,[[a,b],[a-4,b-7],[a+2,b-3],[a+6,b-9],[a+5,b]],'#579f4859')
 if(!t&&(r*9+c+j*7)%13===0){circle(g,a,b,4,cream);circle(g,a,b,2,gold)}
 }
 }
 for(let j=0;j<3;j++)circle(g,1153+(j%2)*15,y-31+j*30,16+j*2,'#397855')
 }
 for(const p of s.dogs){
 const x=X(p.c)-(p.fire||0)*27,y=Y(p.r),health=p.hp/cards[p.k][3]
 dog(g,p.k,x,y+3*Math.sin(s.time*4+p.r+p.c),.98+.13*Math.max(0,1-(s.time-p.born)*3),archive.skin,health)
 if(health<1)hp(g,x,y+37,health,health<=.3?'#ff544e':health<=.6?'#ffbd35':'#98f566')
 }
 for(const e of s.foes){
 const y=Y(e.r)
 if(e.ice>0)oval(g,e.x,y+28,44,13,'#83eaff')
 g.globalAlpha=e.buried?.48:e.flash>0?.63:1
 foe(g,e.k,e.x,y+3*Math.cos(e.x*.09),e.k===4?1.19:.93);g.globalAlpha=1
 if(e.hp<e.max)hp(g,e.x,y+38,e.hp/e.max,e.ice>0?'#6eefff':'#ff7052')
 }
 for(const a of s.shots){
 if(a.delay>0)continue
 if(a.ice)circle(g,a.x,Y(a.r),15,'#66dfff')
 drawBoneIcon(g,a.x,Y(a.r),34,15,a.x*.016)
 }
 s.cars.forEach((x,r)=>{
 if(x>=1280)return
 const y=Y(r)
 dog(g,r%2?1:0,x,y-10,.68,0)
 box(g,x-33,y,66,26,'#fc6544',9,ink,4)
 for(const j of [-17,17]){circle(g,x+j,y+26,11,ink);circle(g,x+j,y+26,4,cream)}
 txt(g,'★',x,y+12,19,gold)
 })
 for(const a of s.effects){
 g.globalAlpha=Math.min(1,a.t*3);box(g,a.x-34,a.y-46+a.t*45,68,30,'#234033d9')
 txt(g,a.text,a.x,a.y-31+a.t*45,21,a.color);g.globalAlpha=1
 }
}
export function board(g,s){
 field(g,s)
 box(g,0,0,1200,114,ink,18)
 box(g,6,6,99,102,'#ffdf78')
 drawSunflowerBackdrop(g,55,38,21,s.time*.3);txt(g,s.sun,55,83,29)
 cards.slice(s.bank*5,s.bank*5+5).forEach(([name,cost],j)=>{
 const i=j+s.bank*5,x=113+j*121,active=i===s.selected
 box(g,x,7,113,100,active?gold:s.sun<cost?'#a4b4a3':cream,13,active?'#ff833b':'',5)
 dog(g,i,x+56,39,.73)
 txt(g,name+' '+cost,x+56,87,20)
 if(s.cd[i]>0){box(g,x,7,113,100,'#12382ac7');txt(g,Math.ceil(s.cd[i])+'秒',x+56,57,25,cream)}
 })
 box(g,718,7,113,100,'#95ebce')
 txt(g,'换页',774,36,26);txt(g,(s.bank+1)+' / 3',774,77,23)
 ;['铲子',s.speed+'倍','暂停','设置'].forEach((n,i)=>{
 box(g,840+i*89,7,83,100,i===0&&s.selected===shovel?gold:'#39785f')
 txt(g,n,881+i*89,57,25,i===0&&s.selected===shovel?ink:cream)
 })
 box(g,0,625,1200,45,green)
 txt(g,stages[s.level]+'   第 '+s.wave+' / '+(s.level===endless?'∞':s.total)+' 波',165,647,23,cream)
 txt(g,s.ttl>0?s.tip:s.selected===shovel?'点小狗回收一半阳光':s.selected>=0?'已选 '+cards[s.selected][0]+' • 点草坪部署':climate[zone(s)],604,647,21,gold)
 txt(g,'得分 '+s.score,1070,647,24,cream)
}
export function preview(){
 const s=setup(2,true)
 for(let r=0;r<5;r++){
 for(const [c,k] of [[0,0],[1,[1,2,3,1,2][r]],[3,[4,3,1,4,3][r]]]){
 s.dogs.push({c,r,k,hp:cards[k][3],next:k===0?5:0,born:-1})
 }
 spawn(s,r,r,810+r%3*110)
 }
 return s
}
export function animate(s,dt){
 step(s,dt)
 for(let r=0;r<5;r++)if(!s.foes.some(e=>e.r===r))spawn(s,(r+Math.floor(s.time))%5,r,1080)
}

