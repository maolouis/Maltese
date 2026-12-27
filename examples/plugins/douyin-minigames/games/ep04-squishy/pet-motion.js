// Hand and toy positions are fractions of the tabletop viewport. Ears use a
// slower spring than the grip. Clamp travel before integrating, including re-grabs.
const limit=(x,m)=>Math.max(-m,Math.min(m,x))
export function newPet(){
 return {dragX:0,dragY:0,grabX:0,grabY:0,vx:0,vy:0,earX:0,earY:0,evx:0,evy:0,
  targetX:0,targetY:0,mood:'idle',moodT:0,shaken:0,animating:false,side:1,travel:0}
}
function mood(s,name,t=.64){s.mood=name;s.moodT=t}
export function pet(s,start,dx,dy){
 if(start){
  s.grabX=s.targetX=s.dragX;s.grabY=s.targetY=s.dragY
  s.travel=s.shaken=0
  const gold=s.index===1
  const x=s.anchor-s.grabX*.58,y=s.anchorY-s.grabY*.58
  s.part=Math.abs(x)>(gold?.215:.192)&&y<(gold?-.026:-.129)?'ear':y<.06?'cheek':'body'
  s.side=x<0?-1:1
  mood(s,s.part==='ear'?'wink':s.part==='body'?'tongue':'joy')
  return
 }
 const x=s.x-s.anchor,y=s.y-s.anchorY
 const d=Math.hypot(dx,dy)
 s.travel+=d
 // A hard reversal, not simply reaching a large distance, triggers dizziness.
 if(d>.008&&(dx*s.vx+dy*s.vy)<-.32*d)s.shaken=Math.min(1,s.shaken+5*d)
 s.targetX=limit(s.grabX+x,.395)
 s.targetY=limit(s.grabY+y,.37)
 if(s.shaken>.29||d>.37){mood(s,'dizzy',.85);return}
 if(s.mood==='dizzy'&&s.moodT>.35)return
 if(y<-.125&&-y>Math.abs(x)*.66)mood(s,'wow')
 else if(y>.14&&y>Math.abs(x)*.68)mood(s,'plead')
 else if(s.part==='ear')mood(s,'wink')
 else if(Math.abs(x)>.105){s.side=x<0?-1:1;mood(s,'look')}
 else if(s.part==='body')mood(s,'tongue')
 else if(s.travel>.16||s.held>.38)mood(s,'sleep')
 else mood(s,'joy')
}
export function letGo(s,silent){
 if(!silent&&s.held<.23&&s.travel<.05)mood(s,s.part==='ear'?'tongue':'wink',.47)
 s.targetX=s.targetY=0
 s.vx=limit(s.vx,1.55);s.vy=limit(s.vy,1.55)
 if(silent)s.moodT=0
}
export function movePet(s,dt){
 // Keep springs stable on slow frames. The head leads and the loose ears follow.
 const n=Math.ceil(dt*120)||1,h=dt/n,k=s.down?1024:122,d=s.down?54:11.5
 for(let j=0;j<n;j++){
  s.vx+=((s.targetX-s.dragX)*k-s.vx*d)*h
  s.vy+=((s.targetY-s.dragY)*k-s.vy*d)*h
  s.dragX=limit(s.dragX+s.vx*h,.41);s.dragY=limit(s.dragY+s.vy*h,.385)
  s.evx+=((s.dragX-s.earX)*128-10*s.evx)*h
  s.evy+=((s.dragY-s.earY)*128-10*s.evy)*h
  s.earX+=s.evx*h;s.earY+=s.evy*h
 }
 s.shaken*=Math.exp(-dt*2.8)
 s.moodT=Math.max(0,s.moodT-dt)
 if(s.down){
  if(s.held>.42&&s.travel<.065&&s.part!=='ear')mood(s,'sleep')
  if(!s.moodT&&s.mood==='dizzy')mood(s,'joy')
  s.moodT=Math.max(.26,s.moodT)
 }else if(!s.moodT)s.mood='idle'
 s.animating=s.moodT>0||Math.abs(s.dragX)+Math.abs(s.dragY)+Math.abs(s.earX)+Math.abs(s.earY)+Math.abs(s.vx)+Math.abs(s.vy)>.001
 if(!s.animating)s.dragX=s.dragY=s.earX=s.earY=s.vx=s.vy=s.evx=s.evy=0
}
