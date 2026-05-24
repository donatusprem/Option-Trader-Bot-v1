#!/usr/bin/env bash
# Wrapper to run all WFA modes with safe resources
# Adjust WORKERS if needed; 2 is a good balance for a 17 GB box.
WORKERS=2
node scripts/wfa-overnight.js --modes=A,B,C,D --workers=$WORKERS
