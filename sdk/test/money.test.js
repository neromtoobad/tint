// The money plan: splitting payments, waiting for small amounts, interest.
// A fake wallet stands in for the chain; the fork run is sdk/scripts/e2e-money.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ledger, moneyPlanProblem, moneyStatus, runMoney, smallestMove } from '../src/money.js';
import { TintWallet } from '../src/wallet.js';

const CASH = 0xc0n;
const VAULT = 0x5afen;
const A = 0x5100n;
const B = 0x5200n;
const addr = (x) => '0x' + x.toString(16).padStart(40, '0');
const usd = (n) => BigInt(Math.round(n * 1e6));
const rules = { assets: [CASH, VAULT, A, B, 0n, 0n], maxBuy: usd(500), maxFeeBps: 500n, endsAt: 9_999_999_999n, relayer: 1n };
const plan = { split: { save: 3000, stocks: 1000 }, savings: addr(VAULT) };
const fee = async () => usd(0.5);

// 1 share = `price` cash units
const vaultAt = (price) => ({ valueOf: async (s) => BigInt(Math.floor(Number(s) * price)), sharesFor: async (c) => BigInt(Math.floor(Number(c) / price)) });

/** A wallet whose flows we write by hand; `apply` lets a run add to it. */
function fake(flows) {
  const w = {
    list: flows,
    flows: () => w.list,
    history: () => [],
    unspent(asset) {
      const amount = w.list.reduce((s, f) => s + (f.delta.get(BigInt(asset)) ?? 0n), 0n);
      return amount > 0n ? [{ asset: BigInt(asset), amount }] : [];
    },
  };
  return w;
}
const flow = (spent, ...pairs) => ({ spent, delta: new Map(pairs) });
const paid = (n) => flow(false, [CASH, usd(n)]);
const took = (n) => flow(true, [CASH, -usd(n)]);
const saved = (n, shares = usd(n)) => flow(true, [CASH, -usd(n)], [VAULT, shares]);
const bought = (s, n) => flow(true, [CASH, -usd(n)], [s, 1n]);

test('a payment is split: 30% saved, 10% over two stocks, 60% ready', async () => {
  const s = await moneyStatus({ wallet: fake([paid(1000)]), rules, plan, savings: vaultAt(1), relayerFee: fee });
  assert.deepEqual(s.moves.map((m) => [BigInt(m.assetOut), m.amountIn, m.kind]), [
    [VAULT, usd(300), 'save'],
    [A, usd(50), undefined],
    [B, usd(50), undefined],
  ]);
  assert.equal(s.ready, usd(600));
});

test('once split, nothing is due until the next payment', async () => {
  const flows = [paid(1000), saved(300), bought(A, 50), bought(B, 50)];
  const s = await moneyStatus({ wallet: fake(flows), rules, plan, savings: vaultAt(1), relayerFee: fee });
  assert.deepEqual(s.moves, []);
  assert.equal(s.ready, usd(600));
  const again = await moneyStatus({ wallet: fake([...flows, paid(200)]), rules, plan, savings: vaultAt(1), relayerFee: fee });
  assert.deepEqual(again.moves.map((m) => m.amountIn), [usd(60), usd(10), usd(10)]);
});

test('amounts too small for their fee wait and add up', async () => {
  assert.equal(smallestMove(usd(0.5), rules), usd(10));
  assert.equal(smallestMove(usd(0.5), { maxFeeBps: 0n }), null);
  const one = await moneyStatus({ wallet: fake([paid(30)]), rules, plan, savings: vaultAt(1), relayerFee: fee });
  assert.deepEqual(one.moves, []); // 9 to save, 1.50 a stock
  const two = await moneyStatus({ wallet: fake([paid(30), paid(30)]), rules, plan, savings: vaultAt(1), relayerFee: fee });
  assert.deepEqual(two.moves.map((m) => m.amountIn), [usd(18)]);
});

test('spending the ready part changes nothing that is owed', () => {
  const l = ledger({ wallet: fake([paid(1000), took(600)]), rules, plan });
  assert.equal(l.dueSave, usd(300));
});

test('taking everything out before the split does not raid the next payment', async () => {
  const s = await moneyStatus({ wallet: fake([paid(1000), took(1000), paid(100)]), rules, plan, savings: vaultAt(1), relayerFee: fee });
  assert.equal(s.dueSave, usd(30));
  assert.equal(s.ready, usd(60));
});

test('a move is never bigger than the proof allows', async () => {
  const s = await moneyStatus({ wallet: fake([paid(1000)]), rules: { ...rules, maxBuy: usd(100) }, plan, savings: vaultAt(1), relayerFee: fee });
  assert.equal(s.moves[0].amountIn, usd(100));
});

test('interest buys stocks, and never the money that was put in', async () => {
  const p = { ...plan, interest: 'stocks' };
  const flows = [paid(1000), saved(300), bought(A, 50), bought(B, 50)];
  const at = async (price, list = flows) => moneyStatus({ wallet: fake(list), rules, plan: p, savings: vaultAt(price), relayerFee: fee });
  assert.deepEqual((await at(1.09)).moves, []); // 27 earned; two stocks need 30
  const s = await at(1.2); // 60 earned
  assert.equal(s.interest, usd(60));
  assert.equal(s.moves[0].kind, 'interest');
  assert.equal(s.moves[0].amountIn, usd(50)); // 50 shares at 1.2
  // after it comes out: principal is whole, and the 59.50 is owed to the stocks
  const after = await at(1.2, [...flows, flow(true, [VAULT, -usd(50)], [CASH, usd(59.5)])]);
  assert.equal(after.principal, usd(300));
  assert.equal(after.value, usd(300));
  assert.equal(after.interest, 0n);
  assert.deepEqual(after.moves.map((m) => m.amountIn), [usd(29.75), usd(29.75)]);
  // without the option it stays saved
  assert.deepEqual((await moneyStatus({ wallet: fake(flows), rules, plan, savings: vaultAt(1.2), relayerFee: fee })).moves, []);
});

test('a vault that lost money has no interest', async () => {
  const s = await moneyStatus({ wallet: fake([paid(1000), saved(300)]), rules, plan: { ...plan, interest: 'stocks' }, savings: vaultAt(0.5), relayerFee: fee });
  assert.equal(s.interest, 0n);
  assert.equal(s.value, usd(150));
});

test('shares sent in are not mistaken for interest, and shares taken out shrink the principal', async () => {
  const p = { ...plan, interest: 'stocks' };
  const given = await moneyStatus({ wallet: fake([paid(1000), saved(300), flow(false, [VAULT, usd(500)])]), rules, plan: p, savings: vaultAt(1), relayerFee: fee });
  assert.equal(given.interest, 0n);
  const half = ledger({ wallet: fake([paid(1000), saved(300), flow(true, [VAULT, -usd(150)])]), rules, plan });
  assert.equal(half.principal, usd(150));
  assert.equal(half.shares, usd(150));
});

test('a plan is checked before an agent is made from it', () => {
  assert.equal(moneyPlanProblem(plan, rules), null);
  assert.match(moneyPlanProblem({ ...plan, split: { save: 9000, stocks: 2000 } }, rules), /100%/);
  assert.match(moneyPlanProblem({ ...plan, split: { save: 0, stocks: 0 } }, rules), /share/);
  assert.match(moneyPlanProblem(plan, { ...rules, assets: [CASH, VAULT] }), /stock/);
  assert.match(moneyPlanProblem(plan, { ...rules, assets: [CASH, A] }), /vault/);
});

test('a run does each move once, and a stock with no market does not hold up the rest', async () => {
  const w = fake([paid(1000)]);
  w.swapsByTx = new Map();
  w.swap = (a) => a;
  w.sync = async () => w;
  const submit = async (a) => {
    w.list = [...w.list, flow(true, [BigInt(a.assetIn), -a.amountIn], [BigInt(a.assetOut), a.minOut])];
    return { hash: `0x${w.list.length}` };
  };
  const quote = async (i, o, amount) => (BigInt(o) === A ? null : { amountOut: amount, fee: BigInt(o) === VAULT ? 0 : 500 });
  let asked = 0;
  const relayerFee = async () => (asked++, usd(0.5));
  const done = await runMoney({ wallet: w, rules, plan, savings: vaultAt(1), relayerFee, relayer: addr(1n), quote, submit, now: 1 });
  assert.equal(asked, 1); // the relayer limits requests, so a run asks once per asset
  assert.deepEqual(done.map((d) => BigInt(d.assetOut)), [VAULT, B]);
  assert.equal(done[0].minOut, (usd(299.5) * 9990n) / 10000n); // 0.1% on savings
  assert.equal(done[1].minOut, (usd(49.5) * 9900n) / 10000n); // 1% on stocks
});

test('flows come from our own notes only, whatever public amounts sit beside them', () => {
  const w = Object.create(TintWallet.prototype);
  w.txOrder = ['0xa', '0xb', '0xc'];
  w.publicByTx = new Map([['0xa', { asset: CASH, publicIn: usd(1000), publicOut: 0n, fee: 0n }]]); // a deposit that paid us 1
  w.notes = [
    { asset: CASH, amount: usd(1), txHash: '0xa', spentTx: '0xb' },
    { asset: CASH, amount: usd(0.4), txHash: '0xb' },
    { asset: VAULT, amount: 7n, txHash: '0xb' },
  ];
  assert.deepEqual(w.flows(), [
    { tx: '0xa', spent: false, delta: new Map([[CASH, usd(1)]]) },
    { tx: '0xb', spent: true, delta: new Map([[CASH, -usd(0.6)], [VAULT, 7n]]) },
  ]);
});
