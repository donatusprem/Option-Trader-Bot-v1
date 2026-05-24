/** SCRATCH — verify Step1+Step3 on today's tape (2026-05-22). Mirrors LIVE merged cfg. Run TZ=UTC. */
import fs from 'fs';
import { BacktestEngine } from './src/analytics/backtest.js';
import { bsmPrice, bsmDelta } from './src/utils/math.js';
import { getNextWeeklyExpiry } from './src/utils/date-utils.js';
import VolumeProfile from './src/analytics/volume-profile.js';
import { setLogSilent } from './src/utils/logger.js';
const { default: DirectionalStrategy } = await import('./src/strategies/directional.js');

// merged LIVE cfg = strategies.json.directional + optimized-params overlay (mirrors index.js Step 1)
const dirCfg = JSON.parse(fs.readFileSync('config/strategies.json')).directional;
const op = JSON.parse(fs.readFileSync('data/optimized-params.json'));
if (op?.params){ dirCfg.indicators ||= {}; for(const k of ['supertrend','smc','ema','vwap','rsi','atr','macd','bollinger']) if(op.params[k]!=null) dirCfg.indicators[k]=op.params[k]; }
console.log('LIVE Supertrend =', JSON.stringify(dirCfg.indicators.supertrend), '| simpleMode', dirCfg.simpleMode);

const mk=(d)=>([t,o,h,l,c])=>({date:`${d}T${t}:00Z`,open:o,high:h,low:l,close:c,volume:0});
const PREV=[
['09:15',23830.05,23859.9,23765.1,23768.45],['09:20',23768,23787.3,23752.05,23775.05],['09:25',23776.8,23780.85,23750.85,23758.1],
['09:30',23760.15,23774.7,23728.05,23738.3],['09:35',23740.4,23773.2,23731.3,23768.95],['09:40',23769.5,23794.2,23755.8,23793.15],
['09:45',23793.9,23796.85,23777.2,23785.55],['09:50',23787.4,23812,23781.75,23807.05],['09:55',23808.25,23810.3,23767.9,23768.35],
['10:00',23769.55,23790.1,23768.3,23781.85],['10:05',23782.95,23785.65,23752.95,23763.6],['10:10',23766.55,23774.1,23759.65,23767.45],
['10:15',23768.2,23784.8,23767.45,23776.5],['10:20',23777.7,23783.15,23766.75,23770.6],['10:25',23771.75,23790.55,23765.35,23780],
['10:30',23781.75,23790,23761.25,23762.25],['10:35',23762.45,23767.4,23729.4,23736.35],['10:40',23738,23764.8,23734.25,23764.8],
['10:45',23765.75,23774.2,23746.6,23748.95],['10:50',23750.55,23753.05,23733.35,23748.85],['10:55',23750.9,23750.9,23717.85,23723.75],
['11:00',23726.15,23726.15,23706.9,23713.4],['11:05',23715.2,23717.65,23704.75,23717.4],['11:10',23718.9,23718.9,23695.35,23697.05],
['11:15',23698.2,23698.2,23639.9,23678.65],['11:20',23679.35,23714.9,23675.6,23713.6],['11:25',23715.45,23746.45,23706.75,23742.55],
['11:30',23744.2,23744.4,23725.75,23735.05],['11:35',23736.25,23740.2,23729.15,23729.9],['11:40',23732.4,23733.95,23721.7,23731.15],
['11:45',23731.65,23734.65,23716.45,23723.55],['11:50',23724.1,23744.8,23721.25,23726.7],['11:55',23727.4,23732.25,23711.65,23716.75],
['12:00',23717.7,23742.25,23717.35,23732.05],['12:05',23731.85,23741.25,23725.75,23734],['12:10',23735.75,23740.9,23704.8,23705.05],
['12:15',23706.05,23718.9,23692.95,23708.5],['12:20',23710.3,23716,23691,23692.15],['12:25',23692.55,23697.6,23649.5,23663.8],
['12:30',23663.4,23673.95,23652,23669.6],['12:35',23669.35,23669.85,23624.1,23632.35],['12:40',23632.1,23648.95,23607.35,23640.1],
['12:45',23641.25,23641.25,23613.85,23630.9],['12:50',23631.2,23646.85,23630.3,23641.65],['12:55',23641.35,23643.3,23619.35,23624.2],
['13:00',23625.2,23627.5,23596.6,23620],['13:05',23619.85,23641.8,23614.75,23637.75],['13:10',23637.8,23653.95,23632.45,23640.7],
['13:15',23641.25,23647.95,23635.9,23643.4],['13:20',23643.4,23651.1,23635.6,23636.7],['13:25',23637.8,23643.4,23630.65,23631.6],
['13:30',23632.4,23649.25,23622.75,23647.35],['13:35',23648.35,23674.55,23645.25,23663.35],['13:40',23663.5,23687.5,23662.2,23681.35],
['13:45',23681.75,23691.8,23664.4,23665.15],['13:50',23665,23666.45,23645.85,23650.6],['13:55',23651.6,23675.85,23640.3,23673.35],
['14:00',23673.95,23674.05,23644.9,23648.6],['14:05',23648.65,23651.1,23639.9,23642.7],['14:10',23642.55,23663.3,23638.1,23652.15],
['14:15',23652.1,23656.7,23638.4,23651.55],['14:20',23651.75,23673.2,23651.6,23672.7],['14:25',23671.15,23678.35,23645.35,23652.4],
['14:30',23653.6,23682.9,23650.4,23663.6],['14:35',23661.1,23678.05,23659,23663.1],['14:40',23663.7,23705.4,23660.5,23671.85],
['14:45',23671.1,23691.3,23669.5,23678.3],['14:50',23679.1,23696.6,23673.55,23686.55],['14:55',23686.8,23693.5,23673.05,23679.55],
['15:00',23678.75,23691.3,23649.25,23669.4],['15:05',23669.4,23678.25,23649.45,23655.2],['15:10',23654.8,23668,23637.05,23639.1],
['15:15',23639.55,23649.75,23631.1,23636.6],['15:20',23635.9,23650.65,23633.7,23644.5],['15:25',23644.5,23652.45,23636.05,23648.6],
].map(mk('2026-05-21'));
const TODAY=[
['09:15',23671.2,23710.8,23671.2,23693.5],['09:20',23692.85,23756.65,23692.85,23752.85],['09:25',23753.25,23756.25,23731.2,23738.6],
['09:30',23738.6,23764.85,23733.1,23762.75],['09:35',23763.65,23778.6,23749.55,23755.85],['09:40',23755.5,23765.4,23729.55,23752.95],
['09:45',23753.3,23761.2,23739.2,23740.8],['09:50',23740.95,23784.75,23740.55,23774.1],['09:55',23774.35,23788.8,23763.85,23779.65],
['10:00',23778.6,23781.35,23767.05,23767.3],['10:05',23766.5,23787.5,23759.4,23785.5],['10:10',23785.15,23800.15,23785.15,23791.7],
['10:15',23791.65,23795.4,23759.9,23764.1],['10:20',23763.5,23785.4,23762.9,23765.65],['10:25',23765.45,23776.1,23759.65,23761.45],
['10:30',23761.35,23786.6,23761.35,23778.15],['10:35',23778.3,23782.6,23765.4,23773.05],['10:40',23773.75,23795.15,23773.75,23792.7],
['10:45',23793,23797.85,23775.1,23783.9],['10:50',23784.3,23789.55,23775.45,23785.6],['10:55',23785.6,23786.45,23776.45,23780.75],
['11:00',23781.2,23782.55,23771.45,23777.6],['11:05',23777.6,23782.5,23769.5,23775.05],['11:10',23774.7,23779.15,23765.95,23771.6],
['11:15',23772.45,23774.65,23765.45,23766.6],['11:20',23767,23789.3,23756.1,23785],['11:25',23785.1,23786.7,23750.7,23758.9],
['11:30',23758.2,23767.75,23750.05,23757.5],['11:35',23757.25,23775.2,23756.05,23774.05],['11:40',23774.2,23808.9,23771.95,23808.25],
['11:45',23807.7,23828.5,23804.1,23809.25],['11:50',23809.25,23811.15,23801.45,23804.55],['11:55',23804.85,23809.75,23800.7,23804.85],
['12:00',23804.9,23808.35,23793.3,23794.95],['12:05',23795.1,23801.1,23789.8,23791.3],['12:10',23790.7,23808.3,23790.45,23798.6],
['12:15',23798.4,23802.45,23792.2,23794.35],['12:20',23794.75,23796.75,23775.6,23775.7],['12:25',23776.05,23784.4,23771.45,23774.75],
['12:30',23774.85,23776.9,23758.85,23775.05],['12:35',23775.3,23780.15,23769.25,23778.9],['12:40',23779.5,23798.5,23777.3,23792.6],
['12:45',23792.95,23816.85,23789.25,23813],['12:50',23813,23833.7,23813,23831.55],['12:55',23831.45,23835.65,23825,23827.45],
['13:00',23828.25,23833.25,23819.3,23827.95],['13:05',23828.5,23829,23812.95,23819.4],['13:10',23819.55,23826.45,23816.95,23819.1],
['13:15',23819.3,23822.65,23807.55,23812.1],['13:20',23812.5,23820.7,23804.8,23809.15],['13:25',23808.05,23816.6,23804.85,23805.45],
].map(mk('2026-05-22'));
const combined=[...PREV,...TODAY].map(c=>({...c,date:new Date(c.date)}));

// ── PASS B: real engine, today only, with LIVE merged cfg ──
const engine=new BacktestEngine(null,DirectionalStrategy);
engine._fetchCandles=async()=>combined;
let res; try{ res=await engine.run({fromDate:'2026-05-22',toDate:'2026-05-22',interval:'5minute',capital:12000,weeklyExpiry:'Tuesday',customConfig:dirCfg}); }catch(e){console.log('ENGINE ERR',e.message);}
console.log('\n===== PASS B: ENGINE (live cfg, 1 trade/day cap) =====');
if(res){ console.log('METRICS',JSON.stringify(res.metrics));
  console.log('TRADES',JSON.stringify((res.trades||[]).map(t=>({type:t.optionType,strike:t.strike,entry:t.entryPrice,exit:t.exitPrice,reason:t.exitReason,pnl:t.pnl,pnlPct:t.pnlPct})),null,0)); }

// ── PASS C: Step-4 daily-cap knob sweep ──
console.log('\n===== PASS C: maxTradesPerDay knob =====');
for (const cap of [1,3,5]){
  const r = await engine.run({fromDate:'2026-05-22',toDate:'2026-05-22',interval:'5minute',capital:12000,weeklyExpiry:'Tuesday',customConfig:dirCfg,maxTradesPerDay:cap});
  console.log(`cap=${cap} -> trades=${r?.metrics?.totalTrades} pnl=${r?.metrics?.totalPnl} win%=${r?.metrics?.winRate}`);
}

// ── PASS A: per-bar trace (no cap), live cfg ──
console.log('\n===== PASS A: PER-BAR DECISION TRACE (live cfg) =====');
const LOT=75,RF=0.065;
const mockMD={data:{niftySpot:0,indiaVIX:18.4,historicalCandles:[],volumeProfile:new VolumeProfile(0.5)}};
const mockChain={currentExpiry:null,currentLotSize:LOT,getPCR:()=>1,getMaxPain:()=>0,
  selectStrike:(type,crit)=>{const s=mockMD.data.niftySpot,atm=Math.round(s/50)*50;const{mode='OTM',otmOffset=1}=crit;
    let k=mode==='ATM'?atm:(mode==='OTM'?(type==='CE'?atm+otmOffset*50:atm-otmOffset*50):(type==='CE'?atm-otmOffset*50:atm+otmOffset*50));
    const T=Math.max(0.02,(new Date(mockChain.currentExpiry)-new Date(mockMD.data.timestamp))/864e5)/365,iv=mockMD.data.indiaVIX/100;
    const p=bsmPrice(type,s,k,T,RF,iv);return{symbol:`NIFTY_${type}_${k}`,strike:k,price:Number.isFinite(p)?Math.max(p,.05):.05,delta:bsmDelta(type,s,k,T,RF,iv)||.5,iv:(iv*100).toFixed(1),expiry:mockChain.currentExpiry};}};
const strat=new DirectionalStrategy(mockChain,mockMD,dirCfg); strat.setCapital(12000); strat.backtestMode=true;
setLogSilent(true);
const startIdx=combined.findIndex(c=>c.date.toISOString().split('T')[0]>='2026-05-22');
for(let i=startIdx;i<combined.length;i++){
  const bar=combined[i],dt=bar.date,tMin=dt.getUTCHours()*60+dt.getUTCMinutes();
  mockMD.data.timestamp=dt.toISOString();mockMD.data.niftySpot=bar.close;mockMD.data.indiaVIX=18.4;mockMD.data.fiiBias={sentiment:'Neutral',ratio:0.5};
  mockChain.currentExpiry=getNextWeeklyExpiry(dt).toISOString();
  const win=combined.slice(Math.max(0,i-500),i+1);
  let rec=null;try{rec=await strat.evaluate(win,{fiiBias:mockMD.data.fiiBias});}catch(e){rec={__e:e.message};}
  const hh=String(dt.getUTCHours()).padStart(2,'0'),mm=String(dt.getUTCMinutes()).padStart(2,'0');
  const gate=!(tMin<9*60+30||tMin>=15*60+15)?'':'[gate]';
  let out= rec&&rec.__e?('ERR '+rec.__e): rec?`>>> ${rec.optionType} strike ${rec.strike} (${rec.signal?.reason||''})`:'·';
  if(rec||gate==='') console.log(`${hh}:${mm} ${bar.close} ${gate} ${out}`);
}
setLogSilent(false);
console.log('\nDONE');
