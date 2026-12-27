import {edges} from './shell-edges.js'
// Dimensions, orientation, exponent, shell, rim, filling, second pigment, viscosity.
export const recipes=[
 [364,365,0,2,'#dc1824','#740814','#fff5db','#ffdbb2',.69],
 null,null,
 [338,336,0,2,'#784020','#3b1a11','#864224','#ffcb7e',.72],
 [350,350,0,2,'#bd91de','#6c3e7b','#9a62bc','#ff972d',.61],
 [333,330,0,5,'#f2b042','#9b5218','#fcae2c','#fff2b2',.81],
 [363,366,0,5,'#da8a27','#8a3112','#bd2009','#ff6317',.42],
 [332,338,0,2,'#ffe0e2','#bc7780','#a81729','#ffafbb',.76],
 [338,330,0,2,'#af3913','#541c0d','#e79b31','#ffecab',.53],
 null,
 [350,342,-.65,2,'#a9c9c6','#58716e','#f18a13','#ffcf37',.66],
 [101,100,0,9,'#50271b','#200e0c','#fff4d6','#eac7a2',.86],
 [405,174,-.76,2,'#82261e','#57160d','#e26c08','#ffd244',.84],
 [353,331,0,2,'#743c1f','#34160c','#69311b','#bd6838',.85],
 [101,100,0,9,'#80921c','#263e1b','#99b745','#f4efa3',.85],
 [365,337,0,2,'#91c55d','#417331','#a3d974','#fff7a0',.73],
 [346,320,0,2,'#a40920','#4f051a','#aa0029','#eb2645',.39],
 [364,364,0,5,'#52bfe8','#174687','#422180','#8139b3',.45],
 [338,331,0,2,'#f0b764','#96501e','#c47a23','#ffeabc',.54]
]
export function cell(x,y){
 const a=Math.round(x/215),b=Math.round(y/215)
 if(Math.abs(a)>1||Math.abs(b)>1)return -1
 return 4+a+3*b
}
export const cellX=k=>(k%3-1)*215,cellY=k=>(Math.floor(k/3)-1)*215
export function inside(i,x,y,pad=0){
 const a=edges[i]
 if(!a)return false
 const grid=recipes[i][0]<150,f=grid?180/244:480/860,m=grid?90:240
 const u=x*f+m,v=y*f+m,r=pad*f,lo=Math.max(0,Math.floor((v-r)*.5)),hi=Math.min(a.length-1,Math.floor((v+r)*.5))
 for(let row=lo;row<=hi;row++){
  const ends=a[row]
  for(let t=0;t<ends.length;t+=2)if(u>=ends[t]-r&&u<ends[t+1]+r)return true
 }
 return false
}
export function edible(i,x,y){
 if(!edges[i])return false
 if(recipes[i][0]<150){
  const k=cell(x,y)
  return k>=0&&inside(i,x-cellX(k),y-cellY(k),2.5)
 }
 return inside(i,x,y,2.8)
}
export const wrappedByDefault=i=>[0,4,5,6,7,9,10,11,12,14,15].includes(i)
