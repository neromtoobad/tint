# Tint

**A private agent that runs your money, on Robinhood Chain.**

You choose what to keep ready, what to save and which stocks to buy. Every payment into the agent's account is split that way: some stays as USDG, some goes into a savings vault, some buys real tokenized stocks. The agent works inside rules you set, and the contracts refuse anything outside them. Nobody watching the chain can see your balance, what you hold, or that the moves are yours. You see everything, and a viewing key lets an accountant see it too.

Under the agent is a private account: USDG, savings and stock tokens in one balance that only you can read. You can also save, trade and send from it by hand, and take money out.

**Status:** the private account, the relayer and agents are deployed on **Robinhood Chain testnet** (chain 46630), with verified contracts, and the full agent loop has run there through the relayer ([below](#on-robinhood-chain-testnet)). Testnet uses Robinhood's own test stock tokens, traded on small test pools Tint seeded, with a test USDG. The same code also runs on a local fork of Robinhood mainnet with the real USDG, stocks and pools. Savings and payment splitting run on testnet too, since Dec 25, with a test vault in place of a real one. Today's agents follow a plan you set (no AI model yet). Nothing is on mainnet yet. **Live on testnet: [tint.nerom.site](https://tint.nerom.site)** (the web wallet) with the relayer hosted on Railway; the agent runner still runs where you start it, see "Not built yet".

Plan: [PLAN.md](PLAN.md). Brand: [brand/BRAND.md](brand/BRAND.md).

## What works today

### Splitting payments (local fork)

A **money agent** splits every payment that reaches its account ([sdk/src/money.js](sdk/src/money.js)):

- **Three parts.** You set the share that goes to savings and the share that buys stocks (up to four, evenly). The rest stays as USDG, and "Take the ready cash" brings it to your own balance.
- **Paid by anyone.** The agent's account has its own `tint1…` address. You can pay in, or give the address to someone who pays you, and the split happens when the money arrives.
- **Interest can buy the stocks.** With that option, what savings earn is taken out and buys the stocks. The plan counts the money put in, relayer fees included, and only takes out what is above it.
- **Small parts wait.** The relayer fee is $0.50 a move and the rules cap it at 5%, so a part moves once it reaches $10. Until then it adds up.
- **No state to lose.** What is owed to savings and to each stock is worked out from the account's own notes on every check (`ledger`), so a new runner or browser carries on where the last one stopped.

**Savings** go to an ERC-4626 vault, on the fork the real [Steakhouse USDG vault](https://robinhoodchain.blockscout.com/address/0xBeEff033F34C046626B8D0A041844C5d1A5409dd), which lends USDG through Morpho. The pool treats the vault as one more thing to trade with (`_moveSavings` in [TintPool.sol](contracts/src/TintPool.sol)): vault shares sit in the private balance as notes, no circuit changed, and the route is inside the proof, so nobody can redirect a move. The Save page does the same by hand. Tint takes no swap fee on savings. The app shows what the vault paid over the last 30 days, measured from its own deposit events ([sdk/src/savings.js](sdk/src/savings.js)).

**What can go wrong with savings:** the vault's rate moves every day, it can lose money if its borrowers default, and it can be short of cash when you want yours back. Tint can't make that good. The owner can add vaults but never remove one, so shares can always be turned back into USDG through the pool if the vault pays.

**Full run on the fork**, with fake money, real proofs, the real vault and the real Uniswap pools ([log](evidence/fork-money.txt), [script](sdk/scripts/e2e-money.mjs)):

| Step | Result |
| --- | --- |
| Pay $400 into an agent set to 50% savings, 20% stocks | $200 saved, $40 of NVDA and $40 of TSLA bought, $120 ready |
| Check again | Nothing to do, nothing sent |
| Another user privately sends the agent $100 | $50 saved, $10 of each stock bought, $150 ready |
| $1,000 into an agent set to 90% savings, interest buys NVDA | $900 saved, $100 ready |
| Move the fork's clock 300 days | $24.03 of interest taken out and spent on NVDA; $900.00 still saved |
| Stop the first agent and turn its savings back | $250 saved came back as $254.93, after about $2 of relayer fees |

Moving the clock shows that the split works. It doesn't show what the vault will pay.

### Agents

An **agent account** is a private account that only an agent trades from. You create it in the wallet with rules and a plan, and fund it with a private send:

- **Rules, enforced by a zero-knowledge proof** ([circuits/agent_swap](circuits/agent_swap/src/main.nr)): the stocks it may buy (up to five), the most cash per buy, the most it may pay a relayer per trade (5%), the one relayer it may pay, and the date it stops. Everything it buys stays in the account. The rules never go on chain; each trade carries a proof that it follows them, and the pool checks that proof (`agentSwap` in [TintPool.sol](contracts/src/TintPool.sol)).
- **Plan, in code** ([sdk/src/autoinvest.js](sdk/src/autoinvest.js)): how much each round spends, how often, and the slippage. Each round splits the amount evenly over the picked stocks.
- **Selling by plan** (`planSales` in [sdk/src/autoinvest.js](sdk/src/autoinvest.js)): an optional take profit (sell half when a stock is up a set percent) and stop loss (sell all when it is down a set percent). "Up" and "down" are measured against what the agent paid, fees included (`positions`, rebuilt from the account's own trades), and against what a sale would really bring back after the pool and the relayer fee. After a take-profit sale, the next one waits for another rise from that sale's price, so one rise sells once. The runner checks sales on every tick, not only when a round is due. An agent can't combine notes, so one sale moves at most its two biggest notes of a stock; a stop loss finishes the rest on the next checks.
- **The agent can't take money out.** Its key only makes `agent_swap` proofs. Moving money out of the account (`agentTransact`) needs a proof made with your spend key **and** the agent key ([circuits/agent_transact](circuits/agent_transact/src/main.nr)). "Stop and bring back" in the wallet does that.
- **No server keeps the agent's state.** The agent key is derived from your wallet signature, the rules ride in an encrypted memo on your own note, and the last round is read from the account's history on chain. A fresh browser finds your agents again from chain events.

The agent runs wherever its key is: the runner ([agent/run.mjs](agent/run.mjs)) runs rounds on schedule, or the wallet runs the due round in the browser ("Run this round now"). Both prove each buy and send it through the relayer.

![An agent account after three rounds by the runner on the local fork (1-minute test interval)](docs/agent-round.jpg)

On the local fork the wallet also offers a 1-minute interval for testing. In one test run the runner made three rounds, a minute apart, each with two relayed `agentSwap` buys (NVDA and TSLA, 19.50 USDG each after the 0.50 fee).

On the fork, the full loop ran with real proofs and real transactions ([sdk/scripts/e2e-agent.mjs](sdk/scripts/e2e-agent.mjs)):
1. A private send funds the agent with 100 USDG.
2. A new wallet finds the agent from chain events.
3. The runner makes one round: two relayed `agentSwap` buys of 20 USDG each, NVDA and TSLA, about 4.54M gas each.
4. A second check finds no round due until next week.
5. The agent key alone is refused when it tries to move money out.
6. Stopping moves USDG, NVDA and TSLA back to the user's private balance, three `agentTransact` sends through the relayer.

Selling by plan ran on the fork against real price moves ([sdk/scripts/e2e-agent-sell.mjs](sdk/scripts/e2e-agent-sell.mjs), log in [evidence/fork-agent-sell.txt](evidence/fork-agent-sell.txt)). A public trader moved NVDA on every NVDA/USDG Uniswap pool ([sdk/scripts/fork-price.mjs](sdk/scripts/fork-price.mjs)), and the runner reacted each time:
1. It bought 40 USDG of NVDA.
2. NVDA went up 8%. The runner sold half: take profit, up 5.3% after every fee.
3. On the next check, at the same price, it sold nothing.
4. NVDA went down 12%. The runner sold the rest: stop loss, down 8.7%.

Each sale was an `agentSwap` sent through the relayer. The flat $0.50 relayer fee is large on small sales, which is why the sell check counts it.

**What an agent's rules don't cover:** a holder of the agent key can still make bad trades inside the rules. For example, it can set a loose minimum and lose up to the per-buy cap to price moves or a sandwich on each buy, or trade more often than the plan says. The per-trade cap applies only to buys with cash: a sale (stock to cash, or one listed stock to another) has no size cap and no price floor in the proof, so one bad sale can lose most of what the account holds in that stock. The proof caps what each trade may be, not how good it is. The weekly budget is the plan, not the proof: what the account holds is the most the agent can ever lose.

### Private account

A **web wallet** ([web/](web)) that runs the whole loop on a local fork of Robinhood Chain mainnet, with the real USDG and stock tokens and their real Uniswap pools: add USDG, buy a stock privately, sell it, send to another Tint user, take money out, and open the balance read-only with a viewing key. Every proof is made in the browser in under a second. The same wallet opens on Robinhood Chain testnet ([below](#on-robinhood-chain-testnet)).

![A take-out sent through the relayer on the local fork](docs/wallet-relayed-take-out.jpg)

**Relayer** ([relayer/](relayer)): the browser makes the proof, and the relayer sends the transaction from its own address and takes a fee ($0.50 by default) out of the private balance, in whatever the action spends. The relayer's address and fee are inside the proof, so it can't change the trade, the recipient or its own pay; it can only send it or refuse. On the fork, a relayed buy, sell, private send and take-out all landed with the relayer as the transaction sender, and the user's wallet appears only on the deposit.

Measured in the browser on the fork (real transactions, receipt gas):

| Action | Proof in browser | Gas |
|---|---|---|
| Add 500 USDG | 0.5 s | 4.42M |
| Buy NVDA with 200 USDG (got 1.3232 NVDA) | 0.5 s | 4.49M |
| Sell 0.6 NVDA (got 90.60 USDG) | 0.4 s | 4.49M |
| Take out 390.60 USDG to a new address (2 notes in) | 0.3 s | 4.37M |
| Send 0.1 NVDA to a Tint address | 0.5 s | 4.33M |
| Buy NVDA with 100 USDG, through the relayer (+0.50 USDG fee) | 0.4 s | 4.55M |
| Agent buy: 20 USDG of NVDA, `agentSwap` through the relayer | 0.1–0.2 s (Node) | 4.54M |
| Agent stop: NVDA back to the user, `agentTransact` through the relayer | — | 4.38M |
| Send 25 USDG privately, through the relayer | 0.4 s | 4.36M |
| Take out 150 USDG, through the relayer | 0.5 s | 4.38M |

At Robinhood Chain's 0.02 gwei, 4.5M gas is about 0.00009 ETH per action.

| Part | Where |
|---|---|
| Note format: owner, commitment, nullifier, Merkle tree (Poseidon2) | [circuits/notes/src/lib.nr](circuits/notes/src/lib.nr) |
| `transact` circuit: 2 notes in, 2 out, for deposit, withdraw and private transfer | [circuits/transact/src/main.nr](circuits/transact/src/main.nr) |
| `swap` circuit: spend notes of one asset, keep the change, reserve a note for what the trade buys | [circuits/swap/src/main.nr](circuits/swap/src/main.nr) |
| Pool: checks proofs, stops double spends, holds tokens, pays a relayer fee | [contracts/src/TintPool.sol](contracts/src/TintPool.sol) (`transact`) |
| Private buy/sell: sells on the Uniswap v3 pool directly, checks the minimum, then finishes the bought note on chain | [contracts/src/TintPool.sol](contracts/src/TintPool.sol) (`swap`, `_sellOnUniswap`) |
| Note tree, depth 20, Poseidon2 on chain | [contracts/src/TintTree.sol](contracts/src/TintTree.sol) |
| `agent_swap` circuit: a trade from an agent account, only inside the rules | [circuits/agent_swap/src/main.nr](circuits/agent_swap/src/main.nr) |
| `agent_transact` circuit: money out of an agent account, needs the spend key and the agent key | [circuits/agent_transact/src/main.nr](circuits/agent_transact/src/main.nr) |
| Pool entry points for agents | [contracts/src/TintPool.sol](contracts/src/TintPool.sol) (`agentSwap`, `agentTransact`, `_agentSwapInputs`) |
| Agent keys, rules hash, account owner, agent key string, encrypted rules memo | [sdk/src/agent.js](sdk/src/agent.js) |
| Auto-invest round: when it is due, what to buy, price, prove, send | [sdk/src/autoinvest.js](sdk/src/autoinvest.js) |
| Money plan: splits payments, waits for small parts, takes out interest | [sdk/src/money.js](sdk/src/money.js) |
| Savings vault: quotes, value, the rate it really paid | [sdk/src/savings.js](sdk/src/savings.js) |
| Agent runner (Node), runs rounds on schedule through the relayer | [agent/run.mjs](agent/run.mjs) |
| Agents panel: create, fund, watch, run a round, copy the agent key, stop | [web/src/Agents.jsx](web/src/Agents.jsx) |
| Proof verifiers generated by `bb` | [contracts/src/verifiers](contracts/src/verifiers) |
| Keys from one wallet signature: spend key, nullifier key, viewing key, `tint1…` address | [sdk/src/keys.js](sdk/src/keys.js) |
| Note encryption (X25519 + ChaCha20-Poly1305), so only the owner can read a note | [sdk/src/encrypt.js](sdk/src/encrypt.js) |
| Wallet engine: rebuilds the private balance and history from pool events, builds each action | [sdk/src/wallet.js](sdk/src/wallet.js) |
| Web wallet: unlock, holdings with Uniswap prices, buy, sell, add, send, take out, viewing key | [web/src](web/src) |
| Relayer: checks the fee and its own address in the proof, simulates, sends one transaction at a time | [relayer/src/server.js](relayer/src/server.js) |
| Proof setup served with the app: 1 MB, where bb.js would download about 20 MB per prover | [tools/make-crs.mjs](tools/make-crs.mjs), [web/src/engine.js](web/src/engine.js) |
| Deploy script and local fork setup | [contracts/script/Deploy.s.sol](contracts/script/Deploy.s.sol), [tools/dev-fork.sh](tools/dev-fork.sh) |

**What is private today:** balances and holdings (never on chain), who a private send went to and how much, and, with the relayer, who made a buy, sell, send or take-out: the explorer shows the relayer as the sender. **What is not:** adding money always comes from your own wallet, so a deposit shows your address and the amount. Trades show the pair and the size. A relayed private send shows which token paid the fee. The relayer itself sees your IP address and the transaction (never your keys). Taking money out to the same address you deposited from links the two again, so the wallet suggests a new address.

**Not built yet:**
- AI agents: a model that picks within the rules ("model suggests, code decides, proof enforces"). Today's agent follows a fixed plan.
- A hosted runner: the runner runs where you start it.
- Mainnet: Tint is not deployed on Robinhood Chain mainnet.
- The Stylus tree.

See the phases in PLAN.md.

**Trust model:** the pool owner can list tokens, add savings vaults, set deposit caps, pause new deposits and set a swap fee of at most 1% (0 today). The owner can't move anyone's tokens, block withdrawals or touch notes. The code is unaudited, so caps stay low.

## On Robinhood Chain testnet

**Hosted:** the web wallet is at [tint.nerom.site](https://tint.nerom.site) (a static build of [web/](web), proofs made in your browser), and the relayer runs on Railway at `relayer-production-cbfd1e1f.up.railway.app` ([relayer/Dockerfile](relayer/Dockerfile), deployed with [tools/deploy-relayer.sh](tools/deploy-relayer.sh)). On Nov 23 2026 the agent end-to-end script ran on testnet through the hosted relayer: fund an agent, two relayed `agentSwap` buys, then three relayed `agentTransact` sends back to the owner.

Deployed Dec 25 2026 with [tools/testnet-deploy.sh](tools/testnet-deploy.sh); addresses in [contracts/deployments/46630.json](contracts/deployments/46630.json). Every contract's source is verified on the [testnet explorer](https://explorer.testnet.chain.robinhood.com).

| Contract | Address |
|---|---|
| TintPool | [`0xA988…8279`](https://explorer.testnet.chain.robinhood.com/address/0xA988Ff2367c5E32b63e601947FAaFbCd8fD88279) |
| TintTree | [`0x0698…27B8`](https://explorer.testnet.chain.robinhood.com/address/0x069852D11cc67C8d5f77FE4a56497dF7645027B8) |
| TransactVerifier · SwapVerifier | [`0x40D0…24EC`](https://explorer.testnet.chain.robinhood.com/address/0x40D047Ad75387E2740F3ee36680f17Bf304124EC) · [`0x419D…7199`](https://explorer.testnet.chain.robinhood.com/address/0x419D799d95772BAB8418C7aA8482e66BaFB97199) |
| AgentSwapVerifier · AgentTransactVerifier | [`0x364e…113e`](https://explorer.testnet.chain.robinhood.com/address/0x364eD6a7400B7CED523Ee4fE418a2Ce1F029113e) · [`0xfaB9…FA3A`](https://explorer.testnet.chain.robinhood.com/address/0xfaB9410108062E70F6FBc5498f15471c463cFA3A) |
| TestVault (test savings, fixed 4% a year in test money) | [`0xD502…f50B`](https://explorer.testnet.chain.robinhood.com/address/0xD50277f9307B6af04E2F5458982D80De65A6f50B) |
| TestUSDG (tUSDG, open faucet, 1,000 a call) | [`0x2b6B…c35F`](https://explorer.testnet.chain.robinhood.com/address/0x2b6B8F66AaaeFFc4cD51ACbAa5772e9225B9c35F) |

**Test pools.** Testnet has Robinhood's test stock tokens (TSLA, AMZN, AMD, PLTR, NFLX) but no USDG pools, so [SeedTestnet.s.sol](contracts/script/SeedTestnet.s.sol) opens a full-range tUSDG/stock pool for each on the testnet's own Uniswap v3, with the 5 shares of each that the Robinhood faucet gives. TSLA ($382) and AMZN ($266) open at Robinhood Chain mainnet prices from Nov 18; AMD ($240), PLTR ($180) and NFLX ($110) have no mainnet pool, so those prices are set by hand. The pools are tiny, so every trade moves the price; the app labels them "test pool".

**The test vault.** Testnet has no USDG savings vault, so [TestVault.sol](contracts/src/testnet/TestVault.sol) stands in: an ERC-4626 vault with 18-decimal shares, like Steakhouse USDG, that pays a fixed 4% a year by minting test cash. It lends to nobody. The app says so wherever it shows the vault.

**The money agent on testnet** ([sdk/scripts/e2e-money.mjs](sdk/scripts/e2e-money.mjs), Dec 25 2026), real proofs, everything after the deposits sent by the hosted relayer:

| Step | Tx |
|---|---|
| Pay $400 into an agent that saves 50% and buys stocks with 20% | [0x3fa106a3…](https://explorer.testnet.chain.robinhood.com/tx/0x3fa106a39fd2e10a8cbef26ee4d02d434598abfddd29a7f8dce6f93adb3af0fa) |
| Runner: $200 into savings, $40 of TSLA, $40 of AMZN | [0x185d2561…](https://explorer.testnet.chain.robinhood.com/tx/0x185d25614b20339e07e446e9d75fbb18e9f03b24c5503efb32811d6a73d9a49d) · [0xfba61587…](https://explorer.testnet.chain.robinhood.com/tx/0xfba61587b9f14f4edc74c5ea25a86fc7233d49fcafa41ede4f224bd3a37e42e2) · [0x8d503c52…](https://explorer.testnet.chain.robinhood.com/tx/0x8d503c52d1c12b3434bccd9fdc6ca3dcf0eb0999ab4d550e93851fb1f24206a0) |
| A second agent's interest comes out of savings and buys TSLA; the $900 put in stays | [0x39238707…](https://explorer.testnet.chain.robinhood.com/tx/0x39238707134db651e7eaba890eaa3bc54539f3bf4834360007552cb4821b9f15) · [0xefbf8f2f…](https://explorer.testnet.chain.robinhood.com/tx/0xefbf8f2f754ae92814bdd9ea6ef7cebe79e3af6f3018ed41d8d73835900f9166) |
| Stop: the savings come back and turn into USDG | [0x62d2da2a…](https://explorer.testnet.chain.robinhood.com/tx/0x62d2da2a6cdfdfaa27a858d5676c8db6ea2fbc14f0ecf24b966d92bd6c4618a1) · [0x90df9af4…](https://explorer.testnet.chain.robinhood.com/tx/0x90df9af4a5bc8e77acbe54c421da960de3c13bc1d08b5d96b30f0f4ab19bc4b3) |

The clock can't be moved on testnet, so that run paid 60 tUSDG into the vault to act as interest. Full log: [evidence/testnet-money.txt](evidence/testnet-money.txt).

**The scheduled-buying agent on testnet** ([sdk/scripts/e2e-agent.mjs](sdk/scripts/e2e-agent.mjs), Nov 19, on the [first deployment](contracts/deployments/old/46630-2026-11-19.json)), real proofs and transactions:

| Step | Sent by | Gas | Tx |
|---|---|---|---|
| Add 300 tUSDG | user's wallet | 4.36M | [0xcb1b2dd8…](https://explorer.testnet.chain.robinhood.com/tx/0xcb1b2dd8322c297279b0dff1955844113fc55d327f458698f4f1925656612156) |
| Fund the agent with 100 tUSDG, private send | relayer | 4.35M | [0x552fc0bb…](https://explorer.testnet.chain.robinhood.com/tx/0x552fc0bbca771305d346cd3b12c786c7f5c84118ac96ba84c0340a9e2fc82b3f) |
| A fresh wallet finds the agent from chain events | — | — | — |
| Runner: buy TSLA with 20 tUSDG (`agentSwap`) | relayer | 4.53M | [0x862f6d6f…](https://explorer.testnet.chain.robinhood.com/tx/0x862f6d6f2ecd2c683d672346e18a23c9511fe60161d344c043f6ac7f1a358d33) |
| Runner: buy AMZN with 20 tUSDG (`agentSwap`) | relayer | 4.52M | [0xe97459be…](https://explorer.testnet.chain.robinhood.com/tx/0xe97459bec2899a97892bfce2ee94f0503602e9cc1d40d8abb870fb202e9a77d3) |
| The agent key alone tries to move money out | — | refused before proving | — |
| Stop: USDG back to the user (`agentTransact`) | relayer | 4.34M | [0xdcf94726…](https://explorer.testnet.chain.robinhood.com/tx/0xdcf9472611cbd634a6d719b0fca482212ffbead704f14076abd05881a00bc6fb) |
| Stop: TSLA back | relayer | 4.38M | [0xf832f484…](https://explorer.testnet.chain.robinhood.com/tx/0xf832f484a5dbcee2bae230ca3ed7b26756998b92885fa13b547b4ba88192c336) |
| Stop: AMZN back | relayer | 4.39M | [0xae4fec63…](https://explorer.testnet.chain.robinhood.com/tx/0xae4fec63875a3ccab61bc030d83a27c1dcd27d4377829ec2560d91fd254f515c) |

The relayer ([`0x5eC4…5652`](https://explorer.testnet.chain.robinhood.com/address/0x5eC4A5b29530b8Bee90A545B91737be64a685652)) paid 0.00027 ETH of testnet gas for its six transactions. The web wallet, opened on testnet with that user's viewing key, rebuilds the same balance and history from the public RPC. Tx hashes for the run are in [evidence/testnet-e2e-agent.json](evidence/testnet-e2e-agent.json).

## Run the wallet locally

```bash
node tools/rpc-cache.mjs
```

This pins a block, loads the chain state earlier runs needed, and prints the block number. In a second terminal, with that number:

```bash
anvil --fork-url http://127.0.0.1:8546 --fork-block-number <block> --no-rate-limit --chain-id 31337
```

In a third:

```bash
./tools/dev-fork.sh
```

```bash
cd relayer && npm install && npm run dev:fork
```

```bash
cd web && npm install && npm run dev
```

To run an agent on schedule, copy its key from the Agents panel and:

```bash
cd agent && npm install && AGENT_KEY=tintagent1… npm run dev:fork
```

The public RPC only keeps about 10 minutes of state. The cache keeps everything it has loaded, so a fork goes on working after that for anything read before; something new fails with "historical state … is not available". Restart all three when that happens: the cache loads what it learned at the new block. The first run on a machine is slow, because it has nothing to load yet.

Open http://localhost:5180/?chain=31337 (the app opens testnet by default) and choose **Use local test account** (anvil's public dev key, funded with 2,000 fork USDG by `dev-fork.sh`). The relayer uses anvil's account 2. Or connect a browser wallet pointed at `http://127.0.0.1:8545`, chain 31337.

## Run it against testnet

The web app opens Robinhood Chain testnet by default and uses the contracts in `web/src/deployments/46630.json`. You need a browser wallet on chain 46630 (RPC `https://rpc.testnet.chain.robinhood.com`) with a little testnet ETH from the [faucet](https://faucet.testnet.chain.robinhood.com). In the app, **Get 1,000 test USDG** on the Add tab takes tUSDG from its faucet.

A relayer needs its own funded testnet key, as `RELAYER_KEY` in the environment or in `.env.testnet` at the repo root:

```bash
cd relayer && npm install && npm run dev:testnet
```

```bash
cd web && npm install && npm run dev
```

```bash
cd agent && npm install && AGENT_KEY=tintagent1… npm run dev:testnet
```

The deploy itself: `DEPLOYER_KEY=0x… ./tools/testnet-deploy.sh`, with the deployer holding testnet ETH and the faucet's test stocks. `REUSE=1` keeps the test cash and pools already there and deploys only a new Tint and test vault, which needs no stocks. `FORK=1` runs the same deploy against a local anvil fork of testnet.

## Build and test

You need nargo 1.0.0 (`noirup`), bb 6.0.0 (`bbup`), Foundry and Node 20+.

```bash
./circuits/build.sh
```

```bash
cd sdk && npm install && npm test
```

```bash
node sdk/scripts/e2e-local.mjs   # full deposit → buy → sell → withdraw on the local fork
```

```bash
node sdk/scripts/e2e-agent.mjs   # fund an agent → runner buys → stop, through the relayer on the local fork
```

```bash
node sdk/scripts/e2e-money.mjs   # split payments into savings, stocks and cash → interest buys stocks → stop
```

```bash
cd contracts && forge test
```

```bash
cd contracts && FORK_TESTS=true forge test --match-contract Fork
```

The Foundry tests call `sdk/scripts/ffi-*.mjs` to make every proof, so `node` must be on your PATH.
