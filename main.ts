// Paper-only dip-buying bot for make.fun bars-replay/v1 (solana-bars-1h).
// No network, no keys, no real orders: it only answers the replay harness
// over newline-delimited JSON on stdin/stdout.
//
// Idea: in a 72-hour window, chasing strength pays the spread twice.
// Instead, buy short pullbacks inside an intact uptrend:
//   * trend gate: close above the 24-bar EMA and 24-bar return > 0;
//   * entry score: how far price has dipped over the last 6 bars,
//     scaled by hourly volatility (a calm dip beats a falling knife);
//   * hold the two best dips at ~22% of equity each (under a 25% cap),
//     re-decide every 6 bars, ignore drifts inside a 3% band;
//   * a 4% stop under average cost exits between decisions and benches
//     the symbol for 12 bars;
//   * if nothing qualifies after bar 18, probe the two strongest
//     symbols at 5% each so the bot is never completely idle.
// Buys are sized from cash on hand only; same-reply sell proceeds are
// never spent. Everything is deterministic: symbols are always
// processed in sorted order and ties break alphabetically.

import { createInterface } from "node:readline";

const TREND_BARS = 24;
const DIP_BARS = 6;
const VOL_BARS = 14;
const MIN_HISTORY = 25;
const DECIDE_EVERY = 6;
const TOP_K = 2;
const TARGET = 0.22;
const CAP = 0.24;
const BAND = 0.03;
const STOP = 0.04;
const BENCH = 12;
const PROBE_AFTER = 18;
const PROBE = 0.05;
const MIN_BUY = 20;
const SLIPPAGE_BPS = 150;

type Order = Record<string, unknown>;

class DipBot {
  priceScale = new Map<string, number>();
  qtyScale = new Map<string, number>();
  quoteScale = 6;
  warmup = 0;
  closes = new Map<string, number[]>();
  last = new Map<string, number>();
  cash = 0;
  equity = 0;
  held = new Map<string, { qty: number; avg: number }>();
  nextDecision = Number.MAX_SAFE_INTEGER;
  benchedUntil = new Map<string, number>();

  hello(msg: any): void {
    for (const s of msg.symbols ?? []) {
      this.priceScale.set(s.symbol, Number(s.price_scale));
      this.qtyScale.set(s.symbol, Number(s.qty_scale));
      this.closes.set(s.symbol, []);
    }
    this.quoteScale = Number(msg.capital?.quote_scale ?? 6);
    this.warmup = Number(msg.warmup_bars ?? 0);
    this.nextDecision =
      this.warmup >= MIN_HISTORY ? this.warmup : this.warmup + MIN_HISTORY - 1;
  }

  batch(msg: any): Order[] {
    const seq = Number(msg.seq);
    for (const bar of msg.bars ?? []) {
      const hist = this.closes.get(bar.symbol);
      if (!hist) continue;
      const close = Number(bar.c) / 10 ** (this.priceScale.get(bar.symbol) ?? 0);
      if (close > 0) {
        hist.push(close);
        this.last.set(bar.symbol, close);
      }
    }
    const unit = 10 ** this.quoteScale;
    const acct = msg.account ?? {};
    this.cash = Number(acct.cash_quote_units ?? "0") / unit;
    this.equity = Number(acct.equity_quote_units ?? "0") / unit;
    this.held.clear();
    for (const p of acct.positions ?? []) {
      const qty = Number(p.qty) / 10 ** (this.qtyScale.get(p.symbol) ?? 0);
      if (qty > 0) {
        this.held.set(p.symbol, {
          qty,
          avg: Number(p.cost_quote_units ?? "0") / unit / qty,
        });
      }
    }
    if (seq < this.warmup) return [];
    const stops = this.stops(seq);
    if (stops.length) return stops;
    if (seq >= this.nextDecision) {
      this.nextDecision = seq + DECIDE_EVERY;
      return this.decide(seq);
    }
    return [];
  }

  private ema(hist: number[], span: number): number {
    const k = 2 / (span + 1);
    let e = hist[0];
    for (let i = 1; i < hist.length; i++) e += k * (hist[i] - e);
    return e;
  }

  private vol(hist: number[]): number {
    const w = hist.slice(-(VOL_BARS + 1));
    let acc = 0;
    for (let i = 1; i < w.length; i++) {
      const r = Math.log(w[i] / w[i - 1]);
      acc += r * r;
    }
    return Math.max(Math.sqrt(acc / Math.max(w.length - 1, 1)), 0.002);
  }

  private sell(seq: number, symbol: string, qty: number): Order | null {
    const raw = Math.floor(qty * 10 ** (this.qtyScale.get(symbol) ?? 0));
    if (raw <= 0) return null;
    return {
      side: "sell",
      client_id: `${seq}-${symbol}-sell`,
      symbol,
      qty: String(raw),
      max_slippage_bps: SLIPPAGE_BPS,
    };
  }

  private buy(seq: number, symbol: string, usd: number): Order | null {
    if (usd < MIN_BUY) return null;
    return {
      side: "buy",
      client_id: `${seq}-${symbol}-buy`,
      symbol,
      notional_quote_units: String(Math.floor(usd * 10 ** this.quoteScale)),
      max_slippage_bps: SLIPPAGE_BPS,
    };
  }

  private stops(seq: number): Order[] {
    const out: Order[] = [];
    for (const symbol of [...this.held.keys()].sort()) {
      const pos = this.held.get(symbol)!;
      const close = this.last.get(symbol);
      if (close && pos.avg > 0 && close < pos.avg * (1 - STOP)) {
        const o = this.sell(seq, symbol, pos.qty);
        if (o) {
          out.push(o);
          this.benchedUntil.set(symbol, seq + BENCH);
        }
      }
    }
    return out;
  }

  private decide(seq: number): Order[] {
    if (this.equity <= 0) return [];
    type Row = { symbol: string; dip: number; trendRet: number; ok: boolean };
    const rows: Row[] = [];
    for (const symbol of [...this.closes.keys()].sort()) {
      const hist = this.closes.get(symbol)!;
      if (hist.length < MIN_HISTORY) continue;
      const close = hist[hist.length - 1];
      const trendRet = close / hist[hist.length - 1 - TREND_BARS] - 1;
      const dipRet = close / hist[hist.length - 1 - DIP_BARS] - 1;
      rows.push({
        symbol,
        // Prefer a real but shallow dip: score peaks near -1.5 vol units.
        dip: -Math.abs(dipRet / this.vol(hist) + 1.5),
        trendRet,
        ok: trendRet > 0 && close > this.ema(hist, TREND_BARS) * 0.995,
      });
    }
    const free = (s: string) => seq >= (this.benchedUntil.get(s) ?? 0);
    const target = new Map<string, number>();
    rows
      .filter((r) => r.ok && free(r.symbol))
      .sort((a, b) => b.dip - a.dip || a.symbol.localeCompare(b.symbol))
      .slice(0, TOP_K)
      .forEach((r) => target.set(r.symbol, TARGET));
    if (target.size === 0 && seq - this.warmup >= PROBE_AFTER) {
      rows
        .filter((r) => free(r.symbol))
        .sort((a, b) => b.trendRet - a.trendRet || a.symbol.localeCompare(b.symbol))
        .slice(0, 2)
        .forEach((r) => target.set(r.symbol, PROBE));
    }

    const orders: Order[] = [];
    for (const symbol of [...this.held.keys()].sort()) {
      const pos = this.held.get(symbol)!;
      const close = this.last.get(symbol);
      if (!close) continue;
      const value = pos.qty * close;
      const want = target.get(symbol);
      let o: Order | null = null;
      if (value < 15 || want === undefined) o = this.sell(seq, symbol, pos.qty);
      else if (value / this.equity > want + BAND) {
        o = this.sell(seq, symbol, (value - want * this.equity) / close);
      }
      if (o) orders.push(o);
    }
    let cashLeft = this.cash * 0.98;
    for (const symbol of [...target.keys()].sort()) {
      const close = this.last.get(symbol);
      if (!close || cashLeft < MIN_BUY) continue;
      const weight = ((this.held.get(symbol)?.qty ?? 0) * close) / this.equity;
      const room = Math.min(target.get(symbol)!, CAP) - weight;
      if (room <= BAND && weight > 0) continue;
      const usd = Math.min(room * this.equity, cashLeft);
      const o = this.buy(seq, symbol, usd);
      if (o) {
        orders.push(o);
        cashLeft -= usd;
      }
    }
    return orders;
  }
}

const bot = new DipBot();
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line: string) => {
  const text = line.trim();
  if (!text) return;
  const msg = JSON.parse(text);
  if (msg.type === "hello") bot.hello(msg);
  else if (msg.type === "batch") {
    process.stdout.write(
      JSON.stringify({ type: "reply", seq: Number(msg.seq), orders: bot.batch(msg) }) + "\n",
    );
  } else if (msg.type === "done") rl.close();
});
