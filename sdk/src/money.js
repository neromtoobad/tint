// The money plan: every payment into the agent account is split three ways.
//   split.save    share that goes to the savings vault (basis points)
//   split.stocks  share that buys the picked stocks, evenly
//   the rest      stays as cash, ready for the owner
//   savings       the vault's address (also in the rules, so the proof allows it)
//   interest      'stocks': what savings earn buys the stocks; missing: it stays saved
//
// As with auto-invest, the proof enforces the rules (which assets, most per
// move, fee cap, relayer, end date, nothing leaves the account) and this file
// decides how much and when. It keeps no state: what is still owed to savings
// and to each stock is worked out from the account's own notes on every check.
import { runSales, sellable, stocksOf, trade } from './autoinvest.js';

const toAddr = (x) => '0x' + BigInt(x).toString(16).padStart(40, '0');
const min = (...xs) => xs.reduce((a, b) => (a < b ? a : b));

export const isMoneyPlan = (plan) => !!plan?.split;

/** Checks a plan before an agent is made from it. Returns what is wrong, or null. */
export function moneyPlanProblem(plan, rules) {
  const { save = 0, stocks = 0 } = plan.split;
  if (![save, stocks].every((x) => Number.isInteger(x) && x >= 0) || save + stocks > 10_000) return 'The shares must add up to 100% or less.';
  if (save + stocks === 0) return 'Give savings or stocks a share.';
  const picked = stocksOf(rules, plan).length;
  if ((stocks > 0 || plan.interest === 'stocks') && !picked) return 'Pick at least one stock.';
  if (save > 0 && !(plan.savings && rules.assets.map(BigInt).includes(BigInt(plan.savings)))) return 'The rules must list the savings vault.';
  if (plan.interest === 'stocks' && !save) return 'Interest needs something in savings.';
  return null;
}

/**
 * Where the account stands, from its own notes, oldest first:
 *   received   all cash ever paid in
 *   dueSave    cash still owed to savings;  due: Map(stock -> cash still owed to it)
 *   shares     vault shares bought by the plan;  principal: the cash that bought them
 *   given      vault shares that arrived from outside (never counted as interest)
 */
export function ledger({ wallet, rules, plan }) {
  const cashA = BigInt(rules.assets[0]);
  const vault = BigInt(plan.savings ?? 0);
  const stocks = stocksOf(rules, plan);
  const n = BigInt(stocks.length || 1);
  const save = BigInt(plan.split.save ?? 0);
  const stk = BigInt(plan.split.stocks ?? 0);
  const l = { cash: 0n, received: 0n, dueSave: 0n, due: new Map(stocks.map((s) => [s, 0n])), shares: 0n, given: 0n, principal: 0n };
  const owe = (x) => stocks.forEach((s) => l.due.set(s, l.due.get(s) + x / n));

  for (const { spent, delta } of wallet.flows()) {
    const dCash = delta.get(cashA) ?? 0n;
    const dVault = vault ? (delta.get(vault) ?? 0n) : 0n;
    l.cash += dCash;
    if (!spent) {
      // a payment: split it
      l.given += dVault;
      if (dCash > 0n) {
        l.received += dCash;
        l.dueSave += (dCash * save) / 10_000n;
        owe((dCash * stk) / 10_000n);
      }
    } else if (dVault > 0n) {
      l.dueSave = l.dueSave > -dCash ? l.dueSave + dCash : 0n;
      l.principal -= dCash;
      l.shares += dVault;
    } else if (dVault < 0n && dCash > 0n) {
      // interest taken out of savings: it is owed to the stocks
      l.shares += dVault;
      owe(dCash);
    } else if (dVault < 0n) {
      // the owner took shares out: every part shrinks alike
      const had = l.shares + l.given;
      const left = had + dVault;
      l.principal = (l.principal * left) / had;
      l.shares = (l.shares * left) / had;
      l.given = left - l.shares;
    } else if (dCash < 0n) {
      const bought = stocks.find((s) => (delta.get(s) ?? 0n) > 0n);
      if (bought !== undefined) {
        const d = l.due.get(bought) + dCash;
        l.due.set(bought, d > 0n ? d : 0n);
      } else {
        // The owner took cash out. If that ate into money not yet split, the
        // split shrinks with it instead of being made up from the next payment.
        const owed = l.dueSave + [...l.due.values()].reduce((a, b) => a + b, 0n);
        if (owed > l.cash) {
          l.dueSave = (l.dueSave * l.cash) / owed;
          for (const [s, d] of l.due) l.due.set(s, (d * l.cash) / owed);
        }
      }
    }
  }
  return l;
}

/** The smallest move whose relayer fee stays inside the rules' fee cap, or null if none does. */
export function smallestMove(fee, rules) {
  if (fee === 0n) return 1n;
  const cap = BigInt(rules.maxFeeBps);
  return cap === 0n ? null : (fee * 10_000n + cap - 1n) / cap;
}

/**
 * What the plan calls for now, plus the numbers the app shows.
 * Anything smaller than `min` waits and adds up until it is worth its fee.
 * @param savings     from savingsReader(), when the plan saves
 * @param relayerFee  async (asset) -> bigint
 */
export async function moneyStatus({ wallet, rules, plan, savings, relayerFee }) {
  const cashA = BigInt(rules.assets[0]);
  const l = ledger({ wallet, rules, plan });
  const smallest = smallestMove(await relayerFee(toAddr(cashA)), rules);
  const [value, givenValue] = await Promise.all([l.shares, l.given].map((s) => (s > 0n ? savings.valueOf(s) : 0n)));
  const interest = value > l.principal ? value - l.principal : 0n;
  const owed = l.dueSave + [...l.due.values()].reduce((a, b) => a + b, 0n);
  const status = { ...l, smallest, value: value + givenValue, interest, ready: l.cash > owed ? l.cash - owed : 0n, moves: [] };
  if (smallest === null) return status;

  let left = sellable(wallet, cashA);
  const spend = (assetOut, due, kind) => {
    const amountIn = min(due, BigInt(rules.maxBuy), left);
    if (amountIn < smallest) return;
    status.moves.push({ assetIn: toAddr(cashA), assetOut: toAddr(assetOut), amountIn, kind });
    left -= amountIn;
  };
  if (l.dueSave > 0n) spend(plan.savings, l.dueSave, 'save');
  for (const [s, d] of l.due) spend(s, d);
  // Interest comes out once it is enough for every stock to get a buy worth its fee.
  if (plan.interest === 'stocks' && l.due.size && interest >= smallest * BigInt(l.due.size + 1)) {
    const amountIn = min(await savings.sharesFor(interest), sellable(wallet, plan.savings));
    if (amountIn > 0n) status.moves.push({ assetIn: toAddr(plan.savings), assetOut: toAddr(cashA), amountIn, kind: 'interest' });
  }
  return status;
}

/** Asks the relayer for each asset's fee once per run: a relayer limits requests, and a run makes several moves. */
function feeOnce(relayerFee) {
  const seen = new Map();
  return (asset) => {
    const k = BigInt(asset);
    if (!seen.has(k)) seen.set(k, relayerFee(asset));
    return seen.get(k);
  };
}

/**
 * Does everything the plan calls for now: sales first (take profit, stop loss),
 * then savings and stocks, one proven move at a time. The next move is worked
 * out again after each one lands. Hooks as in runRound, plus `savings`.
 */
export async function runMoney(ctx) {
  const c = { log: () => {}, swapFeeBps: 0n, ...ctx, relayerFee: feeOnce(ctx.relayerFee) };
  const done = await runSales(c);
  const skipped = new Set();
  const key = (m) => m.assetIn + m.assetOut;
  for (let i = 0; i < 12; i++) {
    const { moves } = await moneyStatus(c);
    const next = moves.find((m) => !skipped.has(key(m)));
    if (!next) break;
    const d = await trade(next, c);
    if (d) done.push(d);
    else skipped.add(key(next));
  }
  return done;
}
