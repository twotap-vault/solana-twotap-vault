import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { getTransactionDecoder } from '@solana/kit';
import {
  Keypair, NonceAccount, StakeProgram, SystemProgram, Transaction, VoteInit, VoteProgram,
  PublicKey, TransactionInstruction,
} from '@solana/web3.js';
import { FailedTransactionMetadata, LiteSVM } from 'litesvm';
import { decodeVault, TOKEN_PROGRAM_ID, tokenAddress, vaultClient } from '../client.mjs';

const program = readFileSync(new URL('../target/deploy/tangem_sol_vault.so', import.meta.url));
const amount = 100_000_000n;
const start = 1_780_000_000n;
const proposalSlot = 100n;
const decoder = getTransactionDecoder();

function succeeded(result) {
  assert.ok(!(result instanceof FailedTransactionMetadata), result.toString());
  return result;
}

function rejected(result, code) {
  assert.ok(result instanceof FailedTransactionMetadata, result.toString());
  assert.equal(result.err().err?.().code, code, result.toString());
}

function recordBlocks(vm, afterSlot, count) {
  const hash = vm.latestBlockhash();
  // Skip every other slot, and keep the proposal and an older slot in the history.
  vm.setSlotHashes(Array.from({ length: Math.min(512, count + 2) }, (_, i) => ({
    slot: afterSlot + 2n * BigInt(count - i),
    hash,
  })));
}

function setup() {
  const vm = new LiteSVM();
  const programId = Keypair.generate().publicKey;
  const authority = Keypair.generate();
  const payer = Keypair.generate();
  const recipient = Keypair.generate().publicKey;
  const client = vaultClient(programId, authority.publicKey);
  vm.addProgram(programId.toBase58(), program);
  for (const address of [authority.publicKey, payer.publicKey, recipient]) {
    succeeded(vm.airdrop(address.toBase58(), 20_000_000_000n));
  }

  function sign(instructions, signers = [authority], blockhash = vm.latestBlockhash()) {
    const tx = new Transaction({ feePayer: payer.publicKey, recentBlockhash: blockhash });
    tx.add(...instructions);
    tx.sign(payer, ...signers);
    return decoder.decode(tx.serialize());
  }

  function send(instructions, signers) {
    return vm.sendTransaction(sign(instructions, signers));
  }

  function setClock(unixTimestamp, slot, epoch = 0n) {
    const clock = vm.getClock();
    clock.slot = slot;
    clock.epoch = epoch;
    clock.unixTimestamp = unixTimestamp;
    vm.setClock(clock);
  }

  function state() {
    return decodeVault(vm.getAccount(client.config.toBase58()).data);
  }

  const transfer = (destination, lamports) => SystemProgram.transfer({
    fromPubkey: payer.publicKey,
    toPubkey: destination,
    lamports,
  });
  succeeded(send([transfer(client.config, 2_000_000n), transfer(client.treasury, 10_000_000_000n)], []));
  succeeded(send([client.initialize()]));
  setClock(start, proposalSlot);

  return { vm, authority, payer, recipient, client, sign, send, setClock, state };
}

test('each arbitrary recipient requires a separate proposal and delayed execution', () => {
  const { vm, recipient, client, sign, send, setClock, state } = setup();
  const before = vm.getBalance(recipient.toBase58());
  const execution = { id: 1n, proposedSlot: proposalSlot, action: { kind: 'transfer', amount, recipient } };
  const propose = client.proposeTransfer(recipient, amount);
  const execute = client.execute(execution);

  rejected(send([propose, execute]), 3);
  assert.equal(state().action, null);
  const stale = sign([execute]);
  assert.ok(succeeded(send([propose])).logs().includes(
    'Program log: TwoTap Vault proposal #1: withdraw 0.1 SOL to ' + recipient,
  ));
  assert.ok(state().action.recipient.equals(recipient));
  assert.equal(state().action.amount, amount);
  assert.equal(state().proposedSlot, proposalSlot);
  setClock(start + 120n, 600n);
  recordBlocks(vm, proposalSlot, 249);
  rejected(vm.sendTransaction(stale), 3);

  setClock(start + 121n, 601n);
  recordBlocks(vm, proposalSlot, 250);
  vm.expireBlockhash();
  const expiredSignature = vm.sendTransaction(stale);
  assert.ok(expiredSignature instanceof FailedTransactionMetadata);
  assert.match(expiredSignature.toString(), /BlockhashNotFound/);

  const other = Keypair.generate().publicKey;
  rejected(send([client.execute({ ...execution, action: { ...execution.action, recipient: other } })]), 6);

  const missingSigner = client.execute(execution);
  missingSigner.keys[1].isSigner = false;
  const unsigned = send([missingSigner], []);
  assert.ok(unsigned instanceof FailedTransactionMetadata);
  assert.match(unsigned.toString(), /MissingRequiredSignature/);

  succeeded(send([client.execute(state())]));
  assert.equal(vm.getBalance(recipient.toBase58()), before + amount);
  assert.equal(vm.getBalance(client.treasury.toBase58()), 10_000_000_000n - amount);
  assert.equal(state().action, null);
  vm.expireBlockhash();
  rejected(send([execute]), 2);

  succeeded(send([client.proposeTransfer(other, amount)]));
  recordBlocks(vm, state().proposedSlot, 512);
  setClock(start + 121n + 899n, 20_000n);
  succeeded(send([client.execute(state())]));
  assert.equal(vm.getBalance(other.toBase58()), amount);
});

test('execution expires at 15 minutes and old cancel instructions are rejected', () => {
  const { vm, client, recipient, send, setClock, state } = setup();
  succeeded(send([client.proposeTransfer(recipient, amount)]));
  const first = state();
  assert.equal(first.expiresAt, start + 900n);
  const oldCancel = new TransactionInstruction({
    programId: client.execute(first).programId,
    keys: client.execute(first).keys.slice(0, 2),
    data: Buffer.from([3, 1, 0, 0, 0, 0, 0, 0, 0]),
  });
  const cancelled = send([oldCancel]);
  assert.ok(cancelled instanceof FailedTransactionMetadata);
  assert.match(cancelled.toString(), /InvalidInstructionData/);
  assert.equal(state().id, first.id);
  assert.equal(state().action.amount, amount);
  rejected(send([client.proposeTransfer(recipient, amount + 1n)]), 1);
  setClock(first.expiresAt, 100_000n);
  rejected(send([client.execute(first)]), 4);
  succeeded(send([client.proposeTransfer(recipient, amount + 2n)]));
  const second = state();
  assert.equal(second.id, 2n);
  vm.expireBlockhash();
  rejected(send([client.execute(first)]), 2);
  rejected(send([client.execute(second)]), 3);
});

test('a pending timestamp-based proposal keeps its original execution window', () => {
  const { vm, client, recipient, send, setClock, state } = setup();
  succeeded(send([client.proposeTransfer(recipient, amount)]));
  const config = vm.getAccount(client.config.toBase58());
  const data = Buffer.from(config.data);
  data.writeBigInt64LE(start + 90n, 48);
  data.writeBigInt64LE(start + 3_600n, 56);
  vm.setAccount({ ...config, data });
  const proposal = state();
  assert.equal(proposal.proposedSlot, null);
  assert.equal(proposal.notBefore, start + 90n);
  assert.equal(proposal.expiresAt, start + 3_600n);
  const execute = client.execute(proposal);
  setClock(start + 89n, 200n);
  rejected(send([execute]), 3);
  setClock(start + 90n, 201n);
  vm.expireBlockhash();
  succeeded(send([execute]));
});

test('a funded SPL token account can only transfer the proposed mint, amount and recipient after the block delay', () => {
  const { vm, payer, recipient, client, send, setClock, state } = setup();
  const mint = Keypair.generate();
  const source = tokenAddress(client.treasury, mint.publicKey);
  const destination = tokenAddress(recipient, mint.publicKey);
  const associatedProgram = new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL');
  const meta = (pubkey, isWritable = false, isSigner = false) => ({ pubkey, isWritable, isSigner });
  const issue = Buffer.alloc(9);
  issue[0] = 7; // MintTo
  issue.writeBigUInt64LE(1_000_000n, 1);
  succeeded(send([
    SystemProgram.createAccount({
      fromPubkey: payer.publicKey, newAccountPubkey: mint.publicKey, space: 82,
      lamports: Number(vm.minimumBalanceForRentExemption(82n)), programId: TOKEN_PROGRAM_ID,
    }),
    new TransactionInstruction({
      programId: TOKEN_PROGRAM_ID, keys: [meta(mint.publicKey, true)],
      data: Buffer.concat([Buffer.of(20, 6), payer.publicKey.toBuffer(), Buffer.of(0)]), // InitializeMint2
    }),
    new TransactionInstruction({
      programId: associatedProgram, data: Buffer.of(1),
      keys: [meta(payer.publicKey, true, true), meta(source, true), meta(client.treasury), meta(mint.publicKey),
        meta(SystemProgram.programId), meta(TOKEN_PROGRAM_ID)],
    }),
    new TransactionInstruction({
      programId: TOKEN_PROGRAM_ID, data: issue,
      keys: [meta(mint.publicKey, true), meta(source, true), meta(payer.publicKey, false, true)],
    }),
  ], [mint]));
  const balance = (address) => Buffer.from(vm.getAccount(address.toBase58()).data).readBigUInt64LE(64);
  assert.equal(balance(source), 1_000_000n);
  assert.equal(vm.getAccount(client.config.toBase58()).data.length, 122);
  assert.ok(succeeded(send([client.proposeTokenTransfer(mint.publicKey, recipient, 300_000n)])).logs().includes(
    'Program log: TwoTap Vault proposal #1: withdraw 0.3 tokens (mint ' + mint.publicKey + ') to ' + recipient,
  ));
  assert.equal(vm.getAccount(client.config.toBase58()).data.length, 146);
  const proposal = state();
  assert.deepEqual(proposal.action, { kind: 'transferToken', mint: mint.publicKey, recipient, amount: 300_000n });
  const instruction = client.execute(proposal);
  rejected(send([instruction]), 3);
  recordBlocks(vm, proposal.proposedSlot, 250);
  setClock(start + 50n, 601n);
  vm.expireBlockhash();
  const wrongRecipient = Keypair.generate().publicKey;
  rejected(send([client.execute({ ...proposal, action: { ...proposal.action, recipient: wrongRecipient } })]), 6);
  assert.equal(balance(source), 1_000_000n);
  succeeded(send([instruction]));
  assert.equal(balance(source), 700_000n);
  assert.equal(balance(destination), 300_000n);
  assert.equal(state().action, null);
  succeeded(send([client.proposeTransfer(recipient, amount)]));
  assert.equal(state().action.kind, 'transfer');
});

test('issuer-published USDC and USDT mints log only their verified ticker', () => {
  for (const [address, ticker] of [
    ['4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU', 'USDC'],
    ['EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', 'USDC'],
    ['Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', 'USDT'],
  ]) {
    const { vm, client, recipient, send } = setup();
    const data = Buffer.alloc(82);
    data[44] = 6;
    data[45] = 1;
    vm.setAccount({
      address, data, programAddress: TOKEN_PROGRAM_ID.toBase58(), executable: false,
      lamports: vm.minimumBalanceForRentExemption(82n),
    });
    const logs = succeeded(send([client.proposeTokenTransfer(new PublicKey(address), recipient, 1_234_500n)])).logs();
    assert.equal(logs.find((line) => line.includes('TwoTap Vault proposal')),
      'Program log: TwoTap Vault proposal #1: withdraw 1.2345 ' + ticker + ' to ' + recipient);
  }
});

test('an otherwise valid execution using a durable nonce is rejected', () => {
  const { vm, authority, payer, client, recipient, send, sign, setClock, state } = setup();
  const nonce = Keypair.generate();
  succeeded(send(SystemProgram.createNonceAccount({
    fromPubkey: payer.publicKey,
    noncePubkey: nonce.publicKey,
    authorizedPubkey: payer.publicKey,
    lamports: Number(vm.minimumBalanceForRentExemption(80n)),
  }).instructions, [nonce]));
  const nonceValue = NonceAccount.fromAccountData(vm.getAccount(nonce.publicKey.toBase58()).data).nonce;
  succeeded(send([client.proposeTransfer(recipient, amount)]));
  const deferred = sign([
    SystemProgram.nonceAdvance({ noncePubkey: nonce.publicKey, authorizedPubkey: payer.publicKey }),
    client.execute(state()),
  ], [authority], nonceValue);
  recordBlocks(vm, proposalSlot, 250);
  setClock(start + 50n, 601n);
  vm.expireBlockhash();
  rejected(vm.sendTransaction(deferred), 5);
  succeeded(send([client.execute(state())]));
});

test('single-step staking preserves custody, and an external stake withdrawal needs a timelock', () => {
  const { vm, payer, client, recipient, send, setClock, state } = setup();
  const vote = Keypair.generate();
  succeeded(send(VoteProgram.createAccount({
    fromPubkey: payer.publicKey,
    votePubkey: vote.publicKey,
    voteInit: new VoteInit(payer.publicKey, payer.publicKey, payer.publicKey, 0),
    lamports: Number(vm.minimumBalanceForRentExemption(BigInt(VoteProgram.space))),
  }).instructions, [vote]));

  const stakeAmount = 2_000_000_000n;
  const stake = client.stakeAddress(1n);
  succeeded(send([client.delegate(1n, vote.publicKey, stakeAmount)]));
  const delegated = vm.getAccount(stake.toBase58());
  assert.equal(delegated.programAddress, StakeProgram.programId.toBase58());
  assert.equal(delegated.lamports, stakeAmount);
  assert.ok(Buffer.from(delegated.data.subarray(12, 44)).equals(client.treasury.toBuffer()));
  assert.ok(Buffer.from(delegated.data.subarray(44, 76)).equals(client.treasury.toBuffer()));
  assert.equal(state().lastStakeId, 1n);
  assert.equal(state().action, null);

  setClock(start + 1_000n, 10_000n, 1n);
  succeeded(send([client.deactivate(1n)]));
  setClock(start + 2_000n, 20_000n, 2n);
  const before = vm.getBalance(client.treasury.toBase58());
  const unsafeReturn = client.returnStake(1n, amount);
  unsafeReturn.keys[4].pubkey = recipient;
  rejected(send([unsafeReturn]), 6);
  succeeded(send([client.returnStake(1n, amount)]));
  assert.equal(vm.getBalance(client.treasury.toBase58()), before + amount);

  const recipientBefore = vm.getBalance(recipient.toBase58());
  assert.ok(succeeded(send([client.proposeWithdrawStake(1n, recipient, stakeAmount - amount)])).logs().includes(
    'Program log: TwoTap Vault proposal #1: withdraw 1.9 SOL from stake #1 to ' + recipient,
  ));
  const proposal = state();
  assert.equal(proposal.action.kind, 'withdrawStake');
  rejected(send([client.execute(proposal)]), 3);
  recordBlocks(vm, proposal.proposedSlot, 250);
  setClock(start + 2_050n, 20_501n, 2n);
  vm.expireBlockhash();
  succeeded(send([client.execute(proposal)]));
  assert.equal(vm.getBalance(recipient.toBase58()), recipientBefore + stakeAmount - amount);
  assert.equal(state().action, null);
});
