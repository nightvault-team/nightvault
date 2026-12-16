<p align="center"><img src="assets/banner.png" alt="Nightvault" width="100%"></p>

# Nightvault

**A private vault for stock tokens and dollars, with private swaps, pools, staking and perpetuals.**

Live app: **https://nightvault.uk**

## Token

| | |
|---|---|
| Name | NightVault |
| Ticker | NIGHTVAULT |
| Chain | Robinhood Chain mainnet (chain 4663) |
| Contract (CA) | `0x26d880d51559fc2ed2a147f78ea3bb22e15fbac1` |
| Launched via | Pons |
| Total supply | 1,000,000,000 |

This is the only official contract. Always check the CA on [nightvault.uk](https://nightvault.uk) before you buy. You don't need the token to use the vault.

Nightvault keeps your balance in sealed notes. Only your vault key can open or spend them. Every action inside the vault comes with a zero-knowledge proof. Your browser builds the proof, and the contract checks it on chain. There is no relayer and no server holding keys. Your wallet signs and sends every transaction.

---

## What you can do

| Tool | What it does | Page |
|---|---|---|
| Shield | Move USDG or a stock token from your wallet into the vault | [/shield](https://nightvault.uk/shield) |
| Private send | Send from your vault to another vault address | [/send](https://nightvault.uk/send) |
| Withdraw | Take tokens out of the vault to any 0x wallet | [/withdraw](https://nightvault.uk/withdraw) |
| Private swap | Swap one sealed token for another | [/swap](https://nightvault.uk/swap) |
| Pools | Add liquidity, publicly or as a private position | [/pools](https://nightvault.uk/pools) |
| Stake | One token in. Half is swapped privately and both halves go into a private pool position | [/stake](https://nightvault.uk/stake) |
| Perp pool | Provide liquidity to the perpetuals pool | [/perps](https://nightvault.uk/perps) |
| Trade terminal | Private perpetuals on TSLA, AMZN, PLTR, AMD and NVDA | [/trade](https://nightvault.uk/trade) |
| Monitor | Read-only view of the contracts and their limits | [/monitor](https://nightvault.uk/monitor) |

## What is public and what stays private

| Action | Public on chain | Hidden |
|---|---|---|
| Shield | Your wallet, the token and the amount | Which note it becomes later |
| Private send | Only that a transaction happened | Sender, recipient and amount |
| Withdraw | The receiving wallet, the token and the amount | Which notes paid |
| Private swap | The two tokens and the amounts | Whose notes paid and who received |
| Pools / Stake | The pool, the amounts and the shares | Whose notes paid and who holds the share |
| Perpetuals | Market, side, size, margin and entry price | Whose notes paid and who holds the position |

Tip: wait a while before you shield or withdraw, and use a different amount. This makes the two ends harder to link.

## How it works

- **Note.** `commitment = Poseidon(token, amount, ownerPubkey, blinding)`, where `ownerPubkey = Poseidon(vaultKey)`.
- **Tree.** Commitments go into an on-chain Merkle tree (20 levels, the last 100 roots are accepted).
- **Spend.** A note is spent by publishing `nullifier = Poseidon(commitment, leafIndex, vaultKey)`. A nullifier can be used only once.
- **Proof.** One Groth16 circuit (`circuits/transaction.circom`) covers 2 notes in and 2 notes out of one token. It proves that you own the inputs, that the inputs are in the tree, and that the amounts balance.
- **Swaps, pools and perps** pair two or three of these proofs in one transaction. The pool contract moves the tokens between the notes.
- **Vault key.** Your vault key is separate from your wallet. It lives only in your browser. Back it up from the Account page.

### Perpetuals

| Setting | Value |
|---|---|
| Markets | TSLA, AMZN, PLTR, AMD, NVDA |
| Prices | Chainlink price feeds. Trading pauses when a price is older than 6 hours |
| Max leverage | 5x |
| Open / close fee | 0.10% of size each |
| Borrow fee | 0.001% of size per hour |
| Liquidation | When equity falls under 5% of size. The liquidator gets 0.50% of size |
| Stock token margin | Counts at 80% of its value |
| Max open interest | $25,000 per market |

### Pools

Constant-product pools with a 0.30% swap fee that goes to liquidity providers.

## Contracts (mainnet, chain id 4663)

| Contract | Address |
|---|---|
| NightvaultPool | `0x1c73b19ce183ecdefc21ccc0ea94287f9db4b8ec` |
| PerpEngine | `0x1a5b9a7e67878a9ac502afe3dd7bb8fd9741808a` |
| Verifier (Groth16) | `0x4763dec551df9533d00770799d08e5417dd91123` |
| Poseidon hasher | `0x6d99bda9cae62df41a181159880920b46c9fb42d` |

Supported tokens:

| Token | Address |
|---|---|
| USDG | `0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168` |
| TSLA | `0x322F0929c4625eD5bAd873c95208D54E1c003b2d` |
| AMZN | `0x12f190a9F9d7D37a250758b26824B97CE941bF54` |
| PLTR | `0x894E1EC2D74FFE5AEF8Dc8A9e84686acCB964F2A` |
| AMD | `0x86923f96303D656E4aa86D9d42D1e57ad2023fdC` |
| NVDA | `0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC` |

The app reads these from [`web/vault-config.json`](web/vault-config.json).

## Repository layout

```
contracts/   NightvaultPool.sol (vault, pools, swaps), PerpEngine.sol, Verifier.sol
             TestToken / TestFeed / TestDollar are used only by the local tests
circuits/    transaction.circom and its verification key
src/         nv.js (notes, tree, proofs), app.js (vault pages), terminal.js (trade terminal)
web/         the static site: one page per tool, bundles, config and the proving files in web/zk/
test/        compile + end-to-end tests on a local EVM
scripts/     gen_tools.py builds the tool pages from web/vault-tpl.html
```

## Run it yourself

You need Node.js 20 or newer and Python 3.

```bash
npm install
npm test          # compiles the contracts, then runs the stake, vault and perp tests on a local EVM
npm run build     # rebuilds web/vault.bundle.js and web/terminal.bundle.js from src/
npm run serve     # opens the site at http://localhost:8080
```

`npm run circuit` recompiles the circuit into `build/`. The site uses the proving files that are already in `web/zk/`.

## License

[MIT](LICENSE)

[![NightVault on HEY Research Lab](https://heyresearch.xyz/api/badge/nightvault)](https://heyresearch.xyz/project/nightvault?utm_source=badge&utm_medium=readme)
