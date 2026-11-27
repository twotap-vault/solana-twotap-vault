# TwoTap Vault

TwoTap Vault is a Solana wallet program for card-based hardware wallets such as Tangem. A card can sign a transaction without displaying its full meaning. A withdrawal in TwoTap Vault starts with a request stored on-chain, giving the owner time to check the amount and recipient before signing the transaction that moves SOL.

[Open the web app](https://twotap-vault.github.io/solana-twotap-vault/)

## How a withdrawal works

1. **Create the request.** The first approval signs `propose`, recording the amount and recipient. The SOL remains under the vault's control.
2. **Check the request.** Read the matching proposal from Solana and compare the amount and full address with your intended transfer. Execution opens **90 seconds** after the proposal lands.
3. **Execute the request.** The web app reads the saved proposal, simulates the exact transaction, and displays the expected balance changes and network fee. The second approval signs `execute`. The proposal expires **one hour after creation** and can be cancelled by its owner before execution.

For example, withdrawing 2 SOL first records “send 2 SOL to this address.” After the waiting period, the second transaction sends 2 SOL directly from the vault to the recorded recipient. No intermediate transaction or bot signature is required. Each withdrawal can use a different recipient.

## Deposits and native staking

Send SOL to the `treasury` address shown by the app. Anyone can fund that address. The vault has a separate configuration account that holds one active proposal at a time.

Delegating SOL, deactivating stake, and returning available stake to the vault each need one owner signature. The vault PDA holds both staking authorities. A withdrawal directly from a stake account to an external recipient follows the two-approval flow. The validator field takes a validator **vote account address**.

## Try the web app

The demo uses example accounts and never sends transactions. The public site is configured with the [TwoTap Vault program on Solana devnet](https://explorer.solana.com/address/EU6DZXro7WMYiD7YGRKWmwmFf69PoQ5uyta4Ggw82Hke?cluster=devnet). Enter a public [Reown project ID](https://cloud.reown.com/) and allowlist `https://twotap-vault.github.io` as an origin for that project. Pair with a WalletConnect wallet that supports Solana devnet. Use test SOL to initialize and fund the vault. To test a separate deployment, enter its Program ID in the connection form.

For browser testing, the [WalletConnect Demo Wallet](https://react-wallet.walletconnect.com/) can pair through **WC Connect** using the link copied from TwoTap Vault. Enable test networks in the demo wallet first. The GitHub Pages build can prefill the public Program ID and WalletConnect Project ID from the repository variables `DEVNET_PROGRAM_ID` and `WALLETCONNECT_PROJECT_ID`.

Before requesting a signature the app simulates the unsigned transaction. For execution it compares the proposed transfer with the simulated changes to the source, recipient, and fee payer. A simulation is a preview against the RPC's current state. The network can change before confirmation. Devnet signing with the physical Tangem card has yet to be verified.

## Build and test

Install Rust, Agave with `cargo-build-sbf` 4.2 or newer, and Node.js 20.18 or newer.

```sh
npm ci
cargo build-sbf --arch v3 -- --locked
npm test
npm run dev
```

`npm run build` builds the static site in `web/dist`. GitHub Actions publishes that output to GitHub Pages from the main branch. The site only needs a browser, an RPC endpoint, and WalletConnect.

The integration tests use LiteSVM. They check withdrawal timing and expiration, address substitution, cancellation, replay, durable nonce rejection, and staking custody.

## Security model

The time lock controls when Solana will execute the second transaction. It cannot detect whether the card was physically removed or prove when a signature was created. The contract rejects durable nonce transactions for execution. An ordinary recent blockhash expires after a number of produced blocks, so its lifetime in seconds varies.

Use an independent source to check important withdrawals. This prototype has no recovery authority, external audit, or DeFi integration. The public app currently supports demo mode and configurable devnet use.
