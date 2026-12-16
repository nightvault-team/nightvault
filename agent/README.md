# Nightvault agent tools (CLI + MCP)

One file, `dist/nightvault.mjs`, is both a command line tool and an MCP server
for the Nightvault vault on Robinhood Chain mainnet (chain 4663).
It runs on your machine. Reads are free. Every write is built, simulated,
and sent only after a yes.

## Install

Needs Node.js 20 or newer.

```bash
curl -O https://nightvault.uk/agent/nightvault.mjs
node nightvault.mjs status
```

SHA-256 of this build: `76afac27b9a7ec1b3fcbde1a357e38f0bab62b615083c966349e736c9288e2c8`

The proof files (`transaction.wasm`, `transaction.zkey`) download once from
nightvault.uk/zk and are checked against their published SHA-256.

## Keys

```bash
node nightvault.mjs key import   # paste the vault key backup from nightvault.uk (hidden input)
node nightvault.mjs key new      # or make a new vault
node nightvault.mjs wallet new   # a separate agent wallet that pays gas
```

Keys are stored in `~/.nightvault` (owner-only) or read from `NV_VAULT_KEY` /
`NV_AGENT_KEY`. They are never printed and never sent anywhere.
Use a small, dedicated agent wallet. Never your main one.

## Commands

| Command | Type |
|---|---|
| `status`, `pools`, `quote <from> <to> <amount>`, `address`, `balance`, `risk` | read |
| `shield <token> <amount>` | write |
| `send <nvk1…> <token> <amount>` | write |
| `withdraw <0x…> <token> <amount>` | write |
| `swap <from> <to> <amount> [--slippage 1]` | write |

A write without `--execute` only plans and simulates. With `--execute` it
asks you to type `yes` (skip with `--yes`). Add `--json` for scripts.
Shield approves the exact amount only.

## MCP

```json
{
  "mcpServers": {
    "nightvault": {
      "command": "node",
      "args": ["/path/to/nightvault.mjs", "mcp"],
      "env": { "NV_ALLOW_WRITES": "1", "NV_MAX_USDG": "50" }
    }
  }
}
```

Tools: nv_status, nv_pools, nv_quote, nv_address, nv_balance, nv_risk,
nv_shield, nv_send, nv_withdraw, nv_swap. Write tools return
`needs_approval` with a plan and a simulation. They send only when called
again with `"confirm": true` **and** the server was started with
`NV_ALLOW_WRITES=1`. `NV_MAX_<TOKEN>` caps any single write.
Leave `env` out for a read-only agent.

See [AGENTS.md](AGENTS.md) for the rules an agent should follow.

## Build from source

From the repo root (`src/nv.js` is shared with the web app):

```bash
npx esbuild agent/cli.mjs --bundle --format=esm --platform=node --minify --outfile=agent/dist/nightvault.mjs --banner:js="import{createRequire as __cr}from'module';const require=__cr(import.meta.url);"
```
