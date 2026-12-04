import { Buffer } from 'buffer';
import bs58 from 'bs58';
import {
  Connection, PublicKey, SYSVAR_SLOT_HASHES_PUBKEY, TransactionMessage, VersionedTransaction,
} from '@solana/web3.js';
import { decodeVault, DELAY_BLOCKS, proposalInstruction, tokenAddress, TOKEN_PROGRAM_ID, vaultClient } from '../client.mjs';
import { metadataAddress, readTokenMetadata, verifiedTokenMetadata } from './token-metadata.js';

export const DEVNET_RPC = 'https://api.devnet.solana.com';
const DEVNET_CHAIN = 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1';
const DEVNET_GENESIS = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';
const commitment = 'confirmed';
const methods = ['solana_signTransaction', 'solana_signAndSendTransaction'];

export function lamports(input) {
  if (!/^\d+(\.\d{1,9})?$/.test(input)) {
    throw new Error('Enter a SOL amount with up to nine decimal places.');
  }
  const [whole, fraction = ''] = input.split('.');
  const value = BigInt(whole) * 1_000_000_000n + BigInt(fraction.padEnd(9, '0'));
  if (value <= 0n || value > 18_446_744_073_709_551_615n) {
    throw new Error('Enter an amount greater than zero and within the SOL limit.');
  }
  return value;
}

export function tokenUnits(input, decimals) {
  if (!/^\d+(\.\d+)?$/.test(input)) throw new Error('Enter a positive token amount.');
  const [whole, fraction = ''] = input.split('.');
  if (fraction.length > decimals) throw new Error('This token supports up to ' + decimals + ' decimal places.');
  const amount = BigInt(whole + fraction.padEnd(decimals, '0'));
  if (amount <= 0n || amount > 18_446_744_073_709_551_615n) throw new Error('Enter a valid token amount.');
  return amount;
}

export function formatToken(amount, decimals) {
  const scale = 10n ** BigInt(decimals);
  const fraction = (amount % scale).toString().padStart(decimals, '0').replace(/0+$/, '');
  return (amount / scale).toString() + (fraction ? '.' + fraction : '');
}

export async function tokenDecimals(connection, mint) {
  const account = await connection.getAccountInfo(mint, commitment);
  if (!account?.owner.equals(TOKEN_PROGRAM_ID) || account.data.length !== 82 || account.data[45] !== 1) {
    throw new Error('Enter the mint address of an initialized SPL Token mint.');
  }
  return account.data[44];
}

export async function tokenBalance(connection, address) {
  const account = await connection.getAccountInfo(address, commitment);
  if (!account) return 0n;
  if (!account.owner.equals(TOKEN_PROGRAM_ID) || account.data.length !== 165) {
    throw new Error('Invalid SPL token account.');
  }
  return account.data.readBigUInt64LE(64);
}

export async function vaultTokens({ connection, client: { treasury } }) {
  const treasuryAddress = treasury.toBase58();
  const { value: accounts } = await connection.getParsedTokenAccountsByOwner(
    treasury, { programId: TOKEN_PROGRAM_ID }, commitment,
  );
  const tokens = [];
  for (const { pubkey, account } of accounts) {
    const info = account.data.parsed?.info;
    if (info?.state !== 'initialized' || info.owner !== treasuryAddress) continue;
    const { amount, decimals } = info.tokenAmount;
    const balance = BigInt(amount);
    if (balance <= 0n) continue;
    const mint = new PublicKey(info.mint);
    if (pubkey.equals(tokenAddress(treasury, mint))) {
      tokens.push({ mint, balance, decimals, ...verifiedTokenMetadata(mint) });
    }
  }
  const withoutIssuerMetadata = tokens.filter((token) => !token.logo);
  for (let start = 0; start < withoutIssuerMetadata.length; start += 100) {
    const batch = withoutIssuerMetadata.slice(start, start + 100);
    try {
      const metadata = await connection.getMultipleAccountsInfo(
        batch.map(({ mint }) => metadataAddress(mint)), commitment,
      );
      batch.forEach((token, index) => Object.assign(token, readTokenMetadata(metadata[index], token.mint)));
    } catch {
      // Held tokens remain selectable by mint when metadata is unavailable.
    }
  }
  return tokens.sort((a, b) => (a.name || a.mint.toBase58()).localeCompare(b.name || b.mint.toBase58()));
}

export function sol(value, minimumDigits = 0) {
  const balance = BigInt(value);
  const whole = balance / 1_000_000_000n;
  const fraction = (balance % 1_000_000_000n).toString().padStart(9, '0').replace(/0+$/, '');
  const digits = fraction.padEnd(minimumDigits, '0');
  return digits ? `${whole}.${digits}` : whole.toString();
}

async function devnetConnection({ rpc, programId }) {
  const parsedRpc = new URL(rpc);
  if (parsedRpc.protocol !== 'https:' || parsedRpc.username || parsedRpc.password) {
    throw new Error('Enter an HTTPS Solana devnet RPC URL.');
  }
  const program = new PublicKey(programId);
  const connection = new Connection(parsedRpc.toString(), commitment);
  if (await connection.getGenesisHash() !== DEVNET_GENESIS) {
    throw new Error('This release supports Solana devnet. Choose a devnet RPC endpoint.');
  }
  const executable = await connection.getAccountInfo(program);
  if (!executable?.executable) throw new Error('The program ID is not executable on devnet.');
  return { connection, program };
}

async function walletConnectClient(projectId) {
  if (!/^[0-9a-f]{32}$/i.test(projectId)) throw new Error('Enter a Reown project ID.');
  const { SignClient } = await import('@walletconnect/sign-client');
  return SignClient.init({
    projectId,
    metadata: {
      name: 'TwoTap Vault',
      description: 'Solana vault with two-step withdrawals',
      url: location.origin,
      icons: [],
    },
  });
}

function sessionWallet(signClient, session, { connection, program }) {
  const namespaces = Object.entries(session.namespaces)
    .filter(([key]) => key === 'solana' || key === DEVNET_CHAIN)
    .map(([, value]) => value);
  const addresses = namespaces.flatMap(({ accounts }) => accounts)
    .filter((id) => id.startsWith(DEVNET_CHAIN + ':'));
  const approvedMethods = namespaces.flatMap((entry) => entry.methods);
  if (!addresses.length || !methods.some((method) => approvedMethods.includes(method))) {
    return null;
  }
  const owner = new PublicKey(addresses[0].slice(DEVNET_CHAIN.length + 1));
  return {
    connection, program, signClient, session, approvedMethods, owner,
    client: vaultClient(program, owner),
  };
}

export async function connectWallet(options, showPairing) {
  const devnet = await devnetConnection(options);
  const signClient = await walletConnectClient(options.projectId);
  const { uri, approval } = await signClient.connect({
    optionalNamespaces: { solana: { chains: [DEVNET_CHAIN], methods, events: [] } },
  });
  if (uri) await showPairing(uri);

  const session = await approval();
  const wallet = sessionWallet(signClient, session, devnet);
  if (wallet) return wallet;

  await signClient.disconnect({
    topic: session.topic,
    reason: { code: 6000, message: 'Solana devnet signing unavailable' },
  });
  throw new Error('The connected wallet did not approve Solana devnet transaction signing.');
}

export async function restoreWallet(options) {
  const signClient = await walletConnectClient(options.projectId);
  const devnet = await devnetConnection(options);
  const session = signClient.session.getAll().find(({ topic, expiry }) =>
    topic === options.topic && expiry * 1000 > Date.now(),
  );
  return session ? sessionWallet(signClient, session, devnet) : null;
}

export async function snapshot(wallet) {
  const { connection, client, program } = wallet;
  const { context, value } = await connection.getMultipleAccountsInfoAndContext(
    [client.config, client.treasury], commitment,
  );
  const [config, treasury] = value;
  if (config && !config.owner.equals(program)) {
    throw new Error('The vault state account is not owned by the selected program.');
  }
  const state = config ? decodeVault(config.data) : null;
  const [slotTime, blocksRemaining, decimals] = await Promise.all([
    connection.getBlockTime(context.slot),
    state?.action && state.proposedSlot !== null
      ? remainingBlocks(connection, context.slot, state.proposedSlot)
      : null,
    state?.action?.kind === 'transferToken' ? tokenDecimals(connection, state.action.mint) : null,
  ]);
  if (slotTime === null) throw new Error('The RPC did not return Solana network time.');
  return {
    state,
    balance: BigInt(treasury?.lamports ?? 0),
    networkTime: slotTime,
    blocksRemaining,
    tokenDecimals: decimals,
  };
}

async function remainingBlocks(connection, minContextSlot, proposedSlot) {
  const countLength = 8;
  const entryLength = 40;
  const history = await connection.getAccountInfo(SYSVAR_SLOT_HASHES_PUBKEY, {
    commitment, minContextSlot, dataSlice: { offset: 0, length: countLength + DELAY_BLOCKS * entryLength },
  });
  if (!history || history.data.length < countLength) {
    throw new Error('The RPC did not return Solana block history.');
  }
  const { data } = history;
  const entries = Math.min(Number(data.readBigUInt64LE(0)), DELAY_BLOCKS);
  if (data.length < countLength + entries * entryLength) {
    throw new Error('The RPC returned incomplete Solana block history.');
  }
  let newer = 0;
  while (newer < entries && data.readBigUInt64LE(countLength + newer * entryLength) > proposedSlot) {
    newer++;
  }
  return DELAY_BLOCKS - newer;
}

export async function findProposalSignature(wallet, proposal) {
  const { connection, client, program } = wallet;
  const expected = bs58.encode(proposalInstruction(client, proposal.action).data);
  const finality = 'finalized';
  const config = await connection.getAccountInfo(client.config, finality);
  if (!config?.owner.equals(program)) return null;
  const finalized = decodeVault(config.data);
  if (!finalized.action || finalized.id !== proposal.id || finalized.expiresAt !== proposal.expiresAt
    || finalized.proposedSlot !== proposal.proposedSlot || finalized.notBefore !== proposal.notBefore
    || bs58.encode(proposalInstruction(client, finalized.action).data) !== expected) return null;

  const proposalSlot = proposal.proposedSlot === null ? null : Number(proposal.proposedSlot);
  const limit = 20;
  let before;
  while (true) {
    const page = await connection.getSignaturesForAddress(client.config, { before, limit }, finality);
    const candidates = page.filter(({ slot, err }) => !err && (proposalSlot === null || slot === proposalSlot));
    if (candidates.length) {
      const transactions = await connection.getParsedTransactions(
        candidates.map(({ signature }) => signature), { commitment: finality, maxSupportedTransactionVersion: 0 },
      );
      const bySignature = new Map(transactions.filter(Boolean).map((tx) => [tx.transaction.signatures[0], tx]));
      for (const { signature } of candidates) {
        const tx = bySignature.get(signature);
        if (!tx?.meta) throw new Error('The RPC did not return the finalized transaction.');
        if (tx.meta.err) continue;
        const instruction = tx.transaction.message.instructions.find((ix) =>
          ix.programId.equals(program) && ix.accounts?.[0]?.equals(client.config)
          && typeof ix.data === 'string' && bs58.decode(ix.data)[0] === 1,
        );
        if (instruction) return instruction.data === expected ? signature : null;
      }
    }
    const oldest = page.at(-1);
    if (page.length < limit || (proposalSlot !== null && oldest.slot < proposalSlot)) return null;
    before = oldest.signature;
  }
}

export async function stakingValidators(connection) {
  const { current } = await connection.getVoteAccounts(commitment);
  return current.map(({ votePubkey, commission, inflationRewardsCommissionBps }) => ({
    votePubkey,
    commissionBps: inflationRewardsCommissionBps ?? commission * 100,
  })).sort((a, b) =>
    a.commissionBps - b.commissionBps || a.votePubkey.localeCompare(b.votePubkey),
  );
}

export async function simulate(wallet, instruction, expectation = {}) {
  const { connection, owner } = wallet;
  const { context, value: lifetime } = await connection.getLatestBlockhashAndContext(commitment);
  const message = new TransactionMessage({
    payerKey: owner, recentBlockhash: lifetime.blockhash, instructions: [instruction],
  }).compileToLegacyMessage();
  const transaction = new VersionedTransaction(message);
  const tokenWithdrawal = expectation.kind === 'executeToken';
  const keys = expectation.kind === 'execute' || tokenWithdrawal
    ? [expectation.source, expectation.recipient, owner]
    : [owner];
  const addresses = [...new Map(keys.map((key) => [key.toBase58(), key])).values()];
  const before = await connection.getMultipleAccountsInfoAndContext(addresses, {
    commitment, minContextSlot: context.slot,
  });
  const simulation = await connection.simulateTransaction(transaction, {
    sigVerify: false,
    replaceRecentBlockhash: false,
    commitment,
    minContextSlot: before.context.slot,
    accounts: { encoding: 'base64', addresses: addresses.map((key) => key.toBase58()) },
  });
  if (simulation.value.err) {
    throw new Error('Solana simulation rejected the transaction: ' + JSON.stringify(simulation.value.err));
  }
  const { value: fee } = await connection.getFeeForMessage(message, commitment);
  if (fee === null) throw new Error('The RPC could not estimate the fee. Run the preview again.');

  let rent = 0n;
  if (expectation.kind === 'execute' || tokenWithdrawal || expectation.kind === 'proposeToken') {
    if (!simulation.value.accounts || simulation.value.accounts.length !== addresses.length) {
      throw new Error('The RPC did not return account changes. Try another devnet RPC.');
    }
  }
  if (expectation.kind === 'execute') {
    const { source, recipient, amount } = expectation;
    const matches = addresses.every((key, index) => {
      let expected = 0n;
      if (key.equals(source)) expected -= amount;
      if (key.equals(recipient)) expected += amount;
      if (key.equals(owner)) expected -= BigInt(fee);
      const previous = BigInt(before.value[index]?.lamports ?? 0);
      const next = BigInt(simulation.value.accounts[index]?.lamports ?? 0);
      return next - previous === expected;
    });
    if (!matches) {
      throw new Error('The simulated balances differ from the proposal. Refresh and preview again.');
    }
  }

  if (tokenWithdrawal) {
    const balanceBefore = (account) => account?.data.readBigUInt64LE(64) ?? 0n;
    const balanceAfter = (account) => account ? Buffer.from(account.data[0], 'base64').readBigUInt64LE(64) : 0n;
    const [sourceBefore, destinationBefore] = before.value.slice(0, 2).map(balanceBefore);
    const [sourceAfter, destinationAfter] = simulation.value.accounts.slice(0, 2).map(balanceAfter);
    if (sourceBefore - sourceAfter !== expectation.amount || destinationAfter - destinationBefore !== expectation.amount) {
      throw new Error('The simulated token balances differ from the proposal.');
    }
  }
  if (tokenWithdrawal || expectation.kind === 'proposeToken') {
    const payer = addresses.findIndex((key) => key.equals(owner));
    rent = BigInt(before.value[payer]?.lamports ?? 0)
      - BigInt(simulation.value.accounts[payer]?.lamports ?? 0) - BigInt(fee);
    if (rent < 0n) throw new Error('The simulated payer balance changed. Refresh and preview again.');
  }
  return { transaction, lifetime, fee: BigInt(fee), rent };
}

export async function submit(wallet, prepared, onBroadcast) {
  const { signClient, session, approvedMethods, owner, connection } = wallet;
  const { transaction, lifetime } = prepared;
  if (await connection.getBlockHeight(commitment) > lifetime.lastValidBlockHeight) {
    throw new Error('The preview expired. Refresh it before opening your wallet.');
  }
  const encoded = Buffer.from(transaction.serialize()).toString('base64');
  const originalMessage = Buffer.from(transaction.message.serialize());
  const canSign = approvedMethods.includes(methods[0]);
  const result = await signClient.request({
    chainId: DEVNET_CHAIN,
    topic: session.topic,
    request: {
      method: canSign ? methods[0] : methods[1],
      params: { transaction: encoded },
    },
  });

  let signature = result?.signature;
  if (canSign) {
    const signed = result?.transaction
      ? VersionedTransaction.deserialize(Buffer.from(result.transaction, 'base64'))
      : transaction;
    if (!Buffer.from(signed.message.serialize()).equals(originalMessage)) {
      throw new Error('The wallet returned a different transaction.');
    }
    if (!result?.transaction) {
      if (typeof signature !== 'string') throw new Error('The wallet did not return a signature.');
      signed.addSignature(owner, bs58.decode(signature));
    }
    signature = await connection.sendRawTransaction(signed.serialize(), { preflightCommitment: commitment });
  }
  if (typeof signature !== 'string') throw new Error('The wallet did not return a transaction signature.');
  onBroadcast(signature);
  const confirmation = await connection.confirmTransaction({ signature, ...lifetime }, commitment);
  if (confirmation.value.err) {
    throw new Error('Solana rejected the sent transaction: ' + JSON.stringify(confirmation.value.err));
  }
  return signature;
}
