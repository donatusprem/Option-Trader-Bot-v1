/**
 * The only place that sends real orders. Everything here serves one rule:
 * the bot buys options and later sells exactly what it bought. It must never end up short.
 */
import { createLogger } from '../utils/logger.js';

const log = createLogger('LiveOrders');
const DEAD = new Set(['REJECTED', 'CANCELLED']);
const bare = symbol => symbol.replace('NFO:', '');
const toTick = price => Math.max(0.05, Math.round(price / 0.05) * 0.05).toFixed(2);

export class LiveOrderGateway {
  constructor(kite) {
    this.kite = kite;
    this._tagSeq = 0;
  }

  /** Unique per order (Kite allows 20 alphanumerics), so an order can be found if its response is lost. */
  newTag(kind) {
    return `NAD${kind}${Date.now().toString(36)}${(this._tagSeq++ % 1296).toString(36)}`.toUpperCase();
  }

  async findByTag(tag) {
    return (await this.kite.getOrders()).find(o => o.tag === tag || o.tags?.includes(tag)) || null;
  }

  /**
   * Places a market order and returns its id. If the call fails, looks the order up by tag:
   * a timeout does not mean the exchange never got it.
   * @throws error with `.unknown = true` when we cannot tell whether the order exists
   */
  async placeMarket({ symbol, side, quantity, tag }) {
    try {
      const { order_id } = await this.kite.placeOrder({
        exchange: 'NFO', tradingsymbol: bare(symbol), transactionType: side, quantity,
        product: 'NRML', orderType: 'MARKET', marketProtection: -1, tag,
      });
      return order_id;
    } catch (e) {
      let found;
      try {
        found = await this.findByTag(tag);
      } catch {
        e.unknown = true;
        throw e;
      }
      if (found) {
        log.warn(`${side} ${symbol}: response lost but order ${found.order_id} exists`);
        return found.order_id;
      }
      // Only an answer from Kite is a definite "no". After a network failure the order may still show up.
      if (!e.message.startsWith('Kite API:')) e.unknown = true;
      throw e;
    }
  }

  async orderState(orderId) {
    const history = await this.kite.getOrderHistory(orderId);
    const last = history[history.length - 1] || {};
    return {
      status: last.status,
      filled: last.filled_quantity ?? (last.status === 'COMPLETE' ? last.quantity : 0) ?? 0,
      price: last.average_price || 0,
      dead: DEAD.has(last.status),
      message: last.status_message,
    };
  }

  /** Quantity we may sell right now: held, minus sells already waiting at the exchange. */
  async sellable(symbol) {
    const [positions, orders] = await Promise.all([this.kite.getPositions(), this.kite.getOrders()]);
    if (!Array.isArray(positions?.net) || !Array.isArray(orders)) throw new Error('positions or orders unavailable');
    const name = bare(symbol);
    const held = positions.net
      .filter(p => p.tradingsymbol === name && p.product === 'NRML')
      .reduce((sum, p) => sum + p.quantity, 0);
    const waiting = orders
      .filter(o => o.tradingsymbol === name && o.transaction_type === 'SELL' && o.status !== 'COMPLETE' && !DEAD.has(o.status))
      .reduce((sum, o) => sum + (o.quantity - (o.filled_quantity || 0)), 0);
    const lastSell = orders.filter(o => o.tradingsymbol === name && o.transaction_type === 'SELL' && o.status === 'COMPLETE').at(-1);
    return { held, waiting, free: Math.max(0, held - waiting), lastSellPrice: lastSell?.average_price || null };
  }

  /**
   * Backup stop held at the exchange, for when the bot or its connection dies. It sits below the
   * bot's own stop so the two do not race, with a limit under the trigger so a gap can still fill.
   */
  async placeBackupStop(trade, ltp) {
    const lossPct = Math.max(0, trade.maxPremiumLossPct ?? 20) + 5;
    const trigger = toTick(trade.entryPrice * (1 - lossPct / 100));
    const { trigger_id } = await this.kite.placeGTT({
      triggerType: 'single', exchange: 'NFO', tradingsymbol: bare(trade.symbol),
      lastPrice: ltp || trade.entryPrice, triggerValues: [Number(trigger)],
      orders: [{
        exchange: 'NFO', tradingsymbol: bare(trade.symbol), transaction_type: 'SELL', quantity: trade.quantity,
        price: Number(toTick(trigger * 0.9)), order_type: 'LIMIT', product: 'NRML',
      }],
    });
    return trigger_id;
  }

  /**
   * Has the backup stop fired? → { fired, sold, price, working }
   * `working` means its order is still at the exchange.
   */
  async backupStopState(gttId) {
    const gtt = await this.kite.getGTT(gttId);
    if (gtt?.status !== 'triggered') return { status: gtt?.status, fired: false };
    const orderId = gtt.orders?.map(o => o.result?.order_result?.order_id).find(Boolean);
    if (!orderId) return { status: 'triggered', fired: true, sold: 0, price: 0, working: false };
    const order = await this.orderState(orderId);
    return {
      status: 'triggered', fired: true, orderId, sold: order.filled, price: order.price,
      working: order.status !== 'COMPLETE' && !order.dead,
    };
  }

  /**
   * Take the backup stop out of the way before selling.
   * → { clear:true, sold, price } when it is safe to go on, { clear:false } when we must wait.
   * Throws if the stop is still live and could not be cancelled.
   */
  async releaseBackupStop(gttId) {
    if (!gttId) return { clear: true, sold: 0, price: 0 };
    let state = await this.backupStopState(gttId);
    if (state.status === 'active') {
      let failure = null;
      try { await this.kite.deleteGTT(gttId); } catch (e) { failure = e; }
      state = await this.backupStopState(gttId); // it may have fired while we were cancelling
      if (state.status === 'active') throw failure || new Error('exchange stop still active');
    }
    if (state.working) {
      await this.kite.cancelOrder(state.orderId);
      return { clear: false };
    }
    return { clear: true, sold: state.sold || 0, price: state.price || 0 };
  }
}

export default LiveOrderGateway;
