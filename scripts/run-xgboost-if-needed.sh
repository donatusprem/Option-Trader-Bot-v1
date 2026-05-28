#!/usr/bin/env bash
set -euo pipefail

if [ -f data_bank/training_data_xgboost.json ]; then
  echo "🚀 Training XGBoost meta‑filter..."
  node scripts/train-xgboost-meta.js
else
  echo "⚠️ No XGBoost training data – run full‑grid WFA with exportXgboost flag."
fi
