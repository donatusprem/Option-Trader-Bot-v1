import KiteClient from '../src/core/kite-client.js';
import KiteAuthenticator from '../src/auth/auto-login.js';

(async () => {
  const k = new KiteClient();
  const a = new KiteAuthenticator();
  const t = await a.generateSession();
  k.setAccessToken(t);

  const r = await k.getHistoricalData(256265, 'minute', '2026-04-21 09:30:00', '2026-04-21 09:50:00');
  r.candles.forEach(c => {
     const d = new Date(c[0]).toLocaleTimeString('en-IN', {timeZone: 'Asia/Kolkata'});
     console.log(`${d} | O:${c[1]} H:${c[2]} L:${c[3]} C:${c[4]}`);
  });
})();
