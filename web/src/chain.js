// Networks, listed stocks and prices.
import { createPublicClient, defineChain, http, parseAbiItem, parseUnits } from 'viem';
import { savingsRate, savingsReader, tintPoolAbi } from '@tint/sdk';

const deployments = Object.fromEntries(
  Object.values(import.meta.glob('./deployments/*.json', { eager: true, import: 'default' }))
    .filter((d) => d.pool)
    .map((d) => [d.chainId, d]),
);

const MAINNET_TOKENS = {
  USDG: '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168',
  NVDA: '0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC',
  TSLA: '0x322F0929c4625eD5bAd873c95208D54E1c003b2d',
  SPY: '0x117cc2133c37B721F49dE2A7a74833232B3B4C0C',
  META: '0xc0D6457C16Cc70d6790Dd43521C899C87ce02f35',
  AMZN: '0x12f190a9F9d7D37a250758b26824B97CE941bF54',
  GOOGL: '0x2e0847E8910a9732eB3fb1bb4b70a580ADAD4FE3',
};

const NAMES = {
  USDG: 'Global Dollar',
  NVDA: 'NVIDIA',
  TSLA: 'Tesla',
  SPY: 'S&P 500 ETF',
  META: 'Meta',
  AMZN: 'Amazon',
  GOOGL: 'Alphabet',
  AMD: 'AMD',
  PLTR: 'Palantir',
  NFLX: 'Netflix',
};

const stocks = (tokens) =>
  Object.entries(tokens).map(([symbol, address]) => ({
    symbol,
    name: NAMES[symbol] ?? symbol,
    address,
    decimals: symbol === 'USDG' ? 6 : 18,
    cash: symbol === 'USDG',
  }));

const NETWORKS = {
  31337: {
    id: 31337,
    label: 'Local fork of Robinhood Chain',
    short: 'Local fork',
    rpc: 'http://127.0.0.1:8545',
    explorer: null,
    quoter: '0x33e885eD0Ec9bF04EcfB19341582aADCb4c8A9E7',
    assets: stocks(MAINNET_TOKENS),
    relayer: import.meta.env.VITE_RELAYER_URL ?? 'http://127.0.0.1:8790',
    // anvil's well-known test account 1: local fork only, holds fork-minted USDG
    localKey: '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d',
  },
  // Robinhood Chain testnet: Robinhood's test stock tokens, traded against
  // Tint Test USDG on small Uniswap v3 "test pools" seeded by tools/testnet-deploy.sh.
  46630: {
    id: 46630,
    label: 'Robinhood Chain testnet',
    short: 'Testnet',
    relayer: import.meta.env.VITE_TESTNET_RELAYER_URL ?? 'http://127.0.0.1:8791',
    testPools: true,
  },
};

/** The assets listed in a deployment file (testnet), shaped like stocks(). */
const fromDeployment = (d) =>
  (d.assets ?? []).map((a) => ({ name: a.name ?? NAMES[a.symbol] ?? a.symbol, decimals: 18, cash: false, ...a }));

export const networks = Object.values(NETWORKS)
  .filter((n) => deployments[n.id])
  .map((n) => {
    const d = deployments[n.id];
    const chain = defineChain({
      id: n.id,
      name: n.label,
      nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
      rpcUrls: { default: { http: [d.rpc ?? n.rpc] } },
    });
    const client = createPublicClient({ chain, transport: http(undefined, { timeout: 30_000 }), pollingInterval: 1_000 });
    return {
      ...n,
      chain,
      // the savings vault, where this deployment has one: { address, symbol, name, decimals }
      savings: d.savings ? { ...d.savings, cash: false, savings: true } : null,
      vault: d.savings ? savingsReader(client, d.savings.address) : null,
      assets: n.assets ?? fromDeployment(d),
      explorer: n.explorer ?? d.explorer ?? null,
      quoter: n.quoter ?? d.quoter,
      factory: d.uniswapFactory ?? null,
      // testnet only: the cash token has an open faucet (TestUSDG.faucet)
      // a local anvil fork of testnet (FORK=1 tools/testnet-deploy.sh) gets the same public dev key as the mainnet fork
      localKey: n.localKey ?? (/127\.0\.0\.1|localhost/.test(d.rpc ?? '') ? NETWORKS[31337].localKey : undefined),
      testCash: d.assets?.find((a) => a.cash && /Test/.test(a.name ?? ''))?.address ?? null,
      pool: d.pool,
      startBlock: BigInt(d.startBlock ?? 0),
      client,
    };
  });

/** The network to open: ?chain=<id>, else VITE_CHAIN_ID, else testnet if deployed, else the first. */
export function pickNetwork() {
  const want = Number(new URLSearchParams(window.location.search).get('chain') ?? import.meta.env.VITE_CHAIN_ID ?? 46630);
  return networks.find((n) => n.id === want) ?? networks[0];
}

/** Everything the balance can hold: cash, stocks and, where there is one, the savings vault. */
export const allAssets = (net) => (net.savings ? [...net.assets, net.savings] : net.assets);
export const assetOf = (net, address) => allAssets(net).find((a) => a.address.toLowerCase() === String(address).toLowerCase());
export const cashOf = (net) => net.assets.find((a) => a.cash);

const quoterAbi = [
  {
    type: 'function',
    name: 'quoteExactInputSingle',
    stateMutability: 'nonpayable',
    inputs: [
      {
        type: 'tuple',
        components: [
          { name: 'tokenIn', type: 'address' },
          { name: 'tokenOut', type: 'address' },
          { name: 'amountIn', type: 'uint256' },
          { name: 'fee', type: 'uint24' },
          { name: 'sqrtPriceLimitX96', type: 'uint160' },
        ],
      },
    ],
    outputs: [
      { name: 'amountOut', type: 'uint256' },
      { name: 'sqrtPriceX96After', type: 'uint160' },
      { name: 'ticksCrossed', type: 'uint32' },
      { name: 'gasEstimate', type: 'uint256' },
    ],
  },
];

const FEE_TIERS = [500, 3000, 10000];

/** Best Uniswap v3 quote across fee tiers: { amountOut, poolFee } or null if no market. Savings are priced by the vault. */
export async function quote(net, tokenIn, tokenOut, amountIn) {
  if (amountIn <= 0n) return null;
  const saved = await net.vault?.quote(tokenIn, tokenOut, amountIn);
  if (saved) return { amountOut: saved.amountOut, poolFee: saved.fee };
  const tries = await Promise.allSettled(
    FEE_TIERS.map((fee) =>
      net.client
        .simulateContract({
          address: net.quoter,
          abi: quoterAbi,
          functionName: 'quoteExactInputSingle',
          args: [{ tokenIn, tokenOut, amountIn, fee, sqrtPriceLimitX96: 0n }],
        })
        .then((r) => ({ amountOut: r.result[0], poolFee: fee })),
    ),
  );
  const ok = tries.filter((t) => t.status === 'fulfilled' && t.value.amountOut > 0n).map((t) => t.value);
  if (!ok.length) return null;
  return ok.reduce((best, q) => (q.amountOut > best.amountOut ? q : best));
}

/** The pool's swap fee in basis points (TintPool.swapFeeBps), taken from what a trade sells. */
export async function swapFeeBps(net) {
  return BigInt(await net.client.readContract({ address: net.pool, abi: tintPoolAbi, functionName: 'swapFeeBps' }));
}

const rates = new Map();
/** What the savings vault paid over the last 30 days, per year (a test vault's rate is fixed). Read once per visit. */
export function savingsRateOf(net) {
  if (!rates.has(net.id)) {
    const p = net.savings.testRateBps ? Promise.resolve(net.savings.testRateBps / 10_000) : savingsRate(net.client, net.savings.address);
    p.catch(() => rates.delete(net.id));
    rates.set(net.id, p);
  }
  return rates.get(net.id);
}

/** Dollar price of one share (from selling 0.01 share), as a number. Null if there's no market. */
export async function priceOf(net, asset) {
  const cash = cashOf(net);
  if (asset.cash) return 1;
  if (asset.savings) return Number(await net.vault.valueOf(10n ** BigInt(asset.decimals))) / 10 ** cash.decimals;
  const q = await quote(net, asset.address, cash.address, parseUnits('0.01', asset.decimals));
  if (!q) return null;
  return (Number(q.amountOut) / 10 ** cash.decimals) * 100;
}

const factoryAbi = [{ type: 'function', name: 'getPool', stateMutability: 'view', inputs: [{ type: 'address' }, { type: 'address' }, { type: 'uint24' }], outputs: [{ type: 'address' }] }];
const swapEvent = parseAbiItem('event Swap(address indexed sender, address indexed recipient, int256 amount0, int256 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick)');
const LOOKBACK = [2_000_000n, 200_000n]; // blocks of Uniswap history to read; busy pools only answer the shorter range

/**
 * A stock's real trade history on Uniswap: the price after every swap in its
 * USDG pools, oldest first. [{ block, price }] (dollars per share).
 */
export async function priceHistory(net, asset) {
  const cash = cashOf(net);
  if (!net.factory || asset.cash) return [];
  const latest = await net.client.getBlockNumber();
  const pools = (
    await Promise.all(FEE_TIERS.map((fee) => net.client.readContract({ address: net.factory, abi: factoryAbi, functionName: 'getPool', args: [cash.address, asset.address, fee] }).catch(() => null)))
  ).filter((p) => p && BigInt(p) !== 0n);
  const stockIs0 = BigInt(asset.address) < BigInt(cash.address);
  const scale = 10 ** (stockIs0 ? asset.decimals - cash.decimals : cash.decimals - asset.decimals);
  const read = async (address) => {
    for (const span of LOOKBACK) {
      try {
        return await net.client.getLogs({ address, event: swapEvent, fromBlock: latest > span ? latest - span : 0n, toBlock: latest });
      } catch {
        // too many results for this range: try a shorter one
      }
    }
    return [];
  };
  const logs = (await Promise.all(pools.map(read))).flat();
  return logs
    .map((l) => {
      const r = Number(l.args.sqrtPriceX96) / 2 ** 96;
      const p = r * r * scale; // token1 per token0
      return { block: l.blockNumber, index: l.logIndex, price: stockIs0 ? p : 1 / p };
    })
    .filter((x) => Number.isFinite(x.price) && x.price > 0)
    .sort((a, b) => (a.block === b.block ? a.index - b.index : a.block < b.block ? -1 : 1));
}
