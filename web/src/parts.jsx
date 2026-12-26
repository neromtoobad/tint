import { useState } from 'react';
import { encodeAddress, exportViewingKey, isMoneyPlan, stocksOf } from '@tint/sdk';
import { assetOf, cashOf } from './chain.js';
import { amt, short, toNumber, usd } from './format.js';
import { LineChart, balanceSeries } from './chart.jsx';
import * as I from './icons.jsx';

function rows(net, balances, prices) {
  return Object.entries(balances)
    .map(([addr, value]) => {
      const asset = assetOf(net, addr);
      if (!asset) return null;
      const price = prices[addr];
      return { asset, value, price, usd: price == null ? null : toNumber(value, asset) * price };
    })
    .filter(Boolean)
    .sort((a, b) => (b.usd ?? 0) - (a.usd ?? 0));
}

export function Money({ value, className = '' }) {
  if (value == null) return <span className={className}>—</span>;
  const [whole, cents] = usd(value).split('.');
  return (
    <span className={`money num ${className}`}>
      {whole}
      {cents != null && <span className="cents">.{cents}</span>}
    </span>
  );
}

export function BalanceCard({ net, balances, prices, synced, error, viewOnly, onGo, history }) {
  const list = rows(net, balances, prices);
  const total = list.reduce((s, r) => s + (r.usd ?? 0), 0);
  const unpriced = list.some((r) => r.usd == null);
  const stocks = list.filter((r) => !r.asset.cash && !r.asset.savings).length;
  const saving = list.some((r) => r.asset.savings);
  const series = synced ? balanceSeries(net, history ?? [], balances, prices) : null;
  return (
    <section className="lens">
      <div className="lens-head">
        <span className="label">Private balance</span>
        <span className="badge">
          <I.EyeOff width={13} height={13} /> Only you can read this
        </span>
      </div>
      <div className="lens-total">{synced ? <Money value={total} /> : <span className="reading">Reading the pool…</span>}</div>
      <p className="lens-sub">
        {!synced
          ? 'Rebuilding your balance from the pool’s events on this device.'
          : `${stocks} stock${stocks === 1 ? '' : 's'}${saving ? ', savings' : ''} and USDG · ${viewOnly ? 'seen through a viewing key' : 'on chain it’s only encrypted notes'}`}
        {unpriced && ' · some holdings have no market price yet'}
      </p>
      {error && <p className="lens-error">Couldn’t reach the network: {error}</p>}
      {series && series.values.length > 2 ? (
        <div className="lens-chart">
          <LineChart values={series.values} marks={series.marks} height={170} step />
          <span className="chart-note mono">After each step, at today’s prices{series.marks.length ? ' · dots are trades' : ''}</span>
        </div>
      ) : (
        synced && <div className="lens-chart empty mono">Your chart starts with your first few steps.</div>
      )}
      {onGo && !viewOnly && (
        <div className="lens-actions">
          <button className="btn light" onClick={() => onGo('trade', 'buy')}>
            Buy a stock
          </button>
          <button className="btn glass" onClick={() => onGo('move', 'add')}>
            Add money
          </button>
          {net.savings && (
            <button className="btn glass" onClick={() => onGo('save')}>
              Save
            </button>
          )}
          <button className="btn glass" onClick={() => onGo('move', 'send')}>
            Send
          </button>
          <button className="btn glass" onClick={() => onGo('agents')}>
            New agent
          </button>
        </div>
      )}
    </section>
  );
}

const HUES = ['#3b4a8a', '#1f6a5a', '#8a5a1e', '#8f2b2b', '#4b3a7a', '#2f5f8f', '#6a4a2a', '#2c5a3a'];
const hueOf = (sym = '') => HUES[[...sym].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7) % HUES.length];

// Company marks from Simple Icons (CC0), in /logos; each sits on its brand colour.
// A stock with no mark here (SPY) keeps the lettered disc.
const LOGOS = {
  TSLA: { bg: '#cc0000' },
  AMZN: { bg: '#232f3e', fg: '#ff9900' },
  AMD: { bg: '#ed1c24' },
  PLTR: { bg: '#ffffff', fg: '#101113' },
  NFLX: { bg: '#000000', fg: '#e50914' },
  NVDA: { bg: '#76b900' },
  META: { bg: '#0467df' },
  GOOGL: { bg: '#ffffff', fg: '#4285f4' },
};
const logoOf = (sym = '') => {
  const key = sym.toUpperCase().replace(/[^A-Z]/g, '');
  return LOGOS[key] ? { key, ...LOGOS[key] } : null;
};

export function Ticker({ asset }) {
  if (asset?.cash) return <span className="ticker mono cash">$</span>;
  if (asset?.savings)
    return (
      <span className="ticker save" role="img" aria-label="Savings">
        <I.Save width={18} height={18} />
      </span>
    );
  const logo = logoOf(asset?.symbol);
  if (logo) {
    const mark = `url(/logos/${logo.key}.svg)`;
    return (
      <span className="ticker logo" style={{ background: logo.bg }} role="img" aria-label={asset.symbol}>
        <i style={{ background: logo.fg ?? '#fff', WebkitMaskImage: mark, maskImage: mark }} />
      </span>
    );
  }
  return (
    <span className="ticker mono" style={{ background: hueOf(asset?.symbol) }}>
      {asset?.symbol?.slice(0, 4)}
    </span>
  );
}

/** The listed stocks with their live Uniswap price. */
export function Markets({ net, prices, balances, on, onPick, disabled }) {
  const stocks = net.assets.filter((a) => !a.cash);
  return (
    <section className="card pad markets">
      <div className="card-head">
        <h3>Markets</h3>
        <span className="label">{net.testPools ? 'Live · test pools' : 'Live · Uniswap'}</span>
      </div>
      <div className="mkt-list">
        {stocks.map((s) => {
          const p = prices[s.address.toLowerCase()];
          const mine = balances?.[s.address.toLowerCase()] ?? 0n;
          const Tag = onPick ? 'button' : 'div';
          return (
            <Tag key={s.address} className={`mkt ${on === s.address ? 'on' : ''}`} disabled={onPick ? disabled || p == null : undefined} onClick={onPick ? () => onPick(s.address) : undefined}>
              <Ticker asset={s} />
              <span className="grow">
                <b>{s.symbol}</b>
                <small>{mine > 0n ? `You hold ${amt(mine, s)}` : s.name}</small>
              </span>
              <span className="mkt-px num mono">{p == null ? '—' : p.toFixed(2)}</span>
            </Tag>
          );
        })}
      </div>
    </section>
  );
}

export function Holdings({ net, balances, prices, synced }) {
  const list = rows(net, balances, prices);
  return (
    <section className="card pad">
      <div className="card-head">
        <h3>Holdings</h3>
        <span className="label">Private</span>
      </div>
      {!synced ? (
        <p className="muted">Reading the pool…</p>
      ) : !list.length ? (
        <p className="muted">Nothing here yet. Add USDG to start, then buy a stock with it.</p>
      ) : (
        <div className="table">
          {list.map(({ asset, value, price, usd: v }) => (
            <div className="tr" key={asset.address}>
              <Ticker asset={asset} />
              <span className="grow">
                <b>{asset.cash ? 'USDG' : asset.savings ? 'Savings' : asset.symbol}</b>
                <span className="muted sm num">
                  {asset.cash || asset.savings ? asset.name : `${amt(value, asset)} shares${price != null ? ` · ${usd(price)}` : ''}`}
                </span>
              </span>
              <Money value={v} className="right" />
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

// What someone watching the chain learns about this account, next to what you see.
export function Explorer({ relayer, onGo }) {
  const rows = [
    ['Your balance', 'Hidden'],
    ['What you hold', 'Hidden'],
    ['Who you pay', 'Hidden'],
    ['Who sent your trades', relayer ? 'The relayer' : 'Your wallet'],
    ['Money you add', 'Your wallet and the amount'],
  ];
  return (
    <section className="card pad">
      <div className="card-head">
        <h3>What the explorer sees</h3>
        {onGo && (
          <button className="link sm" onClick={() => onGo('privacy')}>
            Details
          </button>
        )}
      </div>
      <div className="table">
        {rows.map(([what, seen]) => (
          <div className="tr" key={what}>
            <span className="grow">{what}</span>
            {seen === 'Hidden' ? (
              <span className="seen dots" aria-label="Hidden">
                ••••••
              </span>
            ) : (
              <span className={`seen ${seen === 'The relayer' ? 'hidden' : ''}`}>{seen}</span>
            )}
          </div>
        ))}
      </div>
    </section>
  );
}

function describe(net, h) {
  if (h.type === 'swap') {
    const inA = assetOf(net, h.assetIn);
    const outA = assetOf(net, h.assetOut);
    if (!inA || !outA) return { title: 'Trade', detail: '' };
    if (outA.savings) return { title: 'Put into savings', detail: `${amt(h.amountSold, inA)} USDG` };
    if (inA.savings) return { title: 'Took back from savings', detail: `${amt(h.amountOut, outA)} USDG` };
    if (inA.cash) return { title: `Bought ${outA.symbol}`, detail: `${amt(h.amountOut, outA)} for ${amt(h.amountSold, inA)} USDG` };
    return { title: `Sold ${inA.symbol}`, detail: `${amt(h.amountSold, inA)} for ${amt(h.amountOut, outA)} USDG` };
  }
  const a = h.asset && assetOf(net, h.asset);
  const q = a ? `${amt(h.amount, a)} ${a.savings ? 'savings shares' : a.symbol}` : '';
  if (h.type === 'deposit') return { title: 'Added', detail: q };
  if (h.type === 'withdraw') return { title: 'Took out', detail: q };
  if (h.type === 'send') return { title: 'Sent privately', detail: q };
  if (h.type === 'fund-agent') return { title: `Funded agent “${h.name ?? h.agent + 1}”`, detail: q };
  if (h.type === 'receive') return { title: 'Received privately', detail: q };
  return { title: 'Combined notes', detail: q };
}

const KIND_ICON = {
  swap: <I.Trade width={16} height={16} />,
  deposit: <I.ArrowDown width={16} height={16} />,
  receive: <I.ArrowDown width={16} height={16} />,
  withdraw: <I.ArrowUpRight width={16} height={16} />,
  send: <I.ArrowUpRight width={16} height={16} />,
  'fund-agent': <I.Agent width={16} height={16} />,
};

export function Activity({ net, history, synced }) {
  return (
    <section className="card pad">
      <div className="card-head">
        <h3>Activity</h3>
        <span className="label">Only you see this list</span>
      </div>
      {!synced ? (
        <p className="muted">Reading the pool…</p>
      ) : !history.length ? (
        <p className="muted">No activity yet.</p>
      ) : (
        <div className="table">
          {history.slice(0, 12).map((h) => {
            const d = describe(net, h);
            return (
              <div className="tr" key={h.tx + h.type}>
                <span className={`kind ${h.type}`}>{KIND_ICON[h.type] ?? <I.Move width={16} height={16} />}</span>
                <span className="grow">
                  <b>{d.title}</b>
                  <span className="muted sm num">{d.detail}</span>
                </span>
                <span className="mono xs muted right" title={h.tx}>
                  {net.explorer ? (
                    <a href={`${net.explorer}/tx/${h.tx}`} target="_blank" rel="noreferrer">
                      {short(h.tx)}
                    </a>
                  ) : (
                    short(h.tx)
                  )}
                </span>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}

export function Visibility({ relayer, savings }) {
  const by = relayer ? 'sent by the relayer, not your wallet' : 'with your wallet as the sender';
  const lines = [
    ['Add money', 'Your wallet address and the amount. This step always comes from your wallet.'],
    ['Hold', 'Nothing. Balances and holdings are never on chain.'],
    ['Buy or sell', `The pair and the size, ${by}.`],
    ...(savings ? [['Save', `That an amount went into the savings vault or came out, ${by}. Not whose it is.`]] : []),
    ['Send to a Tint user', `That a transfer happened${relayer ? ' and which token paid the fee' : ''}, ${by}. Not the amount or who got it.`],
    ['Take out', `The receiving address and the amount, ${by}.`],
  ];
  return (
    <section className="card pad">
      <div className="card-head">
        <h3>What others can see</h3>
        <span className={`state ${relayer ? 'on' : ''}`}>{relayer ? 'Relayer on' : 'No relayer'}</span>
      </div>
      <div className="table">
        {lines.map(([what, seen]) => (
          <div className="tr top" key={what}>
            <span className="grow">
              <b>{what}</b>
              <span className="muted sm">{seen}</span>
            </span>
          </div>
        ))}
      </div>
      <p className="fine">
        {relayer
          ? 'The relayer sees your IP address and the transaction, never your keys. Take out to an address you have never used, or the link comes back through it.'
          : 'Start the relayer (relayer/) so trades and take-outs stop pointing back to your address.'}
      </p>
    </section>
  );
}

export function Keys({ keys }) {
  const [copied, setCopied] = useState(null);
  const tintAddress = encodeAddress(keys.owner, keys.viewPublic);
  const copy = async (what, text) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(what);
      setTimeout(() => setCopied(null), 1600);
    } catch {
      setCopied('failed');
    }
  };
  return (
    <section className="card pad">
      <div className="card-head">
        <h3>Your keys</h3>
      </div>
      <div className="keyrow">
        <div className="grow">
          <b>Tint address</b>
          <span className="muted sm">Give this to people who want to pay you privately.</span>
          <code className="mono">{short(tintAddress, 14, 8)}</code>
        </div>
        <button className="btn ghost sm" onClick={() => copy('addr', tintAddress)}>
          {copied === 'addr' ? <I.Check width={16} height={16} /> : <I.Copy width={16} height={16} />} {copied === 'addr' ? 'Copied' : 'Copy'}
        </button>
      </div>
      <div className="keyrow">
        <div className="grow">
          <b>Viewing key</b>
          <span className="muted sm">Shows your balance and history, and can’t move anything. For an accountant or auditor.</span>
        </div>
        <button className="btn ghost sm" onClick={() => copy('view', exportViewingKey(keys))}>
          {copied === 'view' ? <I.Check width={16} height={16} /> : <I.Copy width={16} height={16} />} {copied === 'view' ? 'Copied' : 'Copy'}
        </button>
      </div>
    </section>
  );
}

const EVERY = { 604800: 'a week', 86400: 'a day', 3600: 'an hour' };

/** The agents this account made, from their memos: what each may buy and its plan. */
export function AgentsGlance({ net, wallet, synced, tick, onGo }) {
  const agents = synced ? wallet.agents() : [];
  const cash = cashOf(net);
  return (
    <section className="card pad">
      <div className="card-head">
        <h3>Agents</h3>
        {onGo && (
          <button className="link sm" onClick={() => onGo('agents')}>
            {agents.length ? 'Manage' : 'New agent'}
          </button>
        )}
      </div>
      {!synced ? (
        <p className="muted sm">Reading the pool…</p>
      ) : !agents.length ? (
        <div className="glance-empty">
          <img src="/agent-mid.webp" alt="" />
          <p className="muted sm">{net.savings
              ? 'An agent splits every payment between ready cash, savings and stocks, inside rules a proof checks. It can’t take money out.'
              : 'An agent buys stocks for you on a schedule, inside rules a proof checks on every trade. It can’t take money out.'}
          </p>
        </div>
      ) : (
        <div className="table">
          {agents.map((m) => {
            const money = isMoneyPlan(m.plan);
            const syms = stocksOf(m.rules, m.plan)
              .map((a) => assetOf(net, '0x' + a.toString(16).padStart(40, '0'))?.symbol)
              .filter(Boolean);
            const sells = Number(m.plan.takeProfitBps) || Number(m.plan.stopLossBps);
            return (
              <div className="tr" key={m.index}>
                <img src="/agent-mid.webp" alt="" className="glance-face" />
                <span className="grow">
                  <b>{m.name || `Agent ${m.index + 1}`}</b>
                  <span className="muted sm num">
                    {money
                      ? [
                          m.plan.split.save && `${m.plan.split.save / 100}% saved`,
                          m.plan.split.stocks && `${m.plan.split.stocks / 100}% stocks`,
                          m.plan.interest === 'stocks' && `interest buys ${syms.length === 1 ? syms[0] : 'stocks'}`,
                        ]
                          .filter(Boolean)
                          .join(' · ')
                      : `${usd(Number(m.plan.amount) / 10 ** cash.decimals)} ${EVERY[Number(m.plan.every)] ?? 'a round'} · ${syms.join(' · ')}`}
                  </span>
                </span>
                <span className={`state ${Number(m.rules.endsAt) * 1000 > Date.now() ? 'on' : ''}`}>{money ? 'Splits payments' : sells ? 'Buys and sells' : 'Buys'}</span>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}

/** The Portfolio desk: markets and holdings, the balance and activity, agents and what the explorer sees. */
export function Desk({ net, wallet, balances, prices, synced, relayer, history, syncError, session, tick, onGo }) {
  return (
    <div className="desk3">
      <div className="col">
        <Markets net={net} prices={prices} balances={balances} onPick={onGo ? () => onGo('trade', 'buy') : null} />
        <Holdings net={net} balances={balances} prices={prices} synced={synced} />
      </div>
      <div className="col">
        <BalanceCard net={net} balances={balances} prices={prices} synced={synced} error={syncError} viewOnly={session.viewOnly} onGo={onGo} history={history} />
        <Activity net={net} history={history} synced={synced} />
      </div>
      <div className="col">
        <AgentsGlance net={net} wallet={wallet} synced={synced} tick={tick} onGo={onGo} />
        <Explorer relayer={relayer} onGo={onGo} />
      </div>
    </div>
  );
}
