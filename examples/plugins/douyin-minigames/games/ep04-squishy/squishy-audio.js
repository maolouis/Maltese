import {recipes} from './confections.js'
// Keep the player pool bounded independently of the 18 toys and their variants.
const players={},last={},picks={},serial={}
const gap={film:168,goo:160,pat:88,rub:308,hum:1220,air:285,tick:83,soft:95}
const gain={film:.30,goo:.52,snap:.67,pop:.64,pat:.34,rub:.31,hum:.21,air:.23,tick:.18,soft:.20}
let muted=false,enabled=false,suspended=false,toy=1,face=1
function pause(){
 for(const a of Object.values(players))a.pause?.()
}
function choose(track,n){
 const old=picks[track]
 const next=old==null?Math.floor(Math.random()*n):(old+1+Math.floor(Math.random()*(n-1)))%n
 picks[track]=next
 return track+'-'+next
}
function route(name,source){
 if(name==='tick'||name==='soft')return name
 if(toy===1||toy===2){
  if(!['pat','rub','hum','air'].includes(name))return
  return choose('dog-'+(toy===1?'gold':'white')+'-'+name,3)
 }
 if(toy===9){
  if(name==='pop'&&Number.isInteger(source)&&source>=0&&source<20)return choose('bubble-pop',6)
  return
 }
 if(!recipes[toy])return
 const id=String(face).padStart(2,'0')
 if(name==='snap'){
  // Consume the specific newly opened shell even if muted or backgrounded.
  // Ordinary presses, film, scoring and exposed filling cannot manufacture a snap.
  if(!source?.freshShell||source.toy!==toy||source.flavor!==face)return
  source.freshShell=false
  return choose('shell-'+id,3)
 }
 if(name==='goo'||name==='film')return choose((name==='goo'?'filling-':'film-')+id,3)
}
export const SquishSound={
 unlock(){enabled=true},
 setFace(i){if(toy===3&&(i===3||i===18)){face=i;pause();for(const k in last)delete last[k]}},
 setToy(i){face=toy=i;for(const k in last)delete last[k]},
 stopEffects(){pause()},
 setMuted(v){muted=v;if(v)pause()},
 onHide(){suspended=true;pause()},onShow(){suspended=false},
 play(name,source){
  const now=Date.now()
  const speed=typeof source==='number'&&name!=='pop'?Math.max(0,Math.min(1,source)):0
  const friction=name==='goo'||name==='film'
  if(now-last[name]<(gap[name]||0)*(friction?1-.31*speed:1))return
  const file=route(name,source)
  if(!file||!enabled||muted||suspended)return
  last[name]=now
  try{
   const lane=name==='pop'||name==='snap'?'impact':name==='rub'||name==='goo'?'body':name==='hum'||name==='air'?'breath':name==='film'?'bag':'tap'
   const slot=lane+((serial[lane]=(serial[lane]||0)+1)%2)
   let a=players[slot]
   if(!a)a=players[slot]=globalThis.dy?.createInnerAudioContext?.()||new Audio()
   else a.pause?.()
   const src='audio/'+file+'.mp3'
   if(a.src!==src)a.src=src
   else if(a.seek)a.seek(0)
   else a.currentTime=0
   a.volume=gain[name]*(friction?.84+speed*.16:1)
   a.play()?.catch?.(()=>{})
  }catch(e){console.warn('audio',file,e)}
 }
}
