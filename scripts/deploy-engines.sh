#!/usr/bin/env bash
set -euo pipefail

# 1️⃣ Run full‑grid WFA (if not already done)
if [ ! -f data_bank/trades.json ]; then
  echo "⚡ Running full‑grid WFA to generate trade data..."
  npm run wfa -- --bypass-gate --export-xgboost
fi

# 2️⃣ Pre‑train Q‑Learning (if possible)
scripts/run-pretrain-if-needed.sh

# 3️⃣ Train XGBoost meta‑filter (if possible)
scripts/run-xgboost-if-needed.sh

# 4️⃣ Build Docker image (includes trained models)
npm run docker:build

# 5️⃣ Deploy container (Docker Compose)
./scripts/deploy.sh
