import {pose} from './bag-pose.js'
import {S,toys,dog,crust} from './squishy-core.js'
import {drawBubbleSheet,photos,rrPath} from './squishy-art.js'
import {plush} from './plush.js'
import {recipes,cellX,cellY} from './confections.js'
import {filling} from './liquid.js'

export function product(c,i,mini=false,makeCanvas){
 const id=toys[i]
 if(i===1||i===2){
  if(mini){
   if(photos[id])c.drawImage(photos[id],-500,-500,1000,1000)
  }else plush(c,1010,makeCanvas)
 }else if(i===9){
  drawBubbleSheet(c,875,{...S,popped:mini?[]:S.popped})
 }else{
  const img=i===18?photos.wafer:photos['sweet'+i],recipe=recipes[i],grid=recipe[0]<150
  for(let j=0;j<(grid?9:1);j++){
   const x=grid?cellX(j):0,y=grid?cellY(j):0,size=grid?244:860
   const open=grid&&!mini&&S.hits.find(h=>h.k===j)
   if(img&&open){
    // Open the pressed square in four pieces about the actual point of contact.
    const amount=Math.min(1,open.mass),k=img.width/size
    const splitX=Math.max(39,Math.min(size-39,open.x-x+size/2))
    const splitY=Math.max(40,Math.min(size-40,open.y-y+size/2))
    const xs=[0,splitX,size],ys=[0,splitY,size]
    for(let row=0;row<2;row++)for(let col=0;col<2;col++){
     const u=xs[col],v=ys[row],w=xs[col+1]-u,h=ys[row+1]-v
     c.save()
     c.translate(x+u+(w-size)*.5+(col-.5)*amount*14,y+v+(h-size)*.5+(row-.5)*amount*16)
     c.rotate(amount*.12*Math.sin(open.seed*19+col+row*7))
     c.drawImage(img,u*k,v*k,w*k,h*k,-w/2,-h/2,w,h)
     c.restore()
    }
   }else if(img)c.drawImage(img,x-size/2,y-size/2,size,size)
   else{
    c.beginPath();c.ellipse(x,y,recipe[0],recipe[1],recipe[2],0,6.284);c.fillStyle=recipe[4];c.fill()
   }
  }
 }
}
function shade(c,x,y,rx,ry,strength){
 c.save();c.translate(x,y);c.scale(rx,ry)
 const shadow=c.createRadialGradient(0,0,0,0,0,1)
 shadow.addColorStop(0,'rgba(77,36,9,'+strength+')')
 shadow.addColorStop(1,'rgba(77,36,9,0)')
 c.fillStyle=shadow;c.fillRect(-1,-1,2,2);c.restore()
}
export function bag(c,cx,cy,size,font,makeCanvas){
 c.save();c.translate(cx,cy);c.scale(size/1000,size/1000)
 if(dog()){
  shade(c,26+S.dragX*330,374+S.dragY*210,379,73,.33)
  shade(c,38+S.dragX*360,99+S.dragY*315,458,426,.25)
  product(c,S.index,false,makeCanvas)
  c.restore()
  return
 }
 const {a,c:skew,d,offset,shift,sx,sy}=pose(S)
 c.translate(offset,0);c.transform(a,0,skew,d,0,0)
 c.translate(shift,0)
 c.scale(sx,sy)
 const id=S.kind
 if(photos.cast)c.drawImage(photos.cast,id%4*228,Math.floor(id/4)*228,228,228,-500,-500,1000,1000)
 else shade(c,0,20,415,405,.38)
 product(c,id)
 if(crust()){
  if(S.down&&S.hits.length){
   const x=S.x*1000,y=S.y*1000
   shade(c,x+8,y+13,110,97,.3*S.pressure)
  }
  filling(c,S,makeCanvas,photos.shards,photos)
 }
 if(S.wrapped&&photos.film){
  const dx=(S.pull-S.drift)*25,dy=S.pressure*2.7
  c.drawImage(photos.film,id%4*412,Math.floor(id/4)*412,412,412,-500+dx,-500+dy,1000,1000)
 }
 c.restore()
}
