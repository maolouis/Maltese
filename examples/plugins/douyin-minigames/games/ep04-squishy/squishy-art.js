import { bubbleLocal, BUBBLE_COUNT, BUBBLE_RADIUS } from './squishy-core.js';

export const RAINBOW = ['#ff8fb1', '#ffb85c', '#ffe066', '#8ee08f', '#7fd4ff', '#b79bff'];
const RAINBOW_DARK = ['#cf587e', '#cf8a2c', '#c6a320', '#4ba055', '#3b9bcd', '#7a61c9'];

export function rrPath(ctx, x, y, w, h, r) {
  const rad = Math.min(r, Math.abs(w) / 2, Math.abs(h) / 2);
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.lineTo(x + w - rad, y);
  ctx.arcTo(x + w, y, x + w, y + rad, rad);
  ctx.lineTo(x + w, y + h - rad);
  ctx.arcTo(x + w, y + h, x + w - rad, y + h, rad);
  ctx.lineTo(x + rad, y + h);
  ctx.arcTo(x, y + h, x, y + h - rad, rad);
  ctx.lineTo(x, y + rad);
  ctx.arcTo(x, y, x + rad, y, rad);
  ctx.closePath();
}

// The cutout is a photographed-style air blister. The backing and the collapsed crease share its footprint.
export function drawBubbleSheet(ctx,s,opts) {
 const tile=photos.bubble
 if(!tile)return
 ctx.drawImage(tile,7*166,0,166,166,-.421*s,-.432*s,.842*s,.886*s)
 for(let i=0;i<BUBBLE_COUNT;i++){
  const q=bubbleLocal(i),flat=opts.popped[i],t=flat?Math.min(1,(opts.time-opts.popAt[i])*10):0
  const row=flat?6:(i+Math.floor(i/4))%6
  const w=.176*s*(1+.12*Math.sin(t*Math.PI)),h=.17*s*(1-.15*Math.sin(t*Math.PI))
  ctx.drawImage(tile,row*166,3,166,160,q.x*s-w*.5,q.y*s-h*.5,w,h)
 }
}

export const photos={}
export function preloadSprites(done,front=false){
 for(const id of front?['gold','oak','sun']:['white',"film","shards","cast","wafer","hazel","bubble",...[10,11,13,12,0,7,16,17,15,5,8,6,14,3,4].map(i=>'sweet'+i)]){
  const img=new Image()
  img.onload=()=>{photos[id]=img;done(id)}
  img.onerror=()=>{console.warn("素材加载失败",id);done(id)}
  img.src="assets/"+id+(id==="oak"?".jpg":".png")
 }
}

