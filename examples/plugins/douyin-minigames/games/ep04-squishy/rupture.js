import {wetAt,pocket} from './liquid.js'
import {cell,cellX,cellY,edible,inside,recipes} from './confections.js'
export const clamp=(v,m)=>Math.max(-m,Math.min(m,v))
const ease=(k,dt)=>1-Math.exp(-dt*k)
function crack(i,X,Y,k,time){
 const rand=Math.random,seed=rand(),angle=(seed-.5)*1.52+recipes[i][2]
 const x0=k<0?0:cellX(k),y0=k<0?0:cellY(k)
 const rays=[],crumbs=[],aLen=k<0?156:83
 // Keep both sides of the main fault, then branch until the edge of this shell.
 for(let j=0;j<6;j++){
  const a=angle+j*Math.PI/3+(j%3?(rand()-.5)*.53:0),len=aLen*(.87+rand()*.59)
  let x=0,y=0
  const pts=[[0,0]]
  for(let n=1;n<=9;n++){
   const t=a+(rand()-.5)*.92
   x+=len/9*Math.cos(t);y+=len/9*Math.sin(t)
   if(!inside(i,X+x-x0,Y+y-y0))break
   pts.push([x,y])
  }
  rays.push(pts)
 }
 for(let j=0;j<36;j++){
  const a=angle+j*2.4+rand()*.41
  crumbs.push({a,scale:(j<3?16+rand()*21:3+rand()**3*15)*(k<0?1:.57),d:.73+rand()*.62,spin:rand()*4})
 }
 return {x:X,y:Y,rays,crumbs,k,angle,seed,t:time,mass:0,want:1,shear:0,sag:0,flow:0,vertical:0,stretch:0,spin:0,freshShell:true,toy:i}
}
export function vent(S,x,y,grid){
 const X=x*1000,Y=y*1000,k=grid?cell(X,Y):-1
 const wet=wetAt(S,X,Y)
 if(!wet&&!edible(S.kind,X,Y))return
 let h=S.hits.find(q=>grid?q.k===k:Math.hypot(q.x-X,q.y-Y)<51)
 if(wet)h=wet
 const opened=!h
 if(opened){
  if(grid)S.pieces.push(k)
  h=crack(S.kind,X,Y,k,S.time);h.toy=S.index;h.flavor=S.kind
  S.hits.push(h)
 }else h.want=Math.min(grid?2.3:7,h.want+1)
 S.active=h
 S.goal=grid?S.pieces.length/9:Math.min(1,S.goal+.145)
 S.revision++
 return opened?'snap':'goo'
}
export function dragFilling(S,du,dv,dist,grid){
 if(!dist)return
 S.revision++
 S.mix+=Math.min(.24,dist*1.64)
 const strength=1-recipes[S.kind][8]*.21
 S.handX=clamp(S.handX*.57+du*13,1);S.handY=clamp(S.handY*.57+dv*13,1)
 S.swirlX+=du*535;S.swirlY+=dv*540
 for(const h of S.hits){
  const q=pocket(h,S)
  const gap=Math.hypot(q.x-S.x*1000,q.y-S.y*1000)
  const near=Math.max(0,1-gap/(q.R+(grid?185:266)))
  const t=Math.max(near*(2-near),h===S.active?.96:0)
  if(t===0)continue
  // Displace an already extruded parcel in *product* coordinates, once per
  // pointer delta. Bound it at the film, not at a small radius of the vent.
  const slide=t*strength*(h===S.active?1.14:1)
  const mx=Math.min(q.R,221)*.62
  const baseX=q.x-h.flow,baseY=q.y-h.vertical
  h.shear=clamp(baseX+h.shear+du*1000*slide,393-mx)-baseX
  h.sag=clamp(baseY+h.sag+dv*1000*slide,356-mx)-baseY
  if(!h.trail)h.trail=[]
  const trace=h.trail[h.trail.length-1]
  if(!trace||Math.hypot(q.x-trace.x,q.y-trace.y)>38){
   h.trail.push({x:q.x,y:q.y,t:S.time})
   if(h.trail.length>10)h.trail.shift()
  }
  h.flow+=(h.shear-h.flow)*.84;h.vertical+=(h.sag-h.vertical)*.84
  h.stretch=Math.min(1,h.stretch+dist*t*5)
  h.spin=clamp(h.spin+(du*(1+h.seed)-dv*(1.6-h.seed))*t,1.55)
 }
}
export function flowStep(S,dt,audio){
 const visc=recipes[S.kind][8]
 S.drift+=(S.pull-S.drift)*ease(11-4*visc,dt)
 S.handX*=Math.exp(-dt*8);S.handY*=Math.exp(-dt*8)
 for(const h of S.hits){
  const age=S.time-h.t
  if(age>.048){
   if(!h.mass&&age<.16)audio.play('goo')
   h.mass+=(h.want-h.mass)*ease(10.4-2.5*visc,dt)
  }
  if(!S.down){
   const decay=Math.exp(-dt*(2.4-.9*visc))
   h.shear*=decay;h.sag*=decay
   h.stretch*=Math.exp(-dt*1.87);h.spin*=decay
  }
  h.flow+=(h.shear-h.flow)*ease(S.down?38:12-4*visc,dt)
  h.vertical+=(h.sag-h.vertical)*ease(S.down?38:10-4*visc,dt)
 }
}
