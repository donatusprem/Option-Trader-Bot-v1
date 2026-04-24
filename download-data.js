import { KiteClient } from './src/core/kite-client.js';
import fs from 'fs';
import 'dotenv/config';

async function run() {
  const kite = new KiteClient();
  const token = 256265; // Nifty 50
  
  // Kite allows 100 days of 5minute data. Let's fetch the last 80 days
  const to = new Date();
  const from = new Date();
  from.setDate(from.getDate() - 80); 
  
  console.log(`Fetching from ${from.toISOString()} to ${to.toISOString()}`);
  try {
    const data = await kite.getHistoricalData(token, '5minute', from.toISOString().split('T')[0], to.toISOString().split('T')[0]);
    if (!data || !data.candles) {
      console.log('No data returned', data);
      return;
    }
    
    // Convert to the format expected by the backtester
    const formatted = data.candles.map(c => ({
      date: c[0],
      open: c[1],
      high: c[2],
      low: c[3],
      close: c[4],
      volume: c[5]
    }));
    
    fs.writeFileSync('tests/backtest-data.json', JSON.stringify(formatted, null, 2));
    console.log(`Saved ${formatted.length} candles to tests/backtest-data.json`);
  } catch(e) {
    console.error(e);
  }
}
run();
