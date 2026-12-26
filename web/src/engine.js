// Runs one wallet action end to end: build → prove in this browser → send → wait.
import { Prover, callArgs, erc20Abi, tintPoolAbi } from '@tint/sdk';

const provers = {};
let setup;

async function load(path, what, read) {
  const r = await fetch(path);
  if (!r.ok) throw new Error(`Could not load ${what}. Check your connection and try again.`);
  return read(r);
}

/** The first 16,384 points of Aztec's public setup, served with the app (1 MB, no outside server). */
const loadSetup = () =>
  (setup ??= load('/crs/bn254-16384.dat', 'the proof setup', async (r) => new Uint8Array(await r.arrayBuffer())).catch((e) => {
    setup = undefined;
    throw e;
  }));

function loadProver(name) {
  provers[name] ??= Promise.all([load(`/circuits/${name}.json`, `the ${name} circuit`, (r) => r.json()), loadSetup()])
    .then(([circuit, crs]) => Prover.create(circuit, undefined, crs))
    .catch((e) => {
      delete provers[name]; // so the next try loads it again
      throw e;
    });
  return provers[name];
}

/** Start loading both circuits early so the first proof is quicker. */
export const warmProvers = () => Promise.all([loadProver('transact'), loadProver('swap')]);

const json = (v) => JSON.stringify(v, (_, x) => (typeof x === 'bigint' ? x.toString() : x));

async function relayerGet(url, path) {
  const r = await fetch(url + path);
  const body = await r.json();
  if (!r.ok) throw new Error(body.error ?? `Relayer error ${r.status}`);
  return body;
}

/** { relayer, chainId, pool, feeUsd } or null if no relayer answers. */
export async function relayerInfo(net) {
  if (!net.relayer) return null;
  try {
    const info = await relayerGet(net.relayer, '/info');
    return info.chainId === net.id && info.pool.toLowerCase() === net.pool.toLowerCase() ? { ...info, url: net.relayer } : null;
  } catch {
    return null;
  }
}

const fees = new Map(); // asset -> { at, fee }: agent cards ask on every refresh, and the relayer limits requests
export async function relayerFee(relayer, asset) {
  const k = `${relayer.url} ${asset}`.toLowerCase();
  const hit = fees.get(k);
  if (hit && Date.now() - hit.at < 20_000) return hit.fee;
  const fee = BigInt((await relayerGet(relayer.url, `/fee?asset=${asset}`)).fee);
  fees.set(k, { at: Date.now(), fee });
  return fee;
}

/**
 * Reads a wallet's notes up to the newest block this tab has seen one of its own
 * transactions in. Public RPC nodes lag each other, so a plain sync right after a
 * transaction can still show the note it spent.
 */
export async function syncWallet(net, wallet) {
  await wallet.sync();
  if (net.mined) await wallet.syncPast(net.mined);
  return wallet;
}

/**
 * @param relayer  from relayerInfo(): send through it instead of the user's wallet
 * @param step     callback(stage, detail) — stages: approve, prove, sign | relay, mine, done
 */
export async function runAction({ net, walletClient, account, action, step, relayer }) {
  const t0 = performance.now();
  step('prove');
  const prover = await loadProver(action.circuit);
  const { proof } = await prover.prove(action.circuitInputs);
  const proveMs = Math.round(performance.now() - t0);
  let hash;
  if (relayer) {
    step('relay', { proveMs });
    const [p, ext] = callArgs(action, proof);
    const r = await fetch(relayer.url + '/relay', { method: 'POST', headers: { 'content-type': 'application/json' }, body: json({ functionName: action.functionName, p, ext }) });
    const body = await r.json();
    if (!r.ok) throw new Error(body.error ?? `Relayer error ${r.status}`);
    hash = body.hash;
  } else {
    step('sign', { proveMs });
    hash = await walletClient.writeContract({
      account,
      chain: net.chain,
      address: net.pool,
      abi: tintPoolAbi,
      functionName: action.functionName,
      args: callArgs(action, proof),
    });
  }
  step('mine', { proveMs, hash });
  const receipt = await net.client.waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success') throw new Error('The transaction reverted.');
  if (receipt.blockNumber > (net.mined ?? 0n)) net.mined = receipt.blockNumber;
  step('done', { proveMs, hash, gas: receipt.gasUsed });
  return { hash, receipt, proveMs };
}

/** Deposits pull tokens with transferFrom; approve first if needed. */
export async function ensureAllowance({ net, walletClient, account, token, amount, step }) {
  const have = await net.client.readContract({ address: token, abi: erc20Abi, functionName: 'allowance', args: [account.address ?? account, net.pool] });
  if (have >= amount) return;
  step('approve');
  const hash = await walletClient.writeContract({
    account,
    chain: net.chain,
    address: token,
    abi: erc20Abi,
    functionName: 'approve',
    args: [net.pool, amount], // exact amount, no open-ended allowance
  });
  await net.client.waitForTransactionReceipt({ hash });
}

export const tokenBalance = (net, token, owner) =>
  net.client.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [owner] });
