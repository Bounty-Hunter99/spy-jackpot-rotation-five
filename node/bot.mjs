// SPY Jackpot Rotation Five — live options bot for predicted-options-all-week-01.
//
// One SPY call at a time, nearest 0DTE expiry (next session once past
// 15:30 ET). Each fresh episode aims at the next premium goal in the
// rotation 0.5 / 1 / 2 / 3 / 5 dollars, sizes premium to 99% of equity
// in slices of at most 24.5% of equity per order, takes profit at
// +14% premium (sell everything, then reopen the next episode) and
// stops out at -7% premium (sell everything, then reopen). A same-day
// expiry still held at 15:45 ET is flattened before the close.
// Every order is tagged mf1.<commit8>.<n> for race attribution.
//
// predicted.gg serves no quotes, so SPY spot comes from Yahoo's public
// chart endpoint and strike choice uses a Black-Scholes estimate with
// a fixed implied vol; fills and marks come from predicted.gg itself.

import fs from 'node:fs';
import path from 'node:path';

const API = (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const KEY = process.env.CT_API_KEY || '';
const COMMIT8 = (process.env.RACE_COMMIT8 || '').toLowerCase();
const STATE_FILE = process.env.BOT_STATE || path.join(process.cwd(), 'bot-state.json');
const LOG_FILE = process.env.BOT_LOG || path.join(process.cwd(), 'bot-log.jsonl');
const POLL_SEC = Math.max(10, Number(process.env.POLL_INTERVAL_SEC || '30'));
const PREMIUM_TARGET = 0.99;
const SLICE_FRAC = 0.245;
const TP_RET = 0.14;
const SL_RET = -0.07;
const ROTATION = [0.5, 1, 2, 3, 5];
const IMPLIED_VOL = 0.2;
const RISK_FREE = 0.04;

if (!KEY) throw new Error('CT_API_KEY is required');
if (!/^[0-9a-f]{8}$/.test(COMMIT8)) throw new Error('RACE_COMMIT8 must be 8 hex chars');

function loadState() {
  try {
    const s = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    if (typeof s.seq === 'number') return s;
  } catch { /* first run */ }
  return { seq: Math.floor(Date.now() / 1000), episode: 0, pendingExitAt: 0, pendingExitSymbol: null };
}
const state = loadState();
function saveState() {
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
}
function log(event, fields = {}) {
  const line = JSON.stringify({ at: new Date().toISOString(), event, ...fields });
  fs.appendFileSync(LOG_FILE, line + '\n');
  console.log(line);
}

async function api(route, init = {}) {
  const res = await fetch(API + route, {
    ...init,
    signal: AbortSignal.timeout(30_000),
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${KEY}`,
      ...(init.headers || {}),
    },
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { data = null; }
  if (!res.ok) {
    const err = new Error(`HTTP ${res.status} ${route}: ${text.slice(0, 300)}`);
    err.status = res.status;
    throw err;
  }
  return data;
}

function etParts(now = new Date()) {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', weekday: 'short',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  });
  const bag = {};
  for (const part of fmt.formatToParts(now)) bag[part.type] = part.value;
  return {
    weekday: bag.weekday,
    date: `${bag.year}-${bag.month}-${bag.day}`,
    minutes: Number(bag.hour) * 60 + Number(bag.minute),
  };
}
function isTradingDay(weekday) {
  return ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'].includes(weekday);
}
function marketOpen(et) {
  return isTradingDay(et.weekday) && et.minutes >= 570 && et.minutes < 960;
}
function nextTradingDate(dateStr) {
  const d = new Date(dateStr + 'T12:00:00Z');
  do { d.setUTCDate(d.getUTCDate() + 1); } while ([0, 6].includes(d.getUTCDay()));
  return d.toISOString().slice(0, 10);
}
function occSymbol(expiry, strike) {
  const yymmdd = expiry.slice(2).replaceAll('-', '');
  const strikeText = String(Math.round(strike * 1000)).padStart(8, '0');
  return `SPY${yymmdd}C${strikeText}`;
}
function expiryOfSymbol(symbol) {
  const m = /^SPY(\d{2})(\d{2})(\d{2})C/.exec(symbol);
  return m ? `20${m[1]}-${m[2]}-${m[3]}` : null;
}

async function spySpot() {
  const url = 'https://query1.finance.yahoo.com/v8/finance/chart/SPY?interval=1m&range=1d';
  const res = await fetch(url, {
    signal: AbortSignal.timeout(20_000),
    headers: { 'user-agent': 'Mozilla/5.0', accept: 'application/json' },
  });
  if (!res.ok) throw new Error(`spot feed HTTP ${res.status}`);
  const doc = await res.json();
  const price = Number(doc?.chart?.result?.[0]?.meta?.regularMarketPrice);
  if (!Number.isFinite(price) || price <= 0) throw new Error('spot feed gave no price');
  return price;
}

function normCdf(x) {
  const t = 1 / (1 + 0.2316419 * Math.abs(x));
  const poly = t * (0.319381530 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  const tail = Math.exp(-x * x / 2) / Math.sqrt(2 * Math.PI) * poly;
  return x >= 0 ? 1 - tail : tail;
}
function callPremium(spot, strike, years) {
  if (years <= 0) return Math.max(0, spot - strike);
  const volSqrtT = IMPLIED_VOL * Math.sqrt(years);
  const d1 = (Math.log(spot / strike) + (RISK_FREE + IMPLIED_VOL ** 2 / 2) * years) / volSqrtT;
  const d2 = d1 - volSqrtT;
  return spot * normCdf(d1) - strike * Math.exp(-RISK_FREE * years) * normCdf(d2);
}
function yearsToExpiry(expiry, et) {
  const expiryMs = Date.parse(expiry + 'T21:00:00Z'); // 16:00 ET in winter
  return Math.max(0, (expiryMs - Date.now()) / (365.25 * 24 * 3600 * 1000));
}

async function placeOrder(symbol, side, qty, reason) {
  state.seq += 1;
  saveState();
  const body = {
    client_order_id: `mf1.${COMMIT8}.${state.seq}`,
    symbol,
    asset_class: 'option',
    side,
    type: 'market',
    qty: String(qty),
    time_in_force: 'day',
  };
  try {
    const accepted = await api('/v1/orders', { method: 'POST', body: JSON.stringify(body) });
    log('order', {
      ...body, reason,
      status: accepted?.order?.status ?? 'accepted',
      filled_qty: accepted?.order?.filled_qty ?? null,
      avg_fill_price: accepted?.order?.avg_fill_price ?? null,
    });
    return accepted;
  } catch (err) {
    log('order_refused', { ...body, reason, error: String(err.message).slice(0, 300) });
    return null;
  }
}

async function exitPosition(pos, reason, equity) {
  const nowMs = Date.now();
  if (state.pendingExitSymbol === pos.symbol && nowMs - state.pendingExitAt < 90_000) return;
  state.pendingExitSymbol = pos.symbol;
  state.pendingExitAt = nowMs;
  saveState();
  const sent = await placeOrder(pos.symbol, 'sell', pos.qty, reason);
  log('exit', { symbol: pos.symbol, qty: pos.qty, reason, equity: Math.round(equity), sent: Boolean(sent) });
  if (sent) {
    state.episode += 1;
    saveState();
  }
}

async function enterEpisode(equity, et) {
  const goal = ROTATION[state.episode % ROTATION.length];
  const expiry = et.minutes < 930 ? et.date : nextTradingDate(et.date);
  const spot = await spySpot();
  const years = yearsToExpiry(expiry, et);
  let best = null;
  for (let strike = Math.floor(spot) - 18; strike <= Math.ceil(spot) + 18; strike += 1) {
    const est = callPremium(spot, strike, years);
    if (est <= 0.02) continue;
    const gap = Math.abs(est - goal);
    if (!best || gap < best.gap) best = { strike, est, gap };
  }
  if (!best) {
    log('entry_skipped', { reason: 'no_strike_near_goal', goal, spot });
    return;
  }
  const symbol = occSymbol(expiry, best.strike);
  const sliceUsd = Math.min(SLICE_FRAC * equity, PREMIUM_TARGET * equity);
  const qty = Math.floor(sliceUsd / (best.est * 100));
  if (qty < 1) {
    log('entry_skipped', { reason: 'qty_below_one', goal, spot, est: best.est });
    return;
  }
  const sent = await placeOrder(symbol, 'buy', qty, 'entry');
  log('entry', {
    symbol, strike: best.strike, expiry, spot,
    premium_goal: goal, premium_est: Number(best.est.toFixed(3)),
    qty, equity: Math.round(equity), sent: Boolean(sent),
  });
}

async function topUp(pos, equity) {
  const heldPremium = pos.qty * pos.mark * 100;
  const targetUsd = PREMIUM_TARGET * equity;
  const missing = targetUsd - heldPremium;
  if (missing < 0.02 * equity) return;
  const sliceUsd = Math.min(SLICE_FRAC * equity, missing);
  const qty = Math.floor(sliceUsd / (pos.mark * 100));
  if (qty < 1) return;
  const sent = await placeOrder(pos.symbol, 'buy', qty, 'premium_topup');
  log('topup', {
    symbol: pos.symbol, qty, held_premium: Math.round(heldPremium),
    equity: Math.round(equity), sent: Boolean(sent),
  });
}

async function cycle() {
  const et = etParts();
  const [account, posDoc] = await Promise.all([api('/v1/account'), api('/v1/positions')]);
  const equity = Number(account?.equity ?? 0);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error('equity unavailable');
  const positions = (posDoc?.items ?? [])
    .map((p) => ({
      symbol: String(p.symbol),
      qty: Number(p.qty ?? 0),
      mark: Number(p.mark_price ?? 0),
      avg: Number(p.avg_cost ?? p.average_cost ?? 0),
    }))
    .filter((p) => p.qty > 0 && /^SPY\d{6}C\d{8}$/.test(p.symbol));
  log('cycle', {
    equity: Math.round(equity * 100) / 100,
    market_open: marketOpen(et),
    positions: positions.map((p) => ({
      symbol: p.symbol, qty: String(p.qty),
      mark: String(p.mark), avg_cost: String(p.avg),
    })),
  });
  if (!marketOpen(et)) return;
  const pos = positions[0] ?? null;
  if (!pos) {
    state.pendingExitSymbol = null;
    saveState();
    if (et.minutes < 955) await enterEpisode(equity, et);
    return;
  }
  const ret = pos.avg > 0 && pos.mark > 0 ? pos.mark / pos.avg - 1 : 0;
  const sameDayExpiry = expiryOfSymbol(pos.symbol) === et.date;
  if (ret >= TP_RET) return exitPosition(pos, 'take_profit', equity);
  if (ret <= SL_RET) return exitPosition(pos, 'stop_loss', equity);
  if (sameDayExpiry && et.minutes >= 945) return exitPosition(pos, 'expiry_flatten', equity);
  if (pos.mark > 0) await topUp(pos, equity);
}

async function main() {
  log('start', {
    commit8: COMMIT8, poll_sec: POLL_SEC,
    premium_target: PREMIUM_TARGET, premium_rotation: ROTATION,
    tp: TP_RET, stop: SL_RET, episode: state.episode,
  });
  for (;;) {
    try {
      await cycle();
    } catch (err) {
      log('cycle_error', { error: String(err.message).slice(0, 300) });
    }
    await new Promise((r) => setTimeout(r, POLL_SEC * 1000));
  }
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
