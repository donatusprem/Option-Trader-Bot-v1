#!/usr/bin/env python3
"""
LSTM Model Training for Nifty Direction Prediction
Uses PyTorch with Apple Silicon GPU support (MPS)
Run: python3 scripts/train-lstm-model.py
"""

import os
import json
import numpy as np
import torch
import torch.nn as nn
from torch.utils.data import DataLoader, TensorDataset

# Check device
device = torch.device('mps' if torch.backends.mps.is_available() else 'cpu')
print(f"Using device: {device}")

# Load data
data_path = 'data_bank/historical/nifty_5minute.json'
with open(data_path, 'r') as f:
    data = json.load(f)

candles = data['candles']
print(f"Loaded {len(candles)} candles")

# Feature extraction
def extract_features(candles, idx, lookback=20):
    if idx < lookback:
        return None
    
    window = candles[idx-lookback:idx]
    closes = np.array([c['close'] for c in window])
    highs = np.array([c['high'] for c in window])
    lows = np.array([c['low'] for c in window])
    volumes = np.array([c.get('volume', 1000000) for c in window])
    
    # Returns
    returns = np.diff(closes) / closes[:-1]
    
    # Momentum features
    momentum_5 = (closes[-1] - closes[-6]) / closes[-6] if len(closes) > 5 else 0
    momentum_10 = (closes[-1] - closes[-11]) / closes[-11] if len(closes) > 10 else 0
    
    # Volatility
    volatility = np.std(returns[-10:]) * np.sqrt(252) if len(returns) >= 10 else 0
    
    # Trend direction
    trend = np.mean(returns[-5:]) * 100
    
    # Volume ratio
    vol_ratio = volumes[-1] / np.mean(volumes[-20:]) if len(volumes) >= 20 else 1
    
    # Price position in range
    price_pos = (closes[-1] - np.min(closes)) / (np.max(closes) - np.min(closes) + 1e-8)
    
    # ATR-like
    tr = np.maximum(highs[1:] - lows[1:], np.abs(highs[1:] - closes[:-1]))
    atr = np.mean(tr[-14:]) if len(tr) >= 14 else 1
    atr_pct = atr / closes[-1] * 100
    
    features = [
        momentum_5,
        momentum_10,
        volatility,
        trend,
        vol_ratio,
        price_pos,
        atr_pct,
        returns[-1] * 100 if len(returns) > 0 else 0,
        np.sum(returns > 0) / len(returns) if len(returns) > 0 else 0.5
    ]
    
    return features

# Generate dataset
X, y = [], []
for i in range(30, len(candles) - 10):
    feats = extract_features(candles, i, 20)
    if feats is None:
        continue
    
    # Next 10 candle return
    future_close = candles[i+10]['close']
    current_close = candles[i]['close']
    ret = (future_close - current_close) / current_close
    
    X.append(feats)
    y.append(1 if ret > 0.003 else 0)  # 0.3% threshold

X = np.array(X, dtype=np.float32)
y = np.array(y, dtype=np.int64)

# Handle NaN/Inf
X = np.nan_to_num(X, nan=0.0, posinf=1.0, neginf=-1.0)

print(f"Total samples: {len(X)}")
print(f"Positive: {np.sum(y)}, Negative: {len(y) - np.sum(y)}")

# Balance dataset - limit to 5000 samples max
pos_idx = np.where(y == 1)[0]
neg_idx = np.where(y == 0)[0]
n_pos = min(len(pos_idx), 2000)
n_neg = min(len(neg_idx), n_pos * 2)

sampled_pos = np.random.choice(pos_idx, n_pos, replace=False)
sampled_neg = np.random.choice(neg_idx, n_neg, replace=False)
idx = np.concatenate([sampled_pos, sampled_neg])
np.random.shuffle(idx)

X = X[idx]
y = y[idx]

print(f"Balanced: {len(X)} samples")

# Split
split = int(len(X) * 0.8)
X_train, X_test = X[:split], X[split:]
y_train, y_test = y[:split], y[split:]

# Create sequences for LSTM
def create_sequences(X, y, seq_len=5):
    seqs, labels = [], []
    for i in range(len(X) - seq_len):
        seqs.append(X[i:i+seq_len])
        labels.append(y[i+seq_len])
    return np.array(seqs, dtype=np.float32), np.array(labels)

X_train_seq, y_train_seq = create_sequences(X_train, y_train)
X_test_seq, y_test_seq = create_sequences(X_test, y_test)

print(f"Sequences: train {len(X_train_seq)}, test {len(X_test_seq)}")

# Convert to tensors
X_train_t = torch.tensor(X_train_seq).to(device)
y_train_t = torch.tensor(y_train_seq).to(device)
X_test_t = torch.tensor(X_test_seq).to(device)
y_test_t = torch.tensor(y_test_seq).to(device)

train_ds = TensorDataset(X_train_t, y_train_t)
train_loader = DataLoader(train_ds, batch_size=64, shuffle=True)

# LSTM Model
class LSTMDirection(nn.Module):
    def __init__(self, input_size, hidden_size=64, num_layers=2):
        super().__init__()
        self.lstm = nn.LSTM(input_size, hidden_size, num_layers, batch_first=True, dropout=0.2)
        self.fc = nn.Sequential(
            nn.Linear(hidden_size, 32),
            nn.ReLU(),
            nn.Dropout(0.2),
            nn.Linear(32, 1),
            nn.Sigmoid()
        )
    
    def forward(self, x):
        lstm_out, _ = self.lstm(x)
        out = self.fc(lstm_out[:, -1, :])
        return out

model = LSTMDirection(input_size=9).to(device)
criterion = nn.BCELoss()
optimizer = torch.optim.Adam(model.parameters(), lr=0.001)

# Training
print("\nTraining LSTM...")
epochs = 20
for epoch in range(epochs):
    model.train()
    total_loss = 0
    for batch_x, batch_y in train_loader:
        optimizer.zero_grad()
        outputs = model(batch_x).squeeze()
        loss = criterion(outputs, batch_y.float())
        loss.backward()
        optimizer.step()
        total_loss += loss.item()
    
    if (epoch + 1) % 5 == 0:
        model.eval()
        with torch.no_grad():
            preds = model(X_test_t).squeeze()
            pred_binary = (preds > 0.5).float()
            acc = (pred_binary == y_test_t).float().mean()
            print(f"Epoch {epoch+1}: Loss={total_loss/len(train_loader):.4f}, Acc={acc:.3f}")

# Final evaluation
model.eval()
with torch.no_grad():
    train_preds = (model(X_train_t).squeeze() > 0.5).float()
    train_acc = (train_preds == y_train_t).float().mean()
    
    test_preds = (model(X_test_t).squeeze() > 0.5).float()
    test_acc = (test_preds == y_test_t).float().mean()

print(f"\nFinal - Train Acc: {train_acc:.3f}, Test Acc: {test_acc:.3f}")

# Save model
model_path = 'data_bank/models/lstm-model.pt'
torch.save({
    'model_state': model.state_dict(),
    'input_size': 9,
    'hidden_size': 64,
    'trained_at': '2026-05-04'
}, model_path)
print(f"Model saved to {model_path}")

# Save metrics
metrics = {
    'train_accuracy': float(train_acc),
    'test_accuracy': float(test_acc),
    'device': str(device),
    'samples': len(X),
    'epochs': epochs
}
with open('data_bank/models/lstm-metrics.json', 'w') as f:
    json.dump(metrics, f, indent=2)

print("\n=== LSTM Training Complete ===")