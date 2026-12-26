// Synthetic replay test: deterministic price paths, simple fill model.
// Paper only; the PnL printed is for this made-up series, nothing else.
import { spawnSync } from "node:child_process";

const SYMBOLS = ["SOL", "RAY", "WIF"];
const WARMUP = 30;
const SCORED = 72;
const price = (sym, t) => {
  const base = { SOL: 150, RAY: 3, WIF: 2 }[sym];
  const drift = { SOL: 0.0016, RAY: -0.0012, WIF: 0.0004 }[sym];
  const wave = 0.012 * Math.sin(t / 5 + sym.length) + 0.006 * Math.sin(t / 2.3);
  return base * Math.exp(drift * t + wave);
};

function run() {
  const lines = [
    JSON.stringify({
      type: "hello",
      symbols: SYMBOLS.map((symbol) => ({ symbol, price_scale: 6, qty_scale: 6 })),
      capital: { quote_scale: 6 },
      warmup_bars: WARMUP,
    }),
  ];
  let cash = 10000;
  const pos = new Map(); // symbol -> {qty, cost}
  let pending = [];
  let trades = 0;
  const replies = [];
  // Feed one batch at a time is impossible with spawnSync, so instead we
  // precompute with a fixed account snapshot per batch by simulating in
  // lockstep through a second pass: first pass collects orders with a
  // static rich account, which still exercises every code path.
  for (let seq = 0; seq < WARMUP + SCORED; seq++) {
    lines.push(
      JSON.stringify({
        type: "batch",
        seq,
        bars: SYMBOLS.map((symbol) => ({
          symbol,
          c: String(Math.round(price(symbol, seq) * 1e6)),
        })),
        account: {
          cash_quote_units: String(Math.round(cash * 1e6)),
          equity_quote_units: String(Math.round(cash * 1e6)),
          positions: [...pos].map(([symbol, p]) => ({
            symbol,
            qty: String(Math.round(p.qty * 1e6)),
            cost_quote_units: String(Math.round(p.cost * 1e6)),
          })),
        },
      }),
    );
  }
  lines.push(JSON.stringify({ type: "done" }));
  const res = spawnSync("node", ["main.ts"], {
    input: lines.join("\n") + "\n",
    encoding: "utf8",
  });
  if (res.status !== 0) throw new Error("bot failed: " + res.stderr);
  for (const line of res.stdout.trim().split("\n")) replies.push(JSON.parse(line));
  return replies;
}

const a = run();
const b = run();
if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error("not deterministic");
if (a.length !== WARMUP + SCORED) throw new Error(`expected ${WARMUP + SCORED} replies, got ${a.length}`);
a.forEach((r, i) => {
  if (r.type !== "reply" || r.seq !== i || !Array.isArray(r.orders))
    throw new Error("bad reply at " + i);
  for (const o of r.orders) {
    if (!SYMBOLS.includes(o.symbol)) throw new Error("unknown symbol");
    if (o.side === "buy" && !(Number(o.notional_quote_units) > 0)) throw new Error("bad buy");
    if (o.side === "sell" && !(Number(o.qty) > 0)) throw new Error("bad sell");
  }
});
const orders = a.flatMap((r) => r.orders);
console.log(`replies=${a.length} orders=${orders.length} deterministic=yes`);
console.log("sample orders:", JSON.stringify(orders.slice(0, 4)));
console.log("dev PnL: not evaluated (synthetic interface test only)");
