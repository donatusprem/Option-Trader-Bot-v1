#!/usr/bin/env bash
set -euo pipefail

# Ensure we have enough historic trades for Q‑learning pre‑training
if [ -f data_bank/trades.json ]; then
  trade_count=$(jq '. | length' data_bank/trades.json)
  if [ "$trade_count" -ge 50 ]; then
    echo "⏳ Pre‑training Q‑Learning with $trade_count trades..."
    npm run pretrain-q
  else
    echo "⚠️ Not enough trades ($trade_count) – skipping Q‑learning pre‑train."
  fi
else
  echo "❌ No trades file found – run a full‑grid WFA first."
fi
