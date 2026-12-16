// Nightvault perpetuals terminal (testnet). Browser only. The vault key stays in this browser.
import * as NV from "./nv.js";
import { Interface, formatUnits, parseUnits, getAddress } from "ethers";

const $ = (id) => document.getElementById(id);
let NET = NV.NETS[46630], RPC = NET.rpc, CHAIN = NET.chain; const KEY_STORE = "nvVaultKey";
const BIG = 10n ** 18n, MAINT = 500n;
const FEED = new Interface(["event PriceSet(int256 answer, uint256 updatedAt)", "event AnswerUpdated(int256 indexed current, uint256 indexed roundId, uint256 updatedAt)"]);
const CL = new Interface(["function aggregator() view returns (address)", "function decimals() view returns (uint8)"]);
let CFG, pool, ENG, me = null, key = null, tree, myNotes = [], busy = false;
let S = { markets: [], cols: [], events: [], hist: {}, sel: 0, side: "long", lev: 2n, mode: "candle", tf: 3600 };

const rpc = (method, params) => NV.rpcPost(RPC, method, params);
const wallet = (method, params) => window.ethereum.request({ method, params });
const ecall = async (fn, args = []) => ENG.decodeFunctionResult(fn, await rpc("eth_call", [{ to: CFG.perp.engine, data: ENG.encodeFunctionData(fn, args) }, "latest"]));
const symOf = (a) => Object.entries(CFG.tokens).find(([, x]) => x.toLowerCase() === String(a).toLowerCase())?.[0] || String(a).slice(0, 8);
const usd = (v, d = 2) => "$" + Number(formatUnits(v, 18)).toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
// token decimals: from the config (USDG on mainnet has 6), 18 otherwise
const decOf = (t) => { const d = CFG.decimals || {}; if (d[t] != null) return d[t]; const e = Object.entries(CFG.tokens).find(([, a]) => a.toLowerCase() === String(t).toLowerCase()); return e && d[e[0]] != null ? d[e[0]] : 18; };
const fmt = (v, d = 4, tok) => { const s = formatUnits(v, decOf(tok)); const [i, f = ""] = s.split("."); const t = f.slice(0, d).replace(/0+$/, ""); return t ? `${i}.${t}` : i; };
const utc = (t, sec) => new Date(Number(t) * 1000).toISOString().slice(5, sec ? 19 : 16).replace("T", " ") + " UTC";
function status(t, cls = "") { $("status").textContent = t; $("status").className = "status " + cls; }
function el(tag, cls, text) { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
async function logsOf(address, topics, from) {
  const head = parseInt(await rpc("eth_blockNumber", []), 16), out = [];
  out.push(...await NV.logsIn(rpc, { address, topics }, from, head));
  return out;
}
async function blockTime(n) { return BigInt((await rpc("eth_getBlockByNumber", [n, false])).timestamp); }

// ---- wallet + notes ----
async function ensureChain() {
  try { await wallet("wallet_switchEthereumChain", [{ chainId: CHAIN }]); }
  catch (e) {
    if (e.code !== 4902) throw e;
    await wallet("wallet_addEthereumChain", [{ chainId: CHAIN, chainName: NET.name, nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 }, rpcUrls: [RPC], ...(NET.explorer ? { blockExplorerUrls: [NET.explorer] } : {}) }]);
  }
}
async function sync() {
  if (!key) return;
  const logs = await logsOf(CFG.pool, [pool.getEvent("NewCommitment").topicHash], CFG.deployBlock);
  tree = new NV.Tree();
  const evs = logs.map((l) => pool.parseLog(l).args).sort((a, b) => Number(a.index - b.index)), found = [];
  for (const ev of evs) { tree.insert(ev.commitment); const n = NV.tryDecrypt(ev.encryptedOutput, key, ev.commitment); if (n && n.amount > 0n) found.push({ note: n, index: Number(ev.index) }); }
  const spent = await Promise.all(found.map((f) => rpc("eth_call", [{ to: CFG.pool, data: pool.encodeFunctionData("nullifierSpent", ["0x" + NV.nullifierOf(f.note, f.index, key.priv).toString(16).padStart(64, "0")]) }, "latest"])));
  myNotes = found.filter((f, i) => BigInt(spent[i]) === 0n);
}
async function send(tx, label) {
  await ensureChain();
  const full = { from: me, ...tx };
  const gas = await wallet("eth_estimateGas", [full]);
  status(`Simulation ok for ${label} · confirm in your wallet`);
  const hash = await wallet("eth_sendTransaction", [{ ...full, gas: "0x" + Math.ceil(parseInt(gas, 16) * 1.2).toString(16) }]);
  status(`${label}: sent, waiting for the block…`);
  let rc = null;
  while (!rc) { await new Promise((r) => setTimeout(r, 1500)); rc = await rpc("eth_getTransactionReceipt", [hash]); }
  if (rc.status !== "0x1") throw new Error(label + " failed on chain");
}
const sealed = (token) => myNotes.filter((f) => f.note.token === BigInt(token)).sort((a, b) => (b.note.amount > a.note.amount ? 1 : -1));
function pickNotes(token, need) {
  const mine = sealed(token), pick = mine.slice(0, 2), have = pick.reduce((s, f) => s + f.note.amount, 0n);
  if (have < need) throw new Error(mine.reduce((s, f) => s + f.note.amount, 0n) >= need ? "Your balance is split across too many notes. Merge them on the Vault page first (send to yourself)." : "Not enough shielded balance. Shield more on the Vault page.");
  return pick.map((f) => ({ note: f.note, index: f.index, key }));
}
const self = () => ({ pubkey: key.pubkey, encPub: key.encPub });
const zk = () => ({ snarkjs: window.snarkjs, wasm: "./zk/transaction.wasm", zkey: "./zk/transaction.zkey" });
function friendly(e) {
  const m = e.shortMessage || e.message || String(e), raw = m + JSON.stringify(e.data || e.error || "");
  const msgs = [[/price unavailable|price paused|sequencer down/, "There is no fresh price for this market right now, so opening and closing are paused. Your notes stay safe."],
    [/too much leverage/, "That is more than 5x. Use a lower leverage or more margin."], [/pool too small/, "The pool does not have enough free liquidity for this size. Try a smaller size."],
    [/market full/, "This market has reached its size limit for that side."], [/price moved/, "The price moved past your limit. Try again, or allow a larger price move."],
    [/deposit cap/, "The vault is above its deposit cap for this token."]];
  for (const [re, t] of msgs) if (re.test(raw)) return t;
  return m.slice(0, 300);
}

// ---- market data: static once, prices every few seconds, logs only since the last block read ----
const BLK = {};
const bt = (n) => (BLK[n] ??= blockTime(n));
async function loadStatic() {
  const n = Number((await ecall("marketCount"))[0]);
  const ms = await Promise.all([...Array(n).keys()].map((i) => ecall("markets", [i])));
  const keep = Object.fromEntries((S.markets || []).map((m) => [m.id, m]));
  S.markets = ms.map((m, i) => ({ ...(keep[i] || {}), id: i, feed: getAddress(m[0]), token: getAddress(m[1]), sym: symOf(m[1]), maxOI: m[3], oiLong: m[4], oiShort: m[5] }));
  S.feedIdx = Object.fromEntries(S.markets.map((m) => [m.feed.toLowerCase(), m.id]));
  // a Chainlink proxy logs nothing itself; its aggregator logs AnswerUpdated. Test feeds have no aggregator().
  await Promise.all(S.markets.map(async (m) => {
    try {
      const r = await rpc("eth_call", [{ to: m.feed, data: CL.encodeFunctionData("aggregator") }, "latest"]);
      const ag = CL.decodeFunctionResult("aggregator", r)[0]; if (ag && /^0x0*$/.test(ag) === false) S.feedIdx[ag.toLowerCase()] = m.id;
      m.fdec = Number(CL.decodeFunctionResult("decimals", await rpc("eth_call", [{ to: m.feed, data: CL.encodeFunctionData("decimals") }, "latest"]))[0]);
    } catch {}
  }));
}
async function loadLive() {
  const ps = await Promise.all(S.markets.map((m) => Promise.all([ecall("marketPrice", [m.id]).then((r) => r[0], () => null), ecall("markets", [m.id]).catch(() => null)])));
  const moved = [];
  ps.forEach(([price, raw], i) => {
    const m = S.markets[i];
    if (m.price != null && price != null && price !== m.price) moved.push([m.id, m.price, price]);
    m.price = price; if (raw) { m.oiLong = raw[4]; m.oiShort = raw[5]; }
  });
  return moved;
}
async function loadCols() {
  const list = Object.entries(CFG.tokens);
  const rows = await Promise.all(list.map(([, a]) => ecall("collaterals", [a]).catch(() => null)));
  const cols = await Promise.all(list.map(async ([sym, a], i) => {
    const c = rows[i]; if (!c || !c.listed) return null;
    const [price, liq, res] = await Promise.all([ecall("collateralPrice", [a]).then((r) => r[0], () => null), ecall("liquidity", [a]).then((r) => r[0]), ecall("reserved", [a]).then((r) => r[0])]);
    return { sym, token: getAddress(a), haircut: c.haircutBps, price, free: liq - res };
  }));
  S.cols = cols.filter(Boolean).sort((x, y) => (y.haircut === 10000n) - (x.haircut === 10000n));
}
async function loadLogs() {
  const head = parseInt(await rpc("eth_blockNumber", []), 16);
  let from = S.lastBlock ? S.lastBlock + 1 : CFG.perp.deployBlock;
  if (from > head) return false;
  const feeds = Object.keys(S.feedIdx || {}), raw = [];
  // Live price feeds already have history before the engine existed: load about 7 days of it.
  const feedFrom = S.lastBlock || NET.test ? from : Math.max(0, Math.min(from, head - 5600000));
  if (feedFrom < from && feeds.length) {
    raw.push(...await NV.logsIn(rpc, { address: feeds }, feedFrom, from - 1));
  }
  raw.push(...await NV.logsIn(rpc, { address: [CFG.perp.engine, ...feeds] }, from, head));
  const eng = CFG.perp.engine.toLowerCase(), times = {};
  await Promise.all([...new Set(raw.filter((l) => l.address.toLowerCase() === eng).map((l) => l.blockNumber))].map(async (n) => { times[n] = await bt(n); }));
  S.opened ||= {}; S.events ||= []; S.hist ||= {};
  for (const l of raw) {
    const addr = l.address.toLowerCase();
    if (addr === eng) {
      let ev; try { ev = ENG.parseLog(l); } catch { continue; }
      const a = ev?.args, t = times[l.blockNumber];
      if (ev?.name === "Opened") { S.opened[a.id] = { market: Number(a.market), isLong: a.isLong, size: a.size, entry: a.entry }; S.events.push({ kind: "Open", t, id: a.id, ...S.opened[a.id], price: a.entry }); }
      else if ((ev?.name === "Closed" || ev?.name === "Liquidated") && S.opened[a.id]) S.events.push({ kind: ev.name === "Closed" ? "Close" : "Liquidated", t, id: a.id, ...S.opened[a.id], price: a.price });
    } else if (S.feedIdx[addr] != null) {
      let ev; try { ev = FEED.parseLog(l); } catch { continue; }
      const mid = S.feedIdx[addr], dec = S.markets[mid]?.fdec ?? 8;
      if (ev?.name === "PriceSet") (S.hist[mid] ||= []).push({ t: ev.args.updatedAt, p: BigInt(ev.args.answer) * 10n ** 10n });
      else if (ev?.name === "AnswerUpdated") (S.hist[mid] ||= []).push({ t: ev.args.updatedAt, p: BigInt(ev.args.current) * 10n ** BigInt(18 - dec) });
    }
  }
  S.lastBlock = head;
  return raw.length > 0;
}
// a market whose feed does not log prices (mainnet Chainlink) uses its trade prices for the chart
const histOf = (m) => ((S.hist || {})[m.id]?.length ? S.hist[m.id] : (S.events || []).filter((e) => e.market === m.id).map((e) => ({ t: e.t, p: e.price })));
async function load() { if (!S.markets.length) await loadStatic(); await Promise.all([loadLive(), loadCols(), loadLogs()]); saveCache(); }

// ---- instant first paint from the last visit (public chain data only, never notes or keys) ----
const cacheKey = () => "nvTerm:" + CFG.perp.engine.toLowerCase();
function saveCache() {
  try { localStorage.setItem(cacheKey(), JSON.stringify({ v: 1, markets: S.markets, cols: S.cols, hist: S.hist, events: S.events, opened: S.opened, lastBlock: S.lastBlock, feedIdx: S.feedIdx }, (k, v) => (typeof v === "bigint" ? { $b: v.toString() } : v))); } catch {}
}
function loadCache() {
  try {
    const d = JSON.parse(localStorage.getItem(cacheKey()) || "null", (k, v) => (v && typeof v === "object" && "$b" in v ? BigInt(v.$b) : v));
    if (!d || d.v !== 1) return false;
    Object.assign(S, { markets: d.markets, cols: d.cols, hist: d.hist, events: d.events, opened: d.opened, lastBlock: d.lastBlock, feedIdx: d.feedIdx });
    return S.markets.length > 0;
  } catch { return false; }
}

// ---- render ----
function change(m) {
  const h = histOf(m), now = BigInt(Math.floor(Date.now() / 1000)), price = shownPrice(m);
  if (!price || !h.length) return null;
  const base = [...h].reverse().find((x) => x.t <= now - 86400n) || h[0];
  return base.p ? Number(((price - base.p) * 10000n) / base.p) / 100 : null;
}
const BTN = {};
function flash(e, up) { if (!e) return; e.classList.remove("fu", "fd"); void e.offsetWidth; e.classList.add(up ? "fu" : "fd"); }
function renderMarkets() {
  const box = $("mkts");
  for (const m of S.markets) {
    let r = BTN[m.id];
    if (!r) {
      const b = el("button", "mkt"), px = el("span", "px"), chg = el("span", "chg");
      b.append(el("b", "", m.sym), px, chg); box.append(b);
      b.onclick = () => { if (S.sel === m.id) return; S.sel = m.id; S.xh = null; renderMarkets(); $("chart").classList.remove("swap"); void $("chart").offsetWidth; $("chart").classList.add("swap"); renderChart(); renderOrder(); };
      r = BTN[m.id] = { b, px, chg };
    }
    const p = shownPrice(m), c = change(m);
    r.b.classList.toggle("on", m.id === S.sel);
    r.px.textContent = p != null ? usd(p) : "paused";
    r.chg.textContent = c == null ? "—" : `${c >= 0 ? "+" : ""}${c.toFixed(2)}%`; r.chg.className = "chg " + (!c ? "" : c > 0 ? "up" : "dn");
  }
}
// smooth price moves: the shown price glides to the new one
S.anim = {};
const shownPrice = (m) => (S.anim[m.id] != null ? BigInt(Math.round(S.anim[m.id] * 1e8)) * 10n ** 10n : m.price);
function glide(moves) {
  if (!moves.length) return;
  const t0 = performance.now(), D = 600, ease = (x) => 1 - Math.pow(1 - x, 3);
  const list = moves.map(([id, from, to]) => ({ id, a: Number(formatUnits(from, 18)), b: Number(formatUnits(to, 18)) }));
  for (const x of list) { flash(BTN[x.id]?.px, x.b > x.a); if (x.id === S.sel) flash($("cPrice"), x.b > x.a); }
  const frame = (now) => {
    const k = Math.min(1, (now - t0) / D);
    for (const x of list) S.anim[x.id] = k < 1 ? x.a + (x.b - x.a) * ease(k) : null;
    renderMarkets(); if (list.some((x) => x.id === S.sel)) renderChart();
    if (k < 1) requestAnimationFrame(frame); else renderOrder();
  };
  requestAnimationFrame(frame);
}
// OHLC candles from a step price series: a price holds until the next update.
export function candles(pts, step, until, count) {
  if (!pts.length) return [];
  const out = [];
  let first = pts[0].t - (pts[0].t % step), i = 0, last = pts[0].p;
  if (count) { // only build the last `count` candles; carry the price from before them
    const from = until - (until % step) - BigInt(count - 1) * step;
    if (from > first) { first = from; while (i < pts.length && pts[i].t < from) { last = pts[i].p; i++; } }
  }
  for (let t = first; t <= until; t += step) {
    const c = { t, o: last, h: last, l: last, c: last, n: 0 };
    while (i < pts.length && pts[i].t < t + step) { const p = pts[i].p; if (c.n === 0 && pts[i].t === t) c.o = p; c.h = p > c.h ? p : c.h; c.l = p < c.l ? p : c.l; c.c = p; last = p; c.n++; i++; }
    out.push(c);
  }
  return out;
}
function renderChart() {
  const m = S.markets[S.sel], svg = $("chart");
  svg.replaceChildren();
  for (const b of document.querySelectorAll("#cMode button")) b.classList.toggle("on", b.dataset.mode === S.mode);
  for (const b of document.querySelectorAll("#cTf button")) { b.classList.toggle("on", Number(b.dataset.tf) === S.tf); b.disabled = S.mode !== "candle"; }
  $("cTitle").textContent = m ? `${m.sym} / USD` : "No markets yet";
  $("cPrice").textContent = m && shownPrice(m) != null ? usd(shownPrice(m)) : "price paused";
  const c = m ? change(m) : null; $("cChg").textContent = c == null ? "" : `${c >= 0 ? "+" : ""}${c.toFixed(2)}% · 24h`; $("cChg").className = "chg " + (!c ? "" : c > 0 ? "up" : "dn");
  $("cOhlc").textContent = "";
  if (!m) return;
  $("cOi").textContent = `Open long ${usd(m.oiLong, 0)} · open short ${usd(m.oiShort, 0)} · limit ${usd(m.maxOI, 0)} per side`;
  const now = BigInt(Math.floor(Date.now() / 1000)), hist = histOf(m), sp = shownPrice(m);
  let pts = [...hist];
  if (sp != null && (!pts.length || pts[pts.length - 1].p !== sp)) pts.push({ t: pts.length && pts[pts.length - 1].t >= now ? pts[pts.length - 1].t + 1n : now, p: sp });
  if (!pts.length) { $("cNote").textContent = "No price yet."; return; }
  $("cNote").textContent = hist.length === 0 ? (NET.test ? "The test price has not moved yet." : "No price update in the last 7 days.") : "";
  const narrow = (svg.clientWidth || 800) < 600, W = narrow ? 420 : 800, H = narrow ? 300 : 300, L = 6, R = 62, T = 14, B = 26, NS = "http://www.w3.org/2000/svg";
  svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
  const mk = (tag, a) => { const e = document.createElementNS(NS, tag); for (const k in a) e.setAttribute(k, a[k]); svg.append(e); return e; };
  const num = (v) => Number(formatUnits(v, 18));
  let cs = [], t0, t1, lo, hi;
  if (S.mode === "candle") {
    const step = BigInt(S.tf);
    cs = candles(pts, step, now, narrow ? 30 : 60);
    t0 = Number(cs[0].t); t1 = Number(cs[cs.length - 1].t + step);
    lo = Math.min(...cs.map((x) => num(x.l))); hi = Math.max(...cs.map((x) => num(x.h)));
  } else {
    if (pts.length === 1) pts = [{ t: pts[0].t - 3600n, p: pts[0].p }, pts[0]];
    t0 = Number(pts[0].t); t1 = Number(now > pts[pts.length - 1].t ? now : pts[pts.length - 1].t);
    lo = Math.min(...pts.map((x) => num(x.p))); hi = Math.max(...pts.map((x) => num(x.p)));
  }
  const pad = Math.max((hi - lo) * 0.08, hi * 0.005); lo -= pad; hi += pad;
  const X = (t) => L + ((t - t0) / Math.max(1, t1 - t0)) * (W - L - R), Y = (p) => T + (1 - (p - lo) / (hi - lo)) * (H - T - B);
  for (let k = 0; k <= 3; k++) {
    const p = lo + ((hi - lo) * k) / 3, y = Y(p);
    mk("line", { x1: L, x2: W - R, y1: y, y2: y, class: "grid" });
    mk("text", { x: W - R + 6, y: y + 4, class: "ax" }).textContent = "$" + p.toFixed(2);
  }
  if (S.mode === "candle") {
    const cw = Math.max(2, Math.min(14, ((W - L - R) / cs.length) * 0.65)), step = Number(S.tf);
    for (const k of cs) {
      const x = X(Number(k.t) + step / 2), o = num(k.o), cl = num(k.c), up = cl >= o;
      const g = document.createElementNS(NS, "g"); g.setAttribute("class", "cdl " + (up ? "up" : "dn")); svg.append(g);
      const add = (tag, a) => { const e = document.createElementNS(NS, tag); for (const q in a) e.setAttribute(q, a[q]); g.append(e); return e; };
      add("line", { x1: x, x2: x, y1: Y(num(k.h)), y2: Y(num(k.l)) });
      const yt = Y(Math.max(o, cl)), hb = Math.max(1.5, Math.abs(Y(o) - Y(cl)));
      add("rect", { x: x - cw / 2, y: yt, width: cw, height: hb });
    }
    const lk = cs[cs.length - 1];
    $("cOhlc").textContent = `${utc(lk.t, S.tf < 60)} · O ${usd(lk.o)} H ${usd(lk.h)} L ${usd(lk.l)} C ${usd(lk.c)}`;
  } else {
    const ps = pts.map((x) => num(x.p)), ts = pts.map((x) => Number(x.t));
    let d = `M${X(ts[0])},${Y(ps[0])}`;
    for (let i = 1; i < ps.length; i++) d += ` H${X(ts[i])} V${Y(ps[i])}`;
    d += ` H${X(t1)}`;
    mk("path", { d: d + ` V${H - B} H${X(ts[0])} Z`, class: "area" });
    mk("path", { d, class: "line" });
  }
  if (sp != null) {
    const y = Y(num(sp));
    mk("line", { x1: L, x2: W - R, y1: y, y2: y, class: "last" });
    const r = mk("rect", { x: W - R + 2, y: y - 9, width: R - 4, height: 18, rx: 4, class: "tag" });
    mk("text", { x: W - R + 6, y: y + 4, class: "tagt" }).textContent = "$" + num(sp).toFixed(2);
  }
  for (const p of S.mine || []) if (p.m.id === m.id) {
    const y = Y(num(p.q.entry));
    mk("line", { x1: L, x2: W - R, y1: y, y2: y, class: p.q.isLong ? "entry up" : "entry dn" });
    mk("text", { x: L + 4, y: y - 5, class: "ax" }).textContent = `Your ${p.q.isLong ? "long" : "short"} entry`;
  }
  mk("text", { x: L, y: H - 6, class: "ax" }).textContent = utc(BigInt(t0), S.mode === "candle" && S.tf < 60);
  const end = mk("text", { x: W - R, y: H - 6, class: "ax" }); end.setAttribute("text-anchor", "end"); end.textContent = "now";
  S.geo = { W, H, L, R, T, B, t0, t1, lo, hi, cs, step: Number(S.tf), mode: S.mode, pts };
  drawXh();
}
// crosshair: follows the pointer, snaps to candles, shows the price under it
function drawXh() {
  const svg = $("chart"), g0 = svg.querySelector("#xh"); if (g0) g0.remove();
  const G = S.geo, h = S.xh;
  if (!G || !h) { if (G && G.mode === "candle" && G.cs.length) { const k = G.cs[G.cs.length - 1]; $("cOhlc").textContent = `${utc(k.t, G.step < 60)} · O ${usd(k.o)} H ${usd(k.h)} L ${usd(k.l)} C ${usd(k.c)}`; } return; }
  const NS = "http://www.w3.org/2000/svg", g = document.createElementNS(NS, "g"); g.id = "xh"; svg.append(g);
  const mk = (tag, a) => { const e = document.createElementNS(NS, tag); for (const k in a) e.setAttribute(k, a[k]); g.append(e); return e; };
  const x = Math.max(G.L, Math.min(G.W - G.R, h.x)), y = Math.max(G.T, Math.min(G.H - G.B, h.y));
  const t = G.t0 + ((x - G.L) / (G.W - G.L - G.R)) * (G.t1 - G.t0), p = G.lo + (1 - (y - G.T) / (G.H - G.T - G.B)) * (G.hi - G.lo);
  let sx = x;
  if (G.mode === "candle" && G.cs.length) {
    const i = Math.max(0, Math.min(G.cs.length - 1, Math.floor((t - Number(G.cs[0].t)) / G.step))), k = G.cs[i];
    sx = G.L + ((Number(k.t) + G.step / 2 - G.t0) / (G.t1 - G.t0)) * (G.W - G.L - G.R);
    $("cOhlc").textContent = `${utc(k.t, G.step < 60)} · O ${usd(k.o)} H ${usd(k.h)} L ${usd(k.l)} C ${usd(k.c)}`;
  } else {
    let last = G.pts[0]; for (const q of G.pts) if (Number(q.t) <= t) last = q;
    $("cOhlc").textContent = `${utc(BigInt(Math.round(t)))} · ${usd(last.p)}`;
  }
  mk("line", { x1: sx, x2: sx, y1: G.T, y2: G.H - G.B, class: "xh" });
  mk("line", { x1: G.L, x2: G.W - G.R, y1: y, y2: y, class: "xh" });
  mk("rect", { x: G.W - G.R + 2, y: y - 9, width: G.R - 4, height: 18, rx: 4, class: "xht" });
  mk("text", { x: G.W - G.R + 6, y: y + 4, class: "xhl" }).textContent = "$" + p.toFixed(2);
}
function plan() {
  const m = S.markets[S.sel], c = S.cols.find((x) => x.token === $("oCol").value);
  if (!m || !c) return null;
  const v = $("oAmt").value.trim();
  if (!new RegExp(`^\\d+(\\.\\d{1,${decOf(c.token)}})?$`).test(v) || Number(v) <= 0 || m.price == null || c.price == null) return { m, c };
  const margin = parseUnits(v, decOf(c.token)), size = (NV.perpMaxSize(margin, c.price, c.haircut) * S.lev) / 5n;
  const fee = (((size * 10n) / 10000n) * BIG) / c.price, mUsd = ((margin - fee) * c.price) / BIG, long = S.side === "long";
  const k = (((size * MAINT) / 10000n - mUsd) * BIG) / size, liq = long ? (m.price * (BIG + k)) / BIG : (m.price * (BIG - k)) / BIG;
  return { m, c, margin, size, fee, liq: liq > 0n ? liq : 0n, long };
}
function renderOrder() {
  const sig = S.cols.map((c) => c.token).join();
  if ($("oCol").dataset.sig !== sig) {
    const keep = $("oCol").value;
    $("oCol").replaceChildren(...S.cols.map((c) => { const o = el("option", "", c.sym); o.value = c.token; return o; }));
    if (keep && S.cols.some((c) => c.token === keep)) $("oCol").value = keep;
    $("oCol").dataset.sig = sig;
  }
  for (const b of document.querySelectorAll("#sides button")) b.classList.toggle("on", b.dataset.side === S.side);
  for (const b of document.querySelectorAll("#levs button")) b.classList.toggle("on", BigInt(b.dataset.lev) === S.lev);
  const c = S.cols.find((x) => x.token === $("oCol").value);
  $("oBal").textContent = !key ? "Vault key not found in this browser" : c ? `Shielded: ${fmt(sealed(c.token).reduce((s, f) => s + f.note.amount, 0n), 4, c.token)} ${c.sym}` : "";
  const p = plan(), rows = $("oSum"); rows.replaceChildren();
  const add = (k, v) => { const r = el("div", "kv"); r.append(el("span", "", k), el("b", "", v)); rows.append(r); };
  if (!p) return;
  add("Market price", p.m.price != null ? usd(p.m.price) : "paused");
  add("Position size", p.size ? usd(p.size) : "—");
  add("Open fee (0.10%)", p.size ? `${fmt(p.fee, 6, p.c.token)} ${p.c.sym}` : "—");
  add("Liquidation near", p.size ? usd(p.liq) + (p.c.haircut < 10000n ? " *" : "") : "—");
  add("Pool free for profit", `${fmt(p.c.free, 4, p.c.token)} ${p.c.sym}`);
  $("oNote").textContent = p.size && p.c.haircut < 10000n ? "* The margin is a stock token, so its value moves too. The liquidation price is an estimate." : "";
  $("bOpen").textContent = `${S.side === "long" ? "Open long" : "Open short"} ${p.m.sym}`;
  $("bOpen").className = "main " + (S.side === "long" ? "long" : "short");
}
async function loadMine() {
  const out = [];
  if (!key) return out;
  const mine = Object.keys(S.opened || {}).map((id) => ({ id, notes: myNotes.filter((f) => f.note.token === NV.perpPositionToken(id)) })).filter((x) => x.notes.length);
  await Promise.all(mine.map(async ({ id, notes }) => {
    const q = await ecall("positions", [id]); if (q.size === 0n) return;
    let payout = null, price = null; try { [payout, price] = await ecall("payoutNow", [id]); } catch {}
    out.push({ id, notes, q, payout, price, m: S.markets[Number(q.market)], col: symOf(q.col) });
  }));
  return out;
}
function renderPositions() {
  const tb = $("pos"); tb.replaceChildren();
  const row = (cells) => { const tr = el("tr"); for (const c of cells) tr.append(typeof c === "string" ? el("td", "", c) : c); tb.append(tr); };
  if (!key) { const td = el("td", "", "Create or restore your vault key on the Vault page to trade."); td.colSpan = 7; row([td]); return; }
  if (!(S.mine || []).length) { const td = el("td", "", "No open positions."); td.colSpan = 7; row([td]); return; }
  for (const p of S.mine) {
    const pnl = p.price != null ? NV.perpPnl(p.q.size, p.q.entry, p.price, p.q.isLong) : null;
    const pt = el("td", pnl == null ? "" : pnl >= 0n ? "up" : "dn", pnl == null ? "—" : (pnl >= 0n ? "+" : "−") + usd(pnl < 0n ? -pnl : pnl));
    const side = el("td", p.q.isLong ? "up" : "dn", `${p.q.isLong ? "Long" : "Short"} ${p.m.sym}`);
    const td = el("td"), b = el("button", "", p.payout ? `Close · at least ${fmt(NV.perpCloseMin(p.payout), 4, p.q.col)} ${p.col}` : "Close"); b.disabled = !p.payout;
    b.onclick = () => act(b, () => closePos(p));
    td.append(b);
    row([side, usd(p.q.size), usd(p.q.entry), p.price != null ? usd(p.price) : "paused", `${fmt(p.q.margin, 4, p.q.col)} ${p.col}`, pt, td]);
  }
}
function renderTape() {
  const tb = $("tape"), sig = String((S.events || []).length);
  if (tb.dataset.sig === sig) return; tb.dataset.sig = sig; tb.replaceChildren();
  const list = [...(S.events || [])].reverse().slice(0, 30);
  if (!list.length) { const tr = el("tr"), td = el("td", "", "No trades yet."); td.colSpan = 5; tr.append(td); tb.append(tr); return; }
  for (const e of list) {
    const tr = el("tr");
    tr.append(el("td", "", utc(e.t)), el("td", e.isLong ? "up" : "dn", `${e.kind} ${e.isLong ? "long" : "short"}`), el("td", "", S.markets[e.market]?.sym || "?"), el("td", "", usd(e.size, 0)), el("td", "", usd(e.price)));
    tb.append(tr);
  }
}
// positions anyone can liquidate right now (public: market, side, size, entry)
async function loadRisk() {
  const done = new Set((S.events || []).filter((e) => e.kind !== "Open").map((e) => e.id));
  const ids = Object.keys(S.opened || {}).filter((id) => !done.has(id));
  const out = [];
  await Promise.all(ids.map(async (id) => {
    try {
      const [yes] = await ecall("isLiquidatable", [id]); if (!yes) return;
      const q = await ecall("positions", [id]); if (q.size === 0n) return;
      const c = S.cols.find((x) => x.token.toLowerCase() === q.col.toLowerCase());
      let reward = null; if (c && c.price) { reward = (q.size * 50n / 10000n) * 10n ** 18n / c.price; if (reward > q.margin) reward = q.margin; }
      out.push({ id, q, m: S.markets[Number(q.market)], col: symOf(q.col), reward });
    } catch {}
  }));
  S.risk = out;
}
function renderRisk() {
  const tb = $("risk"); if (!tb) return; tb.replaceChildren();
  if (!(S.risk || []).length) { const tr = el("tr"), td = el("td", "", "No position can be liquidated right now."); td.colSpan = 5; tr.append(td); tb.append(tr); return; }
  for (const r of S.risk) {
    const tr = el("tr"), td = el("td"), b = el("button", "", r.reward != null ? `Liquidate · earn ${fmt(r.reward, 4, r.q.col)} ${r.col}` : "Liquidate");
    b.onclick = () => liq(b, r);
    td.append(b);
    tr.append(el("td", r.q.isLong ? "up" : "dn", `${r.q.isLong ? "Long" : "Short"} ${r.m?.sym || "?"}`), el("td", "", usd(r.q.size)), el("td", "", usd(r.q.entry)), el("td", "", r.m && shownPrice(r.m) != null ? usd(shownPrice(r.m)) : "—"), td);
    tb.append(tr);
  }
}
async function liq(btn, r) {
  if (busy) return;
  if (!me) { try { await $("bConnect").onclick(); } catch {} if (!me) { status("Connect your wallet first.", "bad"); return; } }
  busy = true; btn.disabled = true;
  try {
    const [yes] = await ecall("isLiquidatable", [r.id]);
    if (!yes) throw new Error("This position can no longer be liquidated.");
    await send({ to: CFG.perp.engine, data: ENG.encodeFunctionData("liquidate", [r.id]) }, `Liquidate ${r.q.isLong ? "long" : "short"} ${r.m?.sym || ""}`);
    status("Liquidated. The reward went to your wallet.", "ok");
    await refresh();
  } catch (e) { console.error(e); status(friendly(e), "bad"); }
  finally { busy = false; btn.disabled = false; }
}
function renderAll() { renderMarkets(); renderChart(); renderOrder(); renderPositions(); renderTape(); renderRisk(); }

// ---- actions ----
async function act(btn, fn) {
  if (busy) return;
  if (!me) { try { await $("bConnect").onclick(); } catch {} if (!me) { status("Connect your wallet first. It only pays gas.", "bad"); return; } }
  if (!key) { status("Create or restore your vault key on the Vault page first.", "bad"); return; }
  busy = true; btn.disabled = true;
  try { await fn(); } catch (e) { console.error(e); status(friendly(e), "bad"); }
  finally { busy = false; btn.disabled = false; }
}
async function refresh() { await load(); if (key) await sync(); S.mine = await loadMine(); await loadRisk(); renderAll(); }
async function openPos() {
  await refresh();
  const p = plan(); if (!p || !p.size) throw new Error("Type a margin amount.");
  if (p.m.price == null) throw new Error("price unavailable");
  const slip = BigInt($("oSlip").value), acceptable = p.long ? (p.m.price * (10000n + slip)) / 10000n : (p.m.price * (10000n - slip)) / 10000n;
  const id = NV.newPositionId(), inputs = pickNotes(p.c.token, p.margin);
  status("Building two private proofs… this can take up to a minute");
  const x = await NV.prepareExchange({ tree, tokenIn: BigInt(p.c.token), tokenOut: NV.perpPositionToken(id), inputs, amountIn: p.margin, amountOut: 1n, data: NV.perpOpenData(id, p.m.id, p.long, p.size, acceptable), me: self(), ...zk() });
  await send({ to: CFG.pool, data: pool.encodeFunctionData("exchange", [x.proofIn, x.proofOut, x.ext]) }, `Open ${p.long ? "long" : "short"} ${p.m.sym}`);
  $("oAmt").value = ""; await refresh();
  status("Position opened. Only your vault key can close it.", "ok");
}
async function closePos(p) {
  const [payout] = await ecall("payoutNow", [p.id]);
  if (payout === 0n) throw new Error("This position has nothing left to pay out.");
  const minOut = NV.perpCloseMin(payout);
  status("Building two private proofs to close… this can take up to a minute");
  const x = await NV.prepareExchange({ tree, tokenIn: NV.perpPositionToken(p.id), tokenOut: BigInt(p.q.col), inputs: [{ note: p.notes[0].note, index: p.notes[0].index, key }], amountIn: 1n, amountOut: minOut, data: NV.perpCloseData(p.id), me: self(), ...zk() });
  await send({ to: CFG.pool, data: pool.encodeFunctionData("exchange", [x.proofIn, x.proofOut, x.ext]) }, "Close position");
  await refresh();
  status("Closed. What you got back is in your shielded balance.", "ok");
}

// ---- boot ----
export async function start() {
  try { CFG = await (await fetch(NV.configUrl(location.search).url, { cache: "no-store" })).json(); } catch { CFG = null; }
  if (!CFG || !CFG.perp) { status("Perpetuals are not deployed yet.", "bad"); $("term").hidden = true; return; }
  NET = NV.netOf(CFG); RPC = NET.rpc; CHAIN = NET.chain;
  document.title = document.title.replace(/testnet|mainnet/i, NET.label);
  for (const e of document.querySelectorAll("[data-net]")) e.textContent = NET.test ? e.dataset.test || e.textContent : e.dataset.net;
  for (const e of document.querySelectorAll(".testonly")) e.hidden = !NET.test;
  pool = new Interface(CFG.poolAbi); ENG = new Interface(CFG.perp.abi);
  try { const s = localStorage.getItem(KEY_STORE); if (s) key = NV.fromPrivate(BigInt(s)); } catch {}
  for (const b of document.querySelectorAll("#sides button")) b.onclick = () => { S.side = b.dataset.side; renderOrder(); };
  for (const b of document.querySelectorAll("#levs button")) b.onclick = () => { S.lev = BigInt(b.dataset.lev); renderOrder(); };
  try { const v = JSON.parse(localStorage.getItem("nvChart") || "{}"); if (v.mode) S.mode = v.mode; if (v.tf) S.tf = v.tf; } catch {}
  const saveChart = () => { try { localStorage.setItem("nvChart", JSON.stringify({ mode: S.mode, tf: S.tf })); } catch {} renderChart(); };
  for (const b of document.querySelectorAll("#cMode button")) b.onclick = () => { S.mode = b.dataset.mode; saveChart(); };
  for (const b of document.querySelectorAll("#cTf button")) b.onclick = () => { S.tf = Number(b.dataset.tf); saveChart(); };
  let rz = 0; window.addEventListener("resize", () => { clearTimeout(rz); rz = setTimeout(renderChart, 150); });
  $("oCol").onchange = renderOrder; $("oAmt").oninput = renderOrder;
  $("bMax").onclick = () => { const c = $("oCol").value; const v = sealed(c).slice(0, 2).reduce((s, f) => s + f.note.amount, 0n); $("oAmt").value = v ? formatUnits(v, decOf(c)).replace(/\.0$/, "") : ""; renderOrder(); };
  $("bOpen").onclick = (e) => act(e.currentTarget, openPos);
  $("bRefresh").onclick = () => refresh().then(() => status("Updated.", "ok")).catch((e) => status(friendly(e), "bad"));
  const shown = () => { $("bConnect").textContent = `${me.slice(0, 6)}…${me.slice(-4)}`; $("bConnect").disabled = true; };
  $("bConnect").onclick = async () => {
    if (!window.ethereum) { status("No browser wallet found.", "bad"); return; }
    [me] = await wallet("eth_requestAccounts", []); await ensureChain(); shown();
  };
  // after a reload, reconnect silently if this site was already allowed (no wallet popup)
  if (window.ethereum) wallet("eth_accounts", []).then((a) => { if (a && a[0] && !me) { me = a[0]; shown(); } }).catch(() => {});
  const svg = $("chart");
  const pt = (e) => { const r = svg.getBoundingClientRect(), G = S.geo; if (!G) return null; return { x: ((e.clientX - r.left) / r.width) * G.W, y: ((e.clientY - r.top) / r.height) * G.H }; };
  let raf = 0;
  svg.addEventListener("pointermove", (e) => { S.xh = pt(e); if (!raf) raf = requestAnimationFrame(() => { raf = 0; drawXh(); }); });
  svg.addEventListener("pointerleave", () => { S.xh = null; drawXh(); });
  const cached = loadCache();
  if (cached) { renderAll(); status("Updating…"); } else status("Reading markets…");
  try {
    await loadStatic(); await load(); renderAll(); loadRisk().then(renderRisk, () => {});
    if (key) { status("Reading your sealed notes…"); await sync(); S.mine = await loadMine(); renderAll(); }
    status(key ? "Ready." : "Ready. Create a vault key on the Vault page to trade.", "ok");
  } catch (e) { console.error(e); status("Could not read the chain: " + e.message, "bad"); }
  let n = 0, ticking = false;
  setInterval(async () => {
    if (busy || ticking || document.hidden) return;
    ticking = true;
    try {
      const [moved, newLogs] = await Promise.all([loadLive(), loadLogs()]);
      if (++n % 3 === 0) { await loadCols(); await loadRisk(); renderRisk(); }
      if (moved.length) glide(moved); else { renderMarkets(); if (newLogs) renderChart(); }
      renderTape(); if (!moved.length) renderOrder();
      if (key && (newLogs || n % 3 === 0)) { if (newLogs) await sync(); S.mine = await loadMine(); renderPositions(); }
      if (newLogs || moved.length) saveCache();
    } catch {} finally { ticking = false; }
  }, 4000);
  // move the chart to a new candle as soon as one starts (every second for 1s candles)
  let slot = -1;
  setInterval(() => {
    if (document.hidden || S.mode !== "candle") return;
    const k = Math.floor(Date.now() / 1000 / S.tf);
    if (k !== slot) { slot = k; renderChart(); }
  }, 1000);
}
