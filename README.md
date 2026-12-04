# TwoTap Vault

TwoTap Vault reduces the risk of losing vault funds to blind signing on Solana without requiring a multisig. It uses one owner key and is designed for card-based hardware wallets such as Tangem. The first signature records a withdrawal request on-chain. This gives the owner time to check the amount and recipient independently before signing the transaction that moves the funds.

[Open the web app](https://twotap-vault.github.io/solana-twotap-vault/)

## How a withdrawal works

1. **Create the request.** The first approval signs `propose`, recording the amount and recipient. The SOL remains under the vault's control.
2. **Check the request.** On another device, look up your saved vault state address in Solana Explorer or open a transaction link from a Telegram alert if one is available. A separate browser app is the fallback on the same device. Verify that the proposal succeeded and is finalized, then compare the amount, full recipient address, and token identity with your intent. The program log uses tickers for the issuer-published USDC and USDT mints and displays the full mint for other SPL tokens. The app requires one confirmation and **250 produced blocks** following the proposal before enabling the execution preview.
3. **Execute the request.** The web app reads the saved proposal, simulates the exact transaction, and displays the expected balance changes and network fee. The second approval signs `execute`. New proposals expire **15 minutes after creation**. If the proposal looks wrong, stop signing and let it expire. A new proposal can be created after expiry.

For example, withdrawing 2 SOL first records “send 2 SOL to this address.” After the waiting period, the second transaction sends 2 SOL directly from the vault to the recorded recipient. No intermediate transaction or bot signature is required. Each withdrawal can use a different recipient.

## Deposits and native staking

Send SOL to the `treasury` address shown by the app. Anyone can fund that address. The vault has a separate configuration account that holds one active proposal at a time.

To fund the vault with a classic SPL token, transfer it to the associated token account for the vault treasury and mint. The sender can create that account when funding it. Select a funded token such as **USDC** directly in **Source**. The selected token shows its balance, full mint, and any available name and logo. The first token proposal may require a rent deposit to enlarge the vault configuration account. Execution creates the recipient's associated token account if needed, with rent paid by the connected wallet. Both deposits appear in the transaction preview. Token-2022 mints are outside the supported scope.

Delegating SOL, deactivating stake, and returning available stake to the vault each need one owner signature. The vault PDA holds both staking authorities. A withdrawal directly from a stake account to an external recipient follows the two-approval flow. The app lists active validators from the connected network's RPC in order of increasing staking commission. You can also enter a validator **vote account address** manually.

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

The integration tests use LiteSVM. They check withdrawal timing and expiration, address substitution, rejection of the old cancel instruction, replay, durable nonce rejection, SPL token withdrawals, and staking custody.

## Security model

The block delay uses Solana's `SlotHashes` history, so skipped slots do not advance the count. The contract rejects durable nonce transactions for execution. By the time a new proposal can execute, a recent blockhash from the proposal's block or earlier has expired. The contract cannot detect when the card was physically removed. Pending proposals created by earlier versions retain their recorded time-based delay.

Use an independent source to check important withdrawals. This prototype has no recovery authority, external audit, or DeFi integration. The public app currently supports demo mode and configurable devnet use.

The [blind signing FAQ](https://twotap-vault.github.io/solana-twotap-vault/#faq) covers a compromised phone or wallet app, multiple signatures in one tap, and what to do if a withdrawal proposal looks wrong.
