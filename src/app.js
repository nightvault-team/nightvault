// Nightvault Shield & send (testnet). Browser only. Keys stay in this browser.
import * as NV from "./nv.js";
import { Interface, AbiCoder, formatUnits, parseUnits, getAddress, isAddress } from "ethers";

const $ = (id) => document.getElementById(id);
let NET = NV.NETS[46630], RPC = NET.rpc, CHAIN = NET.chain;
const KEY_STORE = "nvVaultKey";
let CFG, pool, me = null, key = null, tree, myNotes = [], syncing = false;
const ERC20 = new Interface(["function approve(address,uint256) returns (bool)", "function allowance(address,address) view returns (uint256)", "function balanceOf(address) view returns (uint256)"]);

const rpcRead = (method, params) => NV.rpcPost(RPC, method, params);
const wallet = (method, params) => window.ethereum.request({ method, params });
const symOf = (addr) => Object.entries(CFG.tokens).find(([, a]) => a.toLowerCase() === addr.toLowerCase())?.[0] || addr.slice(0, 8);
function status(t, cls = "") { $("status").textContent = t; $("status").className = "status " + cls; }

async function ensureChain() {
  try { await wallet("wallet_switchEthereumChain", [{ chainId: CHAIN }]); }
  catch (e) {
    if (e.code !== 4902) throw e;
    await wallet("wallet_addEthereumChain", [{ chainId: CHAIN, chainName: NET.name, nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 },
      rpcUrls: [RPC], ...(NET.explorer ? { blockExplorerUrls: [NET.explorer] } : {}) }]);
  }
}

// ---- key ----
function loadKey() {
  try { const s = localStorage.getItem(KEY_STORE); if (s) key = NV.fromPrivate(BigInt(s)); } catch {}
  renderKey();
}
function saveKey(k) { key = k; try { localStorage.setItem(KEY_STORE, "0x" + k.priv.toString(16)); } catch {} renderKey(); sync(); }
function renderKey() {
  $("keyNone").hidden = !!key; $("keySome").hidden = !key;
  if (key) $("myAddr").textContent = key.address;
}

// ---- sync ----
async function sync() {
  if (!key || syncing) return; syncing = true;
  try {
    status("Reading the vault…");
    const head = parseInt(await rpcRead("eth_blockNumber", []), 16);
    const topic = pool.getEvent("NewCommitment").topicHash;
    const logs = await NV.logsIn(rpcRead, { address: CFG.pool, topics: [topic] }, CFG.deployBlock, head);
    tree = new NV.Tree();
    const evs = logs.map((l) => pool.parseLog(l).args).sort((a, b) => Number(a.index - b.index));
    const found = [];
    for (const ev of evs) {
      tree.insert(ev.commitment);
      const n = NV.tryDecrypt(ev.encryptedOutput, key, ev.commitment);
      if (n && n.amount > 0n) found.push({ note: n, index: Number(ev.index) });
    }
    // drop spent notes
    myNotes = [];
    for (const f of found) {
      const nf = NV.nullifierOf(f.note, f.index, key.priv);
      const spent = await rpcRead("eth_call", [{ to: CFG.pool, data: pool.encodeFunctionData("nullifierSpent", ["0x" + nf.toString(16).padStart(64, "0")]) }, "latest"]);
      if (BigInt(spent) === 0n) myNotes.push(f);
    }
    renderBalances(); if (PAIRS.length) renderPools(); if (ENG) renderPerp();
    status(`Synced · ${evs.length} notes in the vault · block ${head.toLocaleString("en-US")}`, "ok");
  } catch (e) { console.error(e); status("Could not read the vault: " + e.message, "bad"); }
  finally { syncing = false; }
}
function renderBalances() {
  const tb = $("bal"); tb.replaceChildren();
  const sums = {};
  for (const f of myNotes) { const a = getAddress("0x" + f.note.token.toString(16).padStart(40, "0")); sums[a] = (sums[a] || { total: 0n, n: 0 }); sums[a].total += f.note.amount; sums[a].n++; }
  for (const [sym, addr] of Object.entries(CFG.tokens)) {
    const s = sums[getAddress(addr)] || { total: 0n, n: 0 };
    const tr = document.createElement("tr");
    for (const t of [sym, formatUnits(s.total, decOf(sym)), String(s.n)]) { const td = document.createElement("td"); td.textContent = t; tr.append(td); }
    tb.append(tr);
  }
  for (const c of PERP.cols) {
    const s = myNotes.filter((f) => f.note.token === c.lp).reduce((t, f) => t + f.note.amount, 0n); if (s === 0n) continue;
    const tr = document.createElement("tr");
    for (const t of [`Perp pool ${c.sym}`, c.tot > 0n ? `${Number((s * 10000n) / c.tot) / 100}% of pool` : "0", String(myNotes.filter((f) => f.note.token === c.lp).length)]) { const td = document.createElement("td"); td.textContent = t; tr.append(td); }
    tb.append(tr);
  }
  for (const p of PAIRS) {
    const s = sealedShares(p); if (s === 0n) continue;
    const tr = document.createElement("tr");
    for (const t of [`Share ${symOf(p.t0)}/${symOf(p.t1)}`, fmtShares(s, p), String(myNotes.filter((f) => f.note.token === p.lp).length)]) { const td = document.createElement("td"); td.textContent = t; tr.append(td); }
    tb.append(tr);
  }
}
const sealedShares = (p) => myNotes.filter((f) => f.note.token === p.lp).reduce((s, f) => s + f.note.amount, 0n);
const fmtShares = (s, p) => (p.total > 0n ? `${Number((s * 10000n) / p.total) / 100}% of pool` : "0");

// ---- transact ----
async function proveAndSend(args, label) {
  status(`Building the private proof for ${label}… this can take up to a minute`);
  const t0 = performance.now();
  const tx = await NV.prepareTx({ tree, ...args, snarkjs: window.snarkjs, wasm: "./zk/transaction.wasm", zkey: "./zk/transaction.zkey" });
  status(`Proof ready in ${((performance.now() - t0) / 1000).toFixed(1)} s · simulating…`);
  const data = pool.encodeFunctionData("transact", [tx.proof, tx.ext]);
  await send({ to: CFG.pool, data }, label);
}
async function send(tx, label) {
  await ensureChain();
  const full = { from: me, ...tx };
  const gas = await wallet("eth_estimateGas", [full]);   // simulate first: reverts are shown before signing
  status(`Simulation ok for ${label} · confirm in your wallet`);
  const hash = await wallet("eth_sendTransaction", [{ ...full, gas: "0x" + Math.ceil(parseInt(gas, 16) * 1.2).toString(16) }]);
  status(`${label}: sent, waiting for the block…`);
  let rc = null;
  while (!rc) { await new Promise((r) => setTimeout(r, 1500)); rc = await rpcRead("eth_getTransactionReceipt", [hash]); }
  if (rc.status !== "0x1") throw new Error(label + " failed on chain");
  status(`${label} done.`, "ok");
}
function pickNotes(token, need) {
  const mine = myNotes.filter((f) => f.note.token === BigInt(token)).sort((a, b) => (b.note.amount > a.note.amount ? 1 : -1));
  const pick = mine.slice(0, 2), have = pick.reduce((s, f) => s + f.note.amount, 0n);
  if (have < need) {
    const all = mine.reduce((s, f) => s + f.note.amount, 0n);
    throw new Error(all >= need ? "Your balance is split across too many notes. Send a smaller amount first to merge them." : "Not enough shielded balance.");
  }
  return { inputs: pick.map((f) => ({ note: f.note, index: f.index, key })), change: have - need };
}
const self = () => ({ pubkey: key.pubkey, encPub: key.encPub });
function spendable(token) {
  const mine = myNotes.filter((f) => f.note.token === BigInt(token)).sort((a, b) => (b.note.amount > a.note.amount ? 1 : -1));
  return { top2: mine.slice(0, 2).reduce((s, f) => s + f.note.amount, 0n), n: mine.length };
}
function clearAmt(...ids) { for (const id of ids) $(id).value = ""; }
function setupMax() {
  for (const b of document.querySelectorAll("button.max")) b.onclick = async () => {
    const id = b.dataset.for, token = $(b.dataset.tok).value;
    try {
      let v;
      if (id === "shAmt") {
        if (!me) throw new Error("Connect your wallet first.");
        v = BigInt(await rpcRead("eth_call", [{ to: token, data: ERC20.encodeFunctionData("balanceOf", [me]) }, "latest"]));
      } else {
        if (!key) throw new Error("Create or restore your vault key first.");
        const s = spendable(token); v = s.top2;
        if (s.n > 2) status("Max uses your two largest notes. Send to yourself first to merge the rest.");
      }
      if (v === 0n) throw new Error("Nothing to use for this token.");
      $(id).value = formatUnits(v, decOf(token)).replace(/\.0$/, "");
      if (id === "swAmt") renderQuote();
      if (id === "stAmt") renderStake();
      if (id === "pAmt") renderPerp();
    } catch (e) { status(e.message, "bad"); }
  };
}
function friendly(e) {
  const m = e.shortMessage || e.message || String(e);
  if (/deposit cap/i.test(m) || /deposit cap/i.test(JSON.stringify(e.data || e.error || ""))) return "This would put the vault above its deposit cap for this token. The vault is new, so it holds a limited amount for now. Try a smaller amount. Withdrawals are never capped.";
  const msgs = [[/price unavailable|price paused|sequencer down/, "There is no fresh price for this market right now, so opening and closing are paused. Your notes stay safe. Try again when the price updates."],
    [/too much leverage/, "That is more than 5x. Use a lower leverage or more margin."], [/pool too small/, "The pool does not have enough free liquidity for this size. Try a smaller size."],
    [/market full/, "This market has reached its size limit for that side. Try a smaller size."], [/price moved/, "The price moved past your limit. Try again, or allow a larger price move."],
    [/liquidity in use/, "Part of this pool is backing open positions. Take out a smaller share, or wait for positions to close."]];
  for (const [re, t] of msgs) if (re.test(m) || re.test(JSON.stringify(e.data || e.error || ""))) return t;
  return m.slice(0, 360);
}
async function run(btn, fn) {
  if (!me) { status("Connect your wallet first.", "bad"); return; }
  if (!key) { status("Create or restore your vault key first.", "bad"); return; }
  btn.disabled = true;
  try { await sync(); await fn(); await sync(); }
  catch (e) { console.error(e); status(friendly(e), "bad"); }
  finally { btn.disabled = false; }
}
// token decimals: from the config (USDG on mainnet has 6), 18 otherwise
function decOf(t) {
  const d = CFG.decimals || {}; if (t == null) return 18;
  if (d[t] != null) return d[t];
  const e = Object.entries(CFG.tokens).find(([, a]) => a.toLowerCase() === String(typeof t === "bigint" ? getAddress("0x" + t.toString(16).padStart(40, "0")) : t).toLowerCase());
  return e && d[e[0]] != null ? d[e[0]] : 18;
}
const amtRe = (dec) => new RegExp(`^\\d+(\\.\\d{1,${dec}})?$`);
function amountOf(id, tok) {
  const v = $(id).value.trim(), dec = decOf(tok);
  if (!amtRe(dec).test(v) || Number(v) <= 0) throw new Error(dec < 18 ? `Enter an amount like 1 or 0.5 (at most ${dec} decimals)` : "Enter an amount like 1 or 0.5");
  return parseUnits(v, dec);
}

// testnet-only bits (faucet, test notes) hide on mainnet; labels follow the network
function applyNet() {
  document.title = document.title.replace(/testnet|mainnet/i, NET.label);
  for (const e of document.querySelectorAll("[data-net]")) e.textContent = NET.test ? e.dataset.test || e.textContent : e.dataset.net;
  for (const e of document.querySelectorAll(".testonly")) e.hidden = !NET.test;
  if (!CFG.perp || !CFG.perp.dollar) { const f = $("bFaucet"); if (f) f.hidden = true; }
}
// ---- boot ----
export async function start() {
  const { url, old } = NV.configUrl(location.search);
  try { CFG = await (await fetch(url, { cache: "no-store" })).json(); }
  catch { status("The vault is not deployed yet.", "bad"); $("app").hidden = true; return; }
  NET = NV.netOf(CFG); RPC = NET.rpc; CHAIN = NET.chain;
  applyNet();
  pool = new Interface(CFG.poolAbi);
  for (const id of ["shTok", "sdTok", "wdTok"]) for (const s of Object.keys(CFG.tokens)) { const o = document.createElement("option"); o.value = CFG.tokens[s]; o.textContent = s; $(id).append(o); }
  $("poolAddr").textContent = CFG.pool;
  if (old) { document.title = `Old vault v${old} · Nightvault ${NET.label}`; $("app").insertAdjacentHTML("afterbegin", `<div class="panel" style="margin-top:14px;border-color:var(--warn)"><h2>Old vault v${old}</h2><p class="warn">This page shows the older vault so you can take out what you left there. Use Withdraw to move your tokens to a wallet, then shield them again on the <a href="./shield.html" style="color:var(--gold)">current vault</a>.</p></div>`); }
  loadKey();
  $("bConnect").onclick = async () => {
    if (!window.ethereum) { status("No browser wallet found.", "bad"); return; }
    [me] = await wallet("eth_requestAccounts", []); await ensureChain();
    $("who").textContent = `${me.slice(0, 6)}…${me.slice(-4)} · ${NET.label}`;
    $("bConnect").textContent = "Connected"; $("bConnect").disabled = true; sync(); loadPairs().catch(() => {});
  };
  // after a reload, reconnect silently if this site was already allowed (no wallet popup)
  if (window.ethereum) wallet("eth_accounts", []).then(async (a) => {
    if (!a || !a[0] || me) return;
    me = a[0]; $("who").textContent = `${me.slice(0, 6)}…${me.slice(-4)} · ${NET.label}`;
    $("bConnect").textContent = "Connected"; $("bConnect").disabled = true; sync(); loadPairs().catch(() => {});
  }).catch(() => {});
  $("bNewKey").onclick = () => saveKey(NV.newKey());
  $("bRestore").onclick = () => {
    const v = $("restore").value.trim();
    if (!/^0x[0-9a-fA-F]{1,64}$/.test(v)) { status("That is not a vault key backup.", "bad"); return; }
    $("restore").value = ""; saveKey(NV.fromPrivate(BigInt(v)));
  };
  let hideT = 0;
  const hideBackup = () => { clearTimeout(hideT); $("backup").textContent = ""; $("backupBox").hidden = true; $("bBackup").textContent = "Show backup"; };
  $("bBackup").onclick = () => {
    if (!$("backupBox").hidden) return hideBackup();
    $("backup").textContent = "0x" + key.priv.toString(16); $("backupBox").hidden = false; $("bBackup").textContent = "Hide backup";
    hideT = setTimeout(hideBackup, 60000);
  };
  $("bCopy").onclick = async () => { try { await navigator.clipboard.writeText(key.address); status("Address copied.", "ok"); } catch { status("Copy failed. Select the text and copy it.", "bad"); } };
  $("bSync").onclick = () => sync();

  $("bShield").onclick = (e) => run(e.target, async () => {
    const token = $("shTok").value, amt = amountOf("shAmt", token);
    const bal = BigInt(await rpcRead("eth_call", [{ to: token, data: ERC20.encodeFunctionData("balanceOf", [me]) }, "latest"]));
    if (bal < amt) throw new Error("Your wallet does not hold that much.");
    await checkCap(token, amt);
    const allow = BigInt(await rpcRead("eth_call", [{ to: token, data: ERC20.encodeFunctionData("allowance", [me, CFG.pool]) }, "latest"]));
    if (allow !== amt) await send({ to: token, data: ERC20.encodeFunctionData("approve", [CFG.pool, amt]) }, "Approve exact amount");
    await proveAndSend({ token: BigInt(token), outputs: [{ ...self(), amount: amt }], extAmount: amt }, "Shield");
    clearAmt("shAmt");
  });
  $("bSend").onclick = (e) => run(e.target, async () => {
    const token = $("sdTok").value, amt = amountOf("sdAmt", token), to = NV.parseAddress($("sdTo").value.trim());
    const { inputs, change } = pickNotes(token, amt);
    await proveAndSend({ token: BigInt(token), inputs, outputs: [{ ...to, amount: amt }, { ...self(), amount: change }], extAmount: 0n }, "Private send");
    clearAmt("sdAmt");
  });
  $("bWithdraw").onclick = (e) => run(e.target, async () => {
    const token = $("wdTok").value, amt = amountOf("wdAmt", token), to = $("wdTo").value.trim();
    if (!isAddress(to)) throw new Error("Enter a 0x address to receive the tokens.");
    const { inputs, change } = pickNotes(token, amt);
    await proveAndSend({ token: BigInt(token), inputs, outputs: [{ ...self(), amount: change }], extAmount: -amt, recipient: getAddress(to) }, "Withdraw");
    clearAmt("wdAmt");
  });
  setupPools();
  setupPerp();
  setupMax();
}

// ---- pools + private swap ----
let PAIRS = [];
const call = async (fn, args) => pool.decodeFunctionResult(fn, await rpcRead("eth_call", [{ to: CFG.pool, data: pool.encodeFunctionData(fn, args) }, "latest"]));
const fmt = (v, d = 4, tok) => { const s = formatUnits(v, decOf(tok)); const [i, f = ""] = s.split("."); const t = f.slice(0, d).replace(/0+$/, ""); return t ? `${i}.${t}` : i; };
async function loadPairs() {
  const n = Number((await call("pairCount", []))[0]);
  const out = [];
  for (let i = 0; i < n; i++) {
    const id = (await call("pairIds", [i]))[0];
    const p = await call("pairs", [id]);
    const mine = me ? (await call("sharesOf", [id, me]))[0] : 0n;
    out.push({ id, t0: getAddress(p[0]), t1: getAddress(p[1]), r0: p[2], r1: p[3], total: p[4], mine, lp: NV.lpToken(id) });
  }
  PAIRS = out; renderPools(); if (key) renderBalances();
}
const pairOf = (a, b) => PAIRS.find((p) => (p.t0 === getAddress(a) && p.t1 === getAddress(b)) || (p.t1 === getAddress(a) && p.t0 === getAddress(b)));
const resv = (p, tin) => (p.t0 === getAddress(tin) ? [p.r0, p.r1] : [p.r1, p.r0]);
function fillSelect(id, items, keep) {
  const el = $(id), old = keep ? el.value : "";
  el.replaceChildren(...items.map(([v, t]) => { const o = document.createElement("option"); o.value = v; o.textContent = t; return o; }));
  if (old && items.some(([v]) => v === old)) el.value = old;
}
function renderPools() {
  const tb = $("pools"); tb.replaceChildren();
  if (!PAIRS.length) { const tr = document.createElement("tr"), td = document.createElement("td"); td.colSpan = 3; td.textContent = "No pools yet."; tr.append(td); tb.append(tr); }
  for (const p of PAIRS) {
    const tr = document.createElement("tr");
    const all = p.mine + sealedShares(p);
    const share = p.total > 0n ? Number((all * 10000n) / p.total) / 100 : 0;
    for (const t of [`${symOf(p.t0)} / ${symOf(p.t1)}`, p.total > 0n ? `${fmt(p.r0, 4, p.t0)} ${symOf(p.t0)} · ${fmt(p.r1, 4, p.t1)} ${symOf(p.t1)}` : "Empty", all > 0n ? `${share}%` : "—"]) {
      const td = document.createElement("td"); td.textContent = t; tr.append(td);
    }
    tb.append(tr);
  }
  const froms = [...new Set(PAIRS.flatMap((p) => [p.t0, p.t1]))];
  fillSelect("swFrom", froms.map((a) => [a, symOf(a)]), true);
  renderSwapTo();
  fillSelect("lpPair", PAIRS.map((p) => [p.id, `${symOf(p.t0)} / ${symOf(p.t1)}`]), true);
  renderLp();
  fillSelect("stPair", PAIRS.map((p) => [p.id, `${symOf(p.t0)} / ${symOf(p.t1)}`]), true);
  renderStake();
}
function renderSwapTo() {
  const f = $("swFrom").value;
  const tos = PAIRS.filter((p) => f && (p.t0 === getAddress(f) || p.t1 === getAddress(f))).map((p) => (p.t0 === getAddress(f) ? p.t1 : p.t0));
  fillSelect("swTo", tos.map((a) => [a, symOf(a)]), true);
  renderQuote();
}
function slipBps() { return BigInt($("swSlip").value); }
function renderQuote() {
  const el = $("swQuote");
  try {
    const p = pairOf($("swFrom").value, $("swTo").value);
    if (!p) { el.textContent = "Pick two tokens that share a pool."; return; }
    if (p.total === 0n) { el.textContent = "This pool is empty. Add liquidity first."; return; }
    const v = $("swAmt").value.trim();
    if (!/^\d+(\.\d{1,18})?$/.test(v) || Number(v) <= 0) { el.textContent = "Type an amount to see an estimate."; return; }
    const [rIn, rOut] = resv(p, $("swFrom").value);
    const q = NV.quoteOut(parseUnits(v, decOf($("swFrom").value)), rIn, rOut), min = (q * (10000n - slipBps())) / 10000n;
    el.textContent = `Estimate ${fmt(q, 6, $("swTo").value)} ${symOf($("swTo").value)} · you get at least ${fmt(min, 6, $("swTo").value)} · pool fee 0.30%`;
  } catch (e) { el.textContent = ""; }
}
function lpPair() { return PAIRS.find((p) => p.id === $("lpPair").value); }
function renderLp() {
  const p = lpPair();
  $("lpA").previousSibling.textContent = p ? `Amount of ${symOf(p.t0)}` : "Amount";
  $("lpB").previousSibling.textContent = p ? `Amount of ${symOf(p.t1)}` : "Amount";
  $("lpHint").textContent = !p ? "" : p.total === 0n ? (NET.test ? "Empty pool: the first deposit sets the ratio. On testnet this ratio is not a market price." : "Empty pool: the first deposit sets the price ratio. Match the market price, or the first trades will take the difference.") : "The second amount follows the pool ratio.";
  const sealed = p ? sealedShares(p) : 0n, pct = (x) => `${Number((x * 10000n) / p.total) / 100}%`;
  const parts = [];
  if (p && p.mine > 0n) parts.push(`${pct(p.mine)} public`);
  if (p && sealed > 0n) parts.push(`${pct(sealed)} private`);
  $("lpMine").textContent = parts.length ? `Your share of this pool: ${parts.join(" · ")}` : "You have no share in this pool.";
  const priv = $("lpPriv").checked;
  $("bAddLp").textContent = priv ? "Add liquidity privately" : "Add liquidity";
  $("bRmLp").textContent = priv ? "Remove private share" : "Remove liquidity";
  $("lpSrc").textContent = priv ? "Paid from your shielded balance. Your share stays a sealed note in the vault, and what you take out comes back as sealed notes." : "Paid from your wallet. Anyone can see the wallet that added it.";
}
function lpFollow() {
  const p = lpPair(); if (!p || p.total === 0n) return;
  const v = $("lpA").value.trim();
  if (!amtRe(decOf(p.t0)).test(v)) return;
  $("lpB").value = formatUnits((parseUnits(v, decOf(p.t0)) * p.r1) / p.r0, decOf(p.t1));
}
// Refuse before any signature when the deposit would go over the vault's cap (v4+).
async function checkCap(token, amt) {
  if (!pool.getFunction("depositCap")) return;
  const cap = BigInt(await rpcRead("eth_call", [{ to: CFG.pool, data: pool.encodeFunctionData("depositCap", [token]) }, "latest"]));
  if (cap === 0n) return;
  const held = BigInt(await rpcRead("eth_call", [{ to: token, data: ERC20.encodeFunctionData("balanceOf", [CFG.pool]) }, "latest"]));
  if (held + amt > cap) throw new Error("deposit cap");
}
async function approveExact(token, amt) {
  const allow = BigInt(await rpcRead("eth_call", [{ to: token, data: ERC20.encodeFunctionData("allowance", [me, CFG.pool]) }, "latest"]));
  if (allow !== amt) await send({ to: token, data: ERC20.encodeFunctionData("approve", [CFG.pool, amt]) }, `Approve exact ${symOf(token)}`);
}
async function walletBal(token) { return BigInt(await rpcRead("eth_call", [{ to: token, data: ERC20.encodeFunctionData("balanceOf", [me]) }, "latest"])); }
// ---- stake: one token in, private pool share out ----
const stPair = () => PAIRS.find((p) => p.id === $("stPair").value);
const otherOf = (p, t) => (p.t0 === getAddress(t) ? p.t1 : p.t0);
function renderStake() {
  const p = stPair();
  fillSelect("stTok", p ? [[p.t0, symOf(p.t0)], [p.t1, symOf(p.t1)]] : [], true);
  const tok = $("stTok").value;
  $("stBackTxt").textContent = p && tok ? `Get it all back as ${symOf(tok)}` : "Get it all back as one token";
  if (!p) { $("stInfo").textContent = "No pools yet."; $("stMine").textContent = ""; return; }
  const sealed = sealedShares(p);
  if (sealed > 0n && p.total > 0n) {
    const v0 = (sealed * p.r0) / p.total, v1 = (sealed * p.r1) / p.total;
    const [rT, rO] = resv(p, tok), [vT, vO] = p.t0 === getAddress(tok) ? [v0, v1] : [v1, v0];
    const worth = vT + (vO * rT) / rO;
    $("stMine").textContent = `Your stake: ${Number((sealed * 10000n) / p.total) / 100}% of the pool · ${fmt(v0, 4, p.t0)} ${symOf(p.t0)} + ${fmt(v1, 4, p.t1)} ${symOf(p.t1)} · worth about ${fmt(worth, 6, tok)} ${symOf(tok)} at the pool price`;
  } else $("stMine").textContent = "You have no stake in this pool.";
  if (p.total === 0n) { $("stInfo").textContent = "This pool has no liquidity yet, so staking opens once someone adds some."; return; }
  const v = $("stAmt").value.trim();
  if (!/^\d+(\.\d{1,18})?$/.test(v) || Number(v) <= 0) { $("stInfo").textContent = "Type an amount to see the plan."; return; }
  const a = parseUnits(v, decOf(tok)), [rIn, rOut] = resv(p, tok), sw = NV.zapSwapIn(a, rIn);
  $("stInfo").textContent = `Plan: swap ${fmt(sw, 6, tok)} ${symOf(tok)} to ${symOf(otherOf(p, tok))}, then add the rest and what you get to the pool.`;
}
async function stakeRun() {
  await loadPairs();
  const p = stPair(); if (!p) throw new Error("Pick a pool.");
  if (p.total === 0n) throw new Error("This pool has no liquidity yet.");
  const tok = getAddress($("stTok").value), oth = otherOf(p, tok), a = amountOf("stAmt", tok);
  pickNotes(tok, a);                         // enough shielded balance?
  const [rIn, rOut] = resv(p, tok);
  const sw = NV.zapSwapIn(a, rIn);
  const minOut = (NV.quoteOut(sw, rIn, rOut) * (10000n - BigInt($("stSlip").value))) / 10000n;
  if (sw === 0n || minOut === 0n) throw new Error("That amount is too small for this pool.");
  status("Step 1 of 2 · building two private proofs for the swap… this can take up to a minute");
  const s1 = await NV.prepareSwap({ tree, tokenIn: BigInt(tok), tokenOut: BigInt(oth), inputs: pickNotes(tok, sw).inputs, amountIn: sw, minOut, me: self(), snarkjs: window.snarkjs, wasm: "./zk/transaction.wasm", zkey: "./zk/transaction.zkey" });
  await send({ to: CFG.pool, data: pool.encodeFunctionData("swap", [s1.proofIn, s1.proofOut, s1.ext]) }, "Stake step 1 of 2 (swap)");
  try {
    await sync(); await loadPairs();
    const q = stPair(), left = a - sw;
    const [hT, hO] = NV.fitToPool(left, minOut, ...resv(q, tok));
    const [a0, a1] = q.t0 === tok ? [hT, hO] : [hO, hT];
    const shares = NV.sharesFor(q, a0, a1);
    if (shares <= 0n) throw new Error("amounts too small");
    status("Step 2 of 2 · building three private proofs… this can take up to a minute");
    const lp = await NV.prepareAddLpPrivate({ tree, id: q.id, token0: BigInt(q.t0), token1: BigInt(q.t1), in0: pickNotes(q.t0, a0).inputs, in1: pickNotes(q.t1, a1).inputs, amount0: a0, amount1: a1, shares, me: self(), snarkjs: window.snarkjs, wasm: "./zk/transaction.wasm", zkey: "./zk/transaction.zkey" });
    await send({ to: CFG.pool, data: pool.encodeFunctionData("addLiquidityPrivate", [...lp.proofs, lp.ext]) }, "Stake step 2 of 2 (add to pool)");
  } catch (e) {
    throw new Error(`Step 2 did not go through (${friendly(e)}). Both tokens are safe in your shielded balance. Press Stake again with a smaller amount, or use Pools.`);
  }
  clearAmt("stAmt"); await loadPairs(); renderStake();
  status("Staked privately. Your share earns the swap fee while it stays in the pool.", "ok");
}
async function unstakeRun() {
  await loadPairs();
  const p = stPair(); if (!p) throw new Error("Pick a pool.");
  const mine = myNotes.filter((f) => f.note.token === p.lp).sort((x, y) => (y.note.amount > x.note.amount ? 1 : -1)).slice(0, 2);
  const have = mine.reduce((s, f) => s + f.note.amount, 0n);
  if (have === 0n) throw new Error("You have no stake in this pool.");
  const sh = (have * BigInt($("stPct").value)) / 100n;
  const o0 = (sh * p.r0) / p.total, o1 = (sh * p.r1) / p.total;
  const back = $("stBack").checked, n = back ? 2 : 1;
  status(`Step 1 of ${n} · building three private proofs… this can take up to a minute`);
  const lp = await NV.prepareRemoveLpPrivate({ tree, id: p.id, token0: BigInt(p.t0), token1: BigInt(p.t1), inS: mine.map((f) => ({ note: f.note, index: f.index, key })), shares: sh, amount0: o0, amount1: o1, me: self(), snarkjs: window.snarkjs, wasm: "./zk/transaction.wasm", zkey: "./zk/transaction.zkey" });
  await send({ to: CFG.pool, data: pool.encodeFunctionData("removeLiquidityPrivate", [...lp.proofs, lp.ext]) }, `Unstake step 1 of ${n}`);
  if (back) {
    try {
      await sync(); await loadPairs();
      const q = stPair(), tok = getAddress($("stTok").value), oth = otherOf(q, tok);
      const amt = q.t0 === oth ? o0 : o1;
      const [rIn, rOut] = resv(q, oth);
      const minOut = (NV.quoteOut(amt, rIn, rOut) * (10000n - BigInt($("stSlip").value))) / 10000n;
      if (amt > 0n && minOut > 0n) {
        status(`Step 2 of 2 · building two private proofs for the swap…`);
        const s2 = await NV.prepareSwap({ tree, tokenIn: BigInt(oth), tokenOut: BigInt(tok), inputs: pickNotes(oth, amt).inputs, amountIn: amt, minOut, me: self(), snarkjs: window.snarkjs, wasm: "./zk/transaction.wasm", zkey: "./zk/transaction.zkey" });
        await send({ to: CFG.pool, data: pool.encodeFunctionData("swap", [s2.proofIn, s2.proofOut, s2.ext]) }, "Unstake step 2 of 2 (swap back)");
      }
    } catch (e) {
      throw new Error(`Unstaked, but the swap back did not go through (${friendly(e)}). Both tokens are in your shielded balance; you can swap them in Private swap.`);
    }
  }
  await loadPairs(); renderStake();
  status("Unstaked. The tokens are in your shielded balance.", "ok");
}
function setupStake() {
  $("stPair").onchange = () => { $("stAmt").value = ""; renderStake(); };
  $("stTok").onchange = renderStake; $("stAmt").oninput = renderStake;
  if (!pool.getFunction("addLiquidityPrivate")) { $("stakePanel").hidden = true; return; }
  $("bStake").onclick = (e) => run(e.target, stakeRun);
  $("bUnstake").onclick = (e) => run(e.target, unstakeRun);
}
function setupPools() {
  setupStake();
  if (!pool.getFunction("addLiquidityPrivate")) { $("lpPriv").checked = false; $("lpPriv").parentElement.hidden = true; }
  $("swFrom").onchange = renderSwapTo; $("swTo").onchange = renderQuote; $("swAmt").oninput = renderQuote; $("swSlip").onchange = renderQuote;
  $("lpPair").onchange = () => { $("lpA").value = ""; $("lpB").value = ""; renderLp(); }; $("lpA").oninput = lpFollow; $("lpPriv").onchange = renderLp;
  loadPairs().catch((e) => status("Could not read pools: " + e.message, "bad"));
  $("bSwap").onclick = (e) => run(e.target, async () => {
    const tin = $("swFrom").value, tout = $("swTo").value, amt = amountOf("swAmt", tin);
    await loadPairs();
    if (!pairOf(tin, tout)) throw new Error("There is no pool for these two tokens.");
    const q = (await call("quote", [tin, tout, amt]))[0];
    const minOut = (q * (10000n - slipBps())) / 10000n;
    if (minOut === 0n) throw new Error("That amount is too small for this pool.");
    const { inputs } = pickNotes(tin, amt);
    status("Building two private proofs for the swap… this can take up to a minute");
    const t0 = performance.now();
    const sw = await NV.prepareSwap({ tree, tokenIn: BigInt(tin), tokenOut: BigInt(tout), inputs, amountIn: amt, minOut, me: self(), snarkjs: window.snarkjs, wasm: "./zk/transaction.wasm", zkey: "./zk/transaction.zkey" });
    status(`Proofs ready in ${((performance.now() - t0) / 1000).toFixed(1)} s · simulating…`);
    await send({ to: CFG.pool, data: pool.encodeFunctionData("swap", [sw.proofIn, sw.proofOut, sw.ext]) }, "Private swap");
    clearAmt("swAmt");
    await loadPairs(); renderQuote();
  });
  $("bAddLp").onclick = (e) => run(e.target, async () => {
    await loadPairs();
    const p = lpPair(); if (!p) throw new Error("Pick a pool.");
    let a = amountOf("lpA", p.t0), b = amountOf("lpB", p.t1);
    let shares;
    if (p.total === 0n) {
      const sq = (y) => { if (y < 4n) return y ? 1n : 0n; let z = y, x = y / 2n + 1n; while (x < z) { z = x; x = (y / x + x) / 2n; } return z; };
      shares = sq(a * b) - 1000n;
      if (shares <= 0n) throw new Error("Those amounts are too small to open a pool.");
    } else {
      const need1 = (a * p.r1) / p.r0;
      if (need1 <= b) b = need1; else a = (b * p.r0) / p.r1;
      const s0 = (a * p.total) / p.r0, s1 = (b * p.total) / p.r1; shares = s0 < s1 ? s0 : s1;
    }
    if ($("lpPriv").checked) {
      shares = NV.sharesFor(p, a, b);
      if (shares <= 0n) throw new Error("Those amounts are too small for this pool.");
      const in0 = pickNotes(p.t0, a).inputs, in1 = pickNotes(p.t1, b).inputs;
      status("Building three private proofs… this can take up to a minute");
      const lp = await NV.prepareAddLpPrivate({ tree, id: p.id, token0: BigInt(p.t0), token1: BigInt(p.t1), in0, in1, amount0: a, amount1: b, shares, me: self(), snarkjs: window.snarkjs, wasm: "./zk/transaction.wasm", zkey: "./zk/transaction.zkey" });
      await send({ to: CFG.pool, data: pool.encodeFunctionData("addLiquidityPrivate", [...lp.proofs, lp.ext]) }, "Add liquidity privately");
      clearAmt("lpA", "lpB");
      await loadPairs(); renderLp();
      return;
    }
    if ((await walletBal(p.t0)) < a || (await walletBal(p.t1)) < b) throw new Error("Your wallet does not hold that much.");
    await checkCap(p.t0, a); await checkCap(p.t1, b);
    await approveExact(p.t0, a); await approveExact(p.t1, b);
    await send({ to: CFG.pool, data: pool.encodeFunctionData("addLiquidity", [p.id, a, b, (shares * 99n) / 100n]) }, "Add liquidity");
    clearAmt("lpA", "lpB");
    await loadPairs(); renderLp();
  });
  $("bRmLp").onclick = (e) => run(e.target, async () => {
    await loadPairs();
    const p = lpPair();
    if (p && $("lpPriv").checked) {
      const mine = myNotes.filter((f) => f.note.token === p.lp).sort((x, y) => (y.note.amount > x.note.amount ? 1 : -1)).slice(0, 2);
      const have = mine.reduce((s, f) => s + f.note.amount, 0n);
      if (have === 0n) throw new Error("You have no private share in this pool.");
      const sh = (have * BigInt($("rmPct").value)) / 100n;
      const o0 = (sh * p.r0) / p.total, o1 = (sh * p.r1) / p.total;
      status("Building three private proofs… this can take up to a minute");
      const lp = await NV.prepareRemoveLpPrivate({ tree, id: p.id, token0: BigInt(p.t0), token1: BigInt(p.t1), inS: mine.map((f) => ({ note: f.note, index: f.index, key })), shares: sh, amount0: o0, amount1: o1, me: self(), snarkjs: window.snarkjs, wasm: "./zk/transaction.wasm", zkey: "./zk/transaction.zkey" });
      await send({ to: CFG.pool, data: pool.encodeFunctionData("removeLiquidityPrivate", [...lp.proofs, lp.ext]) }, "Remove private share");
      await loadPairs(); renderLp();
      return;
    }
    if (!p || p.mine === 0n) throw new Error("You have no public share in this pool.");
    const sh = (p.mine * BigInt($("rmPct").value)) / 100n;
    const o0 = (sh * p.r0) / p.total, o1 = (sh * p.r1) / p.total;
    await send({ to: CFG.pool, data: pool.encodeFunctionData("removeLiquidity", [p.id, sh, (o0 * 99n) / 100n, (o1 * 99n) / 100n]) }, "Remove liquidity");
    await loadPairs();
  });
}

// ---- private perpetuals (v5) ----
let ENG = null, PERP = { markets: [], cols: [], opened: [] };
const ecall = async (fn, args = []) => ENG.decodeFunctionResult(fn, await rpcRead("eth_call", [{ to: CFG.perp.engine, data: ENG.encodeFunctionData(fn, args) }, "latest"]));
const usd = (v, d = 2) => "$" + Number(formatUnits(v, 18)).toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
const MAINT = 500n, BIG = 10n ** 18n;
// the RPC can answer from a node a block behind the receipt: read again a few seconds later
function reloadPerpSoon() { for (const ms of [3000, 8000]) setTimeout(() => loadPerp().catch(() => {}), ms); }
async function loadPerp() {
  const n = Number((await ecall("marketCount"))[0]);
  const markets = [];
  for (let i = 0; i < n; i++) {
    const m = await ecall("markets", [i]);
    let price = null; try { price = (await ecall("marketPrice", [i]))[0]; } catch {}
    markets.push({ id: i, feed: m[0], token: getAddress(m[1]), maxOI: m[3], oiLong: m[4], oiShort: m[5], price });
  }
  const cols = [];
  for (const [sym, a] of Object.entries(CFG.tokens)) {
    const c = await ecall("collaterals", [a]); if (!c.listed) continue;
    let price = null; try { price = (await ecall("collateralPrice", [a]))[0]; } catch {}
    const [liq] = await ecall("liquidity", [a]), [res] = await ecall("reserved", [a]), [tot] = await ecall("lpTotal", [a]);
    cols.push({ sym, token: getAddress(a), haircut: c.haircutBps, price, liq, res, tot, lp: NV.perpLpToken(a) });
  }
  // every position ever opened; mine are the ones whose sealed note I hold
  const head = parseInt(await rpcRead("eth_blockNumber", []), 16), topic = ENG.getEvent("Opened").topicHash, opened = [];
  for (const l of await NV.logsIn(rpcRead, { address: CFG.perp.engine, topics: [topic] }, CFG.perp.deployBlock, head)) opened.push(ENG.parseLog(l).args.id);
  cols.sort((x, y) => (y.token === getAddress(CFG.perp.dollar || x.token)) - (x.token === getAddress(CFG.perp.dollar || x.token)));
  PERP = { markets, cols, opened };
  renderPerp();
}
const mSym = (m) => symOf(m.token);
const colOf = (a) => PERP.cols.find((c) => c.token === getAddress(a));
function perpPlan() {
  const m = PERP.markets[Number($("pMkt").value)], c = colOf($("pCol").value || "0x" + "0".repeat(40));
  if (!m || !c) return null;
  const v = $("pAmt").value.trim();
  if (!amtRe(decOf(c.token)).test(v) || Number(v) <= 0 || m.price == null || c.price == null) return { m, c };
  const margin = parseUnits(v, decOf(c.token)), lev = BigInt($("pLev").value);
  const size = (NV.perpMaxSize(margin, c.price, c.haircut) * lev) / 5n;
  const fee = (((size * 10n) / 10000n) * BIG) / c.price, m2 = margin - fee, mUsd = (m2 * c.price) / BIG;
  const long = $("pSide").value === "long", e = m.price;
  const k = ((size * MAINT) / 10000n - mUsd) * BIG / size;  // move (1e18 = 100%) at which equity hits 5% of size
  const liq = long ? (e * (BIG + k)) / BIG : (e * (BIG - k)) / BIG;
  return { m, c, margin, size, fee, liq, long };
}
function renderPerp() {
  fillSelect("pMkt", PERP.markets.map((m) => [String(m.id), mSym(m)]), true);
  fillSelect("pCol", PERP.cols.map((c) => [c.token, c.sym]), true);
  fillSelect("plCol", PERP.cols.map((c) => [c.token, c.sym]), true);
  const p = perpPlan(), info = $("pInfo");
  if (!p) info.textContent = "No markets yet.";
  else if (p.m.price == null) info.textContent = `${mSym(p.m)}: no fresh price right now, so trading is paused. Positions and notes stay safe.`;
  else if (!p.size) info.textContent = `${mSym(p.m)} test price ${usd(p.m.price)}. Type a margin amount to see the position.`;
  else info.textContent = `${p.long ? "Long" : "Short"} ${mSym(p.m)} at about ${usd(p.m.price)} · size ${usd(p.size)} · open fee ${fmt(p.fee, 6, p.c.token)} ${p.c.sym} · liquidation near ${usd(p.liq > 0n ? p.liq : 0n)}${p.c.haircut < 10000n ? " (margin is a stock, so this moves with its price too)" : ""}`;
  renderPositions(); renderPerpLp();
}
async function myPositions() {
  const out = [];
  for (const id of PERP.opened) {
    const tok = NV.perpPositionToken(id), notes = myNotes.filter((f) => f.note.token === tok);
    if (!notes.length) continue;
    const q = await ecall("positions", [id]);
    if (q.size === 0n) continue;   // closed or liquidated
    let payout = null, price = null; try { [payout, price] = await ecall("payoutNow", [id]); } catch {}
    out.push({ id, tok, notes, q, payout, price, m: PERP.markets[Number(q.market)], c: colOf(q.col) });
  }
  return out;
}
async function renderPositions() {
  const tb = $("pPos");
  const empty = (t) => { const tr = document.createElement("tr"), td = document.createElement("td"); td.colSpan = 5; td.textContent = t; tr.append(td); tb.replaceChildren(tr); };
  if (!key) { empty("Create or restore your vault key to see your positions."); return; }
  const list = await myPositions().catch(() => []);
  tb.replaceChildren();
  if (!list.length) { empty("No open positions."); return; }
  for (const p of list) {
    const tr = document.createElement("tr");
    const pnl = p.price != null ? NV.perpPnl(p.q.size, p.q.entry, p.price, p.q.isLong) : null;
    const cells = [`${p.q.isLong ? "Long" : "Short"} ${symOf(p.m.token)}`, usd(p.q.size), usd(p.q.entry), p.price != null ? usd(p.price) : "paused",
      pnl != null ? (pnl >= 0n ? "+" : "−") + usd(pnl < 0n ? -pnl : pnl) : "—"];
    for (const t of cells) { const td = document.createElement("td"); td.textContent = t; tr.append(td); }
    tb.append(tr);
    const tr2 = document.createElement("tr"), td = document.createElement("td"), b = document.createElement("button");
    td.colSpan = 5; td.style.borderTop = "0";
    b.textContent = p.payout ? `Close · get at least ${fmt(NV.perpCloseMin(p.payout), 4, p.c.token)} ${p.c.sym}` : "Close"; b.style.marginTop = "0";
    b.disabled = !p.payout;
    b.onclick = () => run(b, () => closePos(p.id));
    td.append(b); tr2.append(td); tb.append(tr2);
  }
}
const zk = () => ({ snarkjs: window.snarkjs, wasm: "./zk/transaction.wasm", zkey: "./zk/transaction.zkey" });
async function sendExchange(x, label) {
  await send({ to: CFG.pool, data: pool.encodeFunctionData("exchange", [x.proofIn, x.proofOut, x.ext]) }, label);
}
async function openPos() {
  await loadPerp();
  const p = perpPlan();
  if (!p || !p.size) throw new Error("Pick a market, a margin token and an amount.");
  if (p.m.price == null) throw new Error("price unavailable");
  const slip = BigInt($("pSlip").value), acceptable = p.long ? (p.m.price * (10000n + slip)) / 10000n : (p.m.price * (10000n - slip)) / 10000n;
  const id = NV.newPositionId();
  const { inputs } = pickNotes(p.c.token, p.margin);
  status("Building two private proofs to open the position… this can take up to a minute");
  const x = await NV.prepareExchange({ tree, tokenIn: BigInt(p.c.token), tokenOut: NV.perpPositionToken(id), inputs, amountIn: p.margin, amountOut: 1n,
    data: NV.perpOpenData(id, p.m.id, p.long, p.size, acceptable), me: self(), ...zk() });
  await sendExchange(x, `Open ${p.long ? "long" : "short"} ${mSym(p.m)}`);
  clearAmt("pAmt"); await sync(); await loadPerp(); reloadPerpSoon();
  status("Position opened. Only your vault key can close it.", "ok");
}
async function closePos(id) {
  await loadPerp();
  const tok = NV.perpPositionToken(id), notes = myNotes.filter((f) => f.note.token === tok);
  const q = await ecall("positions", [id]);
  if (q.size === 0n || !notes.length) throw new Error("This position is already closed.");
  const [payout] = await ecall("payoutNow", [id]);
  if (payout === 0n) throw new Error("This position has nothing left to pay out.");
  const minOut = NV.perpCloseMin(payout);
  status("Building two private proofs to close… this can take up to a minute");
  const x = await NV.prepareExchange({ tree, tokenIn: tok, tokenOut: BigInt(q.col), inputs: [{ note: notes[0].note, index: notes[0].index, key }], amountIn: 1n, amountOut: minOut,
    data: NV.perpCloseData(id), me: self(), ...zk() });
  await sendExchange(x, "Close position");
  await sync(); await loadPerp(); reloadPerpSoon();
  status("Closed. What you got back is in your shielded balance.", "ok");
}
function renderPerpLp() {
  const c = colOf($("plCol").value || "0x" + "0".repeat(40));
  if (!c) { $("plInfo").textContent = ""; $("plMine").textContent = ""; return; }
  $("plInfo").textContent = `Pool: ${fmt(c.liq, 4, c.token)} ${c.sym} · backing open positions: ${fmt(c.res, 4, c.token)} ${c.sym} · free: ${fmt(c.liq - c.res, 4, c.token)} ${c.sym}`;
  const mine = myNotes.filter((f) => f.note.token === c.lp).reduce((s, f) => s + f.note.amount, 0n);
  $("plMine").textContent = mine > 0n && c.tot > 0n ? `Your share: ${Number((mine * 10000n) / c.tot) / 100}% · worth about ${fmt((mine * c.liq) / c.tot, 6, c.token)} ${c.sym}` : "You have no share in this pool.";
}
async function lpIn() {
  await loadPerp();
  const c = colOf($("plCol").value); if (!c) throw new Error("Pick a token.");
  const a = amountOf("plAmt", c.token);
  const shares = c.tot === 0n ? a - 1000n : (((a * c.tot) / c.liq) * 995n) / 1000n;
  if (shares <= 0n) throw new Error("That amount is too small.");
  const { inputs } = pickNotes(c.token, a);
  status("Building two private proofs… this can take up to a minute");
  const x = await NV.prepareExchange({ tree, tokenIn: BigInt(c.token), tokenOut: c.lp, inputs, amountIn: a, amountOut: shares, data: NV.perpLpInData(), me: self(), ...zk() });
  await sendExchange(x, "Add to perp pool");
  clearAmt("plAmt"); await sync(); await loadPerp(); reloadPerpSoon();
  status("Added. Your pool share is a sealed note in the vault.", "ok");
}
async function lpOut() {
  await loadPerp();
  const c = colOf($("plCol").value); if (!c) throw new Error("Pick a token.");
  const mine = myNotes.filter((f) => f.note.token === c.lp).sort((x, y) => (y.note.amount > x.note.amount ? 1 : -1)).slice(0, 2);
  const have = mine.reduce((s, f) => s + f.note.amount, 0n);
  if (have === 0n) throw new Error("You have no share in this pool.");
  const sh = (have * BigInt($("plPct").value)) / 100n;
  const amt = (((sh * c.liq) / c.tot) * 995n) / 1000n;
  if (amt > c.liq - c.res) throw new Error("liquidity in use");
  status("Building two private proofs… this can take up to a minute");
  const x = await NV.prepareExchange({ tree, tokenIn: c.lp, tokenOut: BigInt(c.token), inputs: mine.map((f) => ({ note: f.note, index: f.index, key })), amountIn: sh, amountOut: amt, data: NV.perpLpOutData(), me: self(), ...zk() });
  await sendExchange(x, "Take out of perp pool");
  await sync(); await loadPerp(); reloadPerpSoon();
  status("Taken out. The tokens are in your shielded balance.", "ok");
}
function setupPerp() {
  if (!CFG.perp || !pool.getFunction("exchange")) { $("perpBox").hidden = true; return; }
  ENG = new Interface(CFG.perp.abi);
  for (const id of ["pMkt", "pCol", "pSide", "pLev", "pAmt"]) $(id)[id === "pAmt" ? "oninput" : "onchange"] = renderPerp;
  $("plCol").onchange = renderPerpLp;
  $("bOpen").onclick = (e) => run(e.target, openPos);
  $("bPlIn").onclick = (e) => run(e.target, lpIn);
  $("bPlOut").onclick = (e) => run(e.target, lpOut);
  $("bFaucet").onclick = (e) => {
    if (!me) { status("Connect your wallet first.", "bad"); return; }
    const b = e.target; b.disabled = true;
    send({ to: CFG.perp.dollar, data: "0xa0712d68" + (1000n * BIG).toString(16).padStart(64, "0") }, "Get 1,000 test dollars")
      .catch((x) => status(friendly(x), "bad")).finally(() => { b.disabled = false; });
  };
  $("bPerpRefresh").onclick = () => loadPerp().catch((e) => status("Could not read perpetuals: " + e.message, "bad"));
  loadPerp().catch((e) => status("Could not read perpetuals: " + e.message, "bad"));
}
