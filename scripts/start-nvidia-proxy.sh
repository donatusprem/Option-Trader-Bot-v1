#!/bin/bash
# Script to start the NVIDIA NIM Proxy for Claude Code

# Navigate to the proxy directory
cd "$(dirname "$0")/../infra/nvidia-proxy/free-claude-code"

# Check if .env has been configured
if grep -q "INSERT_YOUR_NVIDIA_API_KEY_HERE" .env; then
    echo "Error: NVIDIA_NIM_API_KEY is not set in infra/nvidia-proxy/free-claude-code/.env"
    echo "Please edit the file and add your key from https://build.nvidia.com/"
    exit 1
fi

echo "Starting NVIDIA NIM Proxy on http://localhost:8082..."
echo "Press Ctrl+C to stop."

# Run the server using uv
uv run uvicorn server:app --host 127.0.0.1 --port 8082
