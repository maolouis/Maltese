// Coordinates measured in a 100-unit sprite cell. Crown centre, roll, scale,
// collar centre, collar roll and half-width. Each row follows the PNG strip.
const poses={
 jimao:{
 run:[[65,36,9,1,63,66,12,20],[64,42,12,1,62,72,12,20],[67,36,11,1,65,64,10,20],[65,42,9,1,63,70,11,20],[66,36,8,1,64,66,10,20],[64,42,10,1,62,72,11,20]],
 jump:[[48,34,8,1,45,65,6,21],[52,39,4,1,51,69,5,22],[53,38,3,1,53,68,3,21],[57,37,-3,1,56,67,-2,21],[57,38,-1,1,55,68,0,21],[51,39,3,1,51,69,3,21],[49,38,5,1,48,68,4,21],[46,38,8,1,46,67,7,21]],
 slide:[[60,75,0,.78,43,89,70,7],[57,73,-8,.78,35,84,70,9],[59,73,2,.78,37,85,70,9],[57,73,-7,.78,35,84,70,9]],
 eat:[[50,42,14,.79,49,62,9,16],[49,42,-9,.79,49,62,-6,16],[49,43,-13,.79,49,63,-9,16],[48,42,-10,.79,49,62,-7,16],[50,42,8,.79,49,62,6,16],[51,42,11,.79,50,63,7,16],[50,42,12,.79,49,62,9,16]],
 crash:[[59,13,2,1.1,57,45,0,21],[54,14,-2,1.1,53,45,-9,22],[47,16,-12,1.1,47,46,-14,22],[37,41,-14,1,43,72,-29,21],[34,57,-15,1,59,74,-78,14],[33,70,-12,.94,56,82,-68,12],[33,68,-9,1,57,82,-62,12],[36,62,6,1,57,79,-65,13],[35,65,3,1,57,80,-65,13]],
 idle:[[49,35,0,.94,49,57,0,18],[50,40,0,.94,50,66,0,18],[50,50,0,.94,50,71,0,18],[50,41,0,.94,50,66,0,18],[50,35,0,.94,50,60,0,18],[50,33,0,.94,50,58,0,18]],
 win:Array(14).fill([51,32,-17,1,54,60,-15,17])
 },
 xiaobai:{
 run:[[51,49,3,.84,40,69,55,10],[56,43,8,.83,45,62,39,10],[59,44,8,.85,48,64,38,11],[61,45,5,.86,49,65,37,11],[68,55,9,.82,56,73,35,10],[65,64,-12,.81,55,81,42,10]],
 jump:[[47,26,-7,.85,49,47,-7,14],[49,32,-9,.85,51,53,-7,14],[47,47,-9,.86,50,68,-7,14],[49,54,-6,.86,51,75,-5,14],[47,33,-9,.85,50,54,-8,14],[47,26,-7,.85,49,47,-7,14],[47,25,-7,.85,49,46,-7,14]],
 slide:Array(6).fill([55,69,3,.68,51,87,4,12]),
 eat:[[50,41,0,.95,39,70,22,9],[51,40,0,.95,39,70,22,9],[51,40,0,.95,39,70,22,9],[51,42,2,.95,39,70,22,9],[51,45,3,.95,39,70,22,9],[55,49,4,.94,40,71,22,9],[55,49,4,.94,40,71,22,9],[51,45,3,.95,39,70,22,9]],
 crash:[[62,28,26,1,47,54,29,17],[75,41,56,.89,49,53,57,17],[74,45,62,.88,49,54,60,17],[79,49,68,.84,54,55,65,16],[78,46,68,.84,53,54,65,16],[78,46,68,.84,53,54,65,16],[78,46,68,.84,53,54,65,16]],
 idle:Array(8).fill([39,51,-8,.9,39,75,-7,15]),
 win:[[51,56,0,.7,50,74,0,12],[50,54,0,.7,50,72,0,12],[49,61,0,.7,49,79,0,12],[49,56,-4,.7,49,74,-4,12]]
 }
};
const colors={default:'#ff956d',scarf:'#f34846',bandage:'#ff75a4',flower:'#ffcf35',cool:'#18bebb',wings:'#86aaff',party:'#f85078',chef:'#ff943c',glow:'#4adbe4',wizard:'#a780ff',gold:'#ffbc26'};
export function costume(g,id,who,anim,fi,t,cx,bottom,size,back){
 const [hx,hy,roll,k,nx,ny,r,w]=poses[who][anim][fi];
 const ink='#402829',cream='#fff7da',red='#ed404a',sun='#ffca37',c=colors[id];
 g.save();g.translate(cx-size/2,bottom-size);g.scale(size/100,size/100);
 g.lineJoin='round';g.lineCap='round';
 function finish(fill,line=ink,l=1.9){
  if(fill){g.fillStyle=fill;g.fill()}
  if(line){g.strokeStyle=line;g.lineWidth=l;g.stroke()}
 }
 function dot(x,y,a,b,f,line=ink,l){g.beginPath();g.ellipse(x,y,a,b,0,0,6.284);finish(f,line,l)}
 function path(f,p,line=ink,l){
  g.beginPath();g.moveTo(p[0],p[1]);
  for(let i=2;i<p.length;i++){let q=p[i];if(q.length===2)g.lineTo(...q);else if(q.length===4)g.quadraticCurveTo(...q);else g.bezierCurveTo(...q)}
  if(f)g.closePath();finish(f,line,l)
 }
 function spark(x,y,a,f){path(f,[x,y-a,[x+a*.31,y-a*.26],[x+a*.8,y],[x+a*.31,y+a*.26],[x,y+a],[x-a*.31,y+a*.26],[x-a*.8,y],[x-a*.31,y-a*.26]],'#fff8de',1)}
 function bloom(x,y,s,col){
  g.save();g.translate(x,y);g.scale(s,s);
  for(let i=0;i<5;i++){g.rotate(1.257);dot(0,-4,3.6,4,col,ink,1.2)}
  dot(0,0,3,3,sun,ink,1.2);g.restore()
 }
 if(back){
  if(anim==='run'||anim==='jump'){
   for(let j=0;j<3;j++){
    const a=(t*1.6+j/3)%1,x=nx-w-5-a*31,y=ny+9+Math.sin(j*4+a*4)*9;
    g.globalAlpha=1-a;
    if(id==='flower')bloom(x,y,.44,'#fff5e2');
    else if(id==='glow'||id==='cool')dot(x,y,3,3,'#c2fffa','#478894',1);
    else if(id==='scarf'||id==='bandage')path(c,[x,y+4,[x-9,y-2,x-3,y-6,x,y-2],[x+3,y-6,x+9,y-2,x,y+4]],cream,1);
    else if(id==='party'||id==='chef')dot(x,y,3.2,2,j===1?sun:c,cream,1);
    else spark(x,y,4.5,c)
   }
   g.globalAlpha=1
  }
  g.translate(nx,ny);const low=anim==='slide'||anim==='crash'||anim==='eat';
  const side=who==='xiaobai'&&anim==='run';
  g.rotate((low?0:side?6:r)*.0174533);
  const capeScale=low?.63:side?.85:1;
  g.scale(capeScale,capeScale);
  if(low)g.translate(0,-5);
  if(id==='wings'){
   if(side){g.translate(-5,-4);g.scale(.92,.77)}
   for(const d of [-1,1]){
    g.save();g.scale(d,1);g.rotate(.12*Math.sin(t*13)-(side?.33:0));
    path('#fffdf7',[8,7,[22,-10,38,-11,42,-18],[46,-6,37,-1],[44,2,33,6],[37,14,13,14]],'#504681',2);
    path('#bcdeff',[12,9,[29,5,35,1],[30,8,18,12]],null);g.restore()
   }
  }else if(['scarf','gold','wizard','cool'].includes(id)){
   const cape=id==='wizard'?'#6943b3':id==='cool'?'#cf572d':red;
   const h=id==='scarf'?12:low?10:21;
   path(cape,[-7,-2,[-28,-5,-35,8,-47,2],[-41,10],[-46,h],[-30,h+6,-20,h-4,2,6]]);
   path(null,[-39,h-3,[-31,h,-21,h-7,-14,h-7]],sun,2.4)
  }
  g.restore();return
 }
 if(['scarf','gold','cool','chef','wizard','default'].includes(id)){
  g.save();g.translate(nx,ny);g.rotate(r*.0174533);g.scale(w/20,Math.min(1,w/14));
  if(id==='default'){
   if(who==='jimao'){dot(1,3,3.3,3.3,sun,ink,1.3);dot(0,2,1,1,cream,null)}
  }else{
   let f=id==='wizard'?'#7852b8':id==='chef'?'#41bdac':red;
   path(f,[-21,-2,[0,4,20,-2],[22,2],[2,11,-21,3]]);
   if(id==='scarf' && !['slide','crash','eat'].includes(anim)){
    path(red,[-11,2,[-21,16],[-13,14],[-9,17],[-5,4]]);
    path(null,[-16,10,[-10,12]],cream,2);dot(-10,2,5,4,'#ff6954')
   }
   dot(3,5,4,4,sun);dot(2,4,1.5,1.5,cream,null)
  }
  g.restore()
 }
 g.translate(hx,hy);g.rotate(roll*.0174533);g.scale(k,k);
 if(who==='xiaobai' && !['glow','wings','default'].includes(id))g.scale(.81,.89);
 // Compress tall accessories on low slides and near the upper sprite edge.
 if(anim==='slide')g.scale(.86,.75);
 if(anim==='win'&&who==='xiaobai'&&id!=='party'){
  // The source art already wears a paper cone. Keep the original celebration.
  g.translate(-3,-6);g.scale(.87,.87)
 }
 if(who==='jimao' && anim==='slide' && fi===0)g.translate(0,2);
 if(hy<25)g.scale(.84,.65);
 if(id==='default'){
  g.translate(-10,0);g.rotate(-.32);
  path('#ff906e',[-8,-4,[0,0],[8,-4],[8,4],[0,0],[-8,4]],ink,1.4);
  dot(0,0,4.5,4.5,'#ffc964',ink,1.5);dot(-1,-1,1.6,1.6,cream,null)
 }else if(id==='scarf'){
  path(red,[-16,1,[-16,-21,13,-22,16,1]]);
  path(null,[-6,-11,[-10,-7,-9,-3]],'#ff9788',2.7);
  dot(0,-16,5,5,cream);
  path(cream,[-18,-2,[-3,-6,17,-2],[19,3],[0,6,-19,3]]);
 }else if(id==='bandage'){
  g.translate(-7,0);g.rotate(-.24);
  for(let d of [-1,1]){
   g.save();g.scale(d,1);
   path(c,[0,-1,[18,-17,19,-9,15,4],[12,10,0,3]]);
   dot(11,-4,2,2,cream,null);path(null,[3,0,[8,-1]],'#aa375e',1.6);g.restore()
  }
  dot(0,0,5,5,'#ffb4c3')
 }else if(id==='flower'){
  path('#6db969',[-21,5,[-28,-8,-10,-1],[5,-5,24,-4],[21,5,7,4]]);
  for(let j=-2;j<=2;j++)bloom(j*9,j*j*1.3-3,j===0?1.15:.8,j%2?'#ff8588':cream)
 }else if(id==='cool'){
  path('#bd6932',[-15,0,[-12,-19,-10,-18],[-3,-12,6,-16,10,-16],[16,0]]);
  path('#34c4bb',[-14,-7,[14,-7],[16,0],[-16,0]]);
  path('#ec9948',[-24,-4,[-8,2,8,2,24,-4],[23,9,-23,9,-24,-4]]);
  spark(0,-4,5,sun)
 }else if(id==='wings'){
  dot(0,-9,17,5,null,'#724728',5);dot(0,-9,17,5,null,sun,2.7);
  spark(14,-11,5,cream)
 }else if(id==='party'){
  path('#ff749a',[-13,1,[0,-23],[13,1]]);
  path('#7be3da',[-10,-6,[5,-13],[8,-7],[-13,1]],ink,1.2);
  dot(0,-22,4,4,sun);dot(0,1,15,3,cream);
 }else if(id==='chef'){
  path('#fffdfa',[-14,0,[-15,-7],[-29,-10,-21,-26,-10,-20],[-7,-31,7,-31,10,-20],[23,-26,28,-10,15,-7],[14,1]]);
  path('#ffdfaa',[-15,-4,[15,-4],[15,3],[-15,3]]);
  path(null,[-6,-6,[-7,-12]],'#d9ac92',2);path(null,[6,-6,[7,-12]],'#d9ac92',2)
 }else if(id==='glow'){
  path(null,[-19,4,[-18,-22,18,-22,19,4]],ink,6);path(null,[-19,4,[-18,-22,18,-22,19,4]],c,3);
  for(let d of [-1,1]){dot(d*20,6,6,9,'#485785');dot(d*21,6,4,6,c);dot(d*21,4,1.5,2,cream,null)}
  spark(0,-14,5,sun)
 }else if(id==='wizard'){
  path('#7350be',[-16,0,[-7,-26,0,-27,16,-22],[6,-19,14,-7,16,0]]);
  path('#ff9652',[-14,-8,[13,-8],[16,0],[-16,0]]);
  dot(0,1,22,4,'#9970df');spark(-1,-13,6,sun);dot(15,-22,3,3,sun)
 }else if(id==='gold'){
  path(sun,[-15,2,[-19,-17],[-8,-10],[0,-23],[8,-10],[19,-17],[15,2]]);
  for(const d of [-1,0,1])dot(d*19,d===0?-22:-17,3,3,'#fff5a1');
  path('#ffe898',[-16,-3,[16,-3],[16,3],[-16,3]]);
  path('#fa435a',[0,-12,[5,-6],[0,0],[-5,-6]]);
 }
 g.restore()
}


export function landing(g,id,x,y,s,age){
 if(!(age>=0 && age<.32))return;
 const t=age/.32;
 g.save();g.translate(x,y);g.scale(s,s);g.globalAlpha=(1-t)*.9;
 g.fillStyle=colors[id];g.strokeStyle='#fff7dc';g.lineWidth=1;
 for(let i=0;i<6;i++){
  const d=i%2?1:-1;
  g.beginPath();g.arc(d*(17+(20+3*i)*t),-3-(9+i*2)*Math.sin(t*3.14),3-t,0,6.284);g.fill();g.stroke()
 }
 g.restore()
}
