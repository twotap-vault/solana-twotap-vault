import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { getTransactionDecoder } from '@solana/kit';
import {
  Keypair, NonceAccount, StakeProgram, SystemProgram, Transaction, VoteInit, VoteProgram,
} from '@solana/web3.js';
import { FailedTransactionMetadata, LiteSVM } from 'litesvm';
import { decodeVault, vaultClient } from '../client.mjs';

const program = readFileSync(new URL('../target/deploy/tangem_sol_vault.so', import.meta.url));
const amount = 100_000_000n;
const start = 1_780_000_000n;
const mature = start + 90n;
const decoder = getTransactionDecoder();

function succeeded(result) {
  assert.ok(!(result instanceof FailedTransactionMetadata), result.toString());
}

function rejected(result, code) {
  assert.ok(result instanceof FailedTransactionMetadata, result.toString());
  assert.equal(result.err().err?.().code, code, result.toString());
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
  setClock(start, 100n);

  return { vm, authority, payer, recipient, client, sign, send, setClock, state };
}

test('each arbitrary recipient requires a separate proposal and delayed execution', () => {
  const { vm, recipient, client, sign, send, setClock, state } = setup();
  const before = vm.getBalance(recipient.toBase58());
  const execution = { id: 1n, action: { kind: 'transfer', amount, recipient } };
  const propose = client.proposeTransfer(recipient, amount);
  const execute = client.execute(execution);

  rejected(send([propose, execute]), 3);
  assert.equal(state().action, null);
  const stale = sign([execute]);
  succeeded(send([propose]));
  assert.ok(state().action.recipient.equals(recipient));
  assert.equal(state().action.amount, amount);
  assert.equal(state().notBefore, mature);
  setClock(mature - 1n, 299n);
  rejected(vm.sendTransaction(stale), 3);

  setClock(mature, 300n);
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
  setClock(mature + 3_599n, 20_000n);
  succeeded(send([client.execute(state())]));
  assert.equal(vm.getBalance(other.toBase58()), amount);
});

test('execution expires exactly one hour after proposal creation', () => {
  const { vm, client, recipient, send, setClock, state } = setup();
  succeeded(send([client.proposeTransfer(recipient, amount)]));
  const first = state();
  assert.equal(first.expiresAt, start + 3_600n);
  rejected(send([client.proposeTransfer(recipient, amount + 1n)]), 1);
  setClock(first.expiresAt, 100_000n);
  rejected(send([client.execute(first)]), 4);
  succeeded(send([client.proposeTransfer(recipient, amount + 2n)]));
  const second = state();
  assert.equal(second.id, 2n);
  vm.expireBlockhash();
  rejected(send([client.execute(first)]), 2);
  succeeded(send([client.cancel(second.id)]));
  rejected(send([client.execute(second)]), 2);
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
  setClock(mature, 300n);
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
  succeeded(send([client.proposeWithdrawStake(1n, recipient, stakeAmount - amount)]));
  const proposal = state();
  assert.equal(proposal.action.kind, 'withdrawStake');
  rejected(send([client.execute(proposal)]), 3);
  setClock(proposal.notBefore, 20_300n, 2n);
  vm.expireBlockhash();
  succeeded(send([client.execute(proposal)]));
  assert.equal(vm.getBalance(recipient.toBase58()), recipientBefore + stakeAmount - amount);
  assert.equal(state().action, null);
});
