// Nightvault shielded notes: keys, notes, encryption, Merkle tree, proof inputs.
// Works in the browser and in Node. Private keys never leave the device.
import { poseidon1, poseidon2, poseidon3, poseidon4 } from "poseidon-lite";
import nacl from "tweetnacl";
import { keccak256, toUtf8Bytes, AbiCoder, getBytes, hexlify, zeroPadValue, toBeHex } from "ethers";

export const FIELD = 21888242871839275222246405745257275088548364400416034343698204186575808495617n;
export const LEVELS = 20;
export const ZERO = BigInt(keccak256(toUtf8Bytes("nightvault"))) % FIELD;
if (FIELD !== 21888242871839275222246405745257275088548364400416034343698204186575808495617n) throw new Error("field");

const PF = [null, poseidon1, poseidon2, poseidon3, poseidon4];
export async function init() { return true; }
export function H(...xs) { return PF[xs.length](xs.map((x) => BigInt(x))); }

const rand = () => BigInt(hexlify(nacl.randomBytes(31)));
const hex32 = (x) => zeroPadValue(toBeHex(BigInt(x)), 32);

// ---- keys ----
export function newKey() { return fromPrivate(rand()); }
export function fromPrivate(priv) {
  priv = BigInt(priv) % FIELD;
  const pubkey = H(priv);
  const seed = getBytes(keccak256(getBytes(hex32(priv))));
  const enc = nacl.box.keyPair.fromSecretKey(seed);
  return { priv, pubkey, encPub: enc.publicKey, encSec: enc.secretKey, address: "nvk1" + hex32(pubkey).slice(2) + hexlify(enc.publicKey).slice(2) };
}
export function parseAddress(a) {
  if (!/^nvk1[0-9a-f]{128}$/.test(a)) throw new Error("not a Nightvault address");
  const pubkey = BigInt("0x" + a.slice(4, 68));
  if (pubkey >= FIELD) throw new Error("bad address");
  return { pubkey, encPub: getBytes("0x" + a.slice(68)) };
}

// ---- notes ----
export function note(token, amount, pubkey, blinding = rand()) {
  const n = { token: BigInt(token), amount: BigInt(amount), pubkey: BigInt(pubkey), blinding: BigInt(blinding) };
  n.commitment = H(n.token, n.amount, n.pubkey, n.blinding);
  return n;
}
export function nullifierOf(n, index, priv) { return H(n.commitment, BigInt(index), BigInt(priv)); }

// encrypted payload: amount(32) | blinding(32) | token(32)
export function encryptNote(n, encPub) {
  const eph = nacl.box.keyPair();
  const nonce = nacl.randomBytes(24);
  const msg = getBytes(AbiCoder.defaultAbiCoder().encode(["uint256", "uint256", "uint256"], [n.amount, n.blinding, n.token]));
  const ct = nacl.box(msg, nonce, encPub, eph.secretKey);
  const out = new Uint8Array(32 + 24 + ct.length);
  out.set(eph.publicKey, 0); out.set(nonce, 32); out.set(ct, 56);
  return hexlify(out);
}
export function tryDecrypt(data, key, commitment) {
  const b = getBytes(data);
  if (b.length < 56 + 16) return null;
  const msg = nacl.box.open(b.slice(56), b.slice(32, 56), b.slice(0, 32), key.encSec);
  if (!msg) return null;
  const [amount, blinding, token] = AbiCoder.defaultAbiCoder().decode(["uint256", "uint256", "uint256"], msg);
  const n = note(token, amount, key.pubkey, blinding);
  return n.commitment === BigInt(commitment) ? n : null;
}

// ---- Merkle tree (matches NightvaultPool) ----
export class Tree {
  constructor() {
    this.zeros = [ZERO];
    for (let i = 1; i <= LEVELS; i++) this.zeros.push(H(this.zeros[i - 1], this.zeros[i - 1]));
    this.leaves = [];
  }
  insert(leaf) { this.leaves.push(BigInt(leaf)); this.layers = null; }
  build() {
    if (this.layers) return this.layers;
    const layers = [this.leaves.slice()];
    for (let l = 0; l < LEVELS; l++) {
      const cur = layers[l], next = [];
      for (let i = 0; i < cur.length; i += 2) next.push(H(cur[i], i + 1 < cur.length ? cur[i + 1] : this.zeros[l]));
      layers.push(next);
    }
    return (this.layers = layers);
  }
  root() { const L = this.build(); return L[LEVELS][0] ?? this.zeros[LEVELS]; }
  path(index) {
    const L = this.build(), el = [];
    let i = index;
    for (let l = 0; l < LEVELS; l++) { const s = i ^ 1; el.push(L[l][s] ?? this.zeros[l]); i >>= 1; }
    return el;
  }
}

// ---- transaction ----
export function hashExtData(e) {
  const enc = AbiCoder.defaultAbiCoder().encode(
    ["tuple(address recipient,int256 extAmount,address token,bytes encryptedOutput1,bytes encryptedOutput2)"],
    [[e.recipient, e.extAmount, e.token, e.encryptedOutput1, e.encryptedOutput2]]);
  return BigInt(keccak256(enc)) % FIELD;
}

// inputs: [{note, index, key}] (0..2). outputs: [{pubkey, encPub, amount}] (0..2).
export function planTx({ token, inputs = [], outputs = [], extAmount = 0n }) {
  token = BigInt(token); extAmount = BigInt(extAmount);
  const dummyKey = newKey();
  const ins = inputs.slice();
  while (ins.length < 2) ins.push({ note: note(token, 0n, dummyKey.pubkey), index: 0, key: dummyKey });
  const outs = outputs.slice();
  while (outs.length < 2) outs.push({ pubkey: dummyKey.pubkey, encPub: dummyKey.encPub, amount: 0n });
  const outNotes = outs.map((o) => note(token, o.amount, o.pubkey));
  for (const i of ins) if (i.note.token !== token) throw new Error("all notes must be the same token");
  const sumIn = ins.reduce((s, i) => s + i.note.amount, 0n), sumOut = outNotes.reduce((s, n) => s + n.amount, 0n);
  if (sumIn + extAmount !== sumOut) throw new Error("amounts do not balance");
  const publicAmount = extAmount >= 0n ? extAmount : FIELD + extAmount;
  const encs = outNotes.map((n, k) => encryptNote(n, outs[k].encPub));
  return { token, ins, outNotes, encs, extAmount, publicAmount, tokenAddr: zeroPadValue(toBeHex(token), 20) };
}

export async function proveTx(plan, { tree, extDataHash, snarkjs, wasm, zkey }) {
  const { token, ins, outNotes, publicAmount } = plan;
  const root = tree.root();
  const nullifiers = ins.map((i) => nullifierOf(i.note, i.index, i.key.priv));
  const input = {
    root, publicAmount, extDataHash, token,
    inputNullifier: nullifiers, outputCommitment: outNotes.map((n) => n.commitment),
    inAmount: ins.map((i) => i.note.amount), inPrivateKey: ins.map((i) => i.key.priv),
    inBlinding: ins.map((i) => i.note.blinding), inPathIndices: ins.map((i) => BigInt(i.index)),
    inPathElements: ins.map((i) => (i.note.amount === 0n ? Array(LEVELS).fill(0n) : tree.path(i.index))),
    outAmount: outNotes.map((n) => n.amount), outPubkey: outNotes.map((n) => n.pubkey), outBlinding: outNotes.map((n) => n.blinding),
  };
  const { proof } = await snarkjs.groth16.fullProve(input, wasm, zkey);
  return {
    proof: {
      a: [proof.pi_a[0], proof.pi_a[1]],
      b: [[proof.pi_b[0][1], proof.pi_b[0][0]], [proof.pi_b[1][1], proof.pi_b[1][0]]],
      c: [proof.pi_c[0], proof.pi_c[1]],
      root: hex32(root), inputNullifiers: nullifiers.map(hex32), outputCommitments: outNotes.map((n) => hex32(n.commitment)),
      publicAmount, extDataHash: hex32(extDataHash),
    },
    nullifiers,
  };
}

export async function prepareTx({ tree, token, inputs = [], outputs = [], extAmount = 0n, recipient, snarkjs, wasm, zkey }) {
  const plan = planTx({ token, inputs, outputs, extAmount });
  const ext = {
    recipient: recipient || "0x0000000000000000000000000000000000000000",
    extAmount: plan.extAmount, token: plan.tokenAddr,
    encryptedOutput1: plan.encs[0], encryptedOutput2: plan.encs[1],
  };
  const { proof, nullifiers } = await proveTx(plan, { tree, extDataHash: hashExtData(ext), snarkjs, wasm, zkey });
  return { proof, ext, outNotes: plan.outNotes, nullifiers };
}

// ---- private swap ----
export const FEE_BPS = 30n;
export function quoteOut(amountIn, rIn, rOut) {
  amountIn = BigInt(amountIn); rIn = BigInt(rIn); rOut = BigInt(rOut);
  if (rIn === 0n || rOut === 0n) return 0n;
  const inFee = amountIn * (10000n - FEE_BPS);
  return (inFee * rOut) / (rIn * 10000n + inFee);
}
export function hashSwapExt(e) {
  const enc = AbiCoder.defaultAbiCoder().encode(
    ["tuple(address tokenIn,address tokenOut,uint256 amountIn,uint256 amountOut,bytes encryptedOutput1,bytes encryptedOutput2,bytes encryptedOutput3,bytes encryptedOutput4)"],
    [[e.tokenIn, e.tokenOut, e.amountIn, e.amountOut, e.encryptedOutput1, e.encryptedOutput2, e.encryptedOutput3, e.encryptedOutput4]]);
  return BigInt(keccak256(enc)) % FIELD;
}
// inputs: up to 2 notes of tokenIn. me: {pubkey, encPub}. Change of tokenIn and the new tokenOut note both go to me.
export async function prepareSwap({ tree, tokenIn, tokenOut, inputs, amountIn, minOut, me, snarkjs, wasm, zkey }) {
  amountIn = BigInt(amountIn); minOut = BigInt(minOut);
  const have = inputs.reduce((s, i) => s + i.note.amount, 0n);
  if (have < amountIn) throw new Error("not enough sealed balance");
  const pIn = planTx({ token: tokenIn, inputs, outputs: [{ ...me, amount: have - amountIn }], extAmount: -amountIn });
  const pOut = planTx({ token: tokenOut, outputs: [{ ...me, amount: minOut }], extAmount: minOut });
  const ext = {
    tokenIn: pIn.tokenAddr, tokenOut: pOut.tokenAddr, amountIn, amountOut: minOut,
    encryptedOutput1: pIn.encs[0], encryptedOutput2: pIn.encs[1], encryptedOutput3: pOut.encs[0], encryptedOutput4: pOut.encs[1],
  };
  const h = hashSwapExt(ext);
  const a = await proveTx(pIn, { tree, extDataHash: h, snarkjs, wasm, zkey });
  const b = await proveTx(pOut, { tree, extDataHash: h, snarkjs, wasm, zkey });
  return { proofIn: a.proof, proofOut: b.proof, ext, nullifiers: [...a.nullifiers, ...b.nullifiers] };
}

// ---- private liquidity (v3) ----
export function lpToken(id) {
  const h = keccak256(AbiCoder.defaultAbiCoder().encode(["string", "bytes32"], ["nightvault-lp", id]));
  return BigInt("0x" + h.slice(-40));
}
export function hashLpExt(e) {
  const enc = AbiCoder.defaultAbiCoder().encode(
    ["tuple(bytes32 id,uint256 amount0,uint256 amount1,uint256 shares,bytes encryptedOutput1,bytes encryptedOutput2,bytes encryptedOutput3,bytes encryptedOutput4,bytes encryptedOutput5,bytes encryptedOutput6)"],
    [[e.id, e.amount0, e.amount1, e.shares, e.encryptedOutput1, e.encryptedOutput2, e.encryptedOutput3, e.encryptedOutput4, e.encryptedOutput5, e.encryptedOutput6]]);
  return BigInt(keccak256(enc)) % FIELD;
}
const isqrt = (y) => { if (y < 4n) return y ? 1n : 0n; let z = y, x = y / 2n + 1n; while (x < z) { z = x; x = (y / x + x) / 2n; } return z; };
// Stake with one token: how much of `amount` to swap first so that what is left and what comes
// out of the swap match the pool ratio afterwards (0.30% fee, x*y=k).
export function zapSwapIn(amount, rIn) {
  amount = BigInt(amount); rIn = BigInt(rIn);
  if (rIn === 0n || amount === 0n) return 0n;
  return (isqrt(rIn * (rIn * 3988009n + amount * 3988000n)) - rIn * 1997n) / 1994n;
}
// Given what you hold of each token, the most you can add at the pool ratio.
export function fitToPool(have0, have1, r0, r1) {
  have0 = BigInt(have0); have1 = BigInt(have1); r0 = BigInt(r0); r1 = BigInt(r1);
  const need1 = (have0 * r1) / r0;
  return need1 <= have1 ? [have0, need1] : [(have1 * r0) / r1, have1];
}
// pool: {r0, r1, total}. Mirrors the contract's sharesFor.
export function sharesFor(pool, a0, a1) {
  a0 = BigInt(a0); a1 = BigInt(a1);
  if (pool.total === 0n) { const s = isqrt(a0 * a1); return s > 1000n ? s - 1000n : 0n; }
  const s0 = (a0 * pool.total) / pool.r0, s1 = (a1 * pool.total) / pool.r1;
  return s0 < s1 ? s0 : s1;
}
const lpExt = (id, amount0, amount1, shares, plans) => ({
  id, amount0, amount1, shares,
  encryptedOutput1: plans[0].encs[0], encryptedOutput2: plans[0].encs[1],
  encryptedOutput3: plans[1].encs[0], encryptedOutput4: plans[1].encs[1],
  encryptedOutput5: plans[2].encs[0], encryptedOutput6: plans[2].encs[1],
});
async function proveAll(plans, h, opts) {
  const out = [];
  for (const p of plans) out.push(await proveTx(p, { ...opts, extDataHash: h }));
  return out;
}
// in0/in1: up to 2 notes each of token0/token1. Change and the share note go to me.
export async function prepareAddLpPrivate({ tree, id, token0, token1, in0, in1, amount0, amount1, shares, me, snarkjs, wasm, zkey }) {
  amount0 = BigInt(amount0); amount1 = BigInt(amount1); shares = BigInt(shares);
  const h0 = in0.reduce((s, i) => s + i.note.amount, 0n), h1 = in1.reduce((s, i) => s + i.note.amount, 0n);
  if (h0 < amount0 || h1 < amount1) throw new Error("not enough sealed balance");
  const plans = [
    planTx({ token: token0, inputs: in0, outputs: [{ ...me, amount: h0 - amount0 }], extAmount: -amount0 }),
    planTx({ token: token1, inputs: in1, outputs: [{ ...me, amount: h1 - amount1 }], extAmount: -amount1 }),
    planTx({ token: lpToken(id), outputs: [{ ...me, amount: shares }], extAmount: shares }),
  ];
  const ext = lpExt(id, amount0, amount1, shares, plans);
  const pr = await proveAll(plans, hashLpExt(ext), { tree, snarkjs, wasm, zkey });
  return { proofs: pr.map((x) => x.proof), ext, nullifiers: pr.flatMap((x) => x.nullifiers) };
}
// inS: up to 2 share notes. Change shares and the two token notes go to me.
export async function prepareRemoveLpPrivate({ tree, id, token0, token1, inS, shares, amount0, amount1, me, snarkjs, wasm, zkey }) {
  shares = BigInt(shares); amount0 = BigInt(amount0); amount1 = BigInt(amount1);
  const hs = inS.reduce((s, i) => s + i.note.amount, 0n);
  if (hs < shares) throw new Error("not enough sealed shares");
  const plans = [
    planTx({ token: lpToken(id), inputs: inS, outputs: [{ ...me, amount: hs - shares }], extAmount: -shares }),
    planTx({ token: token0, outputs: [{ ...me, amount: amount0 }], extAmount: amount0 }),
    planTx({ token: token1, outputs: [{ ...me, amount: amount1 }], extAmount: amount1 }),
  ];
  const ext = lpExt(id, amount0, amount1, shares, plans);
  const pr = await proveAll(plans, hashLpExt(ext), { tree, snarkjs, wasm, zkey });
  return { proofs: pr.map((x) => x.proof), ext, nullifiers: pr.flatMap((x) => x.nullifiers) };
}

// ---- module exchange (v5): private perpetuals ----
export function hashExchangeExt(e) {
  const enc = AbiCoder.defaultAbiCoder().encode(
    ["tuple(address tokenIn,address tokenOut,uint256 amountIn,uint256 amountOut,bytes data,bytes encryptedOutput1,bytes encryptedOutput2,bytes encryptedOutput3,bytes encryptedOutput4)"],
    [[e.tokenIn, e.tokenOut, e.amountIn, e.amountOut, e.data, e.encryptedOutput1, e.encryptedOutput2, e.encryptedOutput3, e.encryptedOutput4]]);
  return BigInt(keccak256(enc)) % FIELD;
}
// Spend amountIn of tokenIn from my notes (change back to me), receive amountOut of tokenOut as a new note.
export async function prepareExchange({ tree, tokenIn, tokenOut, inputs, amountIn, amountOut, data, me, snarkjs, wasm, zkey }) {
  amountIn = BigInt(amountIn); amountOut = BigInt(amountOut);
  const have = inputs.reduce((s, i) => s + i.note.amount, 0n);
  if (have < amountIn) throw new Error("not enough sealed balance");
  const pIn = planTx({ token: tokenIn, inputs, outputs: [{ ...me, amount: have - amountIn }], extAmount: -amountIn });
  const pOut = planTx({ token: tokenOut, outputs: [{ ...me, amount: amountOut }], extAmount: amountOut });
  const ext = {
    tokenIn: pIn.tokenAddr, tokenOut: pOut.tokenAddr, amountIn, amountOut, data,
    encryptedOutput1: pIn.encs[0], encryptedOutput2: pIn.encs[1], encryptedOutput3: pOut.encs[0], encryptedOutput4: pOut.encs[1],
  };
  const h = hashExchangeExt(ext);
  const a = await proveTx(pIn, { tree, extDataHash: h, snarkjs, wasm, zkey });
  const b = await proveTx(pOut, { tree, extDataHash: h, snarkjs, wasm, zkey });
  return { proofIn: a.proof, proofOut: b.proof, ext, nullifiers: [...a.nullifiers, ...b.nullifiers] };
}
const abi = () => AbiCoder.defaultAbiCoder();
export function perpPositionToken(id) {
  const h = keccak256(abi().encode(["string", "bytes32"], ["nightvault-perp", id]));
  return BigInt("0x" + h.slice(-40));
}
export function perpLpToken(col) {
  const h = keccak256(abi().encode(["string", "address"], ["nightvault-perp-lp", col]));
  return BigInt("0x" + h.slice(-40));
}
export function newPositionId() { return hexlify(nacl.randomBytes(32)); }
export const PERP = { OPEN: 1, CLOSE: 2, LP_IN: 3, LP_OUT: 4 };
const act = (a, types, vals) => abi().encode(["uint8", "bytes"], [a, abi().encode(types, vals)]);
export const perpOpenData = (id, market, isLong, size, acceptable) => act(1, ["bytes32", "uint16", "bool", "uint256", "uint256"], [id, market, isLong, size, acceptable]);
export const perpCloseData = (id) => act(2, ["bytes32"], [id]);
export const perpLpInData = () => act(3, [], []);
export const perpLpOutData = () => act(4, [], []);
// Same math as PerpEngine (USD values with 18 decimals).
export const PERP_FEE_BPS = 10n, PERP_MAX_LEV = 5n;
export function perpPnl(size, entry, price, isLong) {
  const d = BigInt(price) - BigInt(entry);
  return (BigInt(size) * (isLong ? d : -d)) / BigInt(entry);
}
// Largest size for a margin: margin after the open fee, times collateral price and haircut, times 5.
export function perpMaxSize(margin, colPrice, haircutBps) {
  margin = BigInt(margin); colPrice = BigInt(colPrice); haircutBps = BigInt(haircutBps);
  // size <= ((margin - size*fee/col) * col * hc) * 5  =>  size <= m*col*hc*5 / (1e18*1e4 + fee*hc*5)
  const num = margin * colPrice * haircutBps * PERP_MAX_LEV;
  const den = 10n ** 18n * 10000n + PERP_FEE_BPS * haircutBps * PERP_MAX_LEV * 10n ** 18n / 10000n;
  return num / den;
}

// Close: the paid amount is fixed inside the private proof, and anything above it stays in the pool.
// Keep the buffer small (0.1%) so the trader keeps almost all of it.
export const PERP_CLOSE_BUFFER_BPS = 10n;
export function perpCloseMin(payout) { return (payout * (10000n - PERP_CLOSE_BUFFER_BPS)) / 10000n; }

// Networks. The page picks one from the config's chainId (testnet if missing).
export const NETS = {
  46630: { rpc: "https://rpc.testnet.chain.robinhood.com", chain: "0xb626", name: "Robinhood Chain Testnet", explorer: "https://explorer.testnet.chain.robinhood.com", label: "testnet", test: true },
  4663: { rpc: "https://rpc.mainnet.chain.robinhood.com", chain: "0x1237", name: "Robinhood Chain", explorer: null, label: "mainnet", test: false },
};
export const netOf = (cfg) => NETS[(cfg && cfg.chainId) || 46630] || NETS[46630];
// ?net=test opens the testnet vault once the main config is mainnet
export function configUrl(search) {
  const q = new URLSearchParams(search), old = (q.get("v") || "").replace(/\D/g, "");
  if (old) return { url: `./vault-config-v${old}.json`, old };
  return { url: q.get("net") === "test" ? "./vault-config-test.json" : "./vault-config.json", old: "" };
}

// eth_getLogs over a long block range in big steps; a step the RPC refuses is split in half.
export async function logsIn(call, filter, from, to) {
  // Public nodes allow long ranges only for one address: query each address on its own, then merge in chain order.
  if (Array.isArray(filter.address) && filter.address.length > 1) {
    const parts = await Promise.all(filter.address.map((a) => logsIn(call, { ...filter, address: a }, from, to)));
    const n = (x) => BigInt(x || 0);
    return parts.flat().sort((a, b) => (n(a.blockNumber) === n(b.blockNumber) ? (n(a.logIndex) < n(b.logIndex) ? -1 : 1) : (n(a.blockNumber) < n(b.blockNumber) ? -1 : 1)));
  }
  const out = []; let step = 2000000;
  for (let f = from; f <= to; ) {
    const t = Math.min(to, f + step - 1);
    try { out.push(...await call("eth_getLogs", [{ ...filter, fromBlock: "0x" + f.toString(16), toBlock: "0x" + t.toString(16) }])); f = t + 1; }
    catch (e) { if (step <= 10000) throw e; step = Math.floor(step / 2); }
  }
  return out;
}

// Shared JSON-RPC read: few requests at a time, retry when the public node rate-limits or drops one.
let rpcActive = 0; const rpcQueue = [];
const rpcSlot = () => rpcActive < 6 ? (rpcActive++, Promise.resolve()) : new Promise((r) => rpcQueue.push(r));
const rpcFree = () => { const n = rpcQueue.shift(); if (n) n(); else rpcActive--; };
export async function rpcPost(url, method, params) {
  for (let i = 0; ; i++) {
    await rpcSlot(); let d;
    try {
      const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
      if (r.status === 429 || r.status >= 500) throw new Error("rpc busy " + r.status);
      d = await r.json();
    } catch (e) {
      rpcFree(); if (i >= 5) throw e; await new Promise((r) => setTimeout(r, 300 * 2 ** i + Math.random() * 200)); continue;
    }
    rpcFree(); if (d.error) throw new Error(d.error.message); return d.result;
  }
}
