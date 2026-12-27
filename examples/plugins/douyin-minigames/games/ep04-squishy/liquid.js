import {recipes,cellX,cellY,edible} from './confections.js'
const {cos,sin,abs,max,min,sqrt,floor,ceil}=Math
const sat=t=>max(0,min(1,t))
const mix=(a,b,t)=>a+(b-a)*t
const pigment=c=>[1,3,5].map(i=>parseInt(c.slice(i,i+2),16))
const smooth=t=>t*t*(3-2*t)
const SIDE=900

// Coherent turbulence is sampled in material coordinates. Never reseed in a frame.
function noiseTile(){
 let seed=9347
 const tile=new Float32Array(128*128)
 for(let i=0;i<tile.length;i++){
  seed=(Math.imul(seed,1664525)+1013904223)>>>0
  tile[i]=seed/2147483648-1
 }
 return function(u,v){
  const i=floor(u),j=floor(v),s=smooth(u-i),t=smooth(v-j)
  const x=i&127,x1=(i+1)&127,y=(j&127)*128,y1=((j+1)&127)*128
  return mix(mix(tile[y+x],tile[y+x1],s),mix(tile[y1+x],tile[y1+x1],s),t)
 }
}

export function pocket(h,S){
 const grid=h.k>=0, age=S.time-h.t, v=recipes[S.kind][8]
 const push=S.pressure, wet=1-Math.exp(-max(0,age-.045)*(10.9-v*2.1))
 const spread=grid?69:(S.kind===3?76:83)+8*S.damage
 const R=spread*(h.mass<=1?sqrt(h.mass):1+.169*(h.mass-1))*(.70+.30*wet)*(1+push*.104-S.pinch*.075)
 const a=h.angle,dx=cos(a),dy=sin(a),jitter=(h.seed-.5)*.49
 const lean=grid?(cellX(h.k)-h.x)*wet*.66:jitter*R*.47
 const lift=grid?(cellY(h.k)-h.y)*wet*.66:0
 const edgeX=398-min(221,R)*.63,edgeY=354-min(221,R)*.62
 const x=max(-edgeX,min(edgeX,h.x+lean+h.flow))
 const y=max(-edgeY,min(edgeY,h.y+lift+h.vertical+R*(.02+.025*wet)))
 return {h,grid,age,R,wet,dx,dy,x,y,v,jitter}
}

export function makeSurface(canvas,N=360){
 canvas.width=canvas.height=N
 const ctx=canvas.getContext('2d'),image=ctx.createImageData(N,N),out=image.data
 const unit=SIDE/N,scale=1/unit,m=N*.5
 const bed=new Float32Array(N*N),chip=new Float32Array(N*N),mask=new Uint8Array(N*N)
 const distance=new Float32Array(N*N)
 let id=-1
 const field=new Float32Array(N*N),height=new Float32Array(N*N)
 const wx=new Float32Array(N*N),wy=new Float32Array(N*N)
 const noise=noiseTile()
 // A compact smooth union of tapered swept sections. Neighbouring vents share
 // a single meniscus, contact shadow, normal field and reflected light source.
 function deposit(x0,y0,x1,y1,r0,r1,neck=0){
  const r=max(r0,r1)
  if(r<.6)return
  const pad=r+38
  const xMin=max(1,floor((min(x0,x1)-pad)*scale+m)),xMax=min(N-2,ceil((max(x0,x1)+pad)*scale+m))
  const yMin=max(1,floor((min(y0,y1)-pad)*scale+m)),yMax=min(N-2,ceil((max(y0,y1)+pad)*scale+m))
  const du=x1-x0,dv=y1-y0,inv=1/(du*du+dv*dv+.0001)
  const k=min(31,r*.52),ik=.25/k
  for(let j=yMin;j<=yMax;j++){
   let i=j*N+xMin
   for(let x=xMin;x<=xMax;x++,i++){
    const a=wx[i]-x0,b=wy[i]-y0,t=sat((a*du+b*dv)*inv)
    const u=a-du*t,v=b-dv*t,rad=(r0+t*(r1-r0))*(1-neck*t*(1-t)*4)
    const d=rad-sqrt(u*u+v*v),f=field[i]
    if(d>f-k){
     const extra=max(0,k-abs(f-d))
     field[i]=max(f,d)+extra*extra*ik
    }
   }
  }
 }
 // A cutout is clipped to actual shell coverage. Its broken rim remains behind
 // after the contents have been swept elsewhere. Wet coverage and dry chips
 // are deliberately separate so one cannot generate another shell hit.
 function expose(q){
  const {h,age}=q,r=(q.grid?78:111)*smooth(sat((age-.022)*6.7))*(1+.088*min(2,h.mass))
  if(r<.5)return
  const a=max(1,floor((h.x-r-33)*scale+m)),b=min(N-1,ceil((h.x+r+33)*scale+m))
  const top=max(1,floor((h.y-r-33)*scale+m)),bottom=min(N-1,ceil((h.y+r+33)*scale+m))
  for(let j=top;j<bottom;j++){
   const dy=(j-m)*unit-h.y
   for(let col=a,i=j*N+a;col<b;col++,i++){
    if(!mask[i])continue
    const dx=(col-m)*unit-h.x
    const d=r-sqrt(dx*dx+dy*dy*1.05)+(chip[i]*1.49+wave[i]*17)*sat(r/45)
    if(d>bed[i])bed[i]=d
   }
  }
 }
 function ribbon(q,S){
  const points=q.h.trail
  let x=q.x,y=q.y
  for(let j=points.length-1;j>=0;j--){
   const p=points[j],age=S.time-p.t
   if(age>1.15)break
   const fade=1-age/1.15,r=q.R*fade*(.3+.19*fade)
   deposit(x,y,p.x,p.y,r,r*.85,.16)
   x=p.x;y=p.y
  }
 }
 function pump(q,S,last){
  const {h,grid,R,dx,dy,wet,x,y,v,jitter}=q
  expose(q)
  if(h.trail?.length)ribbon(q,S)
  // Wet the existing open fissures first, including secondary branches.
  for(let i=0;i<6;i++){
   const ray=h.rays[i],main=i%3===0
   const reach=min(ray.length-1,(main?5.1:2.9)*sat((q.age-.045)*6))
   if(reach<=0)continue
   const n=floor(reach),a=ray[n],b=ray[min(n+1,ray.length-1)]
   const u=mix(a[0],b[0],reach-n),w=mix(a[1],b[1],reach-n)
   const r=(main?7:4.5)*sat((q.age-.045)*14)
   const mouth=ray[Math.min(2,n)]
   deposit(h.x,h.y,h.x+mouth[0],h.y+mouth[1],r+R*.22,r+R*.11)
   deposit(h.x+mouth[0],h.y+mouth[1],h.x+u,h.y+w,r+R*.11,r*.27)
  }
  if(R<1.5)return
  // The bead at the vent stays attached as a slower, heavier mass slides off.
  const drag=min(1,Math.hypot(h.flow,h.vertical)/221),span=R*(.32+.32*(1-wet)+S.pinch*.3+drag*.21)
  deposit(h.x,h.y,x,y,R*.53,R*.69,.32+drag*.52)
  deposit(x-dx*span,y-dy*span,x+dx*span,y+dy*span,R*(.66+jitter*.43),R*(.64-jitter*.4),.17)
  const curl=h.seed*5.7+S.mix*.57
  for(let j=0;j<4;j++){
   const a=curl+j*1.91,u=cos(a),w=sin(a),len=R*(.53+.19*sin(j*4.4+curl))
   const edgeX=x+u*len+.035*h.flow,edgeY=y+w*len+R*.11
   deposit(x+u*R*.19,y+w*R*.19,edgeX,edgeY,R*.34,R*(.3+.09*cos(3*j+curl)),.24)
  }
  // Slower, uneven rivulets gather at the lower wall. Viscous creams run less.
  const fall=R*(grid? .43 : .42+(1-v)*.42)*wet*(1-S.pressure*.33)
  const tail=R*(.24+.075*sin(curl*3))
  const bx=x+R*(.48+jitter)*dx,by=y+.39*R
  deposit(bx,by,bx+R*jitter,by+fall*.8,R*.3,tail,.39)
  deposit(x-.39*R,y+R*.19,x-.52*R+h.flow*.05,y+fall*.83,R*.35,tail*.67,.27)
  // A thin elastic ligament is pinned to the slower wall while the leading
  // edge is pulled away. Its centre narrows first, then retracts on release.
  const strain=sat((Math.hypot(h.flow,h.vertical)-27)/140)*h.stretch
  if(strain>.035&&R>20){
   const side=h.flow<0?-1:1
   const startX=h.x-side*R*.36,startY=h.y+R*.34
   const tipX=x+side*R*.52,tipY=y+R*.23
   const slack=R*(.17+.32*strain)
   let a=startX,b=startY,width=R*.15
   for(let j=1;j<=6;j++){
    const f=j/6,curve=4*f*(1-f)
    const u=mix(startX,tipX,f)-curve*h.vertical*.12,w=mix(startY,tipY,f)+curve*slack
    const tail=max(2.6,R*.145*(1-curve*.85))*(.6+.4*strain)
    deposit(a,b,u,w,width,tail)
    a=u;b=w;width=tail
   }
  }
  // Accumulated material is displaced into the advancing lip under the finger.
  if(h===S.active&&S.down&&R>14){
   const ux=S.x*1000,uy=S.y*1000,dd=Math.hypot(ux-x,uy-y)
   if(dd<R*1.46+53){
    const rx=min(391,max(-391,ux+S.handX*66)),ry=min(350,max(-350,uy+S.handY*64))
    deposit(x,y,rx,ry,R*.61,min(76,R*.52),.2)
   }
  }
  if(last&&S.mix>.08){
   const len=Math.hypot(last.x-x,last.y-y)
   if(len<365&&len>24&&(h.stretch>.025||last.h.stretch>.025||len<1.75*(last.R+R))){
    const radius=min(R,last.R)
    const midX=(x+last.x)*.5+S.drift*68,midY=(y+last.y)*.5+min(46,len*.16)
    deposit(last.x,last.y,midX,midY,radius*.39,radius*.17,.32)
    deposit(midX,midY,x,y,radius*.17,radius*.38,.36)
    if(len>radius*1.15){
     const mY=midY+radius*.56
     deposit(last.x,last.y,midX,mY,radius*.17,4,.46)
     deposit(midX,mY,x,y,4,radius*.21,.4)
    }
   }
  }
 }

 const wave=new Float32Array(N*N),detail=new Float32Array(N*N),phase=new Float32Array(N*N)
 for(let y=0,i=0;y<N;y++)for(let x=0;x<N;x++,i++){
  const a=x*unit,b=y*unit
  wave[i]=noise(a/58,b/44)+.55*noise(a/26,b/19)+.14*noise(a/12,b/11)
  chip[i]=noise(a/21+8.2,b/20)*15+noise(a/13,b/10)*4.8+noise(a/5,b/6)*1.4
  detail[i]=noise(a/82+37,b/65)+.57*noise(a/29,b/28)+.25*noise(a/13,b/10)
 }
 function prepare(S){
  if(id!==S.kind){
   id=S.kind
   for(let i=0;i<mask.length;i++){
    const solid=edible(id,(i%N-m)*unit,(floor(i/N)-m)*unit)
    mask[i]=solid?1:0
    distance[i]=solid?0:500
   }
   // Distance from the actual material, including concave surfaces.
   for(const step of [1,-1]){
    const diagonal=unit*1.414
    for(let i=step>0?N+1:N*N-N-2;step>0?i<N*N-N-1:i>N;i+=step){
     if(!mask[i])distance[i]=min(distance[i],distance[i-step]+unit,distance[i-step*N]+unit,distance[i-step*(N-1)]+diagonal,distance[i-step*(N+1)]+diagonal)
    }
   }
  }
  bed.fill(-44);field.fill(-45);height.fill(0);phase.fill(0);out.fill(0)
  const reach=sat(S.damage*2+.24),pull=S.drift*285, twist=sin(S.mix*.93)*4, w=sin(S.mix*1.65)
  for(let y=0,i=0;y<N;y++){
   const Y=(y-m)*unit
   const lean=pull*cos(Y*.014+.6)*.19
   for(let x=0;x<N;x++,i++){
    const X=(x-m)*unit
    wx[i]=X+reach*(wave[i]*(9+twist)+detail[i]*(4+w*2)+lean)
    wy[i]=Y+reach*(detail[i]*(9-twist)-wave[i]*4+Y*(.08*S.pressure-.03*S.pinch))
   }
  }
 }
 function relief(S){
  const press=S.pressure,v=recipes[S.kind][8]
  const pull=S.swirlX+S.drift*118,tilt=sin(S.mix*1.55)*.53,t=S.mix*8+S.damage*27
  const tx=S.x*1000,ty=S.y*1000,force=press*(S.down?1:press)
  const radius=49+press*32,rr=1/(radius*radius)
  const vertical=1+press*.3+S.pinch*.11,spread=1-abs(S.drift)*1.3-S.pinch*.32
  for(let y=1;y<N-1;y++){
   const Y=(y-m)*unit,edgeY=374-abs(Y),dy=Y*vertical
   for(let x=1,i=y*N+1;x<N-1;x++,i++){
    if(field[i]<-20&&bed[i]<-18)continue
    const X=(x-m)*unit
    const wallX=409-abs(X)-wave[i]*9,wallY=edgeY-detail[i]*10
    const corner=max(0,78-wallX)*max(0,78-wallY)/96
    const wall=min(min(wallX,wallY)-corner,(S.wrapped?28:42)+wave[i]*7+detail[i]*4-distance[i])
    const d=field[i]=min(wall,field[i])-max(0,30-abs(wall-field[i]))**2/120
    if(d<=0)continue
    // Fold two materials along the direction of shear, leaving pale strings
    // between layers even once the elastic surface has relaxed.
    const ax=X-tx,ay=Y-ty,r2=(ax*ax+ay*ay)*rr
    const groove=max(0,1-r2),slope=(ax*S.handX+ay*S.handY)/radius
    const ridge=max(0,1-abs(r2-1.1)*.64)
    const u=X*spread-pull+t-ax*groove*.41*force,vv=dy+tilt*X*.34-S.swirlY-ay*groove*.41*force
    const a=noise(u/128,vv/116),b=noise(u/56+2,vv/65-4)
    const vein=noise(u/154+b*.52+a*.26,vv/85+a*1.43+detail[i]*.22+tilt*b)
    const sw=abs(vein+.08)
    phase[i]=S.kind===4?sat(.5+(X+Y-pull*.32-S.swirlY*.33+vein*91+detail[i]*36)/92):sat(.1+.32*vein+.28*a+.085*b+.19*max(0,1-sw*7)+.09*max(0,1-abs(sw-.18)*18))
    const grain=noise(u/15,vv/14)
    const bump=a*3+b*1.9+detail[i]*1.7+grain*.12+vein*1.7+phase[i]*1.12
    const high=sqrt(d*(11+6*v))/(1+d*.0029)
    const swept=force*(ridge*ridge*(6.8+max(-3,slope*6.5))-groove*groove*high*.72)
    height[i]=max(.05,high*(1-.2*press)+sat(d/15)*(bump+swept))
   }
  }
 }
 function shade(S){
  const rec=recipes[S.kind],body=pigment(rec[6]),second=pigment(rec[7]),v=rec[8]
  const reflection=1.25-v*.58, mixGain=.57+min(.56,S.mix*.32)
  const k=.5*scale
  for(let y=2;y<N-2;y++){
   for(let x=2,i=y*N+2;x<N-2;x++,i++){
    const d=field[i],p=i*4
    if(d<-.4&&bed[i]<-13){
     // Occlusion is contact-dark at the lip, broader and weaker downstream.
     const shadow=max(0,1+d/13)
     const umbra=max(0,1+min(0,field[i-N*2-1])/14)
     if(shadow+umbra>0){out[p]=69;out[p+1]=25;out[p+2]=12;out[p+3]=54*shadow*shadow+27*umbra*umbra}
     continue
    }
    const pocketDepth=bed[i],lip=sat(.55+pocketDepth*scale),melt=sat((d+5.5)/21),tint=S.kind===4?sat(.5+((x+y-N)*unit+detail[i]*24)/70):.18+.21*wave[i]
    const dx=(height[i-1]-height[i+1])*k,dy=(height[i-N]-height[i+N])*k
    const iz=1/sqrt(1+dx*dx+dy*dy),a=dx*iz,b=dy*iz
    const diff=-a*.43-b*.64+iz*.61
    const rim=1-iz
    const thick=sat(height[i]/29),fresnel=rim*rim
    const strand=phase[i],caustic=max(0,a*.64+b*.73)*rim
    const cream=S.kind===4?strand:sat(strand*mixGain*(1.07+v*.28)+.17*caustic+(1-thick)*.36)
    const hue=.75+.35*diff-.13*thick+.08*wave[i]+.079*strand+.082*iz
    // Window key, broken vertical strip and warm fill. Highlights come only
    // from the changing surface normal, never from a painted white outline.
    const su=(a+.18)*7.5,sv=(b+.215-a*.29)*22
    const d1=su*su+sv*sv
    const narrow=(a+.294+b*.14)*39
    const broad=(b+.28)*3.3
    const d2=narrow*narrow+broad*broad
    const side=(a-.46+b*.43)*34
    const q=1/(1+.29*su*su+.056*sv*sv)
    const spec=reflection*(.89/(1+d1*d1)+.67/(1+d2*d2)+.27*q*q+.49/(1+side*side+8*b*b))
    const glint=(spec*.51+.34*fresnel+.27*caustic)*(.48+.42*thick+detail[i]*.18)
    const fall=1-.29*sat(1-d/6)
    for(let j=0;j<3;j++){
     const lit=mix(body[j],second[j],cream)*hue
     const light=fall*lit+(256-.36*lit)*glint+caustic*(j===2?12:52)+(.052+thick*.023)*body[j]
     const toned=light>221?221+33*(light-221)/(light-188):light
     const cavity=mix(body[j],second[j],tint)*(.62+.095*detail[i]+.37*sat(pocketDepth/34))+(j===2?5:9)
     const broken=mix(cavity,(j===2?191:252)*(.93+chip[i]*.006),.69*sat(1-abs(pocketDepth-3.6)*.15))
     out[p+j]=mix(pocketDepth<0?mix(body[j],second[j],cream)*.78:broken,toned,melt)
    }
    out[p+3]=max(lip*247,((147+87*thick+15*v)*melt),pocketDepth<0?max(0,68+pocketDepth*6)*(1-melt):0)
   }
  }
 }
 function bubbles(pockets){
  // Small air pockets distort the highlights, with a shaded upper rim.
  for(const q of pockets){
   const {x,y,R,h}=q
   for(let j=0;j<23;j++){
    const a=j*2.399+h.seed*13,d=R*sqrt((j+.5)/24)
    const u=x+d*cos(a),w=y+d*sin(a),r=(j%7===0?7:1.4+(j%4)*.72)*min(1,R/74)
    if(r<1.2||abs(u)>407||abs(w)>381||field[Math.round(w*scale+m)*N+Math.round(u*scale+m)]<r+2)continue
    const cx=u*scale+m,cy=w*scale+m,sz=max(.74,r*scale)
    for(let yy=floor(cy-sz);yy<=ceil(cy+sz);yy++)for(let xx=floor(cx-sz);xx<=ceil(cx+sz);xx++){
     const a=(xx-cx)/sz,b=(yy-cy)/sz,n=a*a+b*b
     if(n>1.06)continue
     const p=4*(yy*N+xx),w=max(0,1-((a+.28)**2+(b+.48)**2)*4)
     const v=(a+b)*.6*n
     for(let c=0;c<3;c++)out[p+c]=out[p+c]*(.91+min(0,v)*.32)+max(0,v)*96+w*161
    }
   }
  }
 }
 function draw(S,pockets){
  prepare(S)
  let prior
  for(const q of pockets){pump(q,S,prior);prior=q}
  relief(S);shade(S);bubbles(pockets)
  ctx.putImageData(image,0,0)
 }
 function covers(x,y){
  const col=Math.round(x*scale+m),row=Math.round(y*scale+m)
  return col>=1&&row>=1&&col<N-1&&row<N-1&&(field[row*N+col]>=-1.2||bed[row*N+col]>=0)
 }
 // The clear film is tight to each lobe. Slide crumbs back along the
 // distance gradient, so even an edge press cannot eject them onto the wood.
 function confine(x,y,pad,h){
  x=max(-440,min(440,x));y=max(-440,min(440,y))
  for(let n=0;n<3;n++){
   const j=Math.round(y*scale+m)*N+Math.round(x*scale+m)
   const gap=distance[j]-pad
   if(gap<=0)break
   const dx=distance[j-1]-distance[j+1],dy=distance[j-N]-distance[j+N]
   const mag=sqrt(dx*dx+dy*dy)
   if(mag<.01||n===2){
    // At the saddle between two candies retreat toward this contact.
    let a=0,b=1
    for(let k=0;k<7;k++){
     const f=(a+b)*.5
     const i=Math.round(mix(h.y,y,f)*scale+m)*N+Math.round(mix(h.x,x,f)*scale+m)
     if(distance[i]<=pad)a=f;else b=f
    }
    x=mix(h.x,x,a);y=mix(h.y,y,a);break
   }
   x=max(-440,min(440,x+dx*gap/mag));y=max(-440,min(440,y+dy*gap/mag))
  }
  return [x,y]
 }
 return {draw,canvas,covers,confine}
}

function fault(c,q,r){
 const amt=sat(q.age*25),alpha=1-sat((q.age-.066)/.14)
 c.save();c.translate(q.h.x,q.h.y);c.globalAlpha=alpha
 c.beginPath()
 for(const ray of q.h.rays){
  c.moveTo(0,0)
  for(let j=1;j<ray.length&&j<=Math.ceil(ray.length*amt);j++)c.lineTo(ray[j][0],ray[j][1])
 }
 c.lineWidth=10*amt;c.strokeStyle=r[5];c.stroke()
 c.translate(-2,-2);c.lineWidth=4.5*amt;c.strokeStyle='#fff1c9';c.stroke()
 c.restore()
}
function pearl(c,x,y,r,kind,photo){
 c.save();c.translate(x,y)
 const shadow=c.createRadialGradient(r*.2,r*.31,r*.19,r*.23,r*.38,r*1.27)
 shadow.addColorStop(0,'#261018aa');shadow.addColorStop(1,'#21082000')
 c.fillStyle=shadow;c.fillRect(-r*1.6,-r*1.6,r*3.2,r*3.3)
 if(kind===13&&photo)c.drawImage(photo,-r,-r,2*r,2*r)
 else{
  const jade=kind===15
  const g=c.createRadialGradient(-r*.27,-r*.47,.04*r,0,0,r)
  g.addColorStop(0,'#ffffff');g.addColorStop(.11,'#fffffff4')
  g.addColorStop(.18,jade?'#91fbcc':'#9980e2');g.addColorStop(.34,jade?'#28bd97':'#51348a')
  g.addColorStop(.67,jade?'#0f9878':'#2b1559');g.addColorStop(.9,jade?'#48e7c0':'#6148b3')
  g.addColorStop(1,jade?'#26856f':'#43356a')
  c.beginPath();c.arc(0,0,r,0,Math.PI*2);c.fillStyle=g;c.fill()
  c.beginPath();c.arc(.48*r,.42*r,.105*r,0,Math.PI*2);c.fillStyle='#fff9efb3';c.fill()
 }
 c.restore()
}
function flakes(c,q,S,atlas,photos,count){
 const {R,h,x,y,age,grid}=q
 const fly=smooth(sat((age-.025)*6.3)),rest=sat((age-.13)*4.5),id=S.kind
 if(!fly||!atlas)return
 const activity=sat(h.stretch),expel=Math.sin(Math.PI*sat((age-.032)*3.65)),scatter=S.wrapped?.6:1
 const radial=(grid?74:107)*(1+.055*min(2,h.mass))
 const step=count>15?3:count>8?2:1
 for(let i=0;i<h.crumbs.length;i+=step){
  const f=h.crumbs[i],drifter=i%3===1||i%7===0,anchor=drifter?.66+.2*f.d:.05+.074*f.d
  const ring=i<18,move=anchor*min(1,age*4.2)
  const a=(ring?i*.349066+h.angle+sin(f.spin*23)*.151:f.a)+h.spin*(drifter?.82:.24)+S.mix*.018*f.d
  const d=(ring?.61+.32*f.d:.24+.68*f.d+(i%3===1?.45*scatter:0))
  const size=(ring?38+37*sat(f.spin*.3):15+f.scale*1.69)*(grid?.73:1)*(.5+.5*fly)
  const r=fly*(radial*d+expel*(18+scatter*29*f.d)+S.pressure*4)
  let u=mix(h.x,x,move)+cos(a)*r+S.handX*size*anchor
  let v=mix(h.y,y,move)+sin(a)*r*.916+S.handY*size*anchor-23*expel*(.5+f.d)
  if(S.wrapped)[u,v]=surface.confine(u,v,max(0,20-size*.37+sin(f.spin*13)*8),h)
  if(abs(u)>474-size*.4||abs(v)>469-size*.4)continue
  c.save();c.translate(u,v);c.rotate(f.spin+fly*1.31+expel*.82+h.spin*f.d+activity*.28)
  c.globalAlpha=fly*(drifter?.94:1)
  const z=size*(1+.15*expel)
  const piece=(i+floor(h.seed*12))%12
  c.drawImage(atlas,piece*64,id*64,64,64,-z*.5,-z*.5,z,z*(1-.14*cos(f.d*5+rest)))
  c.restore()
 }
 if(id===17||id===15||id===13){
  const a=smooth(sat((age-.061)*6)),n=id===13?1:id===17?3:2
  if(!a)return
  for(let j=0;j<n;j++){
   const b=h.angle+j*2.27+h.spin*1.23+j*.24*S.mix
   const d=id===13?8:min(R,116)*(.39+j*.12)+expel*38
   const k=id===13?.38:.83
   let px=mix(h.x,x,k)+d*cos(b)+S.handX*27,py=mix(h.y,y,k)+d*sin(b)+S.handY*26-21*expel
   if(S.wrapped)[px,py]=surface.confine(px,py,0,h)
   if(abs(px)<424&&abs(py)<425)pearl(c,px,py,(id===13?57:id===17?31-j*3:26+j*4)*a*(1+.14*expel),id,photos?.hazel)
  }
 }
}
let surface,at=-1,lastHit=null,revision=-1,slowFrames=0,compact=false
// Route touches on the actual merged meniscus (including trails outside the
// food) back to its nearest live source. Never reuse another toy's field.
export function wetAt(S,x,y){
 if(!S.hits.length)return null
 const drawn=lastHit===S.hits[S.hits.length-1]&&surface?.covers(x,y)
 let target=null,dist=Infinity
 for(const h of S.hits){
  const q=pocket(h,S),gap=Math.hypot(q.x-x,q.y-y)
  if((drawn||gap<q.R*.75)&&gap<dist){target=h;dist=gap}
 }
 return target
}
export function filling(c,S,makeCanvas=()=>document.createElement('canvas'),atlas,photos){
 if(!S.hits.length||!recipes[S.kind])return
 const recipe=recipes[S.kind],pockets=S.hits.map(h=>pocket(h,S))
 for(const q of pockets)if(q.age<.21)fault(c,q,recipe)
 if(!surface)surface=makeSurface(makeCanvas())
 const end=S.hits[S.hits.length-1]
 if(end!==lastHit||revision!==S.revision||S.time-at>=.027){
  if(!compact&&(slowFrames>=4||pockets.length>8)){surface=makeSurface(surface.canvas,256);compact=true}
  const begin=performance.now()
  surface.draw(S,pockets);lastHit=end;at=S.time;revision=S.revision
  slowFrames=performance.now()-begin>24 ? slowFrames+1 : 0
 }
 c.drawImage(surface.canvas,-450,-450,900,900)
 for(const q of pockets)flakes(c,q,S,atlas,photos,pockets.length)
}

