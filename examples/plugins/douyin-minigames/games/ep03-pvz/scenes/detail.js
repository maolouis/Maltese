import {archive as a,skins,locks,goals,unlocked,preference,game,setup,step,plant,choose,stages,cards,monsters,skills,tactics,shovel,endless,chapters} from '../pvz-engine.js'
import {box,txt,dog,foe,board,ink,cream,gold,green,field,preview,animate} from '../pvz-canvas-ui.js'

export function createScene(){
 let app,s=null,page='home',buttons=[],down,book=0,level=Math.min(14,a.clear),chapter=Math.floor(level/5),picked=false,demo=preview()
 const sound=game.Sound
 function go(next){
 page=next;buttons=[]
 if(next==='play')sound.startBgm()
 else sound.stopBgm()
 }
 function start(i){level=i;picked=true;if(i<endless)chapter=Math.floor(i/5);s=setup(i);go('play')}
 function home(){s=null;go('home')}
 function layout(){
 const b=app.box,w=b.right-b.left,h=b.bottom-b.top
 const upright=page==='home'&&h>w
 const turn=!upright&&h>w
 const z=upright?Math.min(w/700,h/1100):Math.min((turn?h:w)/1200,(turn?w:h)/670)
 return {x:b.left+w/2,y:b.top+h/2,z,turn,upright,cx:upright?350:600,cy:upright?550:335}
 }
 function paint(g){
 g.setTransform(1,0,0,1,0,0);g.fillStyle='#d5edb1';g.fillRect(0,0,g.canvas.width,g.canvas.height)
 if(!app.box)return
 app.applyDesignTransform(g)
 const l=layout()
 g.translate(l.x,l.y);if(l.turn)g.rotate(Math.PI/2);g.scale(l.z,l.z);g.translate(-l.cx,-l.cy)
 buttons=[]
 function btn(label,x,y,w,h,action,bg=cream,size=26){
 box(g,x,y+5,w,h,ink,18);box(g,x,y,w,h,bg,18,ink,3)
 txt(g,label,x+w/2,y+h/2,size)
 buttons.push({x,y,w,h,action})
 }
 if(page==='home'){
 if(!picked){level=Math.min(14,a.clear);chapter=Math.floor(level/5)}
 const v=l.upright
 txt(g,'小狗下班保卫战',l.cx,58,60)
 txt(g,'小白 × 小鸡毛    /    最高分 '+a.bestScore+'    无尽 '+a.endless+' 波',l.cx,125,25,green)
 g.save();g.translate(v?2:0,164);g.scale(.58,.58);g.translate(0,-120);field(g,demo);g.restore()
 const ox=v?2:722,oy=v?480:160,cw=v?222:151
 chapters.forEach((n,i)=>btn(n,ox+i*(cw+10),oy,cw,67,()=>{chapter=i;picked=true;if(a.clear>=i*5)level=Math.max(i*5,Math.min(i*5+4,a.clear))},i===chapter?'#94e5bc':cream,25))
 stages.slice(chapter*5,chapter*5+5).forEach((n,j)=>{
 const i=j+chapter*5,x=ox+j%3*(cw+10),y=oy+82+Math.floor(j/3)*113
 btn('',x,y,cw,98,()=>{if(i<=a.clear){level=i;picked=true}},i===level?gold:i>a.clear?'#bad0ad':cream)
 txt(g,(i<a.clear?'已过 ':i>a.clear?'未开 ':'第 ')+(i+1)+' 关',x+cw/2,y+28,20,green)
 txt(g,n,x+cw/2,y+65,v?30:25)
 })
 btn('无尽',ox+2*(cw+10),oy+195,cw,98,()=>{level=endless;picked=true},level===endless?gold:cream,29)
 txt(g,v?'手机顶部朝左，横屏迎战':'部署小狗，击退职场情绪怪',l.cx,v?854:515,26,green)
 btn('设置',v?5:240,v?923:556,180,98,()=>go('settings'))
 btn('开战   /   '+stages[level],v?205:441,v?923:556,v?490:520,98,()=>start(level),gold,34)
 return
 }
 if(page==='play'){board(g,s);return}
 box(g,2,2,1196,664,cream,32,green,4)
 txt(g,({pause:'休息一下',settings:'设置',wardrobe:'双犬换装',book:'职场图鉴',goals:'我的成就',win:'准时下班！',lose:'小窝失守'})[page],600,68,48)
 if(page==='pause'||page==='win'||page==='lose'){
 dog(g,0,490,246,2.5);dog(g,1,710,246,2.5)
 txt(g,stages[level]+'   /   第 '+s.wave+' 波   /   '+s.score+' 分   /   剩余 '+s.cars.filter(x=>x===50).length+' 辆车',600,405,32)
 if(page!=='pause')txt(g,'喜欢这场守护？点赞支持作者哦',600,455,25,green)
 btn('回大厅',124,500,249,100,home)
 btn(page==='pause'?'设置':'再来一局',396,500,260,100,()=>page==='pause'?go('settings'):start(level))
 btn(page==='pause'?'继续守护':page==='win'?(level===14?'挑战无尽':'下一关'):'重新布防',684,500,376,100,()=>page==='pause'?go('play'):start(page==='win'?level+1:level),gold)
 }else if(page==='settings'){
 ;['换装','图鉴','成就'].forEach((n,i)=>btn(n,130+i*320,172,300,110,()=>go(['wardrobe','book','goals'][i]),gold,32))
 btn(a.muted?'声音已关':'声音已开',130,320,452,92,()=>preference('muted',!a.muted))
 btn('返回大厅',608,320,462,92,home)
 btn(s?'继续守护':'返回',370,503,460,96,()=>go(s?'play':'home'),gold)
 }else{
 btn('返回设置',903,24,250,84,()=>go('settings'))
 if(page==='goals'){
 txt(g,'击退 '+a.kills+'   /   种犬 '+a.dogs+'   /   最高分 '+a.bestScore,600,140,25)
 goals.forEach((n,i)=>{
 const x=38+i%3*380,y=181+Math.floor(i/3)*115,ok=a.badges.includes(i)
 box(g,x,y,364,98,ok?'#9ade94':'#e3e6cf');txt(g,(ok?'已达成  ':'待达成  ')+n,x+182,y+49,24)
 })
 }else if(page==='wardrobe'){
 skins.forEach((n,i)=>{
 const x=28+i%4*289,y=136+Math.floor(i/4)*254
 btn('',x,y,272,232,()=>{if(unlocked(i))preference('skin',i)},a.skin===i?gold:unlocked(i)?'#b4e78d':'#dedfc8')
 dog(g,0,x+79,y+82,1.25,i);dog(g,1,x+192,y+82,1.25,i)
 txt(g,n,x+136,y+154,27);txt(g,a.skin===i?'穿戴中':unlocked(i)?'点击穿戴':goals[locks[i]],x+136,y+199,21,green)
 })
 }else{
 btn('上一页',42,24,220,84,()=>book=(book+4)%5)
 const enemy=book>=3,offset=(enemy?book-3:book)*6
 const list=enemy?monsters:cards
 list.slice(offset,offset+6).forEach(([n,b,c,d,t,damage],j)=>{
 const i=offset+j,x=30+j%2*576,y=130+Math.floor(j/2)*138
 box(g,x,y,560,126,enemy?'#f7dfc9':'#d7edbc')
 ;(enemy?foe:dog)(g,i,x+65,y+65,1.03)
 txt(g,n+'  '+(enemy?'耐久 '+b:'阳光 '+b+'  冷却 '+c+'秒'),x+331,y+24,24)
 txt(g,enemy?'速度 '+c+'  每秒伤害 '+d:'耐久 '+d+(damage?'  每 '+t+'秒  单发 '+damage:''),x+331,y+63,21,green)
 txt(g,(enemy?tactics:skills)[i],x+331,y+99,23)
 })
 txt(g,(enemy?'职场怪':'小狗队')+'   '+(book+1)+' / 5',600,598,27)
 btn('下一页',903,555,250,84,()=>book=(book+1)%5,gold)
 }
 }
 }
 function tap(x,y){
 if(page!=='play'){buttons.find(b=>x>=b.x&&x<b.x+b.w&&y>=b.y&&y<b.y+b.h)?.action();return}
 if(y>=0&&y<115){
 if(x>=113&&x<718)choose(s,s.bank*5+Math.floor((x-113)/121))
 else if(x>=718&&x<840){s.bank=(s.bank+1)%3;s.selected=-1;s.ttl=0}
 else if(x>=840&&x<1196){
 const i=Math.floor((x-840)/89)
 if(i===0)choose(s,shovel)
 if(i===1)s.speed=s.speed===1?2:1
 if(i===2)go('pause')
 if(i===3)go('settings')
 }
 }else if(y>=125&&y<615&&x>=106&&x<1114)plant(s,Math.floor((y-125)/98),Math.floor((x-106)/112))
 }
 return {
 mount(a){app=a;game.handleAppHide=()=>{if(page==='play')go('pause')}},
 unmount(){sound.stopBgm();game.handleAppHide=null},
 cancelPress(){down=null},
 update(dt){
 if(page==='home')animate(demo,dt)
 if(page==='play'){for(let i=0;i<s.speed;i++)step(s,dt);if(s.result)go(s.result)}
 return true
 },
 render:paint,
 onPointer(type,p){
 if(!app.box)return
 if(type==='pointerdown'){down=p;sound.unlock();return}
 if(type==='pointercancel'){down=null;return}
 if(type!=='pointerup'||!down)return
 const l=layout(),dx=(p.x-l.x)/l.z,dy=(p.y-l.y)/l.z
 const valid=Math.hypot(p.x-down.x,p.y-down.y)<60*l.z;down=null
 if(valid)tap(l.cx+(l.turn?dy:dx),l.cy+(l.turn?-dx:dy))
 }
 }
}
