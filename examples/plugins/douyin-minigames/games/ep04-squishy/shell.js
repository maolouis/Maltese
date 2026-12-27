const tau=Math.PI*2,cl=x=>Math.max(0,Math.min(1,x))
function oval(c,x,y,w,h,color,r=0){
 c.beginPath();c.ellipse(x,y,w,h,r,0,tau);c.fillStyle=color;c.fill()
}
function path(c,points){
 c.beginPath();for(const p of points)c.lineTo(...p)
}
function gradient(c,a,b,d){
 const g=c.createRadialGradient(-30,-46,1,0,0,82)
 g.addColorStop(0,a);g.addColorStop(.58,b);g.addColorStop(1,d);return g
}
// Shared jagged borders keep adjacent pieces flush until they lift.
function rays(x,y){
 return Array.from({length:11},(_,i)=>{
  const a=i*tau/11+.14*Math.sin(i*13.3),dx=Math.cos(a),dy=Math.sin(a)
  return Array.from({length:9},(_,j)=>{
   const f=j/8,k=j===0||j===8?0:4*Math.sin(33*i+8*j)
   return [x*(1-f)+dx*77*f-dy*k,y*(1-f)+dy*77*f+dx*k]
  })
 })
}
function lines(c,pts,end,color,w){
 const len=cl(end)*(pts.length-1),n=Math.floor(len),last=pts[n],next=pts[n+1]
 path(c,pts.slice(0,n+1))
 if(next)c.lineTo(last[0]+(next[0]-last[0])*(len-n),last[1]+(next[1]-last[1])*(len-n))
 c.strokeStyle=color;c.lineWidth=w;c.stroke()
}
export function shell(c,size,o,id){
 const [top,mid,edge,ink,fill]=id==='mochi'?['#e1ffeb','#6bd6bf','#188c8f','#195968','#ffb336']:id==='gummy'?['#fff6be','#ffcc60','#ea7928','#94401d','#e55069']:['#ffd8d9','#ff6484','#d92354','#942343','#ffac31']
 const d=o.damage||0,open=cl((d-.44)/.55),cr=cl(d/.43)
 const x=o.cx||0,y=o.cy||0,r=rays(x,y)
 c.save();c.scale(size/200,size/200);c.lineCap='round';c.lineJoin='round'
 const glaze=gradient(c,top,mid,edge),cream=gradient(c,'#fffcdf','#ffdf91',fill)
 function coating(){
  oval(c,0,0,77,77,glaze)
  oval(c,-34,-46,23,9,'#ffffff94',-.6);oval(c,-55,-23,4,6,'#fff7ed',.36)
  for(let i=0;i<34;i++){
   const a=2.4*i,b=68*Math.sqrt((i+1)/35),u=b*Math.cos(a),v=b*Math.sin(a)
   if(u<-15&&v<-22)continue
   if(id==='mochi'){
    for(let k=0;k<5;k++)oval(c,u+2.6*Math.cos(k*tau/5),v+2.6*Math.sin(k*tau/5),1.8,1.9,'#fffceb')
    oval(c,u,v,1.4,1.4,'#ffae3f')
   }else{
    oval(c,u,v+1.1,1.85,3.2,'#8a311e4d',-u/96)
    oval(c,u,v,1.45,2.65,'#fff3ba',-u/96)
   }
  }
  c.beginPath();c.arc(0,0,73,.12,1.97);c.strokeStyle='#ffffff35';c.lineWidth=1.6;c.stroke()
 }
 if(!open)coating()
 else oval(c,0,3,75-open*9,74-open*12,cream)
 for(let i=0;i<11;i++){
  const a=r[i],b=r[(i+1)%11],order=(i*7)%11
  const bridge=[a[4],[(a[4][0]+b[4][0])/2+3,(a[4][1]+b[4][1])/2-3],b[4]]
  if(!open){
   const f=cl((cr-order*.059)*2.35)
   if(!f)continue
   c.save();c.translate(.55,.77);lines(c,a,f,'#fff5d1',.8+cr);c.restore()
   lines(c,a,f,ink,.32+cr*.94)
   if(f>.48)lines(c,bridge,(f-.48)*2,ink,.67)
  }else{
   const rim=[]
   let a0=Math.atan2(a[8][1],a[8][0]),a1=Math.atan2(b[8][1],b[8][0])
   if(a1<a0)a1+=tau
   for(let j=1;j<7;j++){const t=a0+(a1-a0)*j/7;rim.push([77*Math.cos(t),77*Math.sin(t)])}
   const parts=[a.slice(0,5).concat([bridge[1]],b.slice(0,5).reverse()),a.slice(4).concat(rim,b.slice(4).reverse(),[bridge[1]])]
   parts.forEach((pts,j)=>{
    const lift=cl((open-order*.057-j*.16)*4.1),side=i%2?1:-1
    const px=pts.reduce((s,p)=>s+p[0],0)/pts.length,py=pts.reduce((s,p)=>s+p[1],0)/pts.length
    const tx=((order*41+j*78)%135)-67,ty=68+((i*23+j*9)%25)
    c.save()
    c.translate(px+(tx-px)*lift,py+(ty-py)*lift*lift-7*Math.sin(lift*Math.PI))
    c.rotate(side*lift*2.2);c.scale(1-.61*lift,1-.69*lift);c.translate(-px,-py)
    path(c,pts);c.closePath();c.lineWidth=2.4;c.strokeStyle='#fff1bf';c.stroke()
    c.fillStyle=glaze;c.fill();c.lineWidth=.8;c.strokeStyle=ink;c.stroke()
    const u=(px*2+pts[2][0])/3,v=(py*2+pts[2][1])/3
    oval(c,u,v,1.5,2.5,'#fff3ba',-.25)
    lines(c,pts.slice(0,3),.8,'#ffffffa0',.99)
    c.restore()
   })
  }
 }
 if(id!=='gummy'){
  for(let i=-2;i<=2;i++)oval(c,i*11,-72+Math.abs(i)*2+open*21,6,15,id==='paw'?'#4da878':'#ffb340',i*.69)
 }
 const ooze=cl((d-.51)/.46)
 if(ooze){
  c.save();c.translate(x*(1-ooze),y*(1-ooze)+5);c.scale(ooze,ooze)
  for(let i=-2;i<=2;i++){
   const h=38+13*Math.cos(i*3.7)+o.pressure*7
   oval(c,i*15,h/2,10,h/2+11,fill)
   oval(c,i*15-3,h+4,1.6,3,'#ffffffaa')
  }
  oval(c,0,0,50,36+3*Math.sin(o.time*2),gradient(c,'#fff8bc',fill,fill))
  oval(c,-20,-15,10,4,'#ffffffb5',-.46);c.restore()
 }
 c.restore()
}

