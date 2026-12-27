// One transform for the film, the product and the inverse hit map.
export function pose(S){
 const dx=S.pull,p=S.pressure,k=S.pinch
 const a=1+Math.abs(dx)*.16+k*.11,c=-dx*.23,d=1-.045*p
 const sx=(1+Math.abs(dx)*.17+k*.06+p*.021)*(1-(S.flip||0)*.79),sy=1-p*.059-k*.07
 return {a,c,d,offset:174*dx,shift:71*dx,sx,sy}
}
export function unproject(S,x,y){
 const {a,c,d,offset,shift,sx,sy}=pose(S)
 return {x:((x*1000-offset-c*y*1000/d)/a-shift)/(1000*sx),y:y/(d*sy)}
}
