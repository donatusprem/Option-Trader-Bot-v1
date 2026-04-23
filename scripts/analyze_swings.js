import KiteClient from '../src/core/kite-client.js';
import KiteAuthenticator from '../src/auth/auto-login.js';

(async () => {
  try {
    const k = new KiteClient();
    const a = new KiteAuthenticator();
    const t = await a.generateSession();
    k.setAccessToken(t);

    const r = await k.getHistoricalData(256265, '15minute', '2026-04-17 09:15:00', '2026-04-23 15:30:00');
    if (!r?.candles) return console.log('No data');
    
    let currentDay = '';
    let dayHigh = -Infinity, dayLow = Infinity, open = 0, close = 0;
    
    console.log('--- NIFTY 50 BIG SWINGS (15M) ---');
    r.candles.forEach(c => {
      const d = new Date(c[0]);
      // Extract local YYYY-MM-DD
      const day = d.getFullYear() + '-' + String(d.getMonth()+1).padStart(2,'0') + '-' + String(d.getDate()).padStart(2,'0');
      
      if (day !== currentDay) {
        if (currentDay) {
           console.log(`${currentDay} | Open: ${open} | High: ${dayHigh} | Low: ${dayLow} | Close: ${close} | Range: ${(dayHigh - dayLow).toFixed(2)}`);
        }
        currentDay = day;
        open = c[1];
        dayHigh = c[2];
        dayLow = c[3];
      }
      dayHigh = Math.max(dayHigh, c[2]);
      dayLow = Math.min(dayLow, c[3]);
      close = c[4];
    });
    console.log(`${currentDay} | Open: ${open} | High: ${dayHigh} | Low: ${dayLow} | Close: ${close} | Range: ${(dayHigh - dayLow).toFixed(2)}`);
    
  } catch(e) {
    console.error(e);
  }
})();
