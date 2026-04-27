import pandas as pd
import yfinance as yf
from nsepython import nse_fiidii
import json
import os

# Create Data Bank directory
BASE_DIR = "data_bank/historical/python_fetch"
if not os.path.exists(BASE_DIR):
    os.makedirs(BASE_DIR)

def fetch_nifty_data():
    print("📈 Fetching NIFTY 50 Historical Data (yfinance)...")
    nifty = yf.Ticker("^NSEI")
    hist = nifty.history(period="6mo")
    hist.to_csv(f"{BASE_DIR}/nifty_daily_6mo.csv")
    print(f"✅ Saved NIFTY daily data ({len(hist)} rows)")

def fetch_institutional_data():
    print("🏛️ Fetching FII/DII Trading Activity (nsepython)...")
    try:
        data = nse_fiidii()
        
        # If it's a DataFrame, handle it properly
        if isinstance(data, pd.DataFrame):
            data.to_json(f"{BASE_DIR}/fii_dii_latest.json", orient="records", indent=2)
            data.to_csv(f"{BASE_DIR}/fii_dii_latest.csv", index=False)
            print("✅ Saved FII/DII (DataFrame) to JSON and CSV.")
        else:
            # If it's already a list/dict
            with open(f"{BASE_DIR}/fii_dii_latest.json", "w") as f:
                json.dump(data, f, indent=2)
            print("✅ Saved FII/DII (Object) to JSON.")
            
    except Exception as e:
        print(f"❌ Failed to fetch FII/DII: {e}")

def main():
    fetch_nifty_data()
    fetch_institutional_data()
    print(f"\n🚀 Data Bank Build complete in: {BASE_DIR}")

if __name__ == "__main__":
    main()
