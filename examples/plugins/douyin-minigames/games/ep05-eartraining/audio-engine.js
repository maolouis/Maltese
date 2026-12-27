// Each question is one offline mix. Reuse a single player to prevent overlapping tails.
export function createAudioEngine(isMuted){
 let onFail,player, timer, playing=false, generation=0;
 function unlock(){if(!player)player=dy.createInnerAudioContext();}
 function stop(){
  generation++;clearTimeout(timer);playing=false;
  if(player){if(onFail)player.offError?.(onFail);onFail=null;player.stop();}
 }
 function play(track,handlers={}){
  stop();
  if(isMuted()||!player)return false;
  const token=generation;
  const fail=()=>{if(token===generation){stop();handlers.onError?.();}};
  try{
   onFail=fail;player.onError?.(fail);const src='audio/'+track.file+'.mp3';if(player.src===src && player.seek)player.seek(0);else player.src=src;
   player.volume=track.fx ? .56 : 1;
   const pending=player.play();
   pending?.catch?.(fail);
   playing=!track.fx;
   timer=setTimeout(()=>{if(token===generation){playing=false;handlers.onEnd?.();}},track.totalMs);
   return true;
  }catch(e){fail();return false;}
 }
 return {unlock,stop,isPlaying:()=>playing,play,
  playSfx(name){play({file:'sfx_'+name,fx:true,totalMs:950});}};
}
