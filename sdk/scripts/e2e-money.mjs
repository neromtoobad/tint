#!/usr/bin/env node
// A money agent end to end, on the local fork (tools/dev-fork.sh + the relayer) or on testnet
// (DEPLOYMENT, RELAYER_URL and USER_KEY; stocks come from the deployment file):
//   1. the user adds 1,000 USDG and pays 400 into a new agent: 50% saved, 20% stocks
//   2. the runner splits it: savings vault, NVDA, TSLA, the rest stays ready
//   3. a second check does nothing
//   4. somebody else pays the agent's tint1 address privately; the runner splits that too
//   5. a second agent saves 90% and buys NVDA with the interest: ten months pass,
//      the runner takes out only the interest and buys with it (on testnet, where the
//      clock can't move, $60 of test cash is paid into the vault as interest instead)
//   6. the user stops the first agent and turns the savings back into USDG
// Every step is a real transaction with a real proof, in the real vault and pools.
import { readFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { createPublicClient, createTestClient, createWalletClient, defineChain, formatUnits, http, parseAbi, parseUnits } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import {
  agentAccountKeys, agentKeyOf, callArgs, encodeAgentKey, encodeAgentMemo, erc20Abi, initHash, KEY_MESSAGE,
  keysFromSignature, ledger, moneyPlanProblem, normalizeRules, savingsReader, TintWallet, tintPoolAbi,
} from '../src/index.js';
import { proverFor } from '../src/node.js';

const run = promisify(execFile);
const depPath = process.env.DEPLOYMENT ?? fileURLToPath(new URL('../../contracts/deployments/31337.json', import.meta.url));
const dep = JSON.parse(readFileSync(depPath));
const RELAYER = process.env.RELAYER_URL ?? 'http://127.0.0.1:8790';
const chain = defineChain({ id: dep.chainId, name: 'fork', nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [process.env.RPC_URL ?? dep.rpc] } } });
const transport = http(undefined, { timeout: 120_000 });
const client = createPublicClient({ chain, transport, pollingInterval: 250 });
const LOCAL = dep.chainId === 31337;
const listed = dep.assets?.filter((a) => !a.cash) ?? [];
const USDG = dep.assets?.find((a) => a.cash)?.address ?? '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168';
const [STOCK_A, STOCK_B] = LOCAL
  ? ['0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC', '0x322F0929c4625eD5bAd873c95208D54E1c003b2d'] // NVDA, TSLA
  : listed.map((a) => a.address);
const VAULT = dep.savings.address;
const usd = (n) => parseUnits(String(n), 6);
const show = (x) => `$${Number(formatUnits(x, 6)).toFixed(2)}`;
const json = (v) => JSON.stringify(v, (_, x) => (typeof x === 'bigint' ? x.toString() : x));

const account = privateKeyToAccount(process.env.USER_KEY ?? '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d'); // anvil account 1, local only
const wallet = createWalletClient({ chain, transport, account });
await initHash();
const keys = keysFromSignature(await account.signMessage({ message: KEY_MESSAGE }));
const make = (k) => new TintWallet({ client, pool: dep.pool, fromBlock: BigInt(dep.startBlock), keys: k });
const savings = savingsReader(client, VAULT);
const provers = {};
const prove = async (a) => (await (provers[a.circuit] ??= proverFor(a.circuit))).prove(a.circuitInputs);
let last = 0n;

async function mined(hash, label) {
  const r = await client.waitForTransactionReceipt({ hash });
  assert.equal(r.status, 'success', `${label} reverted`);
  last = r.blockNumber;
  console.log(`${label}: gas ${r.gasUsed}`);
}
/** A hosted relayer takes 30 requests a minute from one address; stay under it. */
const asked = [];
async function room(n) {
  while (!LOCAL && asked.filter((t) => Date.now() - t < 60_000).length + n > 26) await new Promise((ok) => setTimeout(ok, 1000));
  for (let i = 0; i < n; i++) asked.push(Date.now());
}
async function relayed(action, label) {
  await room(1);
  const { proof } = await prove(action);
  const [p, ext] = callArgs(action, proof);
  const res = await fetch(`${RELAYER}/relay`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: json({ functionName: action.functionName, p, ext }) });
  const out = await res.json();
  if (!res.ok) throw new Error(`${label}: ${out.error}`);
  await mined(out.hash, `${label} (relayed)${LOCAL ? '' : ` ${out.hash}`}`);
}
const info = await (await fetch(`${RELAYER}/info`)).json();
const feeIn = async (asset) => (await room(1), BigInt((await (await fetch(`${RELAYER}/fee?asset=${asset}`)).json()).fee));
const via = async (asset) => ({ relayer: info.relayer, fee: await feeIn(asset) });

async function runner(agent) {
  await room(8);
  const { stdout } = await run(process.execPath, [fileURLToPath(new URL('../../agent/run.mjs', import.meta.url))], {
    env: { ...process.env, AGENT_KEY: agent.string, DEPLOYMENT: depPath, RELAYER_URL: RELAYER, ONCE: '1' },
  });
  process.stdout.write(stdout.trimEnd().replace(/^\S+ /gm, '  runner | ') + '\n');
  assert.doesNotMatch(stdout, /error:/);
  last = await client.getBlockNumber({ cacheTime: 0 });
  return stdout;
}
async function newAgent(name, stocks, plan, amount) {
  const index = Math.max(-1, ...user.agents().map((a) => a.index)) + 1;
  const now = (await client.getBlock()).timestamp;
  const rules = normalizeRules({ cash: USDG, stocks: [VAULT, ...stocks], maxBuy: usd(1000), maxFeeBps: 500n, endsAt: now + 400n * 86400n, relayer: info.relayer });
  plan = { savings: VAULT, slippageBps: 100, ...plan };
  assert.equal(moneyPlanProblem(plan, rules), null);
  const agentKey = agentKeyOf(keys.spendKey, index);
  const base = { agentKey, userOwner: keys.owner, rules };
  const acct = agentAccountKeys(base);
  await relayed(user.send({ asset: USDG, amount: usd(amount), to: acct.address, ...(await via(USDG)), memo: encodeAgentMemo({ index, rules, plan, name }) }), `pay ${show(usd(amount))} into "${name}"`);
  await user.syncPast(last);
  return { rules, plan, base, address: acct.address, string: encodeAgentKey({ ...base, plan, name }), wallet: make(acct) };
}
const near = (a, b, by, what) => assert.ok(a > b ? a - b <= by : b - a <= by, `${what}: ${a} vs ${b}`);

// 1. money in, first agent
const user = make(keys);
const testCashAbi = parseAbi(['function faucet(uint256)', 'function transfer(address,uint256) returns (bool)']);
if (!LOCAL) for (let i = 0; i < 2; i++) await mined(await wallet.writeContract({ address: USDG, abi: testCashAbi, functionName: 'faucet', args: [usd(1000)] }), 'take 1,000 test USDG from the faucet');
await mined(await wallet.writeContract({ address: USDG, abi: erc20Abi, functionName: 'approve', args: [dep.pool, 2n ** 256n - 1n] }), 'approve');
for (const n of [1000, 1000]) {
  await user.syncPast(last);
  const a = user.deposit({ asset: USDG, amount: usd(n) });
  const { proof } = await prove(a);
  await mined(await wallet.writeContract({ address: dep.pool, abi: tintPoolAbi, functionName: a.functionName, args: callArgs(a, proof) }), `add ${n} USDG`);
}
await user.syncPast(last);
const pay = await newAgent('Payday', [STOCK_A, STOCK_B], { split: { save: 5000, stocks: 2000 } }, 400);

// 2 + 3. the runner splits it, once
const first = await runner(pay);
assert.match(first, /made 3 moves/);
await pay.wallet.syncPast(last);
let l = ledger(pay);
near(l.principal, usd(200), 0n, 'saved');
assert.equal(l.cash, usd(120));
assert.match(await runner(pay), /nothing to split/);

// 4. a payment from someone else, straight to the agent's address
const otherAccount = privateKeyToAccount('0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a'); // anvil account 4, local only
const other = make(keysFromSignature(await otherAccount.signMessage({ message: KEY_MESSAGE })));
await relayed(user.send({ asset: USDG, amount: usd(150), to: other.keys.address, ...(await via(USDG)) }), 'give another user 150');
await other.syncPast(last);
await relayed(other.send({ asset: USDG, amount: usd(100), to: pay.address, ...(await via(USDG)) }), 'the other user pays the agent 100 privately');
assert.match(await runner(pay), /made 3 moves/);
await pay.wallet.syncPast(last);
l = ledger(pay);
assert.equal(l.received, usd(500));
assert.equal(l.principal, usd(250));
assert.equal(l.cash, usd(150));

// 5. interest buys stocks
await user.syncPast(last);
if (user.unspent(USDG).length > 2) await relayed(user.combine({ asset: USDG, ...(await via(USDG)) }), 'combine notes');
await user.syncPast(last);
const nest = await newAgent('Nest egg', [STOCK_A], { split: { save: 9000, stocks: 0 }, interest: 'stocks' }, 1000);
assert.match(await runner(nest), /made 1 moves/);
if (LOCAL) {
  await createTestClient({ chain, transport, mode: 'anvil' }).increaseTime({ seconds: 300 * 86400 });
  await createTestClient({ chain, transport, mode: 'anvil' }).mine({ blocks: 1 });
  console.log('… 300 days pass');
} else {
  await mined(await wallet.writeContract({ address: USDG, abi: testCashAbi, functionName: 'faucet', args: [usd(60)] }), 'take 60 test USDG');
  await mined(await wallet.writeContract({ address: USDG, abi: testCashAbi, functionName: 'transfer', args: [VAULT, usd(60)] }), 'pay it into the test vault as interest');
}
const later = await runner(nest);
assert.match(later, /of interest out of savings/);
assert.match(later, /Bought/);
await nest.wallet.syncPast(last);
l = ledger(nest);
assert.equal(l.principal, usd(900));
const worth = await savings.valueOf(l.shares);
assert.ok(worth >= usd(900) - 2n, `savings kept whole: ${worth}`);
console.log(`savings after taking the interest: ${show(worth)}, put in ${show(l.principal)}`);

// 6. stop the first agent; its savings become USDG again in the user's own balance
const owned = make(agentAccountKeys({ ...pay.base, spendKey: keys.spendKey }));
for (const asset of [USDG, VAULT, STOCK_A, STOCK_B]) {
  for (;;) {
    await owned.syncPast(last);
    const total = owned.unspent(asset).sort((a, b) => (a.amount > b.amount ? -1 : 1)).slice(0, 2).reduce((s, n) => s + n.amount, 0n);
    if (!total) break;
    const f = await via(asset);
    await relayed(owned.send({ asset, amount: total - f.fee, to: keys.address, ...f }), `stop: bring back ${asset === VAULT ? 'the savings' : asset === USDG ? 'the cash' : 'a stock'}`);
  }
}
await user.syncPast(last);
const shares = user.unspent(VAULT).sort((a, b) => (a.amount > b.amount ? -1 : 1)).slice(0, 2).reduce((s, n) => s + n.amount, 0n);
const f = await via(VAULT);
const q = await savings.quote(VAULT, USDG, shares - f.fee);
await relayed(user.swap({ assetIn: VAULT, assetOut: USDG, amountIn: shares, minOut: (q.amountOut * 9990n) / 10000n, poolFee: q.fee, deadline: (await client.getBlock()).timestamp + 600n, ...f }), 'turn the savings back into USDG');
await user.syncPast(last);
const back = user.history()[0];
console.log(`250.00 saved came back as ${show(back.amountOut)} (relayer fees: about $2.00 of it)`);
assert.ok(back.amountOut > usd(250));
assert.equal(user.unspent(VAULT).length, 0);
console.log('ALL GOOD');
for (const p of Object.values(provers)) await (await p).destroy();
process.exit(0);
