import KiteClient from '../src/core/kite-client.js';
import KiteAuthenticator from '../src/auth/auto-login.js';
import 'dotenv/config';

async function test() {
  const auth = new KiteAuthenticator();
  const token = await auth.generateSession();
  const kite = new KiteClient();
  kite.setAccessToken(token);

  console.log('Fetching NIFTY Futures Continuous DAY data for 2024-01-01 to 2024-12-31...');
  try {
    const result = await kite.getHistoricalData(
      16914178, // NIFTY MAY FUT (current)
      'day',
      '2024-01-01 09:15:00',
      '2024-12-31 15:30:00',
      true, // includeOi
      true  // continuous
    );
    console.log(`Fetched ${result.candles.length} daily candles.`);
    if (result.candles.length > 0) {
      console.log('Sample day candle:', result.candles[0]);
    }
  } catch (err) {
    console.error('API Error:', err.message);
  }
}

test().catch(console.error);
