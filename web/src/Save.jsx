import { useEffect, useState } from 'react';
import { SAVINGS_SLIPPAGE_BPS } from '@tint/sdk';
import { cashOf, savingsRateOf } from './chain.js';
import { relayerFee, runAction, syncWallet } from './engine.js';
import { amt, friendly, parseAmount, toNumber, usd } from './format.js';
import { Money } from './parts.jsx';
import { Progress, STAGES } from './Trade.jsx';

export const pctRate = (r) => `${(r * 100).toFixed(1)}%`;

/** What the vault really paid over the last 30 days, as a yearly rate; null while reading, 'none' if unknown. */
export function useSavingsRate(net) {
  const [rate, setRate] = useState(null);
  useEffect(() => {
    let stop = false;
    savingsRateOf(net)
      .then((r) => !stop && setRate(r ?? 'none'))
      .catch(() => !stop && setRate('none'));
    return () => {
      stop = true;
    };
  }, [net]);
  return rate;
}

/** Private savings by hand: USDG into the vault and back, from the private balance. */
export default function Save({ net, wallet, session, balances, synced, relayer, tick, onDone }) {
  const cash = cashOf(net);
  const vault = net.savings;
  const cashHeld = balances[cash.address.toLowerCase()] ?? 0n;
  const shares = balances[vault.address.toLowerCase()] ?? 0n;
  const [tab, setTab] = useState('in');
  const [text, setText] = useState('');
  const [worth, setWorth] = useState(null); // cash value of the shares
  const [fee, setFee] = useState(null); // relayer fee in USDG
  const [run, setRun] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const rate = useSavingsRate(net);

  useEffect(() => {
    let stop = false;
    (shares > 0n ? net.vault.valueOf(shares) : Promise.resolve(0n)).then((v) => !stop && setWorth(v)).catch(() => {});
    return () => {
      stop = true;
    };
  }, [net, shares, tick]);
  useEffect(() => {
    let stop = false;
    if (!relayer) return setFee(0n);
    relayerFee(relayer, cash.address)
      .then((f) => !stop && setFee(f))
      .catch(() => {});
    return () => {
      stop = true;
    };
  }, [relayer, cash]);

  const amount = parseAmount(text, cash);
  const have = tab === 'in' ? cashHeld : worth;
  const max = have == null || fee == null ? null : have > fee ? have - fee : 0n;
  const over = amount != null && max != null && amount > max;

  const step = (stage, d = {}) => setRun((r) => ({ ...r, ...d, stage }));

  async function submit() {
    setBusy(true);
    setError(null);
    try {
      await syncWallet(net, wallet);
      const from = tab === 'in' ? cash : vault;
      const to = tab === 'in' ? vault : cash;
      const f = relayer ? await relayerFee(relayer, from.address) : 0n;
      setRun({ relayed: !!relayer, stage: null });
      const mine = wallet.balances()[from.address.toLowerCase()] ?? 0n;
      let amountIn = tab === 'in' ? amount + f : (await net.vault.sharesFor(amount)) + f;
      // "Max" on the way out means every share, not every share but a rounding crumb
      if (tab === 'out' && (amountIn > mine || amount === max)) amountIn = mine;
      const q = await net.vault.quote(from.address, to.address, amountIn - f);
      const block = await net.client.getBlock();
      const action = wallet.swap({
        assetIn: from.address,
        assetOut: to.address,
        amountIn,
        minOut: (q.amountOut * (10_000n - SAVINGS_SLIPPAGE_BPS)) / 10_000n,
        poolFee: q.fee,
        deadline: block.timestamp + 600n,
        ...(relayer ? { relayer: relayer.relayer, fee: f } : {}),
      });
      await runAction({ net, walletClient: session.walletClient, account: session.account, action, step, relayer });
      await onDone();
      setText('');
    } catch (e) {
      setError(friendly(e));
      setRun((r) => (r ? { ...r, failed: true } : r));
    } finally {
      setBusy(false);
    }
  }

  const pick = (t) => {
    setTab(t);
    setText('');
    setRun(null);
    setError(null);
  };
  const type = (v) => {
    setText(v);
    setRun(null);
    setError(null);
  };

  return (
    <div className="desk">
      <section className="card pad ticket">
        <div className="seg" role="tablist" style={{ gridTemplateColumns: '1fr 1fr' }}>
          {[
            ['in', 'Put in'],
            ['out', 'Take back'],
          ].map(([k, v]) => (
            <button key={k} role="tab" aria-selected={tab === k} className={tab === k ? 'on' : ''} disabled={busy} onClick={() => pick(k)}>
              {v}
            </button>
          ))}
        </div>
        <div className="save-now">
          <span className="flabel">In savings, privately</span>
          <span className="big num">{!synced || worth == null ? '…' : <Money value={toNumber(worth, cash)} />}</span>
        </div>
        <div className="field">
          <div className="field-head">
            <span className="flabel">Amount</span>
            {max != null && (
              <button className="link sm num" disabled={busy} onClick={() => type(String(toNumber(max, cash)))}>
                {tab === 'in' ? 'Private balance' : 'In savings'}: {amt(have, cash)} USDG · Max
              </button>
            )}
          </div>
          <div className="amount">
            <input className="amount-input num" inputMode="decimal" placeholder="0" value={text} onChange={(e) => type(e.target.value)} disabled={busy} />
            <span className="amount-unit mono">USDG</span>
          </div>
          {over && <span className="warn">That is more than you have{fee ? ` after the ${usd(toNumber(fee, cash))} relayer fee` : ''}.</span>}
        </div>
        <p className="sm muted">
          {relayer
            ? `The relayer sends it for ${fee == null ? '…' : usd(toNumber(fee, cash))}, so your wallet stays out of it.`
            : 'No relayer is running, so your wallet sends this and the explorer shows it as the sender.'}
        </p>
        <button className="btn wide" disabled={!synced || busy || !amount || over || max == null} onClick={submit}>
          {busy ? (STAGES[run?.stage] ?? 'Working…') : tab === 'in' ? 'Put into savings' : 'Take back to my balance'}
        </button>
        {run?.stage && <Progress run={run} tab="save" net={net} />}
        {error && <p className="error">{error}</p>}
      </section>
      <VaultNote net={net} rate={rate} relayer={relayer} />
    </div>
  );
}

function VaultNote({ net, rate, relayer }) {
  const test = !!net.savings.testRateBps;
  return (
    <aside className="note">
      <img src="/mascot-cutout.webp" alt="" className="note-mascot" />
      <h3>The vault</h3>
      <div className="kv">
        <span>Name</span>
        <span>{net.savings.name}</span>
      </div>
      <div className="kv">
        <span>{test ? 'Pays, in test money' : 'Paid over the last 30 days'}</span>
        <span className="num">{rate === null ? 'Reading…' : rate === 'none' ? 'Couldn’t read it' : `${pctRate(rate)} a year`}</span>
      </div>
      <p className="muted">
        {test
          ? 'A stand-in Tint made for testnet. It lends to nobody and its rate is fixed. On mainnet, savings would go to a real vault, whose rate moves and which can lose money.'
          : 'The vault lends USDG to borrowers through Morpho. The rate moves every day. The vault can lose money, or be short of cash when you want yours back, and Tint can’t make that good.'}
      </p>
      <p className="fine">
        The explorer sees that an amount went into the vault or came out.{' '}
        {relayer ? 'It doesn’t see whose it is.' : 'With no relayer running, it also sees your wallet as the sender.'}
      </p>
    </aside>
  );
}
