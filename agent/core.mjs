// Nightvault agent core: the same vault logic as nightvault.uk, for a CLI or an MCP server.
// Reads are free. Every write is built, then simulated, and only sent when the caller says so.
// Keys stay on this machine: nothing here sends a key anywhere.
import * as NV from "../src/nv.js";
import { Interface, formatUnits, parseUnits, getAddress, isAddress } from "ethers";

const ERC20 = new Interface(["function approve(address,uint256) returns (bool)", "function allowance(address,address) view returns (uint256)", "function balanceOf(address) view returns (uint256)"]);
export const ZK_SHA256 = {
  "transaction.wasm": "be7738ab3150b83190c4f0160c0b21b339a8f1a98633ea96207972e277031f62",
  "transaction.zkey": "dff23948a522d8d436a6fb2dd210a1cf8e34a31832032c1ab9a2b5cbe7efad02",
};

export function createVault({ cfg, rpc, vaultKey, from, sendTx, snarkjs, zk, log = () => {} }) {
  const pool = new Interface(cfg.poolAbi);
  const key = vaultKey ? NV.fromPrivate(BigInt(vaultKey)) : null;
  const syms = Object.keys(cfg.tokens);
  let tree = null, notes = [];

  // ---- helpers ----
  const tokenOf = (s) => {
    if (isAddress(s)) { const a = getAddress(s); if (!syms.some((k) => getAddress(cfg.tokens[k]) === a)) throw new Error("not a vault token: " + s); return a; }
    const k = syms.find((k) => k.toLowerCase() === String(s).toLowerCase());
    if (!k) throw new Error(`unknown token ${s}. Use one of: ${syms.join(", ")}`);
    return getAddress(cfg.tokens[k]);
  };
  const symOf = (a) => syms.find((k) => getAddress(cfg.tokens[k]) === getAddress(a)) || a;
  const decOf = (a) => (cfg.decimals || {})[symOf(a)] ?? 18;
  const amountOf = (v, tok) => {
    const s = String(v).trim(), d = decOf(tok);
    if (!new RegExp(`^\\d+(\\.\\d{1,${d}})?$`).test(s) || Number(s) <= 0) throw new Error(`amount must be a positive number with at most ${d} decimals`);
    return parseUnits(s, d);
  };
  const fmt = (v, tok) => formatUnits(v, decOf(tok));
  const ethCall = async (to, data) => rpc("eth_call", [{ to, data }, "latest"]);
  const pcall = async (fn, args) => pool.decodeFunctionResult(fn, await ethCall(cfg.pool, pool.encodeFunctionData(fn, args)));
  const needKey = () => { if (!key) throw new Error("no vault key. Set NV_VAULT_KEY or run: nightvault key new"); };
  const needFrom = () => { if (!from) throw new Error("no agent wallet. Set NV_AGENT_KEY (a dedicated wallet, never your main one)"); };
  const self = () => ({ pubkey: key.pubkey, encPub: key.encPub });
  const zkOpts = () => ({ snarkjs, wasm: zk.wasm, zkey: zk.zkey });

  // ---- reads ----
  async function sync() {
    needKey();
    const head = parseInt(await rpc("eth_blockNumber", []), 16);
    const topic = pool.getEvent("NewCommitment").topicHash;
    const logs = await NV.logsIn(rpc, { address: cfg.pool, topics: [topic] }, cfg.deployBlock, head);
    const evs = logs.map((l) => pool.parseLog(l).args).sort((a, b) => Number(a.index - b.index));
    tree = new NV.Tree(); const found = [];
    for (const ev of evs) {
      tree.insert(ev.commitment);
      const n = NV.tryDecrypt(ev.encryptedOutput, key, ev.commitment);
      if (n && n.amount > 0n) found.push({ note: n, index: Number(ev.index) });
    }
    notes = [];
    for (const f of found) {
      const nf = NV.nullifierOf(f.note, f.index, key.priv);
      const spent = await ethCall(cfg.pool, pool.encodeFunctionData("nullifierSpent", ["0x" + nf.toString(16).padStart(64, "0")]));
      if (BigInt(spent) === 0n) notes.push(f);
    }
    return { block: head, notesInVault: evs.length };
  }
  const mine = (tok) => notes.filter((f) => f.note.token === BigInt(tok)).sort((a, b) => (b.note.amount > a.note.amount ? 1 : -1));
  function pick(tok, need) {
    const m = mine(tok), top = m.slice(0, 2), have = top.reduce((s, f) => s + f.note.amount, 0n);
    if (have < need) {
      const all = m.reduce((s, f) => s + f.note.amount, 0n);
      throw new Error(all >= need ? "balance is split across too many notes: send to your own vault address first to merge" : `not enough shielded ${symOf(tok)}`);
    }
    return { inputs: top.map((f) => ({ note: f.note, index: f.index, key })), change: have - need };
  }

  async function status() {
    const head = parseInt(await rpc("eth_blockNumber", []), 16);
    return { network: cfg.chainId === 4663 ? "Robinhood Chain mainnet" : `chain ${cfg.chainId}`, chainId: cfg.chainId, block: head, pool: cfg.pool, perpEngine: cfg.perp?.engine || null, tokens: syms };
  }
  async function pairs() {
    const n = Number((await pcall("pairCount", []))[0]); const out = [];
    for (let i = 0; i < n; i++) {
      const id = (await pcall("pairIds", [i]))[0], p = await pcall("pairs", [id]);
      out.push({ id, t0: getAddress(p[0]), t1: getAddress(p[1]), r0: p[2], r1: p[3], total: p[4] });
    }
    return out;
  }
  async function pools() {
    return (await pairs()).map((p) => ({ pair: `${symOf(p.t0)}/${symOf(p.t1)}`, reserves: { [symOf(p.t0)]: fmt(p.r0, p.t0), [symOf(p.t1)]: fmt(p.r1, p.t1) }, empty: p.total === 0n }));
  }
  async function quote(fromTok, toTok, amount) {
    const a = tokenOf(fromTok), b = tokenOf(toTok), amt = amountOf(amount, a);
    const p = (await pairs()).find((p) => (p.t0 === a && p.t1 === b) || (p.t0 === b && p.t1 === a));
    if (!p) throw new Error(`no pool for ${symOf(a)}/${symOf(b)}`);
    if (p.total === 0n) throw new Error(`the ${symOf(p.t0)}/${symOf(p.t1)} pool is empty`);
    const out = (await pcall("quote", [a, b, amt]))[0];
    return { from: symOf(a), to: symOf(b), amountIn: fmt(amt, a), amountOut: fmt(out, b), feeBps: Number(NV.FEE_BPS) };
  }
  async function balance() {
    const s = await sync(); const out = {};
    for (const k of syms) { const m = mine(cfg.tokens[k]); out[k] = { shielded: fmt(m.reduce((t, f) => t + f.note.amount, 0n), cfg.tokens[k]), notes: m.length }; }
    return { vaultAddress: key.address, block: s.block, balances: out };
  }
  async function risk() {
    const b = await balance(), ps = await pools(), flags = [];
    for (const [k, v] of Object.entries(b.balances)) if (v.notes > 2) flags.push(`${k} is split across ${v.notes} notes; one action can spend at most two. Send to your own vault address to merge.`);
    const empty = ps.filter((p) => p.empty).map((p) => p.pair);
    if (empty.length) flags.push(`empty pools (swap not possible yet): ${empty.join(", ")}`);
    return { balances: b.balances, pools: ps, flags, note: "Read-only check. Not financial advice." };
  }

  // ---- writes: plan → simulate → (send only when asked) ----
  async function proofStep(args, label) {
    log(`building the private proof for ${label}…`);
    const tx = await NV.prepareTx({ tree, ...args, ...zkOpts() });
    return { label, to: cfg.pool, data: pool.encodeFunctionData("transact", [tx.proof, tx.ext]) };
  }
  async function plan(kind, a) {
    needKey(); await sync();
    if (kind === "shield") {
      needFrom();
      const tok = tokenOf(a.token), amt = amountOf(a.amount, tok);
      const bal = BigInt(await ethCall(tok, ERC20.encodeFunctionData("balanceOf", [from])));
      if (bal < amt) throw new Error(`the agent wallet holds ${fmt(bal, tok)} ${symOf(tok)}, less than ${fmt(amt, tok)}`);
      if (pool.getFunction("depositCap")) {
        const cap = BigInt(await ethCall(cfg.pool, pool.encodeFunctionData("depositCap", [tok])));
        const held = BigInt(await ethCall(tok, ERC20.encodeFunctionData("balanceOf", [cfg.pool])));
        if (cap > 0n && held + amt > cap) throw new Error("this would put the vault above its deposit cap for this token; try a smaller amount");
      }
      const steps = [];
      const allow = BigInt(await ethCall(tok, ERC20.encodeFunctionData("allowance", [from, cfg.pool])));
      if (allow !== amt) steps.push({ label: `approve exactly ${fmt(amt, tok)} ${symOf(tok)}`, to: tok, data: ERC20.encodeFunctionData("approve", [cfg.pool, amt]) });
      steps.push(await proofStep({ token: BigInt(tok), outputs: [{ ...self(), amount: amt }], extAmount: amt }, "shield"));
      return { kind, summary: `shield ${fmt(amt, tok)} ${symOf(tok)} from the agent wallet into the vault (public: wallet, token, amount)`, steps };
    }
    if (kind === "send") {
      const tok = tokenOf(a.token), amt = amountOf(a.amount, tok), to = NV.parseAddress(String(a.to || "").trim());
      const { inputs, change } = pick(tok, amt);
      return { kind, summary: `private send of ${fmt(amt, tok)} ${symOf(tok)} to ${a.to.slice(0, 12)}… (sender, recipient and amount stay sealed)`,
        steps: [await proofStep({ token: BigInt(tok), inputs, outputs: [{ ...to, amount: amt }, { ...self(), amount: change }], extAmount: 0n }, "private send")] };
    }
    if (kind === "withdraw") {
      const tok = tokenOf(a.token), amt = amountOf(a.amount, tok);
      if (!isAddress(a.to)) throw new Error("withdraw needs a 0x address to receive the tokens");
      const { inputs, change } = pick(tok, amt);
      return { kind, summary: `withdraw ${fmt(amt, tok)} ${symOf(tok)} to ${getAddress(a.to)} (public: receiving wallet, token, amount)`,
        steps: [await proofStep({ token: BigInt(tok), inputs, outputs: [{ ...self(), amount: change }], extAmount: -amt, recipient: getAddress(a.to) }, "withdraw")] };
    }
    if (kind === "swap") {
      const tin = tokenOf(a.from), tout = tokenOf(a.to), amt = amountOf(a.amount, tin);
      const slip = BigInt(Math.round(Number(a.slippage ?? 1) * 100));
      if (slip < 0n || slip > 500n) throw new Error("slippage must be between 0 and 5 (%)");
      const q = await quote(symOf(tin), symOf(tout), a.amount);
      const out = parseUnits(q.amountOut, decOf(tout)), minOut = (out * (10000n - slip)) / 10000n;
      if (minOut === 0n) throw new Error("amount too small for this pool");
      const { inputs } = pick(tin, amt);
      log("building two private proofs for the swap…");
      const sw = await NV.prepareSwap({ tree, tokenIn: BigInt(tin), tokenOut: BigInt(tout), inputs, amountIn: amt, minOut, me: self(), ...zkOpts() });
      return { kind, summary: `private swap ${fmt(amt, tin)} ${symOf(tin)} → at least ${fmt(minOut, tout)} ${symOf(tout)} (public: tokens and amounts; sealed: who)`,
        steps: [{ label: "private swap", to: cfg.pool, data: pool.encodeFunctionData("swap", [sw.proofIn, sw.proofOut, sw.ext]) }] };
    }
    throw new Error("unknown action " + kind);
  }
  // Simulate each step with eth_estimateGas. A step that needs the one before it on chain
  // (shield right after approve) is marked "after previous step".
  async function simulate(p) {
    const sim = from || "0x000000000000000000000000000000000000dEaD";
    const out = [];
    for (let i = 0; i < p.steps.length; i++) {
      const s = p.steps[i];
      if (i > 0 && p.steps[0].label.startsWith("approve")) { out.push({ step: s.label, ok: null, note: "checked after the approve is on chain" }); continue; }
      try { const g = await rpc("eth_estimateGas", [{ from: sim, to: s.to, data: s.data }]); out.push({ step: s.label, ok: true, gas: parseInt(g, 16) }); }
      catch (e) { out.push({ step: s.label, ok: false, error: String(e.message || e).slice(0, 300) }); }
    }
    return out;
  }
  async function execute(p) {
    needFrom(); if (!sendTx) throw new Error("no signer");
    const done = [];
    for (let i = 0; i < p.steps.length; i++) {
      const s = p.steps[i];
      const g = await rpc("eth_estimateGas", [{ from, to: s.to, data: s.data }]); // re-simulate right before each send
      log(`simulation ok for ${s.label}, sending…`);
      const hash = await sendTx({ to: s.to, data: s.data, gas: BigInt(Math.ceil(parseInt(g, 16) * 1.2)) });
      done.push({ step: s.label, tx: hash });
    }
    return done;
  }
  return { status, pools, quote, balance, risk, plan, simulate, execute, address: () => (needKey(), key.address), symOf, tokenOf };
}

// A signer for a dedicated agent wallet. The key is used only on this machine.
export async function walletSender({ rpc, wallet, chainId }) {
  const wait = async (hash) => { for (let i = 0; i < 120; i++) { const r = await rpc("eth_getTransactionReceipt", [hash]); if (r) { if (r.status !== "0x1") throw new Error("transaction failed on chain: " + hash); return; } await new Promise((r) => setTimeout(r, 1500)); } throw new Error("no receipt yet for " + hash); };
  return async ({ to, data, gas }) => {
    const nonce = parseInt(await rpc("eth_getTransactionCount", [wallet.address, "pending"]), 16);
    const gasPrice = BigInt(await rpc("eth_gasPrice", []));
    const raw = await wallet.signTransaction({ type: 2, chainId, nonce, to, data, gasLimit: gas, maxFeePerGas: gasPrice * 2n, maxPriorityFeePerGas: gasPrice / 10n || 1n, value: 0n });
    const hash = await rpc("eth_sendRawTransaction", [raw]);
    await wait(hash);
    return hash;
  };
}
