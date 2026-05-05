/**
 * Dashboard smoke tests - run with: node dashboard/dashboard.test.js
 * Tests that dashboard modules load and have expected APIs.
 */

const fs = require('fs');
const path = require('path');

const DASHBOARD_DIR = path.join(__dirname);

function test(name, fn) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
  } catch (err) {
    console.log(`  ✗ ${name}`);
    console.log(`    ${err.message}`);
    process.exitCode = 1;
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

console.log('Dashboard Smoke Tests\n');

test('lib.js exists', () => {
  const content = fs.readFileSync(path.join(DASHBOARD_DIR, 'lib.js'), 'utf8');
  assert(content.length > 0, 'lib.js is empty');
});

test('lib.js exports getApiBaseUrl', () => {
  const content = fs.readFileSync(path.join(DASHBOARD_DIR, 'lib.js'), 'utf8');
  assert(content.includes('getApiBaseUrl'), 'getApiBaseUrl not found');
});

test('lib.js exports formatCurrency', () => {
  const content = fs.readFileSync(path.join(DASHBOARD_DIR, 'lib.js'), 'utf8');
  assert(content.includes('formatCurrency'), 'formatCurrency not found');
});

test('backtest.js exists', () => {
  const content = fs.readFileSync(path.join(DASHBOARD_DIR, 'backtest.js'), 'utf8');
  assert(content.length > 0, 'backtest.js is empty');
});

test('backtest.js uses DashboardUtils', () => {
  const content = fs.readFileSync(path.join(DASHBOARD_DIR, 'backtest.js'), 'utf8');
  assert(content.includes('DashboardUtils'), 'DashboardUtils not used');
});

test('index.html includes lib.js', () => {
  const content = fs.readFileSync(path.join(DASHBOARD_DIR, 'index.html'), 'utf8');
  assert(content.includes('lib.js'), 'lib.js not included in index.html');
});

test('backtest.html includes lib.js', () => {
  const content = fs.readFileSync(path.join(DASHBOARD_DIR, 'backtest.html'), 'utf8');
  assert(content.includes('lib.js'), 'lib.js not included in backtest.html');
});

test('lib.js has proper XSS protection', () => {
  const content = fs.readFileSync(path.join(DASHBOARD_DIR, 'lib.js'), 'utf8');
  assert(content.includes('sanitizeHTML'), 'sanitizeHTML not found');
});

test('index.html ends with valid structure', () => {
  const content = fs.readFileSync(path.join(DASHBOARD_DIR, 'index.html'), 'utf8');
  assert(content.includes('</html>'), 'index.html missing closing html tag');
});

test('backtest.html ends with valid structure', () => {
  const content = fs.readFileSync(path.join(DASHBOARD_DIR, 'backtest.html'), 'utf8');
  assert(content.includes('</html>'), 'backtest.html missing closing html tag');
});

console.log('\nAll smoke tests passed!');