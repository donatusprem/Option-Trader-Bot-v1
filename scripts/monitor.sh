#!/bin/bash
LOG_FILE="$(dirname "$0")/../monitor_log.md"
TIMESTAMP=$(date -u +"%Y-%m-%dT%H:%M:%SZ")
JSON=$(curl -s http://localhost:3006/api/state)
# Append timestamp and JSON
echo "=== $TIMESTAMP ===" >> "$LOG_FILE"
echo "$JSON" >> "$LOG_FILE"
# Simple anomaly detection
if echo "$JSON" | grep -q '"engineRunning":false'; then
  echo "[!WARNING] Engine stopped at $TIMESTAMP" >> "$LOG_FILE"
fi
if echo "$JSON" | grep -q '"openTrades":0'; then
  echo "[!WARNING] No open trades at $TIMESTAMP" >> "$LOG_FILE"
fi
