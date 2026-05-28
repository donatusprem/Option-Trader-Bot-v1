// scripts/schedule-restart.js
// Auto‑restart the live trading engine at the start of each trading day (09:15 AM IST).
// IST = UTC+5:30 → 04:45 UTC daily (Monday‑Friday).

const cron = require('node-cron');
const { spawn } = require('child_process');

// Schedule at 04:45 UTC every weekday (1‑5). Cron format: minute hour day month day‑of‑week
cron.schedule('45 4 * * 1-5', () => {
  console.log('🕒 Restarting trading engine for new day (09:15 IST)');
  // Gracefully kill any existing trading process (src/index.js)
  try {
    // Find process IDs matching src/index.js
    const pkill = spawn('pkill', ['-f', 'src/index.js']);
    pkill.on('close', () => {
      // Start a fresh instance
      const child = spawn('npm', ['start'], { stdio: 'inherit' });
      child.on('error', err => console.error('Failed to start engine:', err));
    });
  } catch (e) {
    console.error('Error during restart:', e);
  }
});

console.log('✅ Scheduler active – will restart daily at 09:15 IST (04:45 UTC).');
