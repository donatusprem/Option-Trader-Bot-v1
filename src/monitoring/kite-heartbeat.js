/**
 * KiteHeartbeat: Monitors Kite API connectivity.
 * If API fails 3 consecutive checks, halts trading.
 * Resumes automatically when API recovers.
 */

class KiteHeartbeat {
  constructor(kiteClient, { checkIntervalMs = 900000, failureThreshold = 3 } = {}) {
    this.kite = kiteClient;
    this.checkIntervalMs = checkIntervalMs;  // 15 minutes default
    this.failureThreshold = failureThreshold;
    this.consecutiveFailures = 0;
    this.isHealthy = true;
    this.lastCheckTime = null;
    this.heartbeatInterval = null;
  }

  start() {
    this.heartbeatInterval = setInterval(() => this.check(), this.checkIntervalMs);
    // Initial check immediately on start
    this.check();
  }

  stop() {
    if (this.heartbeatInterval) clearInterval(this.heartbeatInterval);
    this.heartbeatInterval = null;
  }

  async check() {
    try {
      this.lastCheckTime = new Date();
      // Use cheap read-only call: getProfile()
      await this.kite.getProfile();
      this.consecutiveFailures = 0;
      if (!this.isHealthy) {
        console.log('[KiteHeartbeat] API recovered, resuming trading');
        this.isHealthy = true;
      }
    } catch (err) {
      this.consecutiveFailures++;
      console.error(`[KiteHeartbeat] Check #${this.consecutiveFailures} failed: ${err.message}`);

      if (this.consecutiveFailures >= this.failureThreshold) {
        this.isHealthy = false;
        console.error(
          `[KiteHeartbeat] CRITICAL: Kite API DOWN after ${this.failureThreshold} failures. ` +
          `Halting all trades until recovery.`
        );
      }
    }
  }

  getStatus() {
    return {
      isHealthy: this.isHealthy,
      consecutiveFailures: this.consecutiveFailures,
      lastCheckTime: this.lastCheckTime
    };
  }
}

export default KiteHeartbeat;
