# Nifty Options Trader - Dockerfile
FROM node:20-slim

# Install system dependencies for Puppeteer and Chromium
RUN apt-get update && apt-get install -y \
    wget \
    gnupg \
    ca-certificates \
    procps \
    libnss3 \
    libatk1.0-0 \
    libatk-bridge2.0-0 \
    libcups2 \
    libdrm2 \
    libxkbcommon0 \
    libxcomposite1 \
    libxdamage1 \
    libxext6 \
    libxfixes3 \
    libxrandr2 \
    libgbm1 \
    libpango-1.0-0 \
    libcairo2 \
    libasound2 \
    curl \
    chromium \
    --no-install-recommends \
    && rm -rf /var/lib/apt/lists/*

# Puppeteer environment variables
# We use the Debian-provided Chromium which works on both amd64 and arm64 (Apple Silicon)
ENV PUPPETEER_SKIP_CHROMIUM_DOWNLOAD=true
ENV PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium

WORKDIR /app

# Copy package files
COPY package*.json ./

# Install dependencies
RUN npm install

# Copy the rest of the application
COPY src/ ./src/
COPY config/ ./config/
COPY scripts/ ./scripts/
COPY dashboard/ ./dashboard/
COPY data_bank/ ./data_bank/

# Create directories for persistence
RUN mkdir -p logs data .sessions

# Expose the dashboard port
EXPOSE 3005
EXPOSE 3001

# Start the trading server
CMD ["npm", "start"]
