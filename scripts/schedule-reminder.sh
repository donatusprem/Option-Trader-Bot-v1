#!/usr/bin/env bash
# Simple macOS notification after 12 hours (adjust if needed)
DELAY=$((12*60*60))
(sleep $DELAY && osascript -e 'display notification "WFA run completed" with title "Antigravity"') &
