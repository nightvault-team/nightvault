import assert from "node:assert/strict"; import fs from "node:fs";
import { createVM } from "@ethereumjs/vm";
import { createAddressFromString, hexToBytes, bytesToHex } from "@ethereumjs/util";
import { Interface, getAddress, formatUnits } from "ethers";
import * as snarkjs from "snarkjs";
import { poseidonContract } from "circomlibjs";
import * as NV from "../src/nv.js";

const art = JSON.parse(fs.readFileSync("build/artifacts.json"));
const vm = await createVM();
const addr = (h) => createAddressFromString(h);
const ALICE = "0x" + "a1".repeat(20), BOB = "0x" + "b0".repeat(20), CAROL = "0x" + "c4".repeat(20);
let nonceN = 1;
async function deploy(bytecode, iface, args = [], from = ALICE) {
  const data = bytecode + (iface ? iface.encodeDeploy(args).slice(2) : "");
  const r = await vm.evm.runCall({ caller: addr(from), data: hexToBytes(data), gasLimit: 30_000_000n, origin: addr(from) });
  if (r.execResult.exceptionError) throw new Error("deploy failed " + r.execResult.exceptionError.error);
  return r.createdAddress.toString();
}
let lastGas = 0n;
async function call(to, iface, fn, args, from = ALICE) {
  const r = await vm.evm.runCall({ caller: addr(from), origin: addr(from), to: addr(to), data: hexToBytes(iface.encodeFunctionData(fn, args)), gasLimit: 30_000_000n });
  lastGas = r.execResult.executionGasUsed;
  if (r.execResult.exceptionError) {
    let msg = r.execResult.exceptionError.error;
    try { msg = iface.parseError(bytesToHex(r.execResult.returnValue))?.args?.[0] ?? new Interface(["error Error(string)"]).decodeErrorResult("Error", bytesToHex(r.execResult.returnValue))[0]; } catch {}
    const e = new Error(msg); e.revert = true; throw e;
  }
  const logs = (r.execResult.logs || []).map(([a, topics, data]) => ({ topics: topics.map(bytesToHex), data: bytesToHex(data) }));
  return { out: iface.decodeFunctionResult(fn, bytesToHex(r.execResult.returnValue)), logs };
}

await NV.init();
const hasher = await deploy(poseidonContract.createCode(2));
const verIf = new Interface(art.Groth16Verifier.abi), poolIf = new Interface(art.NightvaultPool.abi), tokIf = new Interface(art.TestToken.abi);
const verifier = await deploy(art.Groth16Verifier.bytecode);
const token = await deploy(art.TestToken.bytecode);
const pool = await deploy(art.NightvaultPool.bytecode, poolIf, [hasher, verifier, [token], "0x" + "00".repeat(20)]);

// tree matches contract from the start
const tree = new NV.Tree();
assert.equal(BigInt((await call(pool, poolIf, "getLastRoot", [])).out[0]), tree.root(), "empty root matches");

const wasm = "web/zk/transaction.wasm", zkey = "web/zk/transaction.zkey";
const T = BigInt(token);
function applyLogs(logs) {
  const out = [];
  for (const l of logs) { try { const ev = poolIf.parseLog(l); if (ev.name === "NewCommitment") { tree.insert(ev.args.commitment); out.push(ev.args); } } catch {} }
  return out;
}
const send = (tx, from) => call(pool, poolIf, "transact", [tx.proof, tx.ext], from);

await call(token, tokIf, "mint", [ALICE, 1000n]);
const alice = NV.newKey(), bob = NV.newKey();

// 1. SHIELD 100 (Alice approves exact amount)
await call(token, tokIf, "approve", [pool, 100n]);
let tx = await NV.prepareTx({ tree, token: T, outputs: [{ pubkey: alice.pubkey, encPub: alice.encPub, amount: 100n }], extAmount: 100n, snarkjs, wasm, zkey });
let r = await send(tx); console.log("shield gas", lastGas);
let evs = applyLogs(r.logs);
assert.equal((await call(token, tokIf, "balanceOf", [pool])).out[0], 100n);
assert.equal(BigInt((await call(pool, poolIf, "getLastRoot", [])).out[0]), tree.root(), "root after shield");
// Alice finds her note by decrypting
const aNote = NV.tryDecrypt(evs[0].encryptedOutput, alice, evs[0].commitment);
assert.ok(aNote && aNote.amount === 100n); assert.equal(NV.tryDecrypt(evs[0].encryptedOutput, bob, evs[0].commitment), null, "bob cannot read");

// 2. PRIVATE SEND 30 to Bob, 70 change to Alice (no tokens move publicly)
const bobAddr = NV.parseAddress(bob.address);
tx = await NV.prepareTx({ tree, token: T, inputs: [{ note: aNote, index: Number(evs[0].index), key: alice }],
  outputs: [{ ...bobAddr, amount: 30n }, { pubkey: alice.pubkey, encPub: alice.encPub, amount: 70n }], snarkjs, wasm, zkey });
r = await send(tx, CAROL); console.log("send gas", lastGas);
evs = applyLogs(r.logs);
const bNote = NV.tryDecrypt(evs[0].encryptedOutput, bob, evs[0].commitment);
assert.equal(bNote.amount, 30n);
const aChange = { note: NV.tryDecrypt(evs[1].encryptedOutput, alice, evs[1].commitment), index: Number(evs[1].index), key: alice };
assert.equal(aChange.note.amount, 70n);

// 3. double spend of Alice's first note fails
await assert.rejects(send(tx, CAROL), /note already spent|unknown/);

// 4. tampered recipient fails (front-running protection)
tx = await NV.prepareTx({ tree, token: T, inputs: [{ note: bNote, index: Number(evs[0].index), key: bob }], extAmount: -30n, recipient: BOB, snarkjs, wasm, zkey });
const evil = { ...tx, ext: { ...tx.ext, recipient: CAROL } };
await assert.rejects(send(evil, CAROL), /bad ext data/);
// wrong proof fails
const bad = { ...tx, proof: { ...tx.proof, a: [tx.proof.a[0], (BigInt(tx.proof.a[1]) + 1n).toString()] } };
await assert.rejects(send(bad, CAROL));

// 5. WITHDRAW 30 to Bob's fresh public address
r = await send(tx, CAROL); console.log("withdraw gas", lastGas); applyLogs(r.logs);
assert.equal((await call(token, tokIf, "balanceOf", [BOB])).out[0], 30n);
assert.equal((await call(token, tokIf, "balanceOf", [pool])).out[0], 70n);

// 6. cannot withdraw more than you own (proof generation refuses)
await assert.rejects(NV.prepareTx({ tree, token: T, inputs: [{ note: bNote, index: 0, key: bob }], extAmount: -31n, recipient: BOB, snarkjs, wasm, zkey }), /balance/);
// 7. non-allowed token refused
const other = await deploy(art.TestToken.bytecode);
const tx2 = await NV.prepareTx({ tree, token: BigInt(other), outputs: [], extAmount: 0n, snarkjs, wasm, zkey });
await assert.rejects(send(tx2), /token not allowed/);
// 8. only deployer can allow tokens
await assert.rejects(call(pool, poolIf, "allowToken", [other], CAROL), /not admin/);

// ================= v2: pools + private swap =================
const E18 = 10n ** 18n;
const token2 = await deploy(art.TestToken.bytecode);
await call(pool, poolIf, "allowToken", [token2]);
await assert.rejects(call(pool, poolIf, "createPair", [token, token2], CAROL), /not admin/);
await assert.rejects(call(pool, poolIf, "createPair", [token, other]), /bad pair/);
await call(pool, poolIf, "createPair", [token, token2]);
await assert.rejects(call(pool, poolIf, "createPair", [token2, token]), /pair exists/);
const pid = (await call(pool, poolIf, "pairId", [token, token2])).out[0];
const pr0 = (await call(pool, poolIf, "pairs", [pid])).out;
const t0 = pr0[0], t1 = pr0[1];
// Carol adds liquidity 1000 T : 4000 T2 (public)
await call(token, tokIf, "mint", [CAROL, 10000n * E18]); await call(token2, tokIf, "mint", [CAROL, 10000n * E18]);
await call(token, tokIf, "approve", [pool, 1000n * E18], CAROL); await call(token2, tokIf, "approve", [pool, 4000n * E18], CAROL);
const amt = (tk, a, b) => (getAddress(t0) === getAddress(tk) ? [a, b] : [b, a]);
await call(pool, poolIf, "addLiquidity", [pid, ...amt(token, 1000n * E18, 4000n * E18), 1n], CAROL);
const carolShares = (await call(pool, poolIf, "sharesOf", [pid, CAROL])).out[0];
assert.ok(carolShares > 0n);
// shielded funds are not touched by the pool: pool holds 70 shielded T + 1000e18 reserve
assert.equal((await call(token, tokIf, "balanceOf", [pool])).out[0], 70n + 1000n * E18);

// Alice shields 100e18 T, then privately swaps 10e18 T -> T2
await call(token, tokIf, "mint", [ALICE, 100n * E18]);
await call(token, tokIf, "approve", [pool, 100n * E18]);
tx = await NV.prepareTx({ tree, token: T, outputs: [{ pubkey: alice.pubkey, encPub: alice.encPub, amount: 100n * E18 }], extAmount: 100n * E18, snarkjs, wasm, zkey });
evs = applyLogs((await send(tx)).logs);
const big = { note: NV.tryDecrypt(evs[0].encryptedOutput, alice, evs[0].commitment), index: Number(evs[0].index), key: alice };

const reserves = async () => { const p = (await call(pool, poolIf, "pairs", [pid])).out; return getAddress(p[0]) === getAddress(token) ? [p[2], p[3]] : [p[3], p[2]]; };
let [rT, rT2] = await reserves();
const amountIn = 10n * E18;
const q = (await call(pool, poolIf, "quote", [token, token2, amountIn])).out[0];
assert.equal(q, NV.quoteOut(amountIn, rT, rT2), "quote matches JS");
const minOut = (q * 995n) / 1000n;  // 0.5% slippage
const me = { pubkey: alice.pubkey, encPub: alice.encPub };
const sw = await NV.prepareSwap({ tree, tokenIn: T, tokenOut: BigInt(token2), inputs: [big], amountIn, minOut, me, snarkjs, wasm, zkey });

// a thief cannot pair Alice's input proof with their own output proof
const thief = NV.newKey();
const sw2 = await NV.prepareSwap({ tree, tokenIn: T, tokenOut: BigInt(token2), inputs: [aChange], amountIn: 1n, minOut: minOut, me: { pubkey: thief.pubkey, encPub: thief.encPub }, snarkjs, wasm, zkey });
await assert.rejects(call(pool, poolIf, "swap", [sw.proofIn, sw2.proofOut, sw.ext], CAROL), /bad ext data/);
await assert.rejects(call(pool, poolIf, "swap", [sw.proofIn, sw.proofOut, { ...sw.ext, amountOut: sw.ext.amountOut + 1n }], CAROL), /bad ext data/);
// asking for more than the pool gives fails
const greedy = await NV.prepareSwap({ tree, tokenIn: T, tokenOut: BigInt(token2), inputs: [big], amountIn, minOut: q + 1n, me, snarkjs, wasm, zkey });
await assert.rejects(call(pool, poolIf, "swap", [greedy.proofIn, greedy.proofOut, greedy.ext], CAROL), /price moved/);

r = await call(pool, poolIf, "swap", [sw.proofIn, sw.proofOut, sw.ext], CAROL); console.log("swap gas", lastGas);
evs = applyLogs(r.logs);
assert.equal(evs.length, 4);
const chg = NV.tryDecrypt(evs[0].encryptedOutput, alice, evs[0].commitment);
const got = NV.tryDecrypt(evs[2].encryptedOutput, alice, evs[2].commitment);
assert.equal(chg.amount, 90n * E18); assert.equal(got.amount, minOut); assert.equal(got.token, BigInt(token2));
assert.equal(NV.tryDecrypt(evs[2].encryptedOutput, thief, evs[2].commitment), null);
[rT, rT2] = await reserves();
assert.equal(rT, 1010n * E18); assert.equal(rT2, 4000n * E18 - minOut);
assert.equal(BigInt(r.logs.length > 0), 1n);
// replay fails
await assert.rejects(call(pool, poolIf, "swap", [sw.proofIn, sw.proofOut, sw.ext], CAROL), /note already spent|unknown root/);
// token balances of the contract did not move during the swap (all internal)
assert.equal((await call(token, tokIf, "balanceOf", [pool])).out[0], 70n + 1100n * E18);

// Alice withdraws her swapped T2 to a fresh address
const gotIn = { note: got, index: Number(evs[2].index), key: alice };
tx = await NV.prepareTx({ tree, token: BigInt(token2), inputs: [gotIn], extAmount: -minOut, recipient: BOB, snarkjs, wasm, zkey });
applyLogs((await send(tx, CAROL)).logs);
assert.equal((await call(token2, tokIf, "balanceOf", [BOB])).out[0], minOut);

// Carol removes all liquidity and gets more T than she put in (fees + swap)
await assert.rejects(call(pool, poolIf, "removeLiquidity", [pid, carolShares + 1n, 0n, 0n], CAROL), /not enough shares/);
const tBefore = (await call(token, tokIf, "balanceOf", [CAROL])).out[0];
await call(pool, poolIf, "removeLiquidity", [pid, carolShares, 0n, 0n], CAROL);
const tGain = (await call(token, tokIf, "balanceOf", [CAROL])).out[0] - tBefore;
assert.ok(tGain > 1000n * E18 && tGain < 1010n * E18, "LP got share of swap input");
// shielded 70 + Alice's 90e18 change remain fully backed
const left = (await call(token, tokIf, "balanceOf", [pool])).out[0];
[rT, rT2] = await reserves();
assert.equal(left - rT, 70n + 90n * E18, "shielded T still fully backed");

// ================= v3: private liquidity =================
const LP = (await call(pool, poolIf, "lpToken", [pid])).out[0];
assert.equal(BigInt(LP), NV.lpToken(pid), "share id matches JS");
assert.equal((await call(pool, poolIf, "lpPairOf", [LP])).out[0], pid);
const dave = NV.newKey(), dme = { pubkey: dave.pubkey, encPub: dave.encPub };
const shieldTo = async (tk, amount) => {
  await call(tk, tokIf, "mint", [ALICE, amount]); await call(tk, tokIf, "approve", [pool, amount]);
  const t = await NV.prepareTx({ tree, token: BigInt(tk), outputs: [{ ...dme, amount }], extAmount: amount, snarkjs, wasm, zkey });
  const e = applyLogs((await send(t)).logs);
  return { note: NV.tryDecrypt(e[0].encryptedOutput, dave, e[0].commitment), index: Number(e[0].index), key: dave };
};
const pairNow = async () => { const p = (await call(pool, poolIf, "pairs", [pid])).out; return { t0: p[0], t1: p[1], r0: p[2], r1: p[3], total: p[4] }; };
// refill the pool publicly so it has a price again
await call(token, tokIf, "approve", [pool, 500n * E18], CAROL); await call(token2, tokIf, "approve", [pool, 2000n * E18], CAROL);
await call(pool, poolIf, "addLiquidity", [pid, ...amt(token, 500n * E18, 2000n * E18), 1n], CAROL);
let P = await pairNow();
const n0 = await shieldTo(P.t0, 300n * E18), n1 = await shieldTo(P.t1, 300n * E18);
const a0 = 40n * E18, a1 = (a0 * P.r1) / P.r0;
const shares = NV.sharesFor(P, a0, a1);
assert.equal(shares, (await call(pool, poolIf, "sharesFor", [pid, a0, a1])).out[0], "sharesFor matches JS");
const addOpts = { tree, id: pid, token0: BigInt(P.t0), token1: BigInt(P.t1), in0: [n0], in1: [n1], amount0: a0, amount1: a1, me: dme, snarkjs, wasm, zkey };
const greedyLp = await NV.prepareAddLpPrivate({ ...addOpts, shares: shares + 1n });
await assert.rejects(call(pool, poolIf, "addLiquidityPrivate", [...greedyLp.proofs, greedyLp.ext], CAROL), /slippage/);
const addLp = await NV.prepareAddLpPrivate({ ...addOpts, shares });
await assert.rejects(call(pool, poolIf, "addLiquidityPrivate", [addLp.proofs[0], addLp.proofs[1], greedyLp.proofs[2], addLp.ext], CAROL), /bad ext data/);
await assert.rejects(call(pool, poolIf, "addLiquidityPrivate", [addLp.proofs[1], addLp.proofs[0], addLp.proofs[2], addLp.ext], CAROL), /bad public amount|invalid proof|bad ext/);
const balBefore = (await call(token, tokIf, "balanceOf", [pool])).out[0];
r = await call(pool, poolIf, "addLiquidityPrivate", [...addLp.proofs, addLp.ext], CAROL); console.log("private add LP gas", lastGas);
evs = applyLogs(r.logs); assert.equal(evs.length, 6);
assert.equal((await call(token, tokIf, "balanceOf", [pool])).out[0], balBefore, "no token moved publicly");
const sNote = { note: NV.tryDecrypt(evs[4].encryptedOutput, dave, evs[4].commitment), index: Number(evs[4].index), key: dave };
assert.equal(sNote.note.amount, shares); assert.equal(sNote.note.token, BigInt(LP));
assert.equal((await call(pool, poolIf, "privateShares", [pid])).out[0], shares);
let P2 = await pairNow();
assert.equal(P2.r0, P.r0 + a0); assert.equal(P2.r1, P.r1 + a1); assert.equal(P2.total, P.total + shares);
// replay fails
await assert.rejects(call(pool, poolIf, "addLiquidityPrivate", [...addLp.proofs, addLp.ext], CAROL), /note already spent|unknown root/);
// share notes never leave the vault as a token
const out = await NV.prepareTx({ tree, token: BigInt(LP), inputs: [sNote], extAmount: -shares, recipient: BOB, snarkjs, wasm, zkey });
await assert.rejects(send(out, CAROL), /shares stay in the vault/);
// share ids cannot be swapped
await assert.rejects(call(pool, poolIf, "swap", [sw.proofIn, sw.proofOut, { ...sw.ext, tokenIn: LP }], CAROL), /not a token/);
// shares can be sent privately: Dave -> Bob
const bobA = NV.parseAddress(bob.address);
tx = await NV.prepareTx({ tree, token: BigInt(LP), inputs: [sNote], outputs: [{ ...bobA, amount: shares }], snarkjs, wasm, zkey });
evs = applyLogs((await send(tx, CAROL)).logs);
const bS = { note: NV.tryDecrypt(evs[0].encryptedOutput, bob, evs[0].commitment), index: Number(evs[0].index), key: bob };
assert.equal(bS.note.amount, shares);
// a private swap pays fees to everyone in the pool, sealed shares included
const n2 = await shieldTo(token, 20n * E18);
const q2 = (await call(pool, poolIf, "quote", [token, token2, 20n * E18])).out[0];
const sw3 = await NV.prepareSwap({ tree, tokenIn: T, tokenOut: BigInt(token2), inputs: [n2], amountIn: 20n * E18, minOut: q2, me: dme, snarkjs, wasm, zkey });
applyLogs((await call(pool, poolIf, "swap", [sw3.proofIn, sw3.proofOut, sw3.ext], CAROL)).logs);
// Bob removes half, then the rest, privately
const bme = { pubkey: bob.pubkey, encPub: bob.encPub };
P = await pairNow();
const half = shares / 2n;
let o0 = (half * P.r0) / P.total, o1 = (half * P.r1) / P.total;
const rmOpts = { tree, id: pid, token0: BigInt(P.t0), token1: BigInt(P.t1), inS: [bS], me: bme, snarkjs, wasm, zkey };
const greedyRm = await NV.prepareRemoveLpPrivate({ ...rmOpts, shares: half, amount0: o0 + 1n, amount1: o1 });
await assert.rejects(call(pool, poolIf, "removeLiquidityPrivate", [...greedyRm.proofs, greedyRm.ext], CAROL), /slippage/);
const rm1 = await NV.prepareRemoveLpPrivate({ ...rmOpts, shares: half, amount0: o0, amount1: o1 });
r = await call(pool, poolIf, "removeLiquidityPrivate", [...rm1.proofs, rm1.ext], CAROL); console.log("private remove LP gas", lastGas);
evs = applyLogs(r.logs);
const bRest = { note: NV.tryDecrypt(evs[0].encryptedOutput, bob, evs[0].commitment), index: Number(evs[0].index), key: bob };
const g0 = NV.tryDecrypt(evs[2].encryptedOutput, bob, evs[2].commitment), g1 = NV.tryDecrypt(evs[4].encryptedOutput, bob, evs[4].commitment);
assert.equal(bRest.note.amount, shares - half); assert.equal(g0.amount, o0); assert.equal(g1.amount, o1);
assert.equal(NV.tryDecrypt(evs[2].encryptedOutput, dave, evs[2].commitment), null, "others cannot read");
P = await pairNow();
o0 = (bRest.note.amount * P.r0) / P.total; o1 = (bRest.note.amount * P.r1) / P.total;
const rm2 = await NV.prepareRemoveLpPrivate({ ...rmOpts, inS: [bRest], shares: bRest.note.amount, amount0: o0, amount1: o1 });
applyLogs((await call(pool, poolIf, "removeLiquidityPrivate", [...rm2.proofs, rm2.ext], CAROL)).logs);
assert.equal((await call(pool, poolIf, "privateShares", [pid])).out[0], 0n);
// worth of the position grew with the swap fee
const v = (x0, x1) => (getAddress(P.t0) === getAddress(token) ? x0 : x1);
assert.ok(g0.amount + o0 > a0 || g1.amount + o1 > a1, "fees earned by sealed shares");
// everything still fully backed
for (const tk of [token, token2]) {
  const bal = (await call(tk, tokIf, "balanceOf", [pool])).out[0];
  const p = await pairNow(); const res = getAddress(p.t0) === getAddress(tk) ? p.r0 : p.r1;
  assert.ok(bal >= res, "reserves backed");
}
// ================= v4: deposit cap + admin handover =================
const DAVE2 = "0x" + "d2".repeat(20);
await assert.rejects(call(pool, poolIf, "setDepositCap", [token, 1n], CAROL), /not admin/);
const capBal = (await call(token, tokIf, "balanceOf", [pool])).out[0];
await call(pool, poolIf, "setDepositCap", [token, capBal + 5n]);
assert.equal((await call(pool, poolIf, "depositCap", [token])).out[0], capBal + 5n);
await call(token, tokIf, "mint", [ALICE, 100n]);
await call(token, tokIf, "approve", [pool, 6n]);
tx = await NV.prepareTx({ tree, token: T, outputs: [{ pubkey: alice.pubkey, encPub: alice.encPub, amount: 6n }], extAmount: 6n, snarkjs, wasm, zkey });
await assert.rejects(send(tx), /deposit cap/);
await call(token, tokIf, "approve", [pool, 5n]);
tx = await NV.prepareTx({ tree, token: T, outputs: [{ pubkey: alice.pubkey, encPub: alice.encPub, amount: 5n }], extAmount: 5n, snarkjs, wasm, zkey });
evs = applyLogs((await send(tx)).logs);
const capNote = { note: NV.tryDecrypt(evs[0].encryptedOutput, alice, evs[0].commitment), index: Number(evs[0].index), key: alice };
// public liquidity is capped too
await call(token, tokIf, "approve", [pool, E18], CAROL); await call(token2, tokIf, "approve", [pool, 10n * E18], CAROL);
await assert.rejects(call(pool, poolIf, "addLiquidity", [pid, ...amt(token, E18, 10n * E18), 1n], CAROL), /deposit cap/);
// a cap below the balance never blocks withdrawals
await call(pool, poolIf, "setDepositCap", [token, 1n]);
tx = await NV.prepareTx({ tree, token: T, inputs: [capNote], extAmount: -5n, recipient: DAVE2, snarkjs, wasm, zkey });
applyLogs((await send(tx, CAROL)).logs);
assert.equal((await call(token, tokIf, "balanceOf", [DAVE2])).out[0], 5n);
await call(pool, poolIf, "setDepositCap", [token, 0n]); // 0 = no cap
// admin handover in two steps
await assert.rejects(call(pool, poolIf, "transferAdmin", [BOB], CAROL), /not admin/);
await call(pool, poolIf, "transferAdmin", [BOB]);
await assert.rejects(call(pool, poolIf, "acceptAdmin", [], CAROL), /not pending admin/);
assert.equal(getAddress((await call(pool, poolIf, "listAdmin", [])).out[0]), getAddress(ALICE), "old admin until accepted");
await call(pool, poolIf, "acceptAdmin", [], BOB);
assert.equal(getAddress((await call(pool, poolIf, "listAdmin", [])).out[0]), getAddress(BOB));
await assert.rejects(call(pool, poolIf, "setDepositCap", [token, 1n]), /not admin/);
await call(pool, poolIf, "setDepositCap", [token2, 10n ** 30n], BOB);
// renounce: nobody can list, pair or cap any more
await call(pool, poolIf, "renounceAdmin", [], BOB);
assert.equal((await call(pool, poolIf, "listAdmin", [])).out[0], "0x0000000000000000000000000000000000000000");
await assert.rejects(call(pool, poolIf, "allowToken", [other], BOB), /not admin/);
await assert.rejects(call(pool, poolIf, "setDepositCap", [token2, 0n], BOB), /not admin/);
await assert.rejects(call(pool, poolIf, "acceptAdmin", [], BOB), /not pending admin/);
console.log("v4 cap + admin ok");
// ================= stake: one token in, private share out, then back =================
{
  const zoe = NV.newKey();
  const mineOf = (evs, k) => evs.map((ev) => ({ note: NV.tryDecrypt(ev.encryptedOutput, k, ev.commitment), index: Number(ev.index), key: k })).filter((x) => x.note && x.note.amount > 0n);
  await call(token, tokIf, "mint", [ALICE, 50n * E18]); await call(token, tokIf, "approve", [pool, 50n * E18]);
  tx = await NV.prepareTx({ tree, token: T, outputs: [{ pubkey: zoe.pubkey, encPub: zoe.encPub, amount: 50n * E18 }], extAmount: 50n * E18, snarkjs, wasm, zkey });
  let zn = mineOf(applyLogs((await send(tx)).logs), zoe);
  let P0 = await pairNow();
  const tokIs0 = getAddress(P0.t0) === getAddress(token);
  const [rIn, rOut] = tokIs0 ? [P0.r0, P0.r1] : [P0.r1, P0.r0];
  const a = 20n * E18, sw = NV.zapSwapIn(a, rIn), minOut = NV.quoteOut(sw, rIn, rOut);
  const s1 = await NV.prepareSwap({ tree, tokenIn: T, tokenOut: BigInt(token2), inputs: zn, amountIn: sw, minOut, me: { pubkey: zoe.pubkey, encPub: zoe.encPub }, snarkjs, wasm, zkey });
  zn = mineOf(applyLogs((await call(pool, poolIf, "swap", [s1.proofIn, s1.proofOut, s1.ext], CAROL)).logs), zoe);
  const P1 = await pairNow();
  const [q0, q1] = tokIs0 ? [P1.r0, P1.r1] : [P1.r1, P1.r0];
  const [hT, hO] = NV.fitToPool(a - sw, minOut, q0, q1);
  const [a0, a1] = tokIs0 ? [hT, hO] : [hO, hT];
  const shares = NV.sharesFor({ r0: P1.r0, r1: P1.r1, total: P1.total }, a0, a1);
  const nT = zn.filter((x) => x.note.token === T), nO = zn.filter((x) => x.note.token === BigInt(token2));
  const lp = await NV.prepareAddLpPrivate({ tree, id: pid, token0: BigInt(P1.t0), token1: BigInt(P1.t1), in0: tokIs0 ? nT : nO, in1: tokIs0 ? nO : nT, amount0: a0, amount1: a1, shares, me: { pubkey: zoe.pubkey, encPub: zoe.encPub }, snarkjs, wasm, zkey });
  zn = mineOf(applyLogs((await call(pool, poolIf, "addLiquidityPrivate", [...lp.proofs, lp.ext], CAROL)).logs), zoe);
  const lpId = NV.lpToken(pid);
  const shareNote = zn.filter((x) => x.note.token === lpId);
  assert.equal(shareNote[0].note.amount, shares, "stake share note");
  const dustT = zn.filter((x) => x.note.token === T).reduce((s, x) => s + x.note.amount, 0n) - 30n * E18;
  const dustO = zn.filter((x) => x.note.token === BigInt(token2)).reduce((s, x) => s + x.note.amount, 0n);
  assert.ok(dustT * 10000n <= a && dustO * 10000n <= minOut + 1n, `stake leftovers tiny ${dustT} ${dustO}`);
  // unstake all and swap the other token back
  const P2 = await pairNow();
  const o0 = (shares * P2.r0) / P2.total, o1 = (shares * P2.r1) / P2.total;
  const rm = await NV.prepareRemoveLpPrivate({ tree, id: pid, token0: BigInt(P2.t0), token1: BigInt(P2.t1), inS: shareNote, shares, amount0: o0, amount1: o1, me: { pubkey: zoe.pubkey, encPub: zoe.encPub }, snarkjs, wasm, zkey });
  zn = mineOf(applyLogs((await call(pool, poolIf, "removeLiquidityPrivate", [...rm.proofs, rm.ext], CAROL)).logs), zoe);
  const backAmt = tokIs0 ? o1 : o0;
  const P3 = await pairNow();
  const [b0, b1] = tokIs0 ? [P3.r1, P3.r0] : [P3.r0, P3.r1];
  const out2 = NV.quoteOut(backAmt, b0, b1);
  const inO = zn.filter((x) => x.note.token === BigInt(token2) && x.note.amount === backAmt);
  const s2 = await NV.prepareSwap({ tree, tokenIn: BigInt(token2), tokenOut: T, inputs: inO, amountIn: backAmt, minOut: out2, me: { pubkey: zoe.pubkey, encPub: zoe.encPub }, snarkjs, wasm, zkey });
  applyLogs((await call(pool, poolIf, "swap", [s2.proofIn, s2.proofOut, s2.ext], CAROL)).logs);
  const got = (tokIs0 ? o0 : o1) + out2;
  console.log("stake 20 T -> unstake back", formatUnits(got, 18), "T (two swap fees paid, no outside swaps)");
  assert.ok(got < a && got > (a * 9930n) / 10000n, "round trip costs about two swap fees");
}
console.log("stake ok");
console.log("vault e2e ok");
process.exit(0);
