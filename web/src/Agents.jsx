import { useEffect, useMemo, useRef, useState } from 'react';
import { parseUnits } from 'viem';
import {
  agentAccountKeys,
  agentKeyOf,
  encodeAgentKey,
  encodeAgentMemo,
  isMoneyPlan,
  moneyPlanProblem,
  moneyStatus,
  normalizeRules,
  planSells,
  positions,
  roundStatus,
  runMoney,
  runRound,
  runSales,
  sellable,
  stocksOf,
  TintWallet,
} from '@tint/sdk';
import { assetOf, cashOf, quote, swapFeeBps } from './chain.js';
import { relayerFee, runAction, syncWallet } from './engine.js';
import { amt, friendly, parseAmount, short, toNumber, usd } from './format.js';
import { Money, Ticker } from './parts.jsx';
import { pctRate, useSavingsRate } from './Save.jsx';
import * as I from './icons.jsx';

const FEE_CAP_BPS = 500n; // the most an agent may pay its relayer per trade: 5%
const EVERY = [
  [604800, 'Every week'],
  [86400, 'Every day'],
  [3600, 'Every hour'],
];
const DAY = 86400;
const TAKE_PROFIT = [0, 500, 1000, 2000, 5000]; // bps up from cost
const STOP_LOSS = [0, 500, 1000, 2000, 3000]; // bps down from cost
const pctOf = (b) => `${Number(b) / 100}%`;

/** The plan's sell rules in plain words, or [] when it never sells. */
function sellLines(plan) {
  const out = [];
  if (Number(plan.takeProfitBps)) {
    const share = Number(plan.takeProfitSellBps ?? 5000);
    out.push(`Sells ${share === 10000 ? 'all' : share === 5000 ? 'half' : pctOf(share)} of a stock when it is up ${pctOf(plan.takeProfitBps)} on what it cost`);
  }
  if (Number(plan.stopLossBps)) out.push(`Sells all of a stock when it is down ${pctOf(plan.stopLossBps)} on what it cost`);
  return out;
}

const when = (secs) => {
  if (secs <= 0) return 'now';
  if (secs < 3600) return `in ${Math.ceil(secs / 60)} min`;
  if (secs < DAY) return `in ${Math.round(secs / 3600)} h`;
  return `in ${Math.round(secs / DAY)} days`;
};
const day = (unix) => new Date(Number(unix) * 1000).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
const everyLabel = (s) => (EVERY.find(([v]) => v === Number(s))?.[1] ?? `Every ${Number(s) / 60} min`).toLowerCase();

export default function Agents({ net, wallet, session, prices, relayer, synced, tick, onDone }) {
  const [creating, setCreating] = useState(false);
  const agents = useMemo(() => (synced ? wallet.agents() : []), [wallet, synced, tick]);

  // One read-and-trade wallet per agent account, kept across renders.
  const wallets = useRef(new Map());
  const accountOf = (memo) => {
    let w = wallets.current.get(memo.index);
    if (!w) {
      const keys = agentAccountKeys({
        agentKey: agentKeyOf(session.keys.spendKey, memo.index),
        userOwner: session.keys.owner,
        rules: memo.rules,
        spendKey: session.keys.spendKey,
      });
      w = new TintWallet({ client: net.client, pool: net.pool, fromBlock: net.startBlock, keys });
      wallets.current.set(memo.index, w);
    }
    return w;
  };

  return (
    <div className="agents">
      {!synced ? (
        <section className="card pad">
          <p className="muted">Reading the pool…</p>
        </section>
      ) : (
        <>
          {!agents.length && !creating && (
            <section className="card agents-empty">
              <div className="squad">
                <img src="/agent-light.webp" alt="" />
                <img src="/agent-mid.webp" alt="" />
                <img src="/agent-dark.webp" alt="" />
              </div>
              <div className="agents-empty-text">
                <h3>No agents yet</h3>
                <p className="muted">
                  {net.savings
                    ? 'Choose how much of every payment stays ready, how much goes to savings and which stocks to buy. The agent can’t touch anything else and can’t take money out. A proof checks every move.'
                    : 'Pick the stocks, how much each round and how often, the most per buy, and until when. The agent can’t buy anything else and can’t take money out. A proof checks every trade.'}
                </p>
                <button className="btn" onClick={() => setCreating(true)} disabled={!relayer}>
                  <I.Plus width={18} height={18} /> New agent
                </button>
              </div>
            </section>
          )}
          {agents.map((m) => (
            <AgentCard key={m.index} memo={m} account={accountOf(m)} wallet={wallet} net={net} session={session} prices={prices} relayer={relayer} tick={tick} onDone={onDone} />
          ))}
          {creating ? (
            <NewAgent
              net={net}
              wallet={wallet}
              session={session}
              relayer={relayer}
              prices={prices}
              nextIndex={agents.reduce((m, a) => Math.max(m, a.index + 1), 0)}
              onCancel={() => setCreating(false)}
              onDone={async () => {
                await onDone();
                setCreating(false);
              }}
            />
          ) : (
            !!agents.length && (
              <button className="btn ghost add-agent" onClick={() => setCreating(true)} disabled={!relayer}>
                <I.Plus width={18} height={18} /> New agent
              </button>
            )
          )}
          {!relayer && <p className="fine">Agents need the relayer: their rules name the one relayer they may pay. It isn’t answering.</p>}
        </>
      )}
    </div>
  );
}

// ------------------------------------------------------------------ one agent

function AgentCard({ memo, account, wallet, net, session, prices, relayer, tick, onDone }) {
  const [state, setState] = useState(null); // { balances, history, status }
  const [busy, setBusy] = useState(null);
  const [line, setLine] = useState(null);
  const [error, setError] = useState(null);
  const [showKey, setShowKey] = useState(false);
  const { rules, plan } = memo;
  const cash = cashOf(net);
  const money = isMoneyPlan(plan);
  const stocks = stocksOf(rules, plan).map((a) => assetOf(net, '0x' + a.toString(16).padStart(40, '0')));
  const [paying, setPaying] = useState(null); // text of the pay-in box, or null when closed
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let stop = false;
    (async () => {
      await syncWallet(net, account);
      const now = Math.max(Math.floor(Date.now() / 1000), Number((await net.client.getBlock()).timestamp));
      let status;
      let split = null;
      if (money) {
        // with the relayer off nothing can be sent; the numbers still show, at its usual fee
        const fee = (asset) => (relayer ? relayerFee(relayer, asset) : Promise.resolve(parseUnits('0.5', cash.decimals)));
        split = await moneyStatus({ wallet: account, rules, plan, savings: net.vault, relayerFee: fee });
        status = { due: split.moves.length > 0, ended: BigInt(now) >= rules.endsAt };
      } else {
        status = await roundStatus({ wallet: account, rules, plan, now, blockTime: async (n) => Number((await net.client.getBlock({ blockNumber: n })).timestamp) });
      }
      if (!stop) setState({ split, balances: account.balances(), history: account.history(), positions: positions({ wallet: account, rules }), status: { ...status, now } });
    })().catch((e) => !stop && setError(friendly(e)));
    return () => {
      stop = true;
    };
  }, [account, tick, relayer]);

  const holdings = state
    ? Object.entries(state.balances)
        .map(([addr, v]) => {
          const a = assetOf(net, addr);
          const p = prices[addr];
          const pos = a && !a.cash && !a.savings ? state.positions.get(BigInt(a.address)) : null;
          const cost = a?.savings && state.split ? toNumber(state.split.principal, cash) : pos?.shares ? toNumber((pos.cost * v) / pos.shares, cash) : null; // what the held shares cost, fees included
          return a && { a, v, usd: p == null ? null : toNumber(v, a) * p, cost };
        })
        .filter(Boolean)
    : [];
  const total = holdings.reduce((s, h) => s + (h.usd ?? 0), 0);
  const inStocks = total > 0 ? holdings.filter((h) => !h.a.cash && !h.a.savings).reduce((s, h) => s + (h.usd ?? 0), 0) / total : 0;
  const lens = inStocks >= 2 / 3 ? 'dark' : inStocks >= 1 / 3 ? 'mid' : 'light'; // the mascot's lenses show how invested it is
  const trades = (state?.history ?? []).filter((h) => h.type === 'swap').slice(0, 4);
  const status = state?.status;

  const agentKey = useMemo(
    () => encodeAgentKey({ agentKey: account.keys.agent.agentKey, userOwner: session.keys.owner, rules, plan, name: memo.name }),
    [account, session, memo],
  );

  // Runs this round (sales, then buys) or only the sales, here in the tab.
  async function run(kind) {
    setBusy(kind);
    setError(null);
    try {
      await syncWallet(net, account);
      const block = await net.client.getBlock();
      const now = Math.max(Math.floor(Date.now() / 1000), Number(block.timestamp));
      const ctx = {
        wallet: account,
        rules,
        plan,
        relayer: relayer.relayer,
        swapFeeBps: await swapFeeBps(net),
        now,
        quote: async (tin, tout, a) => {
          const q = await quote(net, tin, tout, a);
          return q && { amountOut: q.amountOut, fee: q.poolFee };
        },
        savings: net.vault,
        relayerFee: (asset) => relayerFee(relayer, asset),
        submit: (action) =>
          runAction({ net, action, relayer, step: (s, d) => setLine(s === 'prove' ? 'Proving the trade follows the rules…' : s === 'relay' ? `Proved in ${(d.proveMs / 1000).toFixed(1)} s. Sending through the relayer…` : s === 'mine' ? 'Waiting for the block…' : null) }),
        log: (l) => setLine(/^(Bought|Sold|Saved|Took)/.test(l) ? null : l),
      };
      const made = kind === 'round' ? await (money ? runMoney(ctx) : runRound(ctx)) : await runSales(ctx);
      const saved = made.filter((t) => t.kind === 'save').length;
      const interest = made.filter((t) => t.kind === 'interest').length;
      const sold = made.filter((t) => t.why).length;
      const bought = made.length - sold - saved - interest;
      const parts = [saved && 'put money in savings', interest && 'took the interest out', sold && `sold ${sold} (${[...new Set(made.filter((t) => t.why).map((t) => t.why))].join(', ')})`, bought && `bought ${bought} stock${bought === 1 ? '' : 's'}`].filter(Boolean);
      setLine(parts.length ? `${money ? 'Done' : `This ${kind === 'round' ? 'round' : 'check'}`}: ${parts.join(', ')}.` : kind === 'sales' ? 'Nothing to sell: no stock has reached a sell rule.' : null);
      await onDone();
    } catch (e) {
      setError(friendly(e));
    } finally {
      setBusy(null);
    }
  }

  // Pay the agent from the user's own private balance, or bring its ready cash back.
  async function move(kind) {
    setBusy(kind);
    setError(null);
    try {
      const from = kind === 'pay' ? wallet : account;
      await syncWallet(net, from);
      const fee = await relayerFee(relayer, cash.address);
      let amount;
      if (kind === 'pay') amount = parseAmount(paying, cash);
      else {
        const most = sellable(account, cash.address);
        amount = (state.split.ready < most ? state.split.ready : most) - fee;
      }
      if (!amount || amount <= 0n) throw new Error('There is nothing to move after the relayer fee.');
      const to = kind === 'pay' ? account.keys.address : session.keys.address;
      const action = from.send({ asset: cash.address, amount, to, relayer: relayer.relayer, fee });
      await runAction({ net, action, relayer, step: (s) => setLine(s === 'prove' ? 'Proving…' : s === 'relay' ? 'Sending it privately through the relayer…' : s === 'mine' ? 'Waiting for the block…' : null) });
      setPaying(null);
      setLine(kind === 'pay' ? `Paid in ${usd(toNumber(amount, cash))}.` : `${usd(toNumber(amount, cash))} is back in your private balance.`);
      await onDone();
    } catch (e) {
      setLine(null);
      setError(friendly(e));
    } finally {
      setBusy(null);
    }
  }

  async function stop() {
    setBusy('stop');
    setError(null);
    try {
      let moved = 0;
      for (const asset of rules.assets.filter((a) => a !== 0n)) {
        const a = assetOf(net, '0x' + asset.toString(16).padStart(40, '0'));
        for (;;) {
          await syncWallet(net, account);
          const notes = account.unspent(asset).sort((x, y) => (x.amount > y.amount ? -1 : 1)).slice(0, 2);
          if (!notes.length) break;
          const fee = await relayerFee(relayer, a.address);
          const total = notes.reduce((s, n) => s + n.amount, 0n);
          if (total <= fee) break; // dust worth less than the fee stays
          setLine(`Bringing back ${amt(total - fee, a)} ${a.symbol}…`);
          const action = account.send({ asset: a.address, amount: total - fee, to: session.keys.address, relayer: relayer.relayer, fee });
          await runAction({ net, action, relayer, step: () => {} });
          moved++;
        }
      }
      setLine(moved ? 'Stopped. Everything is back in your private balance.' : 'Nothing to bring back.');
      await onDone();
    } catch (e) {
      setError(friendly(e));
    } finally {
      setBusy(null);
    }
  }

  const ended = status?.ended;
  const empty = state && !holdings.length;
  return (
    <section className="card agent">
      <div className="agent-head">
        <img src={`/agent-${lens}.webp`} alt="" className="agent-face" title="The darker the lenses, the more of this agent’s account is in stocks" />
        <div className="grow">
          <b className="agent-name">{memo.name || `Agent ${memo.index + 1}`}</b>
          <span className="muted sm">
            {money
              ? 'Splits every payment'
              : `${usd(Number(plan.amount) / 10 ** cash.decimals)} ${everyLabel(plan.every)}, split over ${stocks.map((s) => s?.symbol).join(', ')}`}
            {planSells(plan) ? ' · sells by plan' : ''}
          </span>
          <span className={`state ${ended || empty ? '' : 'on'}`}>
            {!status ? '…' : ended ? 'Rules ended' : empty ? 'Empty' : money ? (status.due ? 'Ready to split' : 'Waiting for a payment') : status.due ? 'Round due' : `Next round ${when(status.nextAt - status.now)}`}
          </span>
        </div>
        <div className="right agent-value">
          {state ? <Money value={total} /> : '…'}
          <span className="muted xs">{state ? `${Math.round(inStocks * 100)}% in stocks` : ''}</span>
        </div>
      </div>

      {money && (
        <>
          <Split plan={plan} stocks={stocks} />
          {state?.split && (
            <div className="figures">
              <Figure label="Ready to spend" value={toNumber(state.split.ready, cash)} />
              <Figure label="In savings" value={toNumber(state.split.value, cash)} note={state.split.interest > 0n ? `${cents(toNumber(state.split.interest, cash))} of it earned` : null} />
              <Figure label="Paid in so far" value={toNumber(state.split.received, cash)} />
            </div>
          )}
          {state?.split && !status.due && waiting(state.split) > 0n && (
            <p className="sm muted">
              {usd(toNumber(waiting(state.split), cash))} is waiting to be split. A part moves once it reaches {usd(toNumber(state.split.smallest, cash))}, so the
              relayer fee stays small.
            </p>
          )}
        </>
      )}

      <div className="rules">
        <span className="flabel">The proof enforces</span>
        <ul>
          <li>
            {money ? `Uses only ${[plan.savings && 'the savings vault', ...stocks.map((s) => s?.symbol)].filter(Boolean).join(', ')}` : `Buys only ${stocks.map((s) => s?.symbol).join(', ')}`}
          </li>
          <li>At most {usd(toNumber(rules.maxBuy, cash))} a {money ? 'move' : 'buy'}</li>
          <li>Relayer fee at most {Number(rules.maxFeeBps) / 100}% a {money ? 'move' : 'trade'}, to one relayer</li>
          <li>Stops {money ? '' : 'trading '} {day(rules.endsAt)}</li>
          <li>Everything stays in this account</li>
        </ul>
      </div>
      {planSells(plan) && (
        <div className="rules plan">
          <span className="flabel">The plan (code, checked on every run)</span>
          <ul>
            {sellLines(plan).map((l) => (
              <li key={l}>{l}</li>
            ))}
          </ul>
        </div>
      )}

      {!!holdings.length && (
        <div className="table compact">
          {holdings.map(({ a, v, usd: u, cost }) => {
            const change = cost && u != null ? (u - cost) / cost : null;
            return (
              <div className="tr" key={a.address}>
                <Ticker asset={a} />
                <span className="grow muted sm num">
                  {a.savings ? 'Savings' : `${amt(v, a)} ${a.cash ? 'USDG' : 'shares'}`}
                  {cost != null && ` · ${a.savings ? 'put in' : 'cost'} ${usd(cost)}`}
                </span>
                <span className="right stack">
                  <Money value={u} />
                  {change != null && !a.savings && <span className={`xs num ${change >= 0 ? 'gain' : 'loss'}`}>{`${change >= 0 ? '+' : '−'}${Math.abs(change * 100).toFixed(1)}%`}</span>}
                </span>
              </div>
            );
          })}
        </div>
      )}
      {!!trades.length && (
        <div className="trades">
          <span className="flabel">Recent {money ? 'moves' : 'trades'}</span>
          {trades.map((t) => {
            const out = assetOf(net, t.assetOut);
            const inA = assetOf(net, t.assetIn);
            return (
              <div key={t.tx} className="sm trade-line">
                <span className="grow">
                  {out?.savings
                    ? `Put ${amt(t.amountIn ?? t.amountSold, inA)} USDG into savings`
                    : inA?.savings
                    ? `Took ${amt(t.amountOut, out)} USDG of interest out of savings`
                    : inA?.cash
                    ? `Bought ${amt(t.amountOut, out)} ${out?.symbol} for ${amt(t.amountIn ?? t.amountSold, inA)} USDG`
                    : `Sold ${amt(t.amountIn ?? t.amountSold, inA)} ${inA?.symbol} for ${amt(t.amountOut, out)} USDG`}
                </span>
                {net.explorer ? (
                  <a className="mono muted xs" href={`${net.explorer}/tx/${t.tx}`} target="_blank" rel="noreferrer">
                    {short(t.tx)}
                  </a>
                ) : (
                  <span className="mono muted xs">{short(t.tx)}</span>
                )}
              </div>
            );
          })}
        </div>
      )}

      <div className="row gap wrap">
        <button className="btn sm" disabled={!!busy || !relayer || !status?.due || empty} onClick={() => run('round')} title="Runs this round in this tab: proves each trade here and sends it through the relayer">
          {busy === 'round' ? (money ? 'Splitting…' : 'Running…') : money ? 'Split it now' : 'Run this round now'}
        </button>
        {money && (
          <>
            <button className="btn ghost sm" disabled={!!busy || !relayer || ended} onClick={() => setPaying((p) => (p == null ? '' : null))}>
              Pay in
            </button>
            <button className="btn ghost sm" disabled={!!busy || !relayer || !(state?.split?.ready > parseUnits('0.5', cash.decimals))} onClick={() => move('ready')} title="Sends the ready cash to your own private balance">
              {busy === 'ready' ? 'Bringing it back…' : 'Take the ready cash'}
            </button>
          </>
        )}
        {planSells(plan) && (
          <button className="btn ghost sm" disabled={!!busy || !relayer || !holdings.some((h) => !h.a.cash && !h.a.savings)} onClick={() => run('sales')} title="Prices each holding against what it cost and sells if a rule says so">
            {busy === 'sales' ? 'Checking…' : 'Check sales now'}
          </button>
        )}
        <button className="btn ghost sm" disabled={!!busy} onClick={() => setShowKey((v) => !v)}>
          {showKey ? 'Hide agent key' : 'Agent key'}
        </button>
        <button className="btn ghost sm" disabled={!!busy || !relayer || empty} onClick={stop}>
          {busy === 'stop' ? 'Stopping…' : 'Stop and bring back'}
        </button>
      </div>
      {paying != null && (
        <div className="keybox">
          <p className="sm">Pay in from your private balance, or give someone this agent’s address and they can pay it privately from theirs.</p>
          <div className="row gap wrap">
            <input className="input num pay-in" inputMode="decimal" placeholder="Amount in USDG" value={paying} onChange={(e) => setPaying(e.target.value)} disabled={!!busy} />
            <button className="btn sm" disabled={!!busy || !parseAmount(paying, cash)} onClick={() => move('pay')}>
              {busy === 'pay' ? 'Paying…' : 'Pay in'}
            </button>
          </div>
          <div className="keyrow">
            <code className="mono">{short(account.keys.address, 14, 8)}</code>
            <button
              className="btn ghost sm"
              onClick={() =>
                navigator.clipboard.writeText(account.keys.address).then(() => {
                  setCopied(true);
                  setTimeout(() => setCopied(false), 1600);
                })
              }
            >
              {copied ? 'Copied' : 'Copy address'}
            </button>
          </div>
        </div>
      )}
      {showKey && (
        <div className="keybox">
          <p className="sm">
            Give this to the runner (<span className="mono">agent/run.mjs</span>) to {money ? 'split payments as they arrive,' : 'run rounds on schedule'} without this tab. With it the
            runner can trade inside these rules. It can’t move money out; that needs your keys.
          </p>
          <div className="keyrow">
            <code className="mono">{short(agentKey, 18, 8)}</code>
            <button className="btn ghost sm" onClick={() => navigator.clipboard.writeText(agentKey)}>
              Copy
            </button>
          </div>
        </div>
      )}
      {line && <p className="sm muted">{line}</p>}
      {error && <p className="error">{error}</p>}
    </section>
  );
}

// ------------------------------------------------------------------ the split

const waiting = (s) => s.dueSave + [...s.due.values()].reduce((a, b) => a + b, 0n);
// interest starts at fractions of a cent; say so instead of "$0.00"
const cents = (n) => (n < 0.01 ? 'under $0.01' : usd(n));

/** How a payment is divided, as one bar. `of` (dollars) adds what each part comes to. */
function Split({ plan, stocks, of }) {
  const save = plan.split.save / 100;
  const stk = plan.split.stocks / 100;
  const parts = [
    ['ready', 'Ready', 100 - save - stk],
    ['save', 'Savings', save],
    ['stocks', stocks.length ? stocks.map((s) => s?.symbol).join(', ') : 'Stocks', stk],
  ].filter(([, , p]) => p > 0);
  return (
    <div className="split">
      <div className="split-bar" aria-hidden="true">
        {parts.map(([k, , p]) => (
          <i key={k} className={k} style={{ flexGrow: p }} />
        ))}
      </div>
      <div className="split-key">
        {parts.map(([k, label, p]) => (
          <span key={k} className={k}>
            <b className="num">{p}%</b> {label}
            {of > 0 && <em className="num"> {usd((of * p) / 100)}</em>}
          </span>
        ))}
      </div>
      {plan.interest === 'stocks' && <p className="sm muted">What savings earn buys the stocks. The money you put in stays saved.</p>}
    </div>
  );
}

function Figure({ label, value, note }) {
  return (
    <div>
      <span className="flabel">{label}</span>
      <Money value={value} />
      {note && <span className="muted xs num">{note}</span>}
    </div>
  );
}

// ------------------------------------------------------------------ create

/** New agent: where there is a savings vault, choose between splitting payments and buying on a schedule. */
function NewAgent(props) {
  const [kind, setKind] = useState('money');
  if (!props.net.savings) return <NewSchedule {...props} />;
  const choice = (
    <div className="seg" role="tablist" style={{ gridTemplateColumns: '1fr 1fr' }}>
      {[
        ['money', 'Split every payment'],
        ['schedule', 'Buy on a schedule'],
      ].map(([k, v]) => (
        <button key={k} role="tab" aria-selected={kind === k} className={kind === k ? 'on' : ''} onClick={() => setKind(k)}>
          {v}
        </button>
      ))}
    </div>
  );
  return kind === 'money' ? <NewMoney {...props} choice={choice} /> : <NewSchedule {...props} choice={choice} />;
}

/** Funds a new agent account with a private send; the rules and plan ride in its encrypted memo. */
async function fundAgent({ net, wallet, session, relayer, index, rules, plan, name, amount, setLine }) {
  const cash = cashOf(net);
  const acct = agentAccountKeys({ agentKey: agentKeyOf(session.keys.spendKey, index), userOwner: session.keys.owner, rules });
  const fee = await relayerFee(relayer, cash.address);
  const action = wallet.send({ asset: cash.address, amount, to: acct.address, relayer: relayer.relayer, fee, memo: encodeAgentMemo({ index, rules, plan, name }) });
  await runAction({ net, action, relayer, step: (s) => setLine(s === 'prove' ? 'Proving…' : s === 'relay' ? 'Sending the money to the agent’s account through the relayer…' : s === 'mine' ? 'Waiting for the block…' : null) });
}

function NewMoney({ net, wallet, session, relayer, prices, nextIndex, onCancel, onDone, choice }) {
  const cash = cashOf(net);
  const all = net.assets.filter((a) => !a.cash);
  const [save, setSave] = useState('30');
  const [stk, setStk] = useState('10');
  const [picked, setPicked] = useState(() => all.slice(0, 1).map((s) => s.address));
  const [interest, setInterest] = useState('keep');
  const [most, setMost] = useState('500');
  const [weeks, setWeeks] = useState('52');
  const [fund, setFund] = useState('200');
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [line, setLine] = useState(null);
  const [error, setError] = useState(null);
  const rate = useSavingsRate(net);

  const pct = (t) => (/^\d{1,3}$/.test(t.trim() || '0') ? Number(t.trim() || 0) : NaN);
  const [pSave, pStk] = [pct(save), pct(stk)];
  const funding = parseAmount(fund, cash);
  const cap = parseAmount(most, cash);
  const fee = parseUnits('0.5', cash.decimals); // the relayer's flat fee today
  const smallest = (fee * 10_000n) / FEE_CAP_BPS;
  const have = wallet.balances()[cash.address.toLowerCase()] ?? 0n;
  const usesStocks = pStk > 0 || interest === 'stocks';
  const plan = { split: { save: pSave * 100, stocks: pStk * 100 }, savings: net.savings.address, slippageBps: 100, ...(interest === 'stocks' ? { interest } : {}) };
  const makeRules = (endsAt) => normalizeRules({ cash: cash.address, stocks: [net.savings.address, ...(usesStocks ? picked : [])], maxBuy: cap, maxFeeBps: FEE_CAP_BPS, endsAt, relayer: relayer.relayer });

  const problem =
    Number.isNaN(pSave) || Number.isNaN(pStk)
      ? 'Use whole percentages.'
      : usesStocks && picked.length > 4
        ? 'Pick at most four stocks.'
        : !cap || cap < smallest
          ? `Allow at least ${usd(toNumber(smallest, cash))} a move, so the relayer fee stays under 5%.`
          : !(Number(weeks) > 0)
            ? 'Set how many weeks it runs.'
            : (relayer && moneyPlanProblem(plan, makeRules(1n))) ||
              (!funding ? 'Set how much to pay in.' : funding + fee > have ? `You have ${amt(have, cash)} USDG in your private balance. Add more first.` : null);

  const toggle = (addr) => setPicked((p) => (p.includes(addr) ? p.filter((x) => x !== addr) : [...p, addr]));

  async function create() {
    setBusy(true);
    setError(null);
    try {
      await syncWallet(net, wallet);
      const block = await net.client.getBlock();
      const rules = makeRules(block.timestamp + BigInt(Math.round(Number(weeks) * 7 * DAY)));
      await fundAgent({ net, wallet, session, relayer, index: nextIndex, rules, plan, name: name.trim() || 'Payday', amount: funding, setLine });
      await onDone();
    } catch (e) {
      setError(friendly(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="card pad agent new">
      <div className="card-head">
        <h3>New agent</h3>
        <span className="hint">You can stop it any time and bring everything back</span>
      </div>
      {choice}
      <div className="form-grid">
        <label className="field">
          <span className="flabel">Save (% of every payment)</span>
          <input className="input num" inputMode="numeric" value={save} onChange={(e) => setSave(e.target.value)} disabled={busy} />
        </label>
        <label className="field">
          <span className="flabel">Buy stocks (% of every payment)</span>
          <input className="input num" inputMode="numeric" value={stk} onChange={(e) => setStk(e.target.value)} disabled={busy} />
        </label>
        <label className="field">
          <span className="flabel">What savings earn</span>
          <select className="input" value={interest} onChange={(e) => setInterest(e.target.value)} disabled={busy}>
            <option value="keep">Stays in savings</option>
            <option value="stocks">Buys the stocks</option>
          </select>
        </label>
      </div>
      {pSave + pStk <= 100 && <Split plan={plan} stocks={usesStocks ? picked.map((a) => assetOf(net, a)) : []} of={Number(fund) || 0} />}
      {usesStocks && (
        <div className="field">
          <span className="flabel">Stocks it may buy</span>
          <div className="pills">
            {all.map((s) => {
              const p = prices[s.address.toLowerCase()];
              return (
                <button key={s.address} className={`pill ${picked.includes(s.address) ? 'on' : ''}`} disabled={busy || p == null} onClick={() => toggle(s.address)}>
                  <b className="mono">{s.symbol}</b>
                  <span className="num">{p == null ? 'no market' : usd(p)}</span>
                </button>
              );
            })}
          </div>
        </div>
      )}
      <div className="form-grid">
        <label className="field">
          <span className="flabel">Pay in now ($)</span>
          <input className="input num" inputMode="decimal" value={fund} onChange={(e) => setFund(e.target.value)} disabled={busy} />
        </label>
        <label className="field">
          <span className="flabel">Most per move ($)</span>
          <input className="input num" inputMode="decimal" value={most} onChange={(e) => setMost(e.target.value)} disabled={busy} />
        </label>
        <label className="field">
          <span className="flabel">Runs for (weeks)</span>
          <input className="input num" inputMode="numeric" value={weeks} onChange={(e) => setWeeks(e.target.value)} disabled={busy} />
        </label>
        <label className="field">
          <span className="flabel">Name (optional)</span>
          <input className="input" value={name} placeholder="Payday" onChange={(e) => setName(e.target.value)} disabled={busy} />
        </label>
      </div>
      <p className="sm muted">
        {net.savings.testRateBps
          ? `Savings go to a test vault Tint made for testnet. It pays a fixed ${pctRate(net.savings.testRateBps / 10_000)} a year in test money.`
          : `Savings go to the ${net.savings.name} vault, which lends USDG through Morpho${typeof rate === 'number' ? ` and paid ${pctRate(rate)} a year over the last 30 days` : ''}. The rate moves, and the vault can lose money.`}{' '}
        Each move pays the relayer $0.50; parts under {usd(toNumber(smallest, cash))} wait and add up first.
      </p>
      {problem && <p className="sm warn">{problem}</p>}
      <div className="row gap wrap">
        <button className="btn" disabled={busy || !!problem || !relayer} onClick={create}>
          {busy ? 'Creating…' : `Create agent and pay in ${usd(Number(fund) || 0)}`}
        </button>
        <button className="btn ghost" disabled={busy} onClick={onCancel}>
          Cancel
        </button>
      </div>
      {line && busy && <p className="sm muted">{line}</p>}
      {error && <p className="error">{error}</p>}
    </section>
  );
}

function NewSchedule({ net, wallet, session, relayer, prices, nextIndex, onCancel, onDone, choice }) {
  const cash = cashOf(net);
  const stocks = net.assets.filter((a) => !a.cash);
  const [name, setName] = useState('');
  const [picked, setPicked] = useState(() => stocks.slice(0, 2).map((s) => s.address));
  const [perRound, setPerRound] = useState('40');
  const [every, setEvery] = useState(604800);
  const [maxBuy, setMaxBuy] = useState('25');
  const [weeks, setWeeks] = useState('12');
  const [fund, setFund] = useState('160');
  const [takeProfit, setTakeProfit] = useState(2000);
  const [stopLoss, setStopLoss] = useState(0);
  const [busy, setBusy] = useState(false);
  const [line, setLine] = useState(null);
  const [error, setError] = useState(null);

  const amount = parseAmount(perRound, cash);
  const cap = parseAmount(maxBuy, cash);
  const funding = parseAmount(fund, cash);
  const fee = parseUnits('0.5', cash.decimals); // the relayer's flat fee today
  const each = amount && picked.length ? amount / BigInt(picked.length) : null;
  const eachBuy = each != null && cap != null ? (each > cap ? cap : each) : null;
  const have = (wallet.balances()[cash.address.toLowerCase()] ?? 0n);

  const problem = !picked.length
    ? 'Pick at least one stock.'
    : picked.length > 5
      ? 'Pick at most five stocks.'
      : !amount
        ? 'Set how much each round spends.'
        : !cap
          ? 'Set the most per buy.'
          : !Number(weeks) || Number(weeks) <= 0
            ? 'Set how many weeks it runs.'
            : eachBuy * FEE_CAP_BPS < fee * 10_000n
              ? `Each buy would be ${usd(toNumber(eachBuy, cash))}. Make it at least ${usd(toNumber((fee * 10_000n) / FEE_CAP_BPS, cash))} so the $0.50 relayer fee stays under 5%.`
              : !funding
                ? 'Set how much to put in.'
                : funding + fee > have
                  ? `You have ${amt(have, cash)} USDG in your private balance. Add more first.`
                  : null;

  const toggle = (addr) => setPicked((p) => (p.includes(addr) ? p.filter((x) => x !== addr) : [...p, addr]));

  async function create() {
    setBusy(true);
    setError(null);
    try {
      await syncWallet(net, wallet);
      const block = await net.client.getBlock();
      const rules = {
        cash: cash.address,
        stocks: picked,
        maxBuy: cap,
        maxFeeBps: FEE_CAP_BPS,
        endsAt: block.timestamp + BigInt(Math.round(Number(weeks) * 7 * DAY)),
        relayer: relayer.relayer,
      };
      const plan = { amount: amount.toString(), every, slippageBps: 100 };
      if (takeProfit) Object.assign(plan, { takeProfitBps: takeProfit, takeProfitSellBps: 5000 });
      if (stopLoss) plan.stopLossBps = stopLoss;
      const label = name.trim() || `${picked.map((a) => assetOf(net, a).symbol).join(' + ')} ${everyLabel(every).replace('every ', '')}`;
      await fundAgent({ net, wallet, session, relayer, index: nextIndex, rules, plan, name: label, amount: funding, setLine });
      await onDone();
    } catch (e) {
      setError(friendly(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="card pad agent new">
      <div className="card-head">
        <h3>New agent</h3>
        <span className="hint">You can stop it any time and bring everything back</span>
      </div>
      {choice}
      <div className="field">
        <span className="flabel">Stocks it may buy</span>
        <div className="pills">
          {stocks.map((s) => {
            const p = prices[s.address.toLowerCase()];
            return (
              <button key={s.address} className={`pill ${picked.includes(s.address) ? 'on' : ''}`} disabled={busy || p == null} onClick={() => toggle(s.address)}>
                <b className="mono">{s.symbol}</b>
                <span className="num">{p == null ? 'no market' : usd(p)}</span>
              </button>
            );
          })}
        </div>
      </div>
      <div className="form-grid">
        <label className="field">
          <span className="flabel">Each round spends ($)</span>
          <input className="input num" inputMode="decimal" value={perRound} onChange={(e) => setPerRound(e.target.value)} disabled={busy} />
        </label>
        <label className="field">
          <span className="flabel">How often</span>
          <select className="input" value={every} onChange={(e) => setEvery(Number(e.target.value))} disabled={busy}>
            {(net.localKey ? [...EVERY, [60, 'Every minute (test)']] : EVERY).map(([v, l]) => (
              <option key={v} value={v}>
                {l}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span className="flabel">Most per buy ($)</span>
          <input className="input num" inputMode="decimal" value={maxBuy} onChange={(e) => setMaxBuy(e.target.value)} disabled={busy} />
        </label>
        <label className="field">
          <span className="flabel">Runs for (weeks)</span>
          <input className="input num" inputMode="numeric" value={weeks} onChange={(e) => setWeeks(e.target.value)} disabled={busy} />
        </label>
        <label className="field">
          <span className="flabel">Put in now ($)</span>
          <input className="input num" inputMode="decimal" value={fund} onChange={(e) => setFund(e.target.value)} disabled={busy} />
        </label>
        <label className="field">
          <span className="flabel">Name (optional)</span>
          <input className="input" value={name} placeholder="Weekly tech" onChange={(e) => setName(e.target.value)} disabled={busy} />
        </label>
      </div>
      <div className="form-grid">
        <label className="field">
          <span className="flabel">Take profit</span>
          <select className="input" value={takeProfit} onChange={(e) => setTakeProfit(Number(e.target.value))} disabled={busy}>
            {TAKE_PROFIT.map((b) => (
              <option key={b} value={b}>
                {b ? `Sell half when up ${pctOf(b)}` : 'Never sell for profit'}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span className="flabel">Stop loss</span>
          <select className="input" value={stopLoss} onChange={(e) => setStopLoss(Number(e.target.value))} disabled={busy}>
            {STOP_LOSS.map((b) => (
              <option key={b} value={b}>
                {b ? `Sell all when down ${pctOf(b)}` : 'Never sell at a loss'}
              </option>
            ))}
          </select>
        </label>
      </div>
      {(takeProfit || stopLoss) > 0 && (
        <p className="sm muted">
          Measured against what each stock cost the agent, fees included.
          {takeProfit ? ` After a take-profit sale, the next one waits for another ${pctOf(takeProfit)} rise from that sale.` : ''} This is the
          plan, in code: the proof caps buys, not sales.
        </p>
      )}
      {eachBuy != null && !problem && (
        <p className="sm muted">
          Each round: {picked.length} buy{picked.length === 1 ? '' : 's'} of {usd(toNumber(eachBuy, cash))}, each paying the relayer $0.50. The
          money moves from your private balance to the agent’s with a private send (+ $0.50 fee).
        </p>
      )}
      {problem && <p className="sm warn">{problem}</p>}
      <div className="row gap wrap">
        <button className="btn" disabled={busy || !!problem} onClick={create}>
          {busy ? 'Creating…' : `Create agent and put in ${usd(Number(fund) || 0)}`}
        </button>
        <button className="btn ghost" disabled={busy} onClick={onCancel}>
          Cancel
        </button>
      </div>
      {line && busy && <p className="sm muted">{line}</p>}
      {error && <p className="error">{error}</p>}
    </section>
  );
}
