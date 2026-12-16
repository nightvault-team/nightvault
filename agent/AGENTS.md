# Nightvault for agents

You are working with a Nightvault vault: a private vault for stock tokens on
Robinhood Chain mainnet (chain 4663). Shielded balances are decrypted on this
machine only. Do not print them unless the person asks.

## Tools (MCP) and commands (CLI)

| MCP tool | CLI | Does | Type |
|---|---|---|---|
| nv_status | `status` | network, block, vault contract, tokens | read |
| nv_pools | `pools` | swap pools and reserves, marks empty pools | read |
| nv_quote | `quote <from> <to> <amount>` | private swap quote | read |
| nv_address | `address` | this vault's nvk1… receiving address | read |
| nv_balance | `balance` | shielded balance per token | read |
| nv_risk | `risk` | notes to merge, empty pools | read |
| nv_shield | `shield <token> <amount>` | agent wallet → vault (exact approve) | write |
| nv_send | `send <nvk1…> <token> <amount>` | private send inside the vault | write |
| nv_withdraw | `withdraw <0x…> <token> <amount>` | vault → a 0x wallet | write |
| nv_swap | `swap <from> <to> <amount> [--slippage 1]` | private swap inside the vault | write |

Tokens: USDG, TSLA, AMZN, PLTR, AMD, NVDA. Amounts are plain numbers, e.g. `2.5`.

## Rules

1. Read before you write. Call `nv_balance` (and `nv_pools` before a swap).
2. Every write tool first returns a plan and a simulation with
   `"status": "needs_approval"`. Show the `summary` to the person and wait.
3. Call the tool again with `"confirm": true` only after the person says yes
   to that exact summary. Never confirm on your own.
4. If the status is `simulation_failed`, stop and report the error. Do not retry blindly.
5. Approvals are always for the exact amount. There is no unlimited approval.
6. Use only the dedicated agent wallet. Never ask for the person's main wallet key,
   their vault key, or any secret. Never print keys.
7. Do not give price predictions or financial advice.

## What is public on chain

- shield: wallet, token, amount
- private send: only the wallet that pays gas; who, to whom and how much stay sealed
- withdraw: receiving wallet, token, amount
- swap: tokens and amounts; who stays sealed

## Errors you may see

- `writes are off`: the person started the server without `NV_ALLOW_WRITES=1`.
- `above your limit NV_MAX_<TOKEN>`: the person set a cap for that token.
- `balance is split across too many notes`: send to your own `nv_address` first to merge.
- `pool is empty`: no liquidity in that pool yet; swaps are not possible.
