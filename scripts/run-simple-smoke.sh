#!/bin/bash
cd "$(dirname "$0")/.."
WFA_LIMIT_WINDOWS=2 node scripts/run-wfa.js --simple > logs/wfa-simple-smoke.log 2>&1
echo "EXIT: $?" >> logs/wfa-simple-smoke.log
