// Monetary arithmetic on the decimal values actually written to JSON, not binary floats.
// Inputs are finite nonnegative ledger quantities or a canonical exact carry from an earlier frame.
export function decimalNet(credits,debits=[]){
 const terms=[];
 for(const [values,sign] of [[credits,1n],[debits,-1n]])for(const n of values){
   const s=String(n);
   if(s.length>768||!/^(?:0|[1-9]\d*)(?:\.\d+)?(?:e[+-]?\d+)?$/.test(s))throw Error('无效账本数量。');
   const [mant,e='0']=s.split('e'),[a,b='']=mant.split('.'),scale=Number(e)-b.length;
   if(!Number.isSafeInteger(scale)||Math.abs(scale)>768)throw Error('账本数量超出可表示范围。');
   terms.push([sign*BigInt(a+b),scale]);
 }
 const exp=terms.reduce((e,[,s])=>Math.min(e,s),0);
 const total=terms.reduce((n,[v,s])=>n+v*10n**BigInt(s-exp),0n);
 if(total===0n)return '0';
 const digits=(total<0n?-total:total).toString().padStart(1-exp,'0');
 const scaled=exp===0?digits:(digits.slice(0,exp)+'.'+digits.slice(exp)).replace(/0+$/,'').replace(/\.$/,'');
 return total<0n?'-'+scaled:scaled;
}
// Preserve a string only when exposing this amount as a JSON number would lose information.
export function decimalFigure(exact){
 const n=Number(exact),value=Number.isFinite(n)?n:null;
 return {value,text:value===null||decimalNet([value])!==exact?exact:null};
}
// An aggregate of finite JSON decimals can have at most 324 fractional digits.
// A priced receipt may carry exact text only if its numeric companion truly loses precision.
export function validCostCarry(value,exact){
 if(typeof exact!=='string'||exact.length>650||!/^(?:0|[1-9]\d{0,324})(?:\.\d{0,323}[1-9])?$/.test(exact))return false;
 const figure=decimalFigure(exact);
 return figure.text===exact&&figure.value===value;
}
