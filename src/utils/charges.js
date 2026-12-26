/**
 * Zerodha NSE index-option charges, per https://zerodha.com/charges (checked 26 Dec 2026).
 * One function for paper, live and backtest P&L so they cannot disagree.
 */
export const OPTION_CHARGES = {
  brokeragePerOrder: 20,
  sttSellPct: 0.15,          // on sell premium
  exchangePct: 0.03553,      // NSE, both sides
  sebiPct: 0.0001,           // ₹10 per crore, both sides
  stampBuyPct: 0.003,        // buy side
  gstPct: 18,                // on brokerage + exchange + SEBI
};

/** Total round-trip charges in ₹ for buying then selling `quantity` options. */
export function optionRoundTripCharges(buyPrice, sellPrice, quantity, c = OPTION_CHARGES) {
  const buy = buyPrice * quantity;
  const sell = sellPrice * quantity;
  const brokerage = 2 * c.brokeragePerOrder;
  const exchange = (buy + sell) * c.exchangePct / 100;
  const sebi = (buy + sell) * c.sebiPct / 100;
  const gst = (brokerage + exchange + sebi) * c.gstPct / 100;
  return +(brokerage + exchange + sebi + gst + sell * c.sttSellPct / 100 + buy * c.stampBuyPct / 100).toFixed(2);
}
