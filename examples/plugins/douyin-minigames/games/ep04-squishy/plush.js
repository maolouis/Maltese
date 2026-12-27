import {S,skins,toys} from './squishy-core.js'
import {photos} from './squishy-art.js'

const {min,max,abs,cos,sin,sqrt}=Math
const cap=(x,m)=>max(-m,min(m,x))
const bell=t=>abs(t)>=1?0:(1-t*t)**2

// Draw stitches on a cached 900-unit V12 texture. Borrow nearby fur only under
// stitches that actually move. Feather the edge to keep the nap continuous.
function stitches(c,img,gold,mood,side,make){
 if(mood==='idle')return
 const y=gold?364:367,m=gold?416:419,k=gold?75:76.5
 const ink=gold?'#1f100b':'#160f11'
 function cover(x,y,rx,ry,srcX,srcY){
  const patch=make(),w=patch.width=Math.ceil(rx*2),h=patch.height=Math.ceil(ry*2)
  const b=patch.getContext('2d')
  b.drawImage(img,srcX-rx,srcY-ry,w,h,0,0,w,h)
  const patchData=b.getImageData(0,0,w,h)
  for(let j=0;j<h;j++)for(let i=0;i<w;i++){
   const d=Math.hypot((i-rx)/rx,(j-ry)/ry)
   patchData.data[(j*w+i)*4+3]*=min(1,max(0,(1-d)/.43))
  }
  b.putImageData(patchData,0,0)
  c.drawImage(patch,x-rx,y-ry)
 }
 function line(x,y,u,v,a,b,width=9){
  c.lineWidth=width;c.beginPath();c.moveTo(x,y);c.quadraticCurveTo(u,v,a,b);c.stroke()
 }
 function dot(x,y,w,h,color,rot=0){
  c.fillStyle=color;c.beginPath();c.ellipse(x,y,w,h,rot,0,6.284);c.fill()
 }
 c.lineCap=c.lineJoin='round';c.strokeStyle=ink
 const closed=mood==='sleep'||mood==='joy'
 if(mood==='wow'||mood==='plead'){
  // Replace the swept whiskers, retaining the exact V12 nose and bridge.
  cover(450,m+11,167,48,450,285)
  if(mood==='wow'){
   line(450,m-21,450,m-18,450,m-10,14)
   dot(450,m+8,20,24,'#2a1515');dot(450,m+21,12,6,'#df766a')
  }else{
   line(450,m-21,450,m-18,450,m-8,13)
   for(const sign of [-1,1])line(450,m-8,450+sign*21,m-10,450+sign*34,m+8,13)
  }
 }
 if(mood==='tongue'||mood==='wink'){
  const x=450+side*(mood==='wink'?26:8),l=mood==='wink'?20:35
  const g=c.createLinearGradient(x,m+17,x,m+25+l)
  g.addColorStop(0,'#9e4237');g.addColorStop(.5,'#ed817b');g.addColorStop(1,'#ff9b96')
  c.fillStyle=g;c.beginPath();c.moveTo(x-23,m+10);c.lineTo(x+22,m+10)
  c.bezierCurveTo(x+22,m+39+l,x-22,m+39+l,x-23,m+10);c.fill()
  c.strokeStyle='#ae4c4c';line(x,m+15,x+1,m+21,x+1,m+27,3);c.strokeStyle=ink
 }
 for(const dir of [-1,1]){
  const x=450+dir*k
  const blush=mood==='wow'?.28:mood==='plead'?.5:mood==='dizzy'?.38:mood==='look'?.31:.69
  const g=c.createRadialGradient(x+dir*58,y+43,1,x+dir*58,y+43,49)
  g.addColorStop(0,'#f48076');g.addColorStop(1,'#ef656400')
  c.save();c.globalAlpha=blush;c.translate(x+dir*58,y+43);c.scale(1,.64);c.translate(-x-dir*58,-y-43)
  c.fillStyle=g;c.fillRect(x+dir*58-50,y-7,100,100);c.restore()
  if(closed||mood==='dizzy'||mood==='look'||(mood==='wink'&&dir===side)){
   cover(x,y,44,44,x+dir*70,y-7)
  }
  if(mood==='dizzy'){
   c.beginPath()
   for(let i=0;i<=72;i++){
    const a=i*.142,r=2.7+i*.296
    c.lineTo(x+dir*cos(a)*r,y+sin(a)*r)
   }
   c.lineWidth=6.2;c.stroke()
  }else if(closed||mood==='wink'&&dir===side){
   const t=mood==='sleep'?1:-1
   line(x-19,y-6*t,x,y+18*t,x+19,y-6*t,10)
  }else if(mood==='look'){
   c.drawImage(img,x-21,y-21,42,42,x-21+side*10,y-24,42,42)
   line(x-14,y-36-dir*side*3,x,y-45,x+15,y-37+dir*side*5,6)
   dot(x+side*10-5,y-9,4.3,4.3,'#fffaf1')
  }else{
   if(mood==='wow'){
    dot(x,y,21,23,'#170d0b')
    line(x-12,y-38,x,y-47,x+12,y-38,6)
   }
   if(mood==='plead')line(x-dir*23,y-40,x,y-29,x+dir*17,y-31,7)
   dot(x-5,y-6,mood==='plead'?7:5,mood==='plead'?7:5,'#fffaf6')
   dot(x+6,y+6,2.8,2.8,'#ffe8d7')
  }
 }
}

// Inverse-sample a continuous elastic sheet. One mesh spans ears, cheeks and
// torso with a rigid centre at the eyes. This avoids drawing a duplicate ear
// over an unmoved silhouette. The high-resolution V12 bitmap stays intact at rest.
function sheet(make){
 const src=make(),dst=make(),A=600,B=480,N=40,M=N+1,D=B/N
 src.width=src.height=A;dst.width=dst.height=B
 const ct=src.getContext('2d'),out=dst.getContext('2d')
 const frame=out.createImageData(B,B),pixels=frame.data
 const us=new Float32Array(M*M),vs=new Float32Array(M*M)
 let rgba,previous
 function texture(img,gold){
  const id=[gold,S.mood,S.side,S.skin].join('/')
  if(id===previous)return
  ct.setTransform(A/900,0,0,A/900,0,0);ct.clearRect(0,0,900,900)
  ct.drawImage(img,0,0,900,900)
  const seam=S.mood==='wink'||S.mood==='tongue'?ct.getImageData(240,266,120,35).data:null
  stitches(ct,img,gold,S.mood,S.side,make)
  if(S.skin)flower(ct,gold)
  rgba=ct.getImageData(0,0,A,A).data
  // Reapply only the original dark stitches over the tongue. No advanced blend mode.
  if(seam)for(let j=0;j<35;j++)for(let i=0;i<120;i++){
   const from=(j*120+i)*4,to=((266+j)*A+i+240)*4
   if(seam[from]<112)for(let k=0;k<3;k++)rgba[to+k]=seam[from+k]
  }
  previous=id
 }
 function sample(){
  for(let j=0;j<N;j++)for(let i=0;i<N;i++){
   const n=j*M+i
   for(let row=0;row<D;row++){
    const t=row/D
    let u=us[n]*(1-t)+us[n+M]*t,v=vs[n]*(1-t)+vs[n+M]*t
    const du=(us[n+1]*(1-t)+us[n+M+1]*t-u)/D,dv=(vs[n+1]*(1-t)+vs[n+M+1]*t-v)/D
    for(let x=0,p=((j*D+row)*B+i*D)*4;x<D;x++,p+=4,u+=du,v+=dv){
     if(u<0||v<0||u>=A-1||v>=A-1){pixels[p+3]=0;continue}
     const a=u|0,b=v|0,q=4*(a+b*A),z=q+4*A
     if(!rgba[q+3]&&!rgba[z+7]){pixels[p+3]=0;continue}
     const fx=u-a,fy=v-b,w0=(1-fx)*(1-fy),w1=fx*(1-fy),w2=(1-fx)*fy,w3=fx*fy
     for(let k=0;k<4;k++)pixels[p+k]=rgba[q+k]*w0+rgba[q+k+4]*w1+rgba[z+k]*w2+rgba[z+k+4]*w3
    }
   }
  }
  out.putImageData(frame,0,0)
 }
 return function(img,gold){
  texture(img,gold)
  const dx=S.dragX,dy=S.dragY,p=S.pressure,ear=S.part==='ear'
  const travel=min(1,Math.hypot(dx,dy)*3.4)
  const ax=cap(S.anchor-S.grabX*.46,.39)*900,ay=cap(S.anchorY-S.grabY*.46,.39)*900
  const ex=cap(S.earX-dx,.27),ey=cap(S.earY-dy,.27)
  const tilt=dx*.62+ax/900*dy*.35+cap(S.vx,.95)*.028
  const sx=1+p*.042+abs(dx)*.12-travel*.178
  const sy=1-p*.079+abs(dy)*.15-travel*.124
  // Bounded surface compression at the edges of the safe rectangle.
  function wall(v,span){
   const q=max(0,abs(v)-365)
   return v*(1+q*q*span*.000067)
  }
  for(let j=0,n=0;j<=N;j++)for(let i=0;i<=N;i++,n++){
   const X=wall(i*900/N-450,travel),Y=wall(j*900/N-450,travel)
   const head=max(0,min(1,(214-Y+dy*270)/239))
   const theta=tilt*(.25+.75*head),a=cos(theta),b=sin(theta)
   const x=(X-dx*(200+161*head))/sx
   const y=(Y-dy*(235+117*head)-p*(22+8*head))/sy
   let u=a*x+b*y,v=a*y-b*x
   // Lock the muzzle to the skull. Allow the gripped cheek or belly to bulge.
   const free=min(1,max(0,abs(u)-100,abs(v+65)-84)/80)
   const reach=bell(Math.hypot(u-ax,v-ay)/218)*free
   const flap=bell((abs(u)-290)/155)*bell((v+(gold?146:248))/(gold?176:149))*free
   const grab=ear&&u*S.side>0?1:0
   const ox=(u-ax)*p*.24-dx*(ear?79:125)
   const oy=(v-ay)*p*.23-dy*(ear?86:128)
   u+=reach*ox-flap*(ex*148*(1-grab)+grab*dx*66)
   v+=reach*oy-flap*(ey*141+ex*(u>0?71:-71)+grab*dy*87)
   us[n]=(u+450)*A/900;vs[n]=(v+450)*A/900
  }
  sample()
  return dst
 }
}
function flower(c,gold){
 const x=gold?606:614,y=gold?219:212
 for(let i=0;i<5;i++){
  const a=i*1.257
  c.fillStyle=skins[S.skin][4];c.beginPath();c.ellipse(x+cos(a)*18,y+sin(a)*18,19,14,a,0,7);c.fill()
 }
 c.fillStyle='#fff9ce';c.beginPath();c.arc(x,y,12,0,7);c.fill()
}
let deform
export function plush(c,size,make=()=>document.createElement('canvas')){
 const img=photos[toys[S.index]],gold=S.index===1
 if(!img)return
 c.save();c.scale(size/900,size/900)
 const active=S.down||S.animating||S.pressure>.004
 if(active){
  if(!deform)deform=sheet(make)
  c.drawImage(deform(img,gold),-450,-450,900,900)
 }else{
  c.translate(0,342);c.scale(1,1+.004*sin(S.time*2.7));c.translate(-450,-792)
  c.drawImage(img,0,0,900,900)
  if(S.skin)flower(c,gold)
 }
 if(active&&S.pressure>.02){
  const x=cap((S.anchor-S.grabX*.46)*900+S.dragX*426,349)
  const y=cap((S.anchorY-S.grabY*.46)*900+S.dragY*391+S.pressure*22,355)
  const r=S.part==='ear'?52:68
  const g=c.createRadialGradient(x,y,0,x,y,r)
  g.addColorStop(0,'#61352127');g.addColorStop(.72,'#61352109');g.addColorStop(1,'#61352100')
  c.globalAlpha=S.pressure;c.fillStyle=g;c.fillRect(x-r,y-r,r*2,r*2)
 }
 c.restore()
}
