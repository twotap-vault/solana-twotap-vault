import { Buffer } from 'buffer';
import {
  PublicKey,
  STAKE_CONFIG_ID,
  SYSVAR_CLOCK_PUBKEY,
  SYSVAR_INSTRUCTIONS_PUBKEY,
  SYSVAR_RENT_PUBKEY,
  SYSVAR_STAKE_HISTORY_PUBKEY,
  StakeProgram,
  SystemProgram,
  TransactionInstruction,
} from '@solana/web3.js';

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

  function instruction(tag, accounts, ...fields) {
    return new TransactionInstruction({
      programId,
      keys: [account(config, true), account(authority, tag === 0, true), ...accounts],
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
      return instruction(0, [account(SystemProgram.programId)]);
    },
    proposeTransfer(recipient, amount) {
      return instruction(1, [], Buffer.of(0), recipient.toBuffer(), u64(amount));
    },
    proposeWithdrawStake(stakeId, recipient, amount) {
      return instruction(1, [], Buffer.of(1), u64(stakeId), recipient.toBuffer(), u64(amount));
    },
    execute({ id, action }) {
      const accounts = [account(SYSVAR_INSTRUCTIONS_PUBKEY), account(treasury, true)];
      switch (action?.kind) {
        case 'transfer':
          accounts.push(account(action.recipient, true), account(SystemProgram.programId));
          break;
        case 'withdrawStake':
          accounts.push(...stakeWithdrawalAccounts(action.stakeId, action.recipient));
          break;
        default:
          throw new Error('Unsupported pending action');
      }
      return instruction(2, accounts, u64(id));
    },
    cancel(id) {
      return instruction(3, [], u64(id));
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
        Buffer.of(0), validator.toBuffer(), u64(amount),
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
        Buffer.of(1), u64(id),
      );
    },
    returnStake(id, amount) {
      return instruction(
        4,
        [account(treasury, true), ...stakeWithdrawalAccounts(id, treasury)],
        Buffer.of(2), u64(id), u64(amount),
      );
    },
  };
}

export function decodeVault(bytes) {
  const data = Buffer.from(bytes);
  if (data.length !== 122 || data.toString('ascii', 0, 8) !== 'SOLVLT03') {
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
  } else if (data[72] !== 0) {
    throw new Error('Invalid vault action');
  }

  return {
    authority: new PublicKey(data.subarray(8, 40)),
    id: data.readBigUInt64LE(40),
    notBefore: data.readBigInt64LE(48),
    expiresAt: data.readBigInt64LE(56),
    lastStakeId: data.readBigUInt64LE(64),
    action,
  };
}
