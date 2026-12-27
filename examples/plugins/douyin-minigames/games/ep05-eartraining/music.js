import {lengths} from './lengths.js';
export const SKINS=[
 ['classic','小鸡毛',32,'基础款','totalCorrect',0],
 ['xiaobai','小白',165,'连对','bestStreak',2],
 ['beethoven','鼓手',50,'答对','totalCorrect',6],
 ['guitar','吉他手',215,'连对','bestStreak',5],
 ['ride','滑板车',123,'答对','totalCorrect',15],
 ['jazz','说唱歌手',75,'流行','cleared',4],
 ['conductor','指挥家',231,'都会','cleared',5],
 ['golden','小蜜蜂',116,'爵士','cleared',6]
].map(([id,name,file,hint,stat,target])=>({id,name,file,hint,stat,target}));
export const SKIN_BY_ID={};
SKINS.forEach(s=>{SKIN_BY_ID[s.id]=s;});
export const stages=[
 ['音程入门',3,2],['明暗与距离',4,3],['和弦色彩',5,4],
 ['流行',4,3],['都会 R&B',3,2],['爵士',4,3]
];
const band=[
 ['1564','落在四级'],['1645','落在五级'],['4536251','回到主音'],['卡农进行','1563 4145'],
 ['王道进行','4 5 3 6'],['小四级借用','IV iv I'],['回转进行','1 6 2 5'],
 ['大调终止','ii V I'],['小调终止','iiø V i'],['副属回转','I VI7 ii V'],['连续解决','III7 vi ii V I']
];
const pools=[
 [['大二度','一小步','i2_'],['纯八度','大跳','i12_']],
 [['大三和弦','明亮','M'],['小三和弦','忧郁','minorTriad']],
 [['小三度','3 半音','i3_'],['大三度','4 半音','i4_'],['纯四度','5 半音','i5_']],
 [['三全音','6 半音','i6_'],['纯五度','7 半音','i7_'],['小六度','8 半音','i8_'],['大六度','9 半音','i9_']],
 [['大七','Maj7','maj'],['小七','m7','min'],['属七','7','dom']],
 [['减七','dim7','dim'],['挂四','sus4','sus'],['属七','7','dom']],
 [['原位','根音在低音','M'],['一转','三音在低音','inv'],['二转','五音在低音','inv2']]
];
function shuffle(a){
 for(let i=a.length-1;i>0;i--){const j=Math.floor(Math.random()*(i+1));[a[i],a[j]]=[a[j],a[i]];}
 return a;
}
export function deck(level){
 return shuffle([[0,0,0],[1,1,2,3],[4,5,6,4,5],[0,1,2,3],[4,5,6],[7,8,9,10]][level]);
}
export function drawQuestion(level,id){
 const song=level>=3;
 let choices,correct,file,prompt;
 if(song){
  const ids=level===3?[0,1,2,3]:level===4?[4,5,6]:[7,8,9,10];
  correct=band[id];
  choices=[correct,...shuffle(ids.filter(i=>i!==id)).slice(0,2).map(i=>band[i])];
  file='band'+id;prompt='听乐队，选和声走向';
 }else{
  choices=shuffle(pools[id].slice()).slice(0,3);correct=choices[0];
  file=correct[2]+(Math.random()<.5?55:60);
  prompt=id===6?'听低音，辨转位':id===1?'听起来是明还是暗？':id>=4?'这是哪种和弦？':'两个音，隔多远？';
 }
 shuffle(choices);
 return {choices,answer:choices.indexOf(correct),sound:{file,totalMs:lengths[file]},prompt};
}

