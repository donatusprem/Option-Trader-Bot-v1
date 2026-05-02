import fs from 'fs';
import path from 'path';
import { createLogger } from '../src/utils/logger.js';

const log = createLogger('Build5MBank');

const INPUT_PATH = path.resolve('data_bank/historical/nifty_minute.json');
const OUTPUT_PATH = path.resolve('data_bank/historical/nifty_5minute.json');

async function build5mBank() {
  log.info(`Reading 1m bank from ${INPUT_PATH}...`);
  if (!fs.existsSync(INPUT_PATH)) {
    log.error('1m bank not found!');
    process.exit(1);
  }

  const raw = fs.readFileSync(INPUT_PATH, 'utf-8');
  let m1Candles;
  try {
    const parsed = JSON.parse(raw);
    m1Candles = Array.isArray(parsed) ? parsed : parsed.candles;
  } catch (err) {
    log.error('Failed to parse 1m bank JSON', { error: err.message });
    process.exit(1);
  }

  log.info(`Loaded ${m1Candles.length} 1-minute candles. Aggregating into 5-minute candles...`);

  const { aggregateMinutesToFiveMin } = await import('../src/analytics/wfa/aggregator.js');
  const m5Candles = aggregateMinutesToFiveMin(m1Candles);

  log.info(`Aggregated into ${m5Candles.length} 5-minute candles. Writing to disk...`);
  fs.writeFileSync(OUTPUT_PATH, JSON.stringify({ candles: m5Candles }));
  log.info(`Successfully wrote 5m bank to ${OUTPUT_PATH}`);
}

build5mBank();
