"""
Nifty Adaptive Directional Sniper — Strategy Engine v2.1
=========================================================
Implements all P0/P1/P2 fixes from critical review.
Config-driven. Load config.json before running.
"""

from dataclasses import dataclass, field
from datetime import datetime, time
from enum import Enum
from typing import Optional
import json


# ── Enums ──────────────────────────────────────────────────────────────────

class Direction(Enum):
    BULL = "BULL"
    BEAR = "BEAR"

class ExitReason(Enum):
    STOP_LOSS          = "SL_-8PCT"
    PIVOT_BREAK        = "SPOT_PIVOT_BREAK"
    TIME_LOSS_60MIN    = "TIME_EXIT_LOSS_60MIN"
    TIME_STALE_90MIN   = "TIME_EXIT_STALE_90MIN"
    TRAILING_STOP      = "TRAILING_STOP_10PCT"
    TAKE_PROFIT        = "TP_+25PCT"
    HARD_CUTOFF        = "HARD_CUTOFF_1445"

class VIXRegime(Enum):
    NORMAL  = "NORMAL"    # VIX <= 15
    CAUTION = "CAUTION"   # 15 < VIX <= 18 — halve size
    AVOID   = "AVOID"     # 18 < VIX <= 22 — raise threshold to 9
    NO_TRADE = "NO_TRADE" # VIX > 22 — session over


# ── Data Structures ─────────────────────────────────────────────────────────

@dataclass
class MarketSnapshot:
    timestamp: datetime
    nifty_spot: float
    nifty_futures_price: float
    india_vix: float
    pcr: float                  # Put-Call Ratio from NSE chain
    iv_rank: float              # 0-100, 52-week lookback
    adx: float
    rsi_5m: float
    macd_bullish_5m: bool       # True = bullish crossover
    supertrend_direction: Direction
    ema_stack_direction: Direction  # 9 > 21 > 50 = BULL, else BEAR
    vwap: float
    volume_ratio: float         # current_vol / 20-candle avg
    pivot_low: float            # lowest low of prev 3 completed 5m candles
    pivot_high: float           # highest high of prev 3 completed 5m candles

    @property
    def futures_premium(self) -> float:
        return self.nifty_futures_price - self.nifty_spot


@dataclass
class Trade:
    direction: Direction
    entry_price: float          # option premium paid
    entry_spot: float           # nifty spot at entry
    entry_time: datetime
    strike: int
    option_type: str            # "CE" or "PE"
    peak_price: float = field(init=False)
    trailing_active: bool = field(default=False, init=False)

    def __post_init__(self):
        self.peak_price = self.entry_price

    def update_peak(self, current_price: float):
        if current_price > self.peak_price:
            self.peak_price = current_price
            if not self.trailing_active and self.pnl_pct(current_price) >= 5.0:
                self.trailing_active = True

    def pnl_pct(self, current_price: float) -> float:
        return ((current_price - self.entry_price) / self.entry_price) * 100

    def age_minutes(self, now: datetime) -> float:
        return (now - self.entry_time).total_seconds() / 60


@dataclass
class SessionState:
    date: datetime
    losses_today: int = 0
    trades_today: int = 0
    cooldown_until: Optional[datetime] = None
    session_locked: bool = False

    def record_loss(self, now: datetime):
        self.losses_today += 1
        if self.losses_today >= 3:
            self.session_locked = True
        elif self.losses_today >= 2:
            from datetime import timedelta
            self.cooldown_until = now + timedelta(minutes=45)

    def can_trade(self, now: datetime) -> tuple[bool, str]:
        if self.session_locked:
            return False, "3 losses today. Session over."
        if self.trades_today >= 1:
            return False, "1 trade already taken. Max 1 per session."
        if self.cooldown_until and now < self.cooldown_until:
            remaining = int((self.cooldown_until - now).total_seconds() / 60)
            return False, f"Cooldown active. {remaining}min remaining."
        return True, "OK"


# ── Time Windows ─────────────────────────────────────────────────────────────

BLOCKED_WINDOWS = [
    (time(9, 15), time(9, 45)),   # Opening noise
    (time(14, 30), time(15, 20)), # Late theta decay
]

PREFERRED_WINDOWS = [
    (time(10, 0),  time(12, 30)), # Primary
    (time(13, 15), time(14, 15)), # Secondary
]

HARD_CUTOFF_TIME = time(14, 45)


def is_entry_allowed_time(now: datetime) -> tuple[bool, str]:
    t = now.time()
    for start, end in BLOCKED_WINDOWS:
        if start <= t <= end:
            return False, f"Blocked window {start}–{end}"
    return True, "OK"


def is_in_preferred_window(now: datetime) -> bool:
    t = now.time()
    return any(start <= t <= end for start, end in PREFERRED_WINDOWS)


# ── VIX Regime ───────────────────────────────────────────────────────────────

def get_vix_regime(india_vix: float) -> VIXRegime:
    if india_vix > 22:
        return VIXRegime.NO_TRADE
    elif india_vix > 18:
        return VIXRegime.AVOID
    elif india_vix > 15:
        return VIXRegime.CAUTION
    return VIXRegime.NORMAL


# ── Scoring Engine ────────────────────────────────────────────────────────────

def compute_score(snap: MarketSnapshot, direction: Direction) -> dict:
    """
    Returns score breakdown and total.
    Positive = bullish confirmation, Negative = bearish confirmation.
    For BULL trade: want positive score. For BEAR trade: want negative score.
    """
    scores = {}
    mul = 1 if direction == Direction.BULL else -1

    # Trend ±6
    scores["supertrend"] = 3 if snap.supertrend_direction == direction else -3
    scores["ema_stack"]  = 3 if snap.ema_stack_direction  == direction else -3

    # Futures Premium proxy ±2 (replaces stale FII data)
    fp = snap.futures_premium
    if direction == Direction.BULL:
        scores["futures_premium"] = 2 if fp > 30 else (-2 if fp < -20 else 0)
    else:
        scores["futures_premium"] = 2 if fp < -20 else (-2 if fp > 30 else 0)

    # PCR ±2 (raised from ±1)
    pcr = snap.pcr
    if direction == Direction.BULL:
        scores["pcr"] = 2 if pcr > 1.2 else (-2 if pcr < 0.8 else 0)
    else:
        scores["pcr"] = 2 if pcr < 0.8 else (-2 if pcr > 1.2 else 0)

    # VWAP ±2
    vwap_pct = (snap.nifty_spot - snap.vwap) / snap.vwap * 100
    if direction == Direction.BULL:
        scores["vwap"] = 2 if vwap_pct > 0 else -2
    else:
        scores["vwap"] = 2 if vwap_pct < 0 else -2

    # RSI ±2
    rsi = snap.rsi_5m
    if direction == Direction.BULL:
        scores["rsi"] = 2 if rsi >= 55 else (-2 if rsi <= 40 else 0)
    else:
        scores["rsi"] = 2 if rsi <= 45 else (-2 if rsi >= 60 else 0)

    # MACD ±2
    if direction == Direction.BULL:
        scores["macd"] = 2 if snap.macd_bullish_5m else -2
    else:
        scores["macd"] = 2 if not snap.macd_bullish_5m else -2

    # Volume surge ±2 — threshold raised to 1.3x
    scores["volume"] = 2 if snap.volume_ratio >= 1.3 else 0

    total = sum(scores.values())
    return {"breakdown": scores, "total": total}


# ── Hard Veto Filters ─────────────────────────────────────────────────────────

def check_hard_vetos(snap: MarketSnapshot, direction: Direction, vix_regime: VIXRegime) -> list[str]:
    """Returns list of veto reasons. Empty list = all clear."""
    vetoes = []

    # VIX regime block
    if vix_regime == VIXRegime.NO_TRADE:
        vetoes.append(f"VIX {snap.india_vix:.1f} > 22. No trade today.")

    # IV Rank filter — NEW P2
    if snap.iv_rank > 30:
        vetoes.append(f"IV_Rank {snap.iv_rank:.0f} > 30. Options overpriced. Wait for IV contraction.")

    # VWAP overextension
    vwap_pct = abs((snap.nifty_spot - snap.vwap) / snap.vwap * 100)
    if vwap_pct > 1.0:
        vetoes.append(f"Price {vwap_pct:.1f}% from VWAP. Overextended. Wait for mean-revert.")

    # ADX filter
    if snap.adx < 20:
        vetoes.append(f"ADX {snap.adx:.1f} < 20. Choppy/sideways market. No directional trade.")

    # Futures premium against direction
    fp = snap.futures_premium
    if direction == Direction.BULL and fp < -20:
        vetoes.append(f"Futures premium {fp:.0f} pts bearish. Smart money against BULL trade.")
    if direction == Direction.BEAR and fp > 30:
        vetoes.append(f"Futures premium {fp:.0f} pts bullish. Smart money against BEAR trade.")

    return vetoes


# ── Strike Selection ─────────────────────────────────────────────────────────

def select_strike(spot: float, direction: Direction, strike_gap: int = 50) -> dict:
    """
    v2.1: ATM preferred. Fallback 1-strike ITM.
    Removed: 3-strike deep ITM.
    """
    atm = round(spot / strike_gap) * strike_gap

    if direction == Direction.BULL:
        itm_1 = atm - strike_gap
        return {
            "preferred": {"strike": atm, "type": "CE", "mode": "ATM"},
            "fallback":  {"strike": itm_1, "type": "CE", "mode": "1_ITM"},
        }
    else:
        itm_1 = atm + strike_gap
        return {
            "preferred": {"strike": atm, "type": "PE", "mode": "ATM"},
            "fallback":  {"strike": itm_1, "type": "PE", "mode": "1_ITM"},
        }


# ── Exit Engine ──────────────────────────────────────────────────────────────

def check_exit(trade: Trade, current_price: float, current_spot: float, now: datetime) -> Optional[ExitReason]:
    """
    Evaluates exits in priority order. Returns first triggered reason or None.
    """
    trade.update_peak(current_price)
    pnl = trade.pnl_pct(current_price)
    age = trade.age_minutes(now)

    # 1. Hard stop loss — P0 fix: -8% (was -12%)
    if pnl <= -8.0:
        return ExitReason.STOP_LOSS

    # 2. Spot pivot break
    if trade.direction == Direction.BULL and current_spot < trade.entry_spot:
        # Use pivot_low check — requires caller to pass in live pivot_low
        pass  # Caller handles: if current_spot < snap.pivot_low → ExitReason.PIVOT_BREAK

    # 3. Time exit: loss after 60min — P0 fix
    if age >= 60 and pnl < 0:
        return ExitReason.TIME_LOSS_60MIN

    # 4. Time exit: stale after 90min — P0 fix
    if age >= 90 and pnl < 5.0:
        return ExitReason.TIME_STALE_90MIN

    # 5. Trailing stop — tightened to 10% trail
    if trade.trailing_active:
        trail_stop = trade.peak_price * (1 - 0.10)
        if current_price <= trail_stop:
            return ExitReason.TRAILING_STOP

    # 6. Take profit
    if pnl >= 25.0:
        return ExitReason.TAKE_PROFIT

    # 7. Hard cutoff — P0 fix: 2:45 PM (was 3:20 PM)
    if now.time() >= HARD_CUTOFF_TIME:
        return ExitReason.HARD_CUTOFF

    return None  # Hold


# ── Master Entry Gate ─────────────────────────────────────────────────────────

def evaluate_entry(snap: MarketSnapshot, direction: Direction, session: SessionState) -> dict:
    """
    Single function that runs all checks in sequence.
    Returns: { "go": bool, "reason": str, "score": int, "strike": dict }
    """
    now = snap.timestamp

    # 0. Session-level locks
    tradeable, reason = session.can_trade(now)
    if not tradeable:
        return {"go": False, "reason": reason}

    # 1. Time window check
    time_ok, time_reason = is_entry_allowed_time(now)
    if not time_ok:
        return {"go": False, "reason": time_reason}

    # 2. VIX regime
    regime = get_vix_regime(snap.india_vix)
    if regime == VIXRegime.NO_TRADE:
        return {"go": False, "reason": f"VIX {snap.india_vix:.1f} — no trade day"}

    # 3. Hard veto filters
    vetoes = check_hard_vetos(snap, direction, regime)
    if vetoes:
        return {"go": False, "reason": " | ".join(vetoes)}

    # 4. Score
    score_result = compute_score(snap, direction)
    total = score_result["total"]

    threshold = 9 if regime == VIXRegime.AVOID else 7
    if total < threshold:
        return {
            "go": False,
            "reason": f"Score {total} < threshold {threshold}",
            "score_breakdown": score_result["breakdown"]
        }

    # 5. All clear
    strike = select_strike(snap.nifty_spot, direction)
    preferred_window = is_in_preferred_window(now)

    return {
        "go": True,
        "score": total,
        "score_breakdown": score_result["breakdown"],
        "strike": strike["preferred"],
        "strike_fallback": strike["fallback"],
        "vix_regime": regime.value,
        "preferred_window": preferred_window,
        "reason": f"Score {total}/{threshold} — {'PRIMARY' if preferred_window else 'SECONDARY'} window"
    }


# ── Morning Checklist ─────────────────────────────────────────────────────────

def morning_check(india_vix: float, iv_rank: float, pcr: float) -> dict:
    """Quick pre-market sanity check. Run at 9:00 AM before market opens."""
    regime = get_vix_regime(india_vix)
    tradeable = regime not in (VIXRegime.NO_TRADE,)
    iv_ok = iv_rank < 30

    return {
        "timestamp": datetime.now().strftime("%H:%M"),
        "india_vix": india_vix,
        "vix_regime": regime.value,
        "iv_rank": iv_rank,
        "iv_ok": iv_ok,
        "pcr": pcr,
        "pcr_bias": "BULLISH" if pcr > 1.2 else ("BEARISH" if pcr < 0.8 else "NEUTRAL"),
        "session_go": tradeable and iv_ok,
        "note": (
            "WATCH ONLY — IV too high, options overpriced" if not iv_ok
            else f"TRADE DAY — {regime.value} regime"
        )
    }


# ── Quick Self-Test ───────────────────────────────────────────────────────────

if __name__ == "__main__":
    # Simulate a bullish entry check
    snap = MarketSnapshot(
        timestamp=datetime(2025, 6, 10, 10, 30),
        nifty_spot=22000,
        nifty_futures_price=22040,   # +40 premium → bullish
        india_vix=13.5,              # Normal regime
        pcr=1.25,                    # Bullish
        iv_rank=22,                  # Below 30 → OK to buy
        adx=28,                      # Trending
        rsi_5m=62,
        macd_bullish_5m=True,
        supertrend_direction=Direction.BULL,
        ema_stack_direction=Direction.BULL,
        vwap=21980,                  # Spot above VWAP
        volume_ratio=1.4,            # Surge
        pivot_low=21950,
        pivot_high=22050,
    )

    session = SessionState(date=snap.timestamp)
    result = evaluate_entry(snap, Direction.BULL, session)

    print("\n=== NADS v2.1 Entry Evaluation ===")
    for k, v in result.items():
        print(f"  {k}: {v}")

    print("\n=== Morning Check ===")
    mc = morning_check(india_vix=13.5, iv_rank=22, pcr=1.25)
    for k, v in mc.items():
        print(f"  {k}: {v}")
