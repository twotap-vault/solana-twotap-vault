import { Buffer } from 'buffer';
import bs58 from 'bs58';
import {
  Connection, PublicKey, TransactionMessage, VersionedTransaction,
} from '@solana/web3.js';
import { decodeVault, vaultClient } from '../client.mjs';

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
  const slotTime = await connection.getBlockTime(context.slot);
  if (slotTime === null) throw new Error('The RPC did not return Solana network time.');
  return {
    state: config ? decodeVault(config.data) : null,
    balance: BigInt(treasury?.lamports ?? 0),
    networkTime: slotTime,
  };
}

export async function simulate(wallet, instruction, expectation = {}) {
  const { connection, owner } = wallet;
  const { context, value: lifetime } = await connection.getLatestBlockhashAndContext(commitment);
  const message = new TransactionMessage({
    payerKey: owner, recentBlockhash: lifetime.blockhash, instructions: [instruction],
  }).compileToLegacyMessage();
  const transaction = new VersionedTransaction(message);
  const keys = expectation.kind === 'execute'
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

  if (expectation.kind === 'execute') {
    const { source, recipient, amount } = expectation;
    if (!simulation.value.accounts || simulation.value.accounts.length !== addresses.length) {
      throw new Error('The RPC did not return account changes. Try another devnet RPC.');
    }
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

  return { transaction, lifetime, fee: BigInt(fee) };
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
