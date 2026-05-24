import { DirectionalStrategy } from './src/strategies/directional.js';
const s = new DirectionalStrategy({}, { data:{} }, { indicators:{ supertrend:{period:10,multiplier:2}, smc:{swingLength:3,fvgMinSize:5,atrPeriod:14}, atr:{period:14}}, metaFilter:{enabled:false}});
const mk = (closes)=>({ m5: closes.map((c,i)=>({open:c,high:c+2,low:c-2,close:c,volume:0,date:new Date(Date.UTC(2026,4,22,4,i*5))})), m15:[], m1:[] });
const wide = mk(Array.from({length:25},(_,i)=>23000+(i%2?80:0)));
const atr = s._calculateATR(wide.m5,14);
console.log('ATR=',atr,'price=',wide.m5.at(-1).close,'atrPct=',(atr/wide.m5.at(-1).close*100).toFixed(3));
