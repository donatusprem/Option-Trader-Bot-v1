import yfinance as yf
import pandas as pd
import json
import os
from datetime import datetime, timedelta

def fetch_1m_data():
    symbol = "^NSEI"
    all_frames = []

    # Yahoo Finance 1m cap: data available up to 30 days back, 7-day chunks max
    end   = datetime.now()
    start = end - timedelta(days=30)

    cursor = end
    while cursor > start:
        chunk_start = max(cursor - timedelta(days=7), start)
        s = chunk_start.strftime('%Y-%m-%d')
        e = cursor.strftime('%Y-%m-%d')
        print(f"  Fetching {s} → {e} ...")
        try:
            chunk = yf.download(symbol, start=s, end=e, interval="1m", auto_adjust=True, progress=False)
            if not chunk.empty:
                all_frames.append(chunk)
        except Exception as ex:
            print(f"  Warning: chunk failed ({ex}), skipping")
        cursor = chunk_start

    if not all_frames:
        print("Error: no data received from Yahoo Finance.")
        return

    data = pd.concat(all_frames).sort_index()
    data = data[~data.index.duplicated(keep='first')]

    # Flatten MultiIndex columns if present (yfinance >= 0.2 quirk)
    if isinstance(data.columns, pd.MultiIndex):
        data.columns = data.columns.get_level_values(0)

    data = data.reset_index()

    candles = []
    for _, row in data.iterrows():
        try:
            dt = row.get('Datetime', row.get('index'))
            if pd.isna(dt):
                continue
            candles.append({
                "date":   dt.isoformat(),
                "open":   float(row['Open']),
                "high":   float(row['High']),
                "low":    float(row['Low']),
                "close":  float(row['Close']),
                "volume": int(row.get('Volume', 0)),
            })
        except Exception:
            continue

    os.makedirs("data/historical", exist_ok=True)
    out = "data/historical/yfinance_nifty_1m.json"
    with open(out, "w") as f:
        json.dump(candles, f, indent=2)

    first = candles[0]['date'] if candles else 'N/A'
    last  = candles[-1]['date'] if candles else 'N/A'
    print(f"\nSaved {len(candles)} candles to {out}")
    print(f"Range: {first} → {last}")

if __name__ == "__main__":
    fetch_1m_data()
