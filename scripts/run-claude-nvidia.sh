#!/bin/bash
# Script to run Claude Code via the local NVIDIA NIM Proxy

# Ensure the proxy is running (basic check)
if ! curl -s http://localhost:8082/health > /dev/null; then
    echo "Warning: Proxy server does not seem to be running on http://localhost:8082"
    echo "Please run './scripts/start-nvidia-proxy.sh' in a separate terminal first."
    # We continue anyway in case the health check is just slow or different
fi

# Set environment variables to point Claude Code to the local proxy
export ANTHROPIC_BASE_URL="http://localhost:8082"
export ANTHROPIC_API_KEY="freecc" # This matches the token in the proxy's .env

echo "Launching Claude Code using NVIDIA NIM API..."
echo "Using Base URL: $ANTHROPIC_BASE_URL"

# Run Claude Code
claude "$@"
