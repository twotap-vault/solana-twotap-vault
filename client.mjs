import { Buffer } from 'buffer';
import {
  PublicKey,
  STAKE_CONFIG_ID,
  SYSVAR_CLOCK_PUBKEY,
  SYSVAR_INSTRUCTIONS_PUBKEY,
  SYSVAR_RENT_PUBKEY,
  SYSVAR_SLOT_HASHES_PUBKEY,
  SYSVAR_STAKE_HISTORY_PUBKEY,
  StakeProgram,
  SystemProgram,
  TransactionInstruction,
} from '@solana/web3.js';

export const DELAY_BLOCKS = 250;
export const PROPOSAL_LIFETIME_SECONDS = 15 * 60;
export const TOKEN_PROGRAM_ID = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
const ASSOCIATED_TOKEN_PROGRAM_ID = new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL');

export function tokenAddress(owner, mint) {
  return PublicKey.findProgramAddressSync(
    [owner.toBuffer(), TOKEN_PROGRAM_ID.toBuffer(), mint.toBuffer()],
    ASSOCIATED_TOKEN_PROGRAM_ID,
  )[0];
}

function u64(value) {
  const data = Buffer.alloc(8);
  data.writeBigUInt64LE(value);
  return data;
}

function account(pubkey, isWritable = false, isSigner = false) {
  return { pubkey, isWritable, isSigner };
}

export function vaultClient(programId, authority) {
  const [config] = PublicKey.findProgramAddressSync(
    [Buffer.from('vault'), authority.toBuffer()],
    programId,
  );
  const [treasury] = PublicKey.findProgramAddressSync(
    [Buffer.from('treasury'), config.toBuffer()],
    programId,
  );

  function stakeAddress(id) {
    return PublicKey.findProgramAddressSync(
      [Buffer.from('stake'), config.toBuffer(), u64(id)],
      programId,
    )[0];
  }

  function instruction(tag, accounts, fields = [], authorityWritable = false) {
    return new TransactionInstruction({
      programId,
      keys: [account(config, true), account(authority, authorityWritable, true), ...accounts],
      data: Buffer.concat([Buffer.of(tag), ...fields]),
    });
  }

  function stakeWithdrawalAccounts(stakeId, recipient) {
    return [
      account(stakeAddress(stakeId), true),
      account(recipient, true),
      account(SYSVAR_CLOCK_PUBKEY),
      account(SYSVAR_STAKE_HISTORY_PUBKEY),
      account(StakeProgram.programId),
    ];
  }

  return {
    config,
    treasury,
    stakeAddress,
    initialize() {
      return instruction(0, [account(SystemProgram.programId)], [], true);
    },
    proposeTransfer(recipient, amount) {
      return instruction(1, [], [Buffer.of(0), recipient.toBuffer(), u64(amount)]);
    },
    proposeWithdrawStake(stakeId, recipient, amount) {
      return instruction(1, [], [Buffer.of(1), u64(stakeId), recipient.toBuffer(), u64(amount)]);
    },
    proposeTokenTransfer(mint, recipient, amount) {
      return instruction(
        1, [account(mint), account(SystemProgram.programId)],
        [Buffer.of(2), mint.toBuffer(), recipient.toBuffer(), u64(amount)], true,
      );
    },
    execute({ id, action, proposedSlot }) {
      const accounts = [account(SYSVAR_INSTRUCTIONS_PUBKEY)];
      if (proposedSlot != null) accounts.push(account(SYSVAR_SLOT_HASHES_PUBKEY));
      accounts.push(account(treasury, true));
      switch (action?.kind) {
        case 'transfer':
          accounts.push(account(action.recipient, true), account(SystemProgram.programId));
          break;
        case 'withdrawStake':
          accounts.push(...stakeWithdrawalAccounts(action.stakeId, action.recipient));
          break;
        case 'transferToken':
          accounts.push(
            account(action.mint),
            account(tokenAddress(treasury, action.mint), true),
            account(tokenAddress(action.recipient, action.mint), true),
            account(action.recipient),
            account(TOKEN_PROGRAM_ID),
            account(ASSOCIATED_TOKEN_PROGRAM_ID),
            account(SystemProgram.programId),
          );
          break;
        default:
          throw new Error('Unsupported pending action');
      }
      return instruction(2, accounts, [u64(id)], action.kind === 'transferToken');
    },
    delegate(id, validator, amount) {
      return instruction(
        4,
        [
          account(treasury, true),
          account(stakeAddress(id), true),
          account(validator),
          account(SYSVAR_CLOCK_PUBKEY),
          account(SYSVAR_STAKE_HISTORY_PUBKEY),
          account(STAKE_CONFIG_ID),
          account(SYSVAR_RENT_PUBKEY),
          account(SystemProgram.programId),
          account(StakeProgram.programId),
        ],
        [Buffer.of(0), validator.toBuffer(), u64(amount)],
      );
    },
    deactivate(id) {
      return instruction(
        4,
        [
          account(treasury),
          account(stakeAddress(id), true),
          account(SYSVAR_CLOCK_PUBKEY),
          account(StakeProgram.programId),
        ],
        [Buffer.of(1), u64(id)],
      );
    },
    returnStake(id, amount) {
      return instruction(
        4,
        [account(treasury, true), ...stakeWithdrawalAccounts(id, treasury)],
        [Buffer.of(2), u64(id), u64(amount)],
      );
    },
  };
}

export function proposalInstruction(client, action) {
  const { recipient, amount, mint, stakeId } = action;
  switch (action.kind) {
    case 'transfer': return client.proposeTransfer(recipient, amount);
    case 'withdrawStake': return client.proposeWithdrawStake(stakeId, recipient, amount);
    case 'transferToken': return client.proposeTokenTransfer(mint, recipient, amount);
    default: throw new Error('Unsupported proposal action');
  }
}

export function decodeVault(bytes) {
  const data = Buffer.from(bytes);
  if (![122, 146].includes(data.length) || data.toString('ascii', 0, 8) !== 'SOLVLT03') {
    throw new Error('Invalid vault account data');
  }

  let action = null;
  if (data[72] === 1 && data[73] === 0) {
    action = {
      kind: 'transfer',
      recipient: new PublicKey(data.subarray(74, 106)),
      amount: data.readBigUInt64LE(106),
    };
  } else if (data[72] === 1 && data[73] === 1) {
    action = {
      kind: 'withdrawStake',
      stakeId: data.readBigUInt64LE(74),
      recipient: new PublicKey(data.subarray(82, 114)),
      amount: data.readBigUInt64LE(114),
    };
  } else if (data[72] === 1 && data[73] === 2 && data.length === 146) {
    action = {
      kind: 'transferToken',
      mint: new PublicKey(data.subarray(74, 106)),
      recipient: new PublicKey(data.subarray(106, 138)),
      amount: data.readBigUInt64LE(138),
    };
  } else if (data[72] !== 0) {
    throw new Error('Invalid vault action');
  }

  const delayAnchor = data.readBigInt64LE(48);
  return {
    authority: new PublicKey(data.subarray(8, 40)),
    id: data.readBigUInt64LE(40),
    notBefore: delayAnchor < 0n ? null : delayAnchor,
    proposedSlot: delayAnchor < 0n ? ~delayAnchor : null,
    expiresAt: data.readBigInt64LE(56),
    lastStakeId: data.readBigUInt64LE(64),
    action,
  };
}
