import {fillRR,label,hex} from './hud-kit.js';
import {modes,rules} from './match.js';
export function choices(L,settings){
  const a=L.lobby,b=L.bx,w=L.bw,y=a.gridTop;
  const items=[{key:'gear',x:L.br-78,y:L.by,w:78,h:62}];
  if(settings){
    for(let i=0;i<5;i++)items.push({key:'skin'+i,x:b,y:y-100+i*55,w,h:53});
  }else{
    for(let i=0;i<4;i++)items.push({key:'mode'+i,x:b+i%2*(w+8)/2,y:y+Math.floor(i/2)*68,w:(w-8)/2,h:62});
  }
  items.push({key:'start',...a.startHit});
  for(let i=0;i<2;i++)items.push({key:'faction'+i,...a.faction[i].hit});
  if(settings)return items.filter(a=>!a.key.startsWith('faction'));
  return items;
}
export function drawLobbyHud(c,L,g){
  const ink='#17345c',navy='#16375b',white='#fffefa',set=g.settings;
  const txt=(s,x,y,size,color=ink,align='center')=>label(c,s,x,y,{size,color,weight:'900',font:L.font,align});
  txt(set?'成就衣橱':'小狗 CS',L.bx+7,L.by+21,24,ink,'left');
  txt(set?'达成条件后点按穿戴':'个人最高  '+g.archive.state.bestScore+' 分',L.bx+8,L.by+49,13,ink,'left');
  for(const r of choices(L,set)){
    const k=r.key,i=Number(k.slice(-1)),cx=r.x+r.w/2,cy=r.y+r.h/2;
    const button=(s,bg,fg,h,size)=>{
      fillRR(c,r.x,cy-h/2+(g.lobbyPressedKey===k?2:0),r.w,h,Math.min(20,h/2),bg);
      txt(s,cx,cy,size,fg);
    };
    if(k==='gear')button(set?'返回':'设置',white,ink,38,15);
    else if(k==='start')button(set?'完成':'开始对战', '#ffda54',ink,58,21);
    else if(k.startsWith('mode')){
      const active=i===g.mode;
      button(modes[i],active?navy:white,active?white:ink,56,17);
    }else if(k.startsWith('faction')){
      const active=g.lobbyModel.faction===(i?'T':'CT');
      button(i?'匪 · 小白':'警 · 小鸡毛',active?(i?'#e34a5a':'#2066db'):'#d6efff',active?white:ink,42,15);
    }else{
      const it=g.lobbyModel.items[i],sk=it.skin;
      fillRR(c,r.x,r.y,r.w,50,14,it.selected?navy:white);
      fillRR(c,r.x+10,cy-10,8,20,4,hex(sk.gunColor));
      txt(sk.name,r.x+25,cy,14,it.selected?white:ink,'left');
      txt(it.selected?'穿戴中':it.unlocked?'穿戴':it.progress,r.x+r.w-10,cy,12,it.selected?'#ffdc61':ink,'right');
    }
  }
  if(!set)txt(rules[g.mode],L.cx,L.lobby.gridTop+157,Math.min(14,L.bw/23));
}
