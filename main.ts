// cand-twotier — DP-fitted + two-tier live trader for btc-race-4h-20261129-1500.
//
// Tier 1 — schedule core ($500): EMA24/EMA96 trend latch (±20 bps hysteresis,
// staged $100/bar) PLUS a recovery latch: after a >80 bps drawdown from the
// trailing 240-bar high, buy the cross back above EMA24 (V-bottom catch),
// exit if the recovery fails (close back below EMA24 by 50 bps). The DP
// analysis on training slices S0-S3 showed the optimal position is ~40% on
// average and rises with price-vs-EMA, but a naive causal DP-mimic whipsaws
// (-$11 to -$27 on training); the trend + recovery latches are the causal
// rules that survive: the trend latch catches rallies, the recovery latch
// catches waterfall bottoms, and neither trades in chop (train worst
// drawdown-from-240hi is only -71 bps, so the -80 arm never fires in chop).
//
// Tier 2 — dip-hunter scalper ($500, one sleeve, one lot book, per-lot exits):
// two bands over dip-vs-EMA6. Deep band (dip >= 7 bps): TP 20, stop 60,
// hold 120 — the only clearly positive gross edge in the sweep (dip7-9).
// Shallow band (dip >= 3 bps): TP 30, stop 60, hold 30, ladder step 3 bps —
// the pace band: it supplies the trade count the race guardrail needs in
// quiet blocks, but only while trailing-120-bar fills are scarce (< 18),
// because its shallow trades are roughly breakeven-to-negative and must not
// run in busy regimes. A falling-knife filter skips all dip buys while
// EMA6 sits >20 bps below EMA24 (waterfall, not a dip).
//
// Lots are tracked separately by sleeve (core vs scalper); the scalper never
// sells core lots and the core never sells scalper lots. Sub-$100 losing lots
// (a $100 lot that fell is worth < $100 and cannot sell alone) are pooled
// across sleeves into ONE batch sell when their combined value is >= $100 —
// otherwise they retry next bar. All bar counting uses batch.seq only
// (harness fill_bar/decided_bar are millisecond timestamps, never bar indices).
// Deterministic: no randomness, no clock, no network, no files.

import { runBars } from "./vendor/makefun-bars.ts";
import type { BarsState, Batch, OrderInput } from "./vendor/makefun-bars.ts";

const UNIT = 100_000_000n; // $100 in quote units
const MIN_NOTIONAL = 100_000_000n;
const MAX_SLIP = 150; // max_slippage_bps on every order
const SYMBOL = "CBBTC";

// ---- configuration (fitted on training slices S0-S3 only) ----
const CORE_ALLOC = 500_000_000n;
const CORE_FAST = 24;
const CORE_SLOW = 96;
const CORE_HYST_BPS = 20;
const REC_ARM_DD_BPS = -80; // drawdown from trailing 240-bar high
const REC_TRIG_EMA = 24;
const REC_EXIT_BPS = 50;
const REC_COOLDOWN_BARS = 60;

const SCALP_ALLOC = 500_000_000n;
const SCALP_MAXLOTS = 8;
const KNIFE_BPS = 20; // skip dip buys while (EMA6/EMA24 - 1) < -20 bps

interface Band {
  dip: number; // buy when (close/EMA6 - 1) <= -dip bps
  tp: number; // take profit, bps above entry
  stop: number; // stop loss, bps below entry
  hold: number; // max holding bars
  step: number; // ladder: next buy >= step bps below highest open entry
  paceWindow?: number; // pace gate: band active only when fills in the
  paceThreshold?: number; // trailing paceWindow bars are < paceThreshold
}
const BANDS: Band[] = [
  { dip: 7, tp: 20, stop: 60, hold: 120, step: 5 }, // deep value band
  { dip: 3, tp: 30, stop: 60, hold: 30, step: 3, paceWindow: 120, paceThreshold: 18 }, // shallow pace band
];

interface Lot {
  uid: number;
  qty: bigint;
  entry: bigint; // fill price (price_scale 5)
  seq: number; // batch.seq of the fill bar
  tp: number;
  stop: number;
  hold: number;
}

type Sleeve = "core" | "scalp";

function valueOf(qty: bigint, price: bigint): bigint {
  return (qty * price * 1_000_000n) / 10_000_000_000_000n;
}

const TAG_PREFIX: Record<Sleeve, string> = { core: "C", scalp: "A" };
const PREFIX_SLEEVE: Record<string, Sleeve> = { C: "core", A: "scalp" };

class Bot {
  closes: number[] = [];
  emas = new Map<number, number>();
  lots: Record<Sleeve, Lot[]> = { core: [], scalp: [] };
  cash: Record<Sleeve, bigint> = { core: CORE_ALLOC, scalp: SCALP_ALLOC };
  pendingBuy = new Map<string, { tp: number; stop: number; hold: number }>();
  pendingSell = new Map<string, { sleeve: Sleeve; uid: number; qty: bigint }[]>();
  fillSeqs: number[] = [];
  tagN = 0;
  lotN = 0;
  coreTarget: bigint = 0n;
  recBought = false;
  recCoolUntil = -1;

  tag(sleeve: Sleeve): string {
    this.tagN += 1;
    return `${TAG_PREFIX[sleeve]}${this.tagN}`;
  }

  ema(span: number, closeF: number): number {
    const a = 2 / (span + 1);
    const prev = this.emas.get(span);
    const v = prev === undefined ? closeF : a * closeF + (1 - a) * prev;
    this.emas.set(span, v);
    return v;
  }

  sleeveValue(sleeve: Sleeve, close: bigint): bigint {
    let tot = 0n;
    for (const l of this.lots[sleeve]) tot += valueOf(l.qty, close);
    return tot;
  }

  processFills(batch: Batch): void {
    for (const f of batch.fills) {
      if (f.status !== "filled") continue; // rejected: lot stays, cash stays spent (mirrors Sim)
      this.fillSeqs.push(batch.seq);
      if (f.side === "buy") {
        const sleeve = PREFIX_SLEEVE[f.client_id[0]];
        if (sleeve === undefined) continue;
        const band = this.pendingBuy.get(f.client_id);
        this.lotN += 1;
        this.lots[sleeve].push({
          uid: this.lotN,
          qty: BigInt(f.qty),
          entry: BigInt(f.price),
          seq: batch.seq,
          tp: band?.tp ?? 20,
          stop: band?.stop ?? 60,
          hold: band?.hold ?? 90,
        });
      } else {
        const rec = this.pendingSell.get(f.client_id);
        if (rec === undefined) continue;
        const price = BigInt(f.price);
        for (const { sleeve, uid, qty } of rec) {
          this.lots[sleeve] = this.lots[sleeve].filter((l) => l.uid !== uid);
          this.cash[sleeve] += (valueOf(qty, price) * 9996n) / 10000n;
        }
      }
    }
    // leftovers were rejected at this bar's open
    this.pendingBuy.clear();
    this.pendingSell.clear();
  }

  /** Oldest lots of a sleeve until ~targetValue sold (each lot whole). */
  sellValueIdxs(sleeve: Sleeve, targetValue: bigint, close: bigint): number[] {
    const idxs: number[] = [];
    let tot = 0n;
    const lots = this.lots[sleeve];
    for (let ix = 0; ix < lots.length; ix++) {
      if (tot >= targetValue) break;
      idxs.push(ix);
      tot += valueOf(lots[ix].qty, close);
    }
    return idxs;
  }

  /** Winners sell individually; sub-$100 losers pool across sleeves into one
   * batch sell when their combined value is >= $100 (else held). */
  sellFlagged(flagged: { sleeve: Sleeve; idxs: number[] }[], close: bigint, orders: OrderInput[]): void {
    const losers: { sleeve: Sleeve; uid: number; qty: bigint }[] = [];
    for (const { sleeve, idxs } of flagged) {
      const lots = this.lots[sleeve];
      for (const ix of idxs) {
        const l = lots[ix];
        if (valueOf(l.qty, close) >= MIN_NOTIONAL) {
          const tag = this.tag(sleeve);
          orders.push({ side: "sell", symbol: SYMBOL, qty: l.qty, max_slippage_bps: MAX_SLIP, client_id: tag });
          this.pendingSell.set(tag, [{ sleeve, uid: l.uid, qty: l.qty }]);
        } else {
          losers.push({ sleeve, uid: l.uid, qty: l.qty });
        }
      }
    }
    if (losers.length > 0) {
      let q = 0n;
      for (const l of losers) q += l.qty;
      if (valueOf(q, close) >= MIN_NOTIONAL) {
        this.tagN += 1;
        const tag = `X${this.tagN}`;
        orders.push({ side: "sell", symbol: SYMBOL, qty: q, max_slippage_bps: MAX_SLIP, client_id: tag });
        this.pendingSell.set(tag, losers);
      }
    }
  }

  onBatch(_state: BarsState, batch: Batch): OrderInput[] {
    const seq = batch.seq;
    this.processFills(batch);
    // A minute with no sample has no bar: process fills, decide nothing.
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    const close = BigInt(bar.c);
    const closeF = Number(close) / 1e5;
    this.closes.push(closeF);

    const e6 = this.ema(6, closeF);
    const e24 = this.ema(24, closeF);
    const e96 = this.ema(96, closeF);
    const dipNow = (closeF / e6 - 1) * 1e4;
    const buys: OrderInput[] = [];
    const flagged: { sleeve: Sleeve; idxs: number[] }[] = [];

    // ---- scalper exits (per-lot tp/stop/hold from its entry band) ----
    const exitIdxs: number[] = [];
    for (let ix = 0; ix < this.lots.scalp.length; ix++) {
      const l = this.lots.scalp[ix];
      const age = seq - l.seq;
      if (
        close * 10000n >= l.entry * BigInt(10000 + l.tp) ||
        close * 10000n <= l.entry * BigInt(10000 - l.stop) ||
        age >= l.hold
      ) {
        exitIdxs.push(ix);
      }
    }
    if (exitIdxs.length > 0) flagged.push({ sleeve: "scalp", idxs: exitIdxs });

    // ---- tier 1: schedule core (trend latch + recovery latch) ----
    const coreVal = this.sleeveValue("core", close);
    if (e24 > e96 * (1 + CORE_HYST_BPS / 1e4)) this.coreTarget = CORE_ALLOC;
    else if (e24 < e96 * (1 - CORE_HYST_BPS / 1e4)) this.coreTarget = 0n;
    let target = this.coreTarget;
    {
      const from = Math.max(0, seq - 240);
      let hi240 = 0;
      for (let i = from; i <= seq; i++) if (this.closes[i] > hi240) hi240 = this.closes[i];
      const dd240 = (closeF / hi240 - 1) * 1e4;
      const trig = e24; // REC_TRIG_EMA = 24
      const armed = dd240 <= REC_ARM_DD_BPS;
      if (armed && closeF > trig && seq >= this.recCoolUntil) this.recBought = true;
      if (this.recBought && closeF < trig * (1 - REC_EXIT_BPS / 1e4)) {
        this.recBought = false;
        this.recCoolUntil = seq + REC_COOLDOWN_BARS;
      }
      if (this.recBought && this.coreTarget > 0n && dd240 > -50) this.recBought = false;
      if (this.recBought) target = CORE_ALLOC;
    }
    if (coreVal < target - UNIT / 2n && this.cash.core >= UNIT) {
      const tag = this.tag("core");
      buys.push({ side: "buy", symbol: SYMBOL, notional_quote_units: UNIT, max_slippage_bps: MAX_SLIP, client_id: tag });
      this.cash.core -= UNIT;
    } else if (coreVal > target + UNIT / 2n && coreVal > 0n) {
      const idxs = this.sellValueIdxs("core", coreVal - target < UNIT * 2n ? coreVal - target : UNIT * 2n, close);
      if (idxs.length > 0) flagged.push({ sleeve: "core", idxs });
    }

    // ---- tier 2: dip-hunter scalper entries ----
    if (this.lots.scalp.length < SCALP_MAXLOTS) {
      const knife = (e6 / e24 - 1) * 1e4;
      if (knife >= -KNIFE_BPS) {
        let band: Band | null = null;
        for (const b of [...BANDS].sort((x, y) => y.dip - x.dip)) {
          if (dipNow <= -b.dip) {
            if (b.paceWindow !== undefined && b.paceThreshold !== undefined) {
              let recent = 0;
              for (const s of this.fillSeqs) if (s >= seq - b.paceWindow) recent += 1;
              if (recent >= b.paceThreshold) continue;
            }
            band = b;
            break;
          }
        }
        if (band !== null && this.cash.scalp >= UNIT) {
          let ok = true;
          if (this.lots.scalp.length > 0) {
            let highest = 0n;
            for (const l of this.lots.scalp) if (l.entry > highest) highest = l.entry;
            if (close * 10000n > highest * BigInt(10000 - band.step)) ok = false;
          }
          if (ok) {
            const tag = this.tag("scalp");
            buys.push({ side: "buy", symbol: SYMBOL, notional_quote_units: UNIT, max_slippage_bps: MAX_SLIP, client_id: tag });
            this.pendingBuy.set(tag, { tp: band.tp, stop: band.stop, hold: band.hold });
            this.cash.scalp -= UNIT;
          }
        }
      }
    }

    // ---- emit exits first (winners individually, losers pooled), then buys ----
    const sells: OrderInput[] = [];
    this.sellFlagged(flagged, close, sells);
    return [...sells, ...buys];
  }
}

const bot = new Bot();
await runBars({ onBatch: (state, batch) => bot.onBatch(state, batch) });
