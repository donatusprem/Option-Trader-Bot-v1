import 'dotenv/config';
import KiteClient from '../src/core/kite-client.js';
import KiteAuthenticator from '../src/auth/auto-login.js';

async function findTokens() {
  const kite = new KiteClient();
  const auth = new KiteAuthenticator();
  const token = await auth.generateSession();
  kite.setAccessToken(token);

  console.log('Searching for instruments...');
  const csv = await kite.getInstrumentsCsv('NSE');
  const lines = csv.trim().split('\n');
  const header = lines[0].split(',');
  const symbolIdx = header.indexOf('tradingsymbol');
  const tokenIdx = header.indexOf('instrument_token');
  const nameIdx = header.indexOf('name');

  const targets = ['NIFTY 50', 'NIFTY BANK', 'SENSEX'];
  const results = {};

  for (let i = 1; i < lines.length; i++) {
    const cols = lines[i].split(',').map(c => c.replace(/^"|"$/g, ''));
    if (targets.includes(cols[nameIdx]) && cols[symbolIdx] === cols[nameIdx]) {
       results[cols[nameIdx]] = cols[tokenIdx];
    }
  }

  // BSE for Sensex
  const bseCsv = await kite.getInstrumentsCsv('BSE');
  const bseLines = bseCsv.trim().split('\n');
  for (let i = 1; i < bseLines.length; i++) {
    const cols = bseLines[i].split(',').map(c => c.replace(/^"|"$/g, ''));
    if (cols[nameIdx] === 'SENSEX' && cols[symbolIdx] === 'SENSEX') {
       results['SENSEX'] = cols[tokenIdx];
    }
  }

  console.log('FOUND TOKENS:', JSON.stringify(results, null, 2));
}

findTokens().catch(console.error);
