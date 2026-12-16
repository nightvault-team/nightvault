#!/usr/bin/env node
// nightvault: command line and MCP server for the Nightvault private vault on Robinhood Chain.
// Reads are free. Writes are simulated first and only sent with --execute (CLI) or confirm:true (MCP).
import fs from "node:fs"; import os from "node:os"; import path from "node:path"; import crypto from "node:crypto";
import readline from "node:readline"; import { pathToFileURL } from "node:url"; import { isMainThread } from "node:worker_threads";
import * as snarkjs from "snarkjs";
import { Wallet } from "ethers";
import * as NV from "../src/nv.js";
import MAINNET from "./mainnet-config.json" with { type: "json" };
import { createVault, walletSender, ZK_SHA256 } from "./core.mjs";

export const VERSION = "1.0.0";
const HOME = process.env.NV_HOME || path.join(os.homedir(), ".nightvault");
const err = (...a) => process.stderr.write(a.join(" ") + "\n");

// ---------- setup ----------
function loadCfg() { return process.env.NV_CONFIG ? JSON.parse(fs.readFileSync(process.env.NV_CONFIG, "utf8")) : MAINNET; }
function rpcFor(cfg) { const url = process.env.NV_RPC || NV.netOf(cfg).rpc; return (m, p) => NV.rpcPost(url, m, p); }
function readSecretFile(f) { try { return fs.readFileSync(f, "utf8").trim(); } catch { return null; } }
function writeSecretFile(f, v) {
  fs.mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 });
  if (fs.existsSync(f)) throw new Error(`${f} already exists; not overwriting it`);
  fs.writeFileSync(f, v + "\n", { mode: 0o600 });
}
const vaultKey = () => process.env.NV_VAULT_KEY || readSecretFile(path.join(HOME, "vault-key"));
const agentKey = () => process.env.NV_AGENT_KEY || readSecretFile(path.join(HOME, "agent-wallet"));

async function zkFiles(log) {
  const dir = process.env.NV_ZK_DIR || path.join(HOME, "zk");
  const out = {};
  for (const [name, sha] of Object.entries(ZK_SHA256)) {
    const f = path.join(dir, name);
    const ok = () => fs.existsSync(f) && crypto.createHash("sha256").update(fs.readFileSync(f)).digest("hex") === sha;
    if (!ok()) {
      if (process.env.NV_ZK_DIR) throw new Error(`${f} is missing or does not match the published circuit`);
      log(`downloading ${name} (one time)…`);
      const r = await fetch(`https://nightvault.uk/zk/${name}`).catch((e) => { throw new Error(`could not download ${name} from nightvault.uk (${e.message}). Check your internet, or set NV_ZK_DIR`); });
      if (!r.ok) throw new Error(`could not download ${name}: HTTP ${r.status}`);
      const b = Buffer.from(await r.arrayBuffer());
      if (crypto.createHash("sha256").update(b).digest("hex") !== sha) throw new Error(`${name} did not match the published sha256; not using it`);
      fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(f, b);
    }
    out[name.split(".")[1]] = f;
  }
  return out;
}

async function open({ needZk = false, log = err } = {}) {
  const cfg = loadCfg(), rpc = rpcFor(cfg);
  const ak = agentKey(); let from = null, sendTx = null;
  if (ak) { const w = new Wallet(ak.startsWith("0x") ? ak : "0x" + ak); from = w.address; sendTx = await walletSender({ rpc, wallet: w, chainId: cfg.chainId }); }
  const zk = needZk ? await zkFiles(log) : null;
  return createVault({ cfg, rpc, vaultKey: vaultKey(), from, sendTx, snarkjs, zk, log });
}

// Optional per-token limits for writes, e.g. NV_MAX_USDG=50
function checkCap(token, amount) {
  const cap = process.env["NV_MAX_" + String(token).toUpperCase()];
  if (cap && Number(amount) > Number(cap)) throw new Error(`${amount} ${token} is above your limit NV_MAX_${String(token).toUpperCase()}=${cap}`);
}

// ---------- shared actions (CLI and MCP) ----------
export const ACTIONS = {
  status: { read: true, run: (v) => v.status() },
  pools: { read: true, run: (v) => v.pools() },
  quote: { read: true, run: (v, a) => v.quote(a.from, a.to, a.amount) },
  address: { read: true, run: (v) => ({ vaultAddress: v.address() }) },
  balance: { read: true, run: (v) => v.balance() },
  risk: { read: true, run: (v) => v.risk() },
  shield: { cap: (a) => checkCap(a.token, a.amount) },
  send: { cap: (a) => checkCap(a.token, a.amount) },
  withdraw: { cap: (a) => checkCap(a.token, a.amount) },
  swap: { cap: (a) => checkCap(a.from, a.amount) },
};
async function writeFlow(v, kind, args, { execute }) {
  ACTIONS[kind].cap(args);
  const p = await v.plan(kind, args);
  const sim = await v.simulate(p);
  const failed = sim.find((s) => s.ok === false);
  const res = { action: kind, summary: p.summary, steps: p.steps.map((s) => s.label), simulation: sim };
  if (failed) return { ...res, status: "simulation_failed", error: failed.error };
  if (!execute) return { ...res, status: "needs_approval" };
  return { ...res, status: "sent", transactions: await v.execute(p) };
}

// ---------- MCP server (stdio, JSON-RPC 2.0, one message per line) ----------
const S = (props, req = []) => ({ type: "object", properties: props, required: req, additionalProperties: false });
const str = (d) => ({ type: "string", description: d });
const CONFIRM = { type: "boolean", description: "true sends the transaction after a fresh simulation. Only works when the server runs with NV_ALLOW_WRITES=1. Leave it out to get the plan and the simulation for the person to approve." };
export const TOOLS = [
  { name: "nv_status", description: "Network, latest block, vault contract and the tokens it holds. Read-only.", inputSchema: S({}) },
  { name: "nv_pools", description: "Private swap pools and their reserves; marks empty pools. Read-only.", inputSchema: S({}) },
  { name: "nv_quote", description: "Quote a private swap. Read-only.", inputSchema: S({ from: str("token to pay, e.g. USDG"), to: str("token to get, e.g. TSLA"), amount: str("amount of the pay token, e.g. 5") }, ["from", "to", "amount"]) },
  { name: "nv_address", description: "This vault's private receiving address (nvk1…). Safe to share. Read-only.", inputSchema: S({}) },
  { name: "nv_balance", description: "Shielded balance per token, decrypted on this machine only. Read-only.", inputSchema: S({}) },
  { name: "nv_risk", description: "Checks the vault: notes that need merging, empty pools. Read-only.", inputSchema: S({}) },
  { name: "nv_shield", description: "Move tokens from the agent wallet into the vault. Approves the exact amount only. Simulates; sends only with confirm.", inputSchema: S({ token: str("token symbol"), amount: str("amount"), confirm: CONFIRM }, ["token", "amount"]) },
  { name: "nv_send", description: "Private send inside the vault to an nvk1… address. Simulates; sends only with confirm.", inputSchema: S({ to: str("recipient nvk1… address"), token: str("token symbol"), amount: str("amount"), confirm: CONFIRM }, ["to", "token", "amount"]) },
  { name: "nv_withdraw", description: "Withdraw from the vault to a 0x wallet. Simulates; sends only with confirm.", inputSchema: S({ to: str("0x address that receives the tokens"), token: str("token symbol"), amount: str("amount"), confirm: CONFIRM }, ["to", "token", "amount"]) },
  { name: "nv_swap", description: "Private swap inside the vault. Simulates; sends only with confirm.", inputSchema: S({ from: str("token to pay"), to: str("token to get"), amount: str("amount to pay"), slippage: { type: "number", description: "max slippage in %, default 1" }, confirm: CONFIRM }, ["from", "to", "amount"]) },
];

export async function mcpHandle(msg, ctx) {
  const { id, method, params = {} } = msg;
  const ok = (result) => ({ jsonrpc: "2.0", id, result });
  if (method === "initialize") return ok({ protocolVersion: params.protocolVersion || "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "nightvault", version: VERSION },
    instructions: "Nightvault private vault on Robinhood Chain. Read tools are safe. Write tools return a plan and a simulation with status needs_approval: show the summary to the person and call again with confirm:true only after they say yes." });
  if (method === "ping") return ok({});
  if (method === "tools/list") return ok({ tools: TOOLS });
  if (method === "tools/call") {
    const kind = String(params.name || "").replace(/^nv_/, ""), args = params.arguments || {};
    if (!ACTIONS[kind]) return { jsonrpc: "2.0", id, error: { code: -32602, message: "unknown tool " + params.name } };
    try {
      let out;
      if (ACTIONS[kind].read) out = await ACTIONS[kind].run(await ctx.vault(false), args);
      else {
        const execute = args.confirm === true;
        if (execute && process.env.NV_ALLOW_WRITES !== "1") throw new Error("writes are off. The person can turn them on by starting the server with NV_ALLOW_WRITES=1");
        const { confirm, ...rest } = args;
        out = await writeFlow(await ctx.vault(true), kind, rest, { execute });
      }
      return ok({ content: [{ type: "text", text: JSON.stringify(out, (k, v) => (typeof v === "bigint" ? v.toString() : v), 2) }], isError: out.status === "simulation_failed" });
    } catch (e) { return ok({ content: [{ type: "text", text: "Error: " + (e.shortMessage || e.message) }], isError: true }); }
  }
  if (id === undefined) return null; // notification
  return { jsonrpc: "2.0", id, error: { code: -32601, message: "method not found" } };
}

export function serveMcp({ input = process.stdin, output = process.stdout, ctx } = {}) {
  ctx = ctx || { vault: (zk) => open({ needZk: zk }) };
  const rl = readline.createInterface({ input });
  rl.on("line", async (line) => {
    if (!line.trim()) return;
    let msg; try { msg = JSON.parse(line); } catch { output.write(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }) + "\n"); return; }
    const res = await mcpHandle(msg, ctx);
    if (res) output.write(JSON.stringify(res) + "\n");
  });
  return rl;
}

// ---------- CLI ----------
const HELP = `nightvault ${VERSION} — private vault on Robinhood Chain

Read (free, no wallet needed):
  nightvault status
  nightvault pools
  nightvault quote <from> <to> <amount>        e.g. quote USDG TSLA 5
  nightvault address                            your nvk1… receiving address
  nightvault balance                            shielded balances (decrypted here)
  nightvault risk                               notes to merge, empty pools

Write (plan + simulation; add --execute to send):
  nightvault shield <token> <amount>
  nightvault send <nvk1…> <token> <amount>
  nightvault withdraw <0x…> <token> <amount>
  nightvault swap <from> <to> <amount> [--slippage 1]

Keys (stored in ~/.nightvault with owner-only access, never printed):
  nightvault key new                            new vault key
  nightvault key import                         paste the key backup from nightvault.uk (hidden input)
  nightvault wallet new                         new dedicated agent wallet (never use your main one)

Agents:
  nightvault mcp                                MCP server on stdio (writes need NV_ALLOW_WRITES=1)

Options: --json  --execute  --yes
Env: NV_RPC, NV_VAULT_KEY, NV_AGENT_KEY, NV_ZK_DIR, NV_MAX_<TOKEN>=<limit>`;

function hiddenInput(q) {
  return new Promise((res) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stderr, terminal: true });
    rl._writeToOutput = (s) => { if (s.includes(q)) process.stderr.write(q); };
    rl.question(q, (a) => { rl.close(); process.stderr.write("\n"); res(a.trim()); });
  });
}
const ask = (q) => new Promise((res) => { const rl = readline.createInterface({ input: process.stdin, output: process.stderr }); rl.question(q, (a) => { rl.close(); res(a.trim()); }); });
const J = (o) => JSON.stringify(o, (k, v) => (typeof v === "bigint" ? v.toString() : v), 2);

function show(kind, out) {
  if (kind === "balance") { console.log(`vault ${out.vaultAddress.slice(0, 14)}… at block ${out.block}`); for (const [k, v] of Object.entries(out.balances)) console.log(`  ${k.padEnd(5)} ${v.shielded}${v.notes > 1 ? `  (${v.notes} notes)` : ""}`); return; }
  if (kind === "pools") { for (const p of out) console.log(`  ${p.pair.padEnd(11)} ${p.empty ? "empty" : Object.entries(p.reserves).map(([k, v]) => `${v} ${k}`).join(" / ")}`); return; }
  if (kind === "quote") { console.log(`${out.amountIn} ${out.from} → ~${out.amountOut} ${out.to}  (fee ${out.feeBps / 100}%)`); return; }
  if (kind === "address") { console.log(out.vaultAddress); return; }
  if (kind === "risk") { if (!out.flags.length) console.log("no issues found"); for (const f of out.flags) console.log("• " + f); return; }
  if (out && out.summary) {
    console.log(out.summary);
    for (const s of out.simulation) console.log(`  ${s.ok === true ? "✓" : s.ok === false ? "✗" : "·"} ${s.step}${s.gas ? `  (gas ~${s.gas})` : ""}${s.note ? `  (${s.note})` : ""}${s.error ? `  ${s.error}` : ""}`);
    if (out.status === "needs_approval") console.log("simulation only. Add --execute to send.");
    if (out.transactions) for (const t of out.transactions) console.log(`  sent ${t.step}: ${t.tx}`);
    return;
  }
  console.log(J(out));
}

export async function main(argv) {
  const flags = new Set(argv.filter((a) => a.startsWith("--")));
  const pos = []; let slippage;
  for (let i = 0; i < argv.length; i++) { if (argv[i] === "--slippage") { slippage = argv[++i]; continue; } if (!argv[i].startsWith("--")) pos.push(argv[i]); }
  const [cmd, ...a] = pos, json = flags.has("--json");
  if (!cmd || cmd === "help" || flags.has("--help")) { console.log(HELP); return; }
  if (cmd === "version" || flags.has("--version")) { console.log(VERSION); return; }
  if (cmd === "mcp") { serveMcp(); return "serve"; }
  if (cmd === "key") {
    const f = path.join(HOME, "vault-key");
    if (a[0] === "new") { const k = NV.newKey(); writeSecretFile(f, "0x" + k.priv.toString(16)); console.log(`vault key saved to ${f} (owner-only). Back it up somewhere safe.\nyour vault address: ${k.address}`); return; }
    if (a[0] === "import") { const v = await hiddenInput("paste your vault key backup: "); if (!/^(0x)?[0-9a-fA-F]{1,64}$/.test(v)) throw new Error("that is not a vault key backup"); const k = NV.fromPrivate(BigInt(v.startsWith("0x") ? v : "0x" + v)); writeSecretFile(f, "0x" + k.priv.toString(16)); console.log(`imported. your vault address: ${k.address}`); return; }
    throw new Error("use: nightvault key new | key import");
  }
  if (cmd === "wallet") {
    if (a[0] !== "new") throw new Error("use: nightvault wallet new");
    const f = path.join(HOME, "agent-wallet"), w = Wallet.createRandom();
    writeSecretFile(f, w.privateKey);
    console.log(`agent wallet saved to ${f} (owner-only).\naddress: ${w.address}\nSend it only small amounts plus a little ETH for gas. Never use your main wallet here.`); return;
  }
  const kind = cmd;
  if (!ACTIONS[kind]) throw new Error(`unknown command "${cmd}". Run: nightvault help`);
  const named = { quote: ["from", "to", "amount"], shield: ["token", "amount"], send: ["to", "token", "amount"], withdraw: ["to", "token", "amount"], swap: ["from", "to", "amount"] }[kind] || [];
  const args = Object.fromEntries(named.map((n, i) => [n, a[i]]));
  for (const n of named) if (args[n] === undefined) throw new Error(`missing <${n}>. Run: nightvault help`);
  if (slippage !== undefined) args.slippage = Number(slippage);
  let out;
  if (ACTIONS[kind].read) out = await ACTIONS[kind].run(await open(), args);
  else {
    const v = await open({ needZk: true });
    out = await writeFlow(v, kind, args, { execute: false });
    if (flags.has("--execute") && out.status === "needs_approval") {
      show(kind, out);
      if (!flags.has("--yes") && (await ask('type "yes" to send: ')) !== "yes") { console.log("cancelled. nothing was sent."); return; }
      out = await writeFlow(v, kind, args, { execute: true });
    }
  }
  if (json) console.log(J(out)); else show(kind, out);
  if (out && out.status === "simulation_failed") process.exitCode = 2;
}

const isMain = isMainThread && process.argv[1] && (import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href || /nightvault(\.m?js)?$/.test(process.argv[1]));
// The proof library keeps worker threads alive, so exit once a one-shot command is done.
const done = () => process.stdout.write("", () => process.exit(process.exitCode || 0));
if (isMain) main(process.argv.slice(2)).then((r) => { if (r !== "serve") done(); }, (e) => { err("error: " + (e.shortMessage || e.message)); process.exitCode = 1; done(); });
export { createVault, snarkjs };
