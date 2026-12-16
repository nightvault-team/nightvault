// Private perpetuals: vault v5 `exchange` + PerpEngine, real proofs, local EVM.
import assert from "node:assert/strict"; import fs from "node:fs";
import { createVM } from "@ethereumjs/vm";
import { createBlock } from "@ethereumjs/block";
import { createAddressFromString, hexToBytes, bytesToHex } from "@ethereumjs/util";
import { Interface, formatUnits } from "ethers";
import * as snarkjs from "snarkjs";
import { poseidonContract } from "circomlibjs";
import * as NV from "../src/nv.js";

const art = JSON.parse(fs.readFileSync("build/artifacts.json"));
const vm = await createVM();
const addr = (h) => createAddressFromString(h);
const ADMIN = "0x" + "a1".repeat(20), RELAY = "0x" + "c4".repeat(20), LP = "0x" + "d2".repeat(20), KEEPER = "0x" + "e5".repeat(20);
let NOW = 1_800_000_000n;
const block = () => createBlock({ header: { timestamp: NOW, number: 1n, gasLimit: 60_000_000n } }, { common: vm.common });
let lastGas = 0n;
async function deploy(bytecode, iface, args = []) {
  const data = bytecode + (iface ? iface.encodeDeploy(args).slice(2) : "");
  const r = await vm.evm.runCall({ caller: addr(ADMIN), origin: addr(ADMIN), data: hexToBytes(data), gasLimit: 30_000_000n, block: block() });
  if (r.execResult.exceptionError) throw new Error("deploy failed " + r.execResult.exceptionError.error);
  return r.createdAddress.toString();
}
async function call(to, iface, fn, args, from = ADMIN) {
  const r = await vm.evm.runCall({ caller: addr(from), origin: addr(from), to: addr(to), data: hexToBytes(iface.encodeFunctionData(fn, args)), gasLimit: 30_000_000n, block: block() });
  lastGas = r.execResult.executionGasUsed;
  if (r.execResult.exceptionError) {
    let msg = r.execResult.exceptionError.error;
    try { msg = new Interface(["error Error(string)"]).decodeErrorResult("Error", bytesToHex(r.execResult.returnValue))[0]; } catch {}
    const e = new Error(msg); e.revert = true; throw e;
  }
  const logs = (r.execResult.logs || []).map(([a, topics, data]) => ({ address: bytesToHex(a), topics: topics.map(bytesToHex), data: bytesToHex(data) }));
  return { out: iface.decodeFunctionResult(fn, bytesToHex(r.execResult.returnValue)), logs };
}
const E18 = 10n ** 18n, E8 = 10n ** 8n;
const poolIf = new Interface(art.NightvaultPool.abi), tokIf = new Interface(art.TestToken.abi);
const engIf = new Interface(art.PerpEngine.abi), feedIf = new Interface(art.TestFeed.abi);

const hasher = await deploy(poseidonContract.createCode(2));
const verifier = await deploy(art.Groth16Verifier.bytecode);
const usdg = await deploy(art.TestToken.bytecode);
const tsla = await deploy(art.TestToken.bytecode);
const fTsla = await deploy(art.TestFeed.bytecode, feedIf, ["TSLA / USD (test price)", 400n * E8, ADMIN]);
const fTslaCol = fTsla; // the same price is used when TSLA is the margin
// deploy order: engine -> vault(module = engine) -> engine.setVault
const engine = await deploy(art.PerpEngine.bytecode, engIf, ["0x" + "00".repeat(20)]);
const d6If = new Interface(art.TestDollar.abi);
const usd6 = await deploy(art.TestDollar.bytecode, d6If, [6]);
const pool = await deploy(art.NightvaultPool.bytecode, poolIf, [hasher, verifier, [usdg, tsla, usd6], engine]);
await assert.rejects(call(engine, engIf, "setVault", [pool], RELAY), /not admin/);
await call(engine, engIf, "setVault", [pool]);
await assert.rejects(call(engine, engIf, "setVault", [pool]), /vault set/);
await call(engine, engIf, "listMarket", [fTsla, tsla, 3600n, 10_000n * E18]);     // market 0: TSLA, max $10k each side
await call(engine, engIf, "listCollateral", [usdg, "0x" + "00".repeat(20), 0n, 10000n]); // $1, full value
await call(engine, engIf, "listCollateral", [tsla, fTslaCol, 3600n, 8000n]);      // stock margin counts 80%
await assert.rejects(call(engine, engIf, "listCollateral", [usdg, "0x" + "00".repeat(20), 0n, 10000n]), /listed/);

const tree = new NV.Tree();
const wasm = "web/zk/transaction.wasm", zkey = "web/zk/transaction.zkey";
function applyLogs(logs) {
  const out = [];
  for (const l of logs) { try { const ev = poolIf.parseLog(l); if (ev.name === "NewCommitment") { tree.insert(ev.args.commitment); out.push(ev.args); } } catch {} }
  return out;
}
const mineOf = (evs, k) => evs.map((ev) => ({ note: NV.tryDecrypt(ev.encryptedOutput, k, ev.commitment), index: Number(ev.index), key: k })).filter((x) => x.note && x.note.amount > 0n);
const bal = async (t, who) => (await call(t, tokIf, "balanceOf", [who])).out[0];
const held = async (t) => (await call(pool, poolIf, "moduleHeld", [t])).out[0];
const eng = async (fn, ...a) => (await call(engine, engIf, fn, a)).out;
async function invariant(col) {
  const [liq] = await eng("liquidity", col), [tm] = await eng("totalMargin", col), [res] = await eng("reserved", col);
  assert.equal(await held(col), liq + tm, "moduleHeld == liquidity + margins");
  assert.ok(liq >= res, "reserve covered");
}
async function shield(token, key, amount, from) {
  await call(token, tokIf, "mint", [from, amount]); await call(token, tokIf, "approve", [pool, amount], from);
  const tx = await NV.prepareTx({ tree, token: BigInt(token), outputs: [{ pubkey: key.pubkey, encPub: key.encPub, amount }], extAmount: amount, snarkjs, wasm, zkey });
  return mineOf(applyLogs((await call(pool, poolIf, "transact", [tx.proof, tx.ext], from)).logs), key);
}
const me = (k) => ({ pubkey: k.pubkey, encPub: k.encPub });
async function exchange(x, from = RELAY) {
  const r = await call(pool, poolIf, "exchange", [x.proofIn, x.proofOut, x.ext], from);
  return applyLogs(r.logs);
}
const setPrice = (p) => call(fTsla, feedIf, "setPrice", [p]);

// ---------- LP: Lena deposits 10,000 USDG privately and gets a sealed LP share note ----------
const lena = NV.newKey();
let ln = await shield(usdg, lena, 10_000n * E18, LP);
const lpU = NV.perpLpToken(usdg);
let x = await NV.prepareExchange({ tree, tokenIn: BigInt(usdg), tokenOut: lpU, inputs: ln, amountIn: 10_000n * E18, amountOut: 10_000n * E18 - 1000n, data: NV.perpLpInData(), me: me(lena), snarkjs, wasm, zkey });
ln = mineOf(await exchange(x), lena);
console.log("perp LP in gas", lastGas);
const lenaShares = ln.find((n) => n.note.token === lpU);
assert.equal(lenaShares.note.amount, 10_000n * E18 - 1000n);
assert.equal(await held(usdg), 10_000n * E18);
await invariant(usdg);
// an LP note cannot be withdrawn as a token
const wd = await NV.prepareTx({ tree, token: lpU, inputs: [lenaShares], extAmount: -1n, recipient: LP, outputs: [{ ...me(lena), amount: lenaShares.note.amount - 1n }], snarkjs, wasm, zkey });
await assert.rejects(call(pool, poolIf, "transact", [wd.proof, wd.ext], RELAY));

// ---------- Trader Tomas: 100 USDG margin, long TSLA $400 size ----------
const tomas = NV.newKey();
let tn = await shield(usdg, tomas, 300n * E18, LP);
const id1 = NV.newPositionId(), pos1 = NV.perpPositionToken(id1);
// more than 5x is refused
x = await NV.prepareExchange({ tree, tokenIn: BigInt(usdg), tokenOut: pos1, inputs: tn, amountIn: 100n * E18, amountOut: 1n, data: NV.perpOpenData(id1, 0, true, 600n * E18, 401n * E18), me: me(tomas), snarkjs, wasm, zkey });
await assert.rejects(exchange(x), /too much leverage/);
// price above the trader's limit is refused
x = await NV.prepareExchange({ tree, tokenIn: BigInt(usdg), tokenOut: pos1, inputs: tn, amountIn: 100n * E18, amountOut: 1n, data: NV.perpOpenData(id1, 0, true, 400n * E18, 399n * E18), me: me(tomas), snarkjs, wasm, zkey });
await assert.rejects(exchange(x), /price moved/);
// max size from the JS helper is accepted
const maxSize = NV.perpMaxSize(100n * E18, E18, 10000n);
assert.ok(maxSize > 497n * E18 && maxSize < 498n * E18, "max size about 5x " + maxSize);
x = await NV.prepareExchange({ tree, tokenIn: BigInt(usdg), tokenOut: pos1, inputs: tn, amountIn: 100n * E18, amountOut: 1n, data: NV.perpOpenData(id1, 0, true, 400n * E18, 401n * E18), me: me(tomas), snarkjs, wasm, zkey });
tn = mineOf(await exchange(x), tomas);
console.log("perp open gas", lastGas);
const p1note = tn.find((n) => n.note.token === pos1);
assert.equal(p1note.note.amount, 1n, "sealed position note");
let p = await eng("positions", id1);
assert.equal(p.size, 400n * E18); assert.equal(p.entry, 400n * E18); assert.equal(p.margin, 100n * E18 - 400n * E18 / 1000n);
await invariant(usdg);
// the same position id cannot be opened twice
x = await NV.prepareExchange({ tree, tokenIn: BigInt(usdg), tokenOut: pos1, inputs: tn.filter((n) => n.note.token === BigInt(usdg)), amountIn: 50n * E18, amountOut: 1n, data: NV.perpOpenData(id1, 0, true, 100n * E18, 401n * E18), me: me(tomas), snarkjs, wasm, zkey });
await assert.rejects(exchange(x), /bad position id/);

// price +10% after 10 hours: profit about $40, minus fees and borrow
NOW += 36_000n; await setPrice(440n * E8);
const [payout] = await eng("payoutNow", id1);
const expect = 99_600_000_000_000_000_000n + 40n * E18 - 440n * E18 / 1000n * 0n - 400n * E18 / 1000n - (400n * E18 * 2777777777n * 36_000n) / E18;
assert.ok(payout > expect - E18 / 100n && payout < expect + E18 / 100n, `payout ${formatUnits(payout, 18)} vs ${formatUnits(expect, 18)}`);
// asking for more than the payout is refused
x = await NV.prepareExchange({ tree, tokenIn: pos1, tokenOut: BigInt(usdg), inputs: [p1note], amountIn: 1n, amountOut: payout + 1n, data: NV.perpCloseData(id1), me: me(tomas), snarkjs, wasm, zkey });
await assert.rejects(exchange(x), /price moved/);
// Mallory cannot close Tomas's position: she has no note for it (the proof needs the note's key)
const mallory = NV.newKey();
await assert.rejects(NV.prepareExchange({ tree, tokenIn: pos1, tokenOut: BigInt(usdg), inputs: [{ ...p1note, key: mallory }], amountIn: 1n, amountOut: 1n, data: NV.perpCloseData(id1), me: me(mallory), snarkjs, wasm, zkey }));
const before = await held(usdg);
x = await NV.prepareExchange({ tree, tokenIn: pos1, tokenOut: BigInt(usdg), inputs: [p1note], amountIn: 1n, amountOut: payout, data: NV.perpCloseData(id1), me: me(tomas), snarkjs, wasm, zkey });
tn = [...tn.filter((n) => n.note.token === BigInt(usdg)), ...mineOf(await exchange(x), tomas)];
console.log("perp close gas", lastGas, "long +10% paid", formatUnits(payout, 18), "USDG on 100 margin");
assert.equal(before - (await held(usdg)), payout);
assert.equal((await eng("positions", id1)).size, 0n);
await invariant(usdg);
assert.equal((await eng("reserved", usdg))[0], 0n);
// a closed position note cannot be closed again (its note was spent, and the position is gone)
await assert.rejects(exchange(x), /bad position|note already spent/);

// ---------- short that loses, then liquidation ----------
let usd = tn.filter((n) => n.note.token === BigInt(usdg));
const id2 = NV.newPositionId(), pos2 = NV.perpPositionToken(id2);
x = await NV.prepareExchange({ tree, tokenIn: BigInt(usdg), tokenOut: pos2, inputs: usd, amountIn: 50n * E18, amountOut: 1n, data: NV.perpOpenData(id2, 0, false, 200n * E18, 439n * E18), me: me(tomas), snarkjs, wasm, zkey });
tn = mineOf(await exchange(x), tomas);
assert.equal((await eng("isLiquidatable", id2))[0], false);
await assert.rejects(call(engine, engIf, "liquidate", [id2], KEEPER), /not liquidatable/);
NOW += 60n; await setPrice(528n * E8); // +20% against a 4x short: equity about 50-40 = 10 > 5% of 200 = 10? borderline
NOW += 60n; await setPrice(535n * E8);
assert.equal((await eng("isLiquidatable", id2))[0], true);
const liqBefore = (await eng("liquidity", usdg))[0];
await call(engine, engIf, "liquidate", [id2], KEEPER);
console.log("perp liquidate gas", lastGas);
assert.equal(await bal(usdg, KEEPER), 200n * E18 * 50n / 10000n, "keeper reward 0.5% of size");
assert.ok((await eng("liquidity", usdg))[0] > liqBefore, "rest of margin goes to the pool");
await invariant(usdg);
// the holder's note is now worthless
const p2note = tn.find((n) => n.note.token === pos2);
x = await NV.prepareExchange({ tree, tokenIn: pos2, tokenOut: BigInt(usdg), inputs: [p2note], amountIn: 1n, amountOut: 1n, data: NV.perpCloseData(id2), me: me(tomas), snarkjs, wasm, zkey });
await assert.rejects(exchange(x), /bad position/);

// ---------- stale price: trading stops, nothing else breaks ----------
usd = tn.filter((n) => n.note.token === BigInt(usdg));
const id3 = NV.newPositionId(), pos3 = NV.perpPositionToken(id3);
NOW += 3601n;
x = await NV.prepareExchange({ tree, tokenIn: BigInt(usdg), tokenOut: pos3, inputs: usd, amountIn: 20n * E18, amountOut: 1n, data: NV.perpOpenData(id3, 0, true, 50n * E18, 600n * E18), me: me(tomas), snarkjs, wasm, zkey });
await assert.rejects(exchange(x), /price unavailable/);
await setPrice(500n * E8);

// ---------- OI cap ----------
const bigK = NV.newKey();
let bn = await shield(usdg, bigK, 5000n * E18, LP);
const id4 = NV.newPositionId();
x = await NV.prepareExchange({ tree, tokenIn: BigInt(usdg), tokenOut: NV.perpPositionToken(id4), inputs: bn, amountIn: 2500n * E18, amountOut: 1n, data: NV.perpOpenData(id4, 0, true, 10_001n * E18, 600n * E18), me: me(bigK), snarkjs, wasm, zkey });
await assert.rejects(exchange(x), /market full|pool too small/);

// ---------- stock token as margin: 1 TSLA ($500, counts 80%) ----------
const sara = NV.newKey();
let sn = await shield(tsla, sara, E18, LP);
const id5 = NV.newPositionId(), pos5 = NV.perpPositionToken(id5);
// TSLA pays out in TSLA: needs a TSLA LP pool first
x = await NV.prepareExchange({ tree, tokenIn: BigInt(tsla), tokenOut: pos5, inputs: sn, amountIn: E18 / 2n, amountOut: 1n, data: NV.perpOpenData(id5, 0, false, 500n * E18, 499n * E18), me: me(sara), snarkjs, wasm, zkey });
await assert.rejects(exchange(x), /pool too small/);
const lpT = NV.perpLpToken(tsla);
let tl = await shield(tsla, lena, 10n * E18, LP);
x = await NV.prepareExchange({ tree, tokenIn: BigInt(tsla), tokenOut: lpT, inputs: tl, amountIn: 10n * E18, amountOut: 10n * E18 - 1000n, data: NV.perpLpInData(), me: me(lena), snarkjs, wasm, zkey });
tl = mineOf(await exchange(x), lena);
// 0.5 TSLA = $250 * 80% = $200 -> at most ~$1000 size
x = await NV.prepareExchange({ tree, tokenIn: BigInt(tsla), tokenOut: pos5, inputs: sn, amountIn: E18 / 2n, amountOut: 1n, data: NV.perpOpenData(id5, 0, false, 1001n * E18, 499n * E18), me: me(sara), snarkjs, wasm, zkey });
await assert.rejects(exchange(x), /too much leverage/);
x = await NV.prepareExchange({ tree, tokenIn: BigInt(tsla), tokenOut: pos5, inputs: sn, amountIn: E18 / 2n, amountOut: 1n, data: NV.perpOpenData(id5, 0, false, 500n * E18, 499n * E18), me: me(sara), snarkjs, wasm, zkey });
sn = mineOf(await exchange(x), sara);
await invariant(tsla);
NOW += 60n; await setPrice(450n * E8); // short wins 10%; margin token also fell
const [pay5] = await eng("payoutNow", id5);
x = await NV.prepareExchange({ tree, tokenIn: pos5, tokenOut: BigInt(tsla), inputs: sn.filter((n) => n.note.token === pos5), amountIn: 1n, amountOut: pay5, data: NV.perpCloseData(id5), me: me(sara), snarkjs, wasm, zkey });
sn = mineOf(await exchange(x), sara);
console.log("TSLA-margin short -10% paid", formatUnits(pay5, 18), "TSLA on 0.499 margin");
await invariant(tsla);

// ---------- LP out: only free liquidity, pro rata ----------
const [liqU] = await eng("liquidity", usdg), [totU] = await eng("lpTotal", usdg);
const share = lenaShares.note.amount;
const fair = (share * liqU) / totU;
x = await NV.prepareExchange({ tree, tokenIn: lpU, tokenOut: BigInt(usdg), inputs: [lenaShares], amountIn: share, amountOut: fair + 1n, data: NV.perpLpOutData(), me: me(lena), snarkjs, wasm, zkey });
await assert.rejects(exchange(x), /slippage/);
x = await NV.prepareExchange({ tree, tokenIn: lpU, tokenOut: BigInt(usdg), inputs: [lenaShares], amountIn: share, amountOut: fair, data: NV.perpLpOutData(), me: me(lena), snarkjs, wasm, zkey });
ln = mineOf(await exchange(x), lena);
console.log("LP 10000 USDG ->", formatUnits(fair, 18), "USDG after trader PnL and fees");
await invariant(usdg);

// ---------- a 6-decimal dollar (like real USDG) ----------
{
  await call(engine, engIf, "listCollateral", [usd6, "0x" + "00".repeat(20), 0n, 10000n]);
  const E6 = 10n ** 6n, k6 = NV.newKey();
  const sh6 = async (amt) => { await call(usd6, d6If, "mint", [amt], LP); await call(usd6, d6If, "approve", [pool, amt], LP);
    const tx = await NV.prepareTx({ tree, token: BigInt(usd6), outputs: [{ ...me(k6), amount: amt }], extAmount: amt, snarkjs, wasm, zkey });
    return mineOf(applyLogs((await call(pool, poolIf, "transact", [tx.proof, tx.ext], LP)).logs), k6); };
  await assert.rejects(call(usd6, d6If, "mint", [1001n * E6], LP), /max 1000/);
  let n6 = await sh6(1000n * E6);
  x = await NV.prepareExchange({ tree, tokenIn: BigInt(usd6), tokenOut: NV.perpLpToken(usd6), inputs: n6, amountIn: 1000n * E6, amountOut: 1000n * E6 - 1000n, data: NV.perpLpInData(), me: me(k6), snarkjs, wasm, zkey });
  await exchange(x);
  n6 = await sh6(100n * E6);
  const id6 = NV.newPositionId(), p6 = NV.perpPositionToken(id6);
  x = await NV.prepareExchange({ tree, tokenIn: BigInt(usd6), tokenOut: p6, inputs: n6, amountIn: 100n * E6, amountOut: 1n, data: NV.perpOpenData(id6, 0, true, 501n * E18, 999n * E18), me: me(k6), snarkjs, wasm, zkey });
  await assert.rejects(exchange(x), /too much leverage/);
  x = await NV.prepareExchange({ tree, tokenIn: BigInt(usd6), tokenOut: p6, inputs: n6, amountIn: 100n * E6, amountOut: 1n, data: NV.perpOpenData(id6, 0, true, 400n * E18, 999n * E18), me: me(k6), snarkjs, wasm, zkey });
  n6 = mineOf(await exchange(x), k6);
  const q6 = await eng("positions", id6);
  assert.equal(q6.margin, 100n * E6 - 400_000n, "6-decimal margin after 0.40 fee");
  assert.equal(q6.reserve, 400n * E6, "reserve in 6 decimals");
  NOW += 60n; await setPrice(495n * E8); // +10%
  const [pay6] = await eng("payoutNow", id6);
  assert.ok(pay6 > 139n * E6 && pay6 < 140n * E6, "6-decimal payout " + pay6);
  x = await NV.prepareExchange({ tree, tokenIn: p6, tokenOut: BigInt(usd6), inputs: n6.filter((n) => n.note.token === p6), amountIn: 1n, amountOut: pay6, data: NV.perpCloseData(id6), me: me(k6), snarkjs, wasm, zkey });
  await exchange(x);
  await invariant(usd6);
  console.log("6-decimal dollar ok, paid", formatUnits(pay6, 6));
}

// ---------- admin can list, never move funds; handover ----------
await assert.rejects(call(engine, engIf, "listMarket", [fTsla, tsla, 60n, 1n], RELAY), /not admin/);
await assert.rejects(call(pool, poolIf, "modulePay", [usdg, RELAY, 1n], ADMIN), /not module/);
await assert.rejects(call(engine, engIf, "onExchange", [usdg, 1n, "0x" + lpU.toString(16).padStart(40, "0"), 1n, NV.perpLpInData()], ADMIN), /not vault/);
{ // batch listing + test feed set (used by the testnet deploy page)
  const fsIf = new Interface(art.TestFeedSet.abi);
  const set = await deploy(art.TestFeedSet.bytecode, fsIf, [["AMZN / USD (test price)", "NFLX / USD (test price)"], 100n * E8]);
  const f0 = (await call(set, fsIf, "feeds", [0])).out[0], f1 = (await call(set, fsIf, "feeds", [1])).out[0];
  assert.equal((await call(f0, feedIf, "owner", [])).out[0].toLowerCase(), ADMIN);
  await assert.rejects(call(f1, feedIf, "setPrice", [1n], RELAY), /not owner/);
  const n0 = (await eng("marketCount"))[0];
  await call(engine, engIf, "listMarkets", [[f0, f1], [usdg, tsla], 3600n, 1000n * E18]);
  assert.equal((await eng("marketCount"))[0], n0 + 2n);
  const t2 = await deploy(art.TestToken.bytecode), t3 = await deploy(art.TestToken.bytecode);
  await call(engine, engIf, "listCollaterals", [[t2, t3], [f0, "0x" + "00".repeat(20)], 3600n, [8000, 10000]]);
  assert.equal((await eng("collaterals", t3)).haircutBps, 10000n);
  await assert.rejects(call(engine, engIf, "listMarkets", [[f0], [usdg], 3600n, 1n], RELAY), /not admin/);
}
await call(engine, engIf, "transferAdmin", [LP]); await call(engine, engIf, "acceptAdmin", [], LP);
await call(engine, engIf, "renounceAdmin", [], LP);
await assert.rejects(call(engine, engIf, "listMarket", [fTsla, tsla, 60n, 1n], LP), /not admin/);
// vault: every real token is backed
for (const t of [usdg, tsla]) assert.ok((await bal(t, pool)) >= (await held(t)));
console.log("perp e2e ok");
process.exit(0);
