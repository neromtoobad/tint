// The savings vault: an ERC-4626 vault the pool can move cash into and out of.
// Vault shares sit in the private balance as a note like any stock.
import { parseAbiItem } from 'viem';

/** The pool fee tier that means "the savings vault, not Uniswap" (TintPool.SAVINGS). */
export const SAVINGS = 0;
/** A vault's price only creeps up between a quote and its block, so allow far less slip than a trade: 0.1%. */
export const SAVINGS_SLIPPAGE_BPS = 10n;

const view = (name, input) => ({
  type: 'function',
  name,
  stateMutability: 'view',
  inputs: input ? [{ type: 'uint256' }] : [],
  outputs: [{ type: 'uint256' }],
});
export const vaultAbi = [view('convertToAssets', true), view('convertToShares', true), view('previewDeposit', true), view('previewRedeem', true), view('totalAssets')];
const depositEvent = parseAbiItem('event Deposit(address indexed sender, address indexed owner, uint256 assets, uint256 shares)');

/** Reads for one vault. */
export function savingsReader(client, vault) {
  const read = (functionName, x) => client.readContract({ address: vault, abi: vaultAbi, functionName, args: [x] });
  return {
    vault,
    /** Cash the shares are worth now. */
    valueOf: (shares) => read('convertToAssets', shares),
    /** Shares worth this much cash, rounded down. */
    sharesFor: (cash) => read('convertToShares', cash),
    /** A quote shaped like a Uniswap one, or null when neither side is this vault. */
    async quote(tokenIn, tokenOut, amountIn) {
      const v = BigInt(vault);
      if (BigInt(tokenOut) === v) return { amountOut: await read('previewDeposit', amountIn), fee: SAVINGS };
      if (BigInt(tokenIn) === v) return { amountOut: await read('previewRedeem', amountIn), fee: SAVINGS };
      return null;
    },
  };
}

/**
 * What the vault really paid lately, as a yearly rate (0.037 = 3.7%), or null.
 * Public RPCs keep no old state, but the vault's own Deposit events do record
 * the share price of the past: assets / shares of a deposit about `days` ago.
 */
export async function savingsRate(client, vault, days = 30) {
  const latest = await client.getBlock();
  const near = await client.getBlock({ blockNumber: latest.number - 100_000n });
  const perBlock = Number(latest.timestamp - near.timestamp) / 100_000;
  const back = BigInt(Math.round((days * 86400) / perBlock));
  if (back >= latest.number) return null;
  const from = latest.number - back;
  for (const span of [20_000n, 200_000n]) {
    const logs = await client.getLogs({ address: vault, event: depositEvent, fromBlock: from, toBlock: from + span }).catch(() => []);
    const big = logs.filter((l) => l.args.shares > 0n).sort((a, b) => (a.args.assets > b.args.assets ? -1 : 1))[0];
    if (!big) continue;
    const then = await client.getBlock({ blockNumber: big.blockNumber });
    const years = Number(latest.timestamp - then.timestamp) / (365 * 86400);
    const now = await client.readContract({ address: vault, abi: vaultAbi, functionName: 'convertToAssets', args: [big.args.shares] });
    return (Number(now) / Number(big.args.assets)) ** (1 / years) - 1;
  }
  return null;
}
