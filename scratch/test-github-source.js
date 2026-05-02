import GitHubSource from '../scripts/github-data-source.js';

async function test() {
  const source = new GitHubSource();
  console.log('Fetching 2022-01-03...');
  const candles = await source.fetchDay(new Date('2022-01-03'));
  console.log(`Fetched ${candles.length} candles.`);
  if (candles.length > 0) {
    console.log('First candle:', candles[0]);
  }
}

test();
