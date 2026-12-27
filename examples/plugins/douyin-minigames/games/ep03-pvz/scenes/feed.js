import {preview,animate,field,dog,txt,green} from '../pvz-canvas-ui.js'
import {X,Y,spawn} from '../pvz-engine.js'
export function createScene(){
 let app,down
 const s=preview()
 function layout(){
 const b=app.box
 return [(b.left+b.right)/2,(b.top+b.bottom)/2,Math.min((b.right-b.left)/700,(b.bottom-b.top)/884)]
 }
 return {
 mount(a){app=a},unmount(){},cancelPress(){down=null},
 update(dt){animate(s,dt);return true},
 render(g){
 g.setTransform(1,0,0,1,0,0);g.fillStyle='#d5edb1';g.fillRect(0,0,g.canvas.width,g.canvas.height)
 if(!app.box)return
 app.applyDesignTransform(g)
 const [x,y,z]=layout()
 g.translate(x,y);g.scale(z,z)
 txt(g,'小狗下班保卫战',0,-365,72)
 txt(g,'小白 × 小鸡毛   /   打退加班怪',0,-279,32,green)
 dog(g,0,-106,-137,2.55);dog(g,1,106,-137,2.55)
 g.save();g.scale(.58,.58);g.translate(-600,-140);field(g,s);g.restore()
 txt(g,'点草坪，帮小狗发射骨头',0,355,34,green)
 },
 onPointer(t,p){
 if(t==='pointerdown')down=p
 if(t==='pointercancel')down=null
 if(t!=='pointerup'||!down||!app.box)return
 const d=Math.hypot(down.x-p.x,down.y-p.y);down=null
 const [x,y,z]=layout(),r=Math.floor(((p.y-y)/(.58*z)+15)/98)
 if(d<54&&r>=0&&r<5&&Math.abs(p.x-x)<348*z)s.shots.push({x:X(2),r,dmg:100,ice:true})
 }
 }
}
