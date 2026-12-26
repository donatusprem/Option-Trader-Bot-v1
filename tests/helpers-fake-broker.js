/** In-memory broker with Kite's semantics: rejects, async fills, GTTs and signed positions. */
export class FakeBroker {
  constructor() {
    this.orders = []; this.gtts = []; this.net = {}; this.minNet = {};
    this.price = {}; this.autoFill = true; this.rejectNext = null; this.failPositions = false;
    this.failDeleteGTT = false; this.dropResponseAfterPlacing = false; this.latencyMs = 0; this.n = 0;
  }
  _move(sym, q) {
    this.net[sym] = (this.net[sym] || 0) + q;
    this.minNet[sym] = Math.min(this.minNet[sym] ?? 0, this.net[sym]);
  }
  fill(order, qty = order.quantity - order.filled_quantity, price = this.price[order.tradingsymbol] ?? 100) {
    order.filled_quantity += qty; order.average_price = price;
    if (order.filled_quantity >= order.quantity) order.status = 'COMPLETE';
    this._move(order.tradingsymbol, order.transaction_type === 'BUY' ? qty : -qty);
  }
  _add(p) {
    const o = { order_id: `O${++this.n}`, status: 'OPEN', filled_quantity: 0, average_price: 0, ...p };
    this.orders.push(o); return o;
  }
  async placeOrder(p) {
    if (this.latencyMs) await new Promise(r => setTimeout(r, this.latencyMs));
    const o = this._add({ tradingsymbol: p.tradingsymbol, transaction_type: p.transactionType, quantity: p.quantity, tag: p.tag, params: p });
    if (this.rejectNext) { o.status = 'REJECTED'; o.status_message = this.rejectNext; this.rejectNext = null; }
    else if (this.autoFill) this.fill(o);
    if (this.dropResponseAfterPlacing) { this.dropResponseAfterPlacing = false; throw new Error('socket hang up'); }
    return { order_id: o.order_id };
  }
  async getOrders() { return this.orders.map(o => ({ ...o })); }
  async getOrderHistory(id) { return [{ status: 'PUT ORDER REQ RECEIVED' }, { ...this.orders.find(o => o.order_id === id) }]; }
  async cancelOrder(id) { const o = this.orders.find(x => x.order_id === id); if (o.status === 'OPEN') o.status = 'CANCELLED'; }
  async getPositions() {
    if (this.failPositions) throw new Error('positions unavailable');
    return { net: Object.entries(this.net).map(([tradingsymbol, quantity]) => ({ tradingsymbol, quantity, product: 'NRML' })) };
  }
  async placeGTT(p) {
    const g = { id: ++this.n, status: 'active', params: p, orders: p.orders.map(o => ({ ...o, result: null })) };
    this.gtts.push(g); return { trigger_id: g.id };
  }
  async getGTT(id) { return this.gtts.find(g => g.id === id); }
  async deleteGTT(id) {
    if (this.failDeleteGTT) throw new Error('delete failed');
    const g = this.gtts.find(x => x.id === id);
    if (g.status !== 'active') throw new Error('trigger not active');
    g.status = 'deleted';
  }
  /** The exchange-side stop fires: Kite places the leg as a LIMIT order. */
  triggerGTT(id, leg = 0, { fill = true } = {}) {
    const g = this.gtts.find(x => x.id === id); const spec = g.orders[leg];
    g.status = 'triggered';
    const o = this._add({ tradingsymbol: spec.tradingsymbol, transaction_type: 'SELL', quantity: spec.quantity, price: spec.price });
    spec.result = { order_result: { status: 'success', order_id: o.order_id } };
    if (fill) this.fill(o, spec.quantity, spec.price);
    return o;
  }
  sells() { return this.orders.filter(o => o.transaction_type === 'SELL'); }
  activeGTTs() { return this.gtts.filter(g => g.status === 'active'); }
}
