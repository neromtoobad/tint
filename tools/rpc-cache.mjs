#!/usr/bin/env node
// A read-through cache between a local fork and the public RPC.
//
// Anvil and forge fetch chain state one slot at a time, and the public RPC only
// keeps about ten minutes of it. On a slow connection a fork can take minutes to
// answer a quote and go stale halfway through a run. This pins one block, loads
// every slot earlier runs asked for in parallel, and keeps the values on disk.
//
//   node tools/rpc-cache.mjs            pin the latest block (or BLOCK=n), then serve on :8546
//   anvil --fork-url http://127.0.0.1:8546 --fork-block-number <n> --chain-id 31337
//
// Files live in tools/.rpc-cache (gitignored). Reads only; it never sends a transaction.
import { createServer } from 'node:http';
import https from 'node:https';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const UP = process.env.FORK_URL ?? 'https://rpc.mainnet.chain.robinhood.com';
const PORT = Number(process.env.PORT ?? 8546);
const DIR = fileURLToPath(new URL('./.rpc-cache/', import.meta.url));
mkdirSync(DIR, { recursive: true });
const load = (f, d) => (existsSync(DIR + f) ? JSON.parse(readFileSync(DIR + f)) : d);

// State reads at a fixed block never change. The block is always the last param.
const STATE = new Set(['eth_getStorageAt', 'eth_getCode', 'eth_getBalance', 'eth_getTransactionCount']);
const keyOf = (method, params) => JSON.stringify([method, ...params.slice(0, -1).map((p) => String(p).toLowerCase())]);

// Two connections, kept open: opening one is the slow part, and the RPC drops clients that open many.
const agent = new https.Agent({ keepAlive: true, maxSockets: 2 });
const send = (text) =>
  new Promise((ok, fail) => {
    const req = https.request(UP, { method: 'POST', agent, headers: { 'content-type': 'application/json' } }, (res) => {
      let b = '';
      res.on('data', (d) => (b += d));
      res.on('end', () => (res.statusCode === 200 ? ok(b) : fail(new Error(`http ${res.statusCode}`))));
      res.on('error', fail);
    });
    req.setTimeout(8000, () => req.destroy(new Error('the RPC took too long')));
    req.on('error', fail);
    req.end(text);
  });
async function post(body) {
  for (let i = 0; ; i++) {
    try {
      return JSON.parse(await send(JSON.stringify(body)));
    } catch (e) {
      if (i >= 5) throw e;
      await new Promise((r) => setTimeout(r, 200 * 2 ** i));
    }
  }
}

const known = new Set(load('keys.json', [])); // every state read any run has made
const block = BigInt(process.env.BLOCK ?? (await post({ jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] })).result);
const tag = `0x${block.toString(16)}`;
const head = (await post({ jsonrpc: '2.0', id: 1, method: 'eth_getBlockByNumber', params: [tag, false] })).result;
if (!head) throw new Error(`the RPC has no block ${block}`);
// forge names the block by number, anvil by hash
const pinned = (p) => p?.blockHash === head.hash || (typeof p === 'string' && p.startsWith('0x') && BigInt(p) === block);
// Contract code is most of the download and doesn't change, so it carries over from block to block.
const isCode = (k) => k.startsWith('["eth_getCode"');
const values = new Map([...Object.entries(load('code.json', {})), ...Object.entries(load(`${block}.json`, {}))]);

let dirty = false;
function save() {
  if (!dirty) return;
  dirty = false;
  writeFileSync(`${DIR}keys.json`, JSON.stringify([...known]));
  writeFileSync(`${DIR}code.json`, JSON.stringify(Object.fromEntries([...values].filter(([k, v]) => isCode(k) && v !== '0x'))));
  writeFileSync(`${DIR}${block}.json`, JSON.stringify(Object.fromEntries([...values].filter(([k]) => !isCode(k)))));
}
setInterval(save, 2000);
for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => (save(), process.exit(0)));

// Load everything earlier runs needed, many reads per request.
const t = Date.now();
const todo = [...known].filter((k) => !values.has(k));
const chunks = [];
while (todo.length) chunks.push(todo.splice(0, 40));
let missed = 0;
await Promise.all(
  Array.from({ length: 2 }, async () => {
    for (let c; (c = chunks.pop()); ) {
      const batch = c.map((k, id) => {
        const [method, ...params] = JSON.parse(k);
        return { jsonrpc: '2.0', id, method, params: [...params, tag] };
      });
      const out = await post(batch).catch(() => []);
      const got = new Map((Array.isArray(out) ? out : []).map((r) => [r.id, r.result]));
      c.forEach((k, id) => (got.get(id) != null ? values.set(k, got.get(id)) : missed++));
    }
  }),
);
dirty = true;
save();

// Misses that arrive together go out as one request: the RPC drops many connections at once, but takes batches.
let queue = [];
let sending = 0;
const upstream = (method, params) =>
  new Promise((ok, fail) => {
    queue.push({ method, params, ok, fail });
    setTimeout(flush, 5);
  });
async function flush() {
  if (!queue.length || sending >= 2) return;
  const now = queue.splice(0, 50);
  sending++;
  try {
    const out = await post(now.map(({ method, params }, id) => ({ jsonrpc: '2.0', id, method, params })));
    const got = new Map((Array.isArray(out) ? out : []).map((x) => [x.id, x]));
    now.forEach((q, id) => (got.has(id) ? q.ok(got.get(id)) : q.fail(new Error(out?.error?.message ?? 'no answer from the RPC'))));
  } catch (e) {
    now.forEach((q) => q.fail(e));
  } finally {
    sending--;
    flush();
  }
}

const flying = new Map();
const unsupported = new Map(); // anvil tries a few methods this RPC doesn't have
let asked = 0;
async function answer({ id, method, params = [] }) {
  if (unsupported.has(method)) return { ...unsupported.get(method), id };
  if (method === 'eth_getBlockByNumber' && pinned(params[0]) && !params[1]) return { jsonrpc: '2.0', id, result: head };
  if (!STATE.has(method) || !pinned(params.at(-1))) {
    const out = await upstream(method, params);
    if (out.error?.code === -32601) unsupported.set(method, out);
    return { ...out, id };
  }
  const k = keyOf(method, params);
  if (!known.has(k)) dirty = known.add(k) && true;
  if (values.has(k)) return { jsonrpc: '2.0', id, result: values.get(k) };
  asked++;
  if (!flying.has(k)) flying.set(k, upstream(method, [...params.slice(0, -1), tag]).finally(() => flying.delete(k)));
  const out = await flying.get(k);
  if (out.result != null) dirty = values.set(k, out.result) && true;
  return { ...out, id };
}

createServer((req, res) => {
  let body = '';
  req.on('data', (d) => (body += d));
  req.on('end', async () => {
    if (req.method === 'GET') return res.end(JSON.stringify({ block: Number(block), values: values.size, asked }));
    const q = JSON.parse(body);
    const one = (r) => answer(r).catch((e) => ({ jsonrpc: '2.0', id: r.id, error: { code: -32000, message: e.message } }));
    const out = JSON.stringify(await (Array.isArray(q) ? Promise.all(q.map(one)) : one(q)));
    res.setHeader('content-type', 'application/json');
    res.end(out);
  });
}).listen(PORT, '127.0.0.1', () => console.log(`block ${block}: ${values.size} reads ready in ${((Date.now() - t) / 1000).toFixed(0)}s${missed ? `, ${missed} missed` : ''}, serving on :${PORT}`));
