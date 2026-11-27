use borsh::{BorshDeserialize, BorshSerialize};
use solana_program::{
    account_info::{next_account_info, AccountInfo},
    clock::Clock,
    entrypoint,
    entrypoint::ProgramResult,
    instruction::{get_stack_height, TRANSACTION_LEVEL_STACK_HEIGHT},
    program::invoke_signed,
    program_error::ProgramError,
    pubkey::Pubkey,
    rent::Rent,
    sysvar::{instructions::load_instruction_at_checked, Sysvar},
};
use solana_system_interface::{instruction as system_instruction, program as system_program};
use std::slice::Iter;

mod staking;

entrypoint!(process_instruction);

const VAULT_SEED: &[u8] = b"vault";
const TREASURY_SEED: &[u8] = b"treasury";
const DELAY_SECONDS: i64 = 90;
const PROPOSAL_LIFETIME_SECONDS: i64 = 60 * 60;
const MAGIC: [u8; 8] = *b"SOLVLT03";
// Storage for a vault with the largest action (WithdrawStake).
const STATE_LEN: usize = 8 + 32 + 4 * 8 + 1 + 1 + 8 + 32 + 8;

#[derive(BorshDeserialize, BorshSerialize)]
pub enum VaultInstruction {
    Initialize,
    Propose { action: Action },
    Execute { id: u64 },
    Cancel { id: u64 },
    ManageStake { action: StakeAction },
}

#[derive(BorshDeserialize, BorshSerialize)]
pub enum Action {
    Transfer {
        recipient: Pubkey,
        amount: u64,
    },
    WithdrawStake {
        stake_id: u64,
        recipient: Pubkey,
        amount: u64,
    },
}

#[derive(BorshDeserialize, BorshSerialize)]
pub enum StakeAction {
    Delegate { validator: Pubkey, amount: u64 },
    Deactivate { stake_id: u64 },
    Return { stake_id: u64, amount: u64 },
}

#[derive(BorshDeserialize, BorshSerialize)]
struct Vault {
    magic: [u8; 8],
    authority: Pubkey,
    id: u64,
    not_before: i64,
    expires_at: i64,
    last_stake_id: u64,
    action: Option<Action>,
}

#[derive(Debug, PartialEq, Eq)]
#[repr(u32)]
enum VaultError {
    PendingProposal = 1,
    WrongProposal,
    TooEarly,
    Expired,
    DurableNonce,
    AccountMismatch,
}

impl From<VaultError> for ProgramError {
    fn from(error: VaultError) -> Self {
        Self::Custom(error as u32)
    }
}

pub fn process_instruction(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    data: &[u8],
) -> ProgramResult {
    // The authority must sign the transaction itself, even when another account pays the fee.
    if get_stack_height() != TRANSACTION_LEVEL_STACK_HEIGHT {
        return Err(ProgramError::InvalidArgument);
    }
    let instruction =
        VaultInstruction::try_from_slice(data).map_err(|_| ProgramError::InvalidInstructionData)?;
    let accounts = &mut accounts.iter();
    let config = next_account_info(accounts)?;
    let authority = next_account_info(accounts)?;
    if !authority.is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }
    if !config.is_writable {
        return Err(ProgramError::InvalidArgument);
    }
    let (expected_config, bump) =
        Pubkey::find_program_address(&[VAULT_SEED, authority.key.as_ref()], program_id);
    check_key(config, &expected_config)?;
    if let VaultInstruction::Initialize = instruction {
        let system = next_account_info(accounts)?;
        return initialize(config, authority, system, program_id, bump);
    }
    if config.owner != program_id {
        return Err(ProgramError::InvalidAccountOwner);
    }
    let mut vault = Vault::deserialize(&mut &config.try_borrow_data()?[..])
        .map_err(|_| ProgramError::InvalidAccountData)?;
    if vault.magic != MAGIC || vault.authority != *authority.key {
        return Err(ProgramError::InvalidAccountData);
    }

    match instruction {
        VaultInstruction::Propose { action } => {
            vault.propose(action, config.key, Clock::get()?.unix_timestamp)?;
        }
        VaultInstruction::Execute { id } => {
            let action = vault.check_live(id, Clock::get()?.unix_timestamp)?;
            let instructions = next_account_info(accounts)?;
            let first = load_instruction_at_checked(0, instructions)?;
            // A durable nonce requires SystemInstruction::AdvanceNonceAccount (variant 4) first.
            if first.program_id == system_program::ID && first.data.starts_with(&4u32.to_le_bytes())
            {
                return Err(VaultError::DurableNonce.into());
            }

            let wallet = Wallet::load(program_id, config.key, accounts)?;
            wallet.execute(action, accounts)?;
            vault.action = None;
        }
        VaultInstruction::Cancel { id } => {
            vault.check_id(id)?;
            vault.action = None;
        }
        VaultInstruction::ManageStake { action } => {
            let wallet = Wallet::load(program_id, config.key, accounts)?;
            match action {
                StakeAction::Delegate { validator, amount } => {
                    let id = vault
                        .last_stake_id
                        .checked_add(1)
                        .ok_or(ProgramError::ArithmeticOverflow)?;
                    wallet.delegate(id, &validator, amount, accounts)?;
                    vault.last_stake_id = id;
                }
                StakeAction::Deactivate { stake_id } => wallet.deactivate(stake_id, accounts)?,
                StakeAction::Return { stake_id, amount } => {
                    wallet.withdraw_stake(stake_id, wallet.treasury.key, amount, accounts)?;
                }
            }
        }
        VaultInstruction::Initialize => unreachable!(),
    }

    save(config, &vault)
}

fn initialize<'a>(
    config: &AccountInfo<'a>,
    authority: &AccountInfo<'a>,
    system: &AccountInfo<'a>,
    program_id: &Pubkey,
    bump: u8,
) -> ProgramResult {
    check_key(system, &system_program::ID)?;
    let seeds: &[&[u8]] = &[VAULT_SEED, authority.key.as_ref(), &[bump]];
    let rent_top_up = Rent::get()?
        .minimum_balance(STATE_LEN)
        .saturating_sub(config.lamports());
    // A transfer to the PDA before initialization must not prevent setup.
    fund_and_assign(
        authority,
        config,
        system,
        program_id,
        rent_top_up,
        STATE_LEN,
        &[seeds],
    )?;
    save(
        config,
        &Vault {
            magic: MAGIC,
            authority: *authority.key,
            id: 0,
            not_before: 0,
            expires_at: 0,
            last_stake_id: 0,
            action: None,
        },
    )
}

fn fund_and_assign<'a>(
    source: &AccountInfo<'a>,
    target: &AccountInfo<'a>,
    system: &AccountInfo<'a>,
    owner: &Pubkey,
    amount: u64,
    space: usize,
    seeds: &[&[&[u8]]],
) -> ProgramResult {
    if target.owner != &system_program::ID || !target.data_is_empty() {
        return Err(ProgramError::AccountAlreadyInitialized);
    }
    if amount != 0 {
        invoke_signed(
            &system_instruction::transfer(source.key, target.key, amount),
            &[source.clone(), target.clone(), system.clone()],
            seeds,
        )?;
    }
    invoke_signed(
        &system_instruction::allocate(target.key, space as u64),
        &[target.clone(), system.clone()],
        seeds,
    )?;
    invoke_signed(
        &system_instruction::assign(target.key, owner),
        &[target.clone(), system.clone()],
        seeds,
    )
}

fn save(config: &AccountInfo, vault: &Vault) -> ProgramResult {
    let mut data = config.try_borrow_mut_data()?;
    data.fill(0);
    vault
        .serialize(&mut &mut data[..])
        .map_err(|_| ProgramError::AccountDataTooSmall)
}

fn check_key(account: &AccountInfo, expected: &Pubkey) -> ProgramResult {
    if account.key != expected {
        return Err(VaultError::AccountMismatch.into());
    }
    Ok(())
}

struct Wallet<'a, 'info> {
    program_id: &'a Pubkey,
    config: &'a Pubkey,
    treasury: &'a AccountInfo<'info>,
    treasury_bump: [u8; 1],
}

impl<'a, 'info> Wallet<'a, 'info> {
    fn load(
        program_id: &'a Pubkey,
        config: &'a Pubkey,
        accounts: &mut Iter<'a, AccountInfo<'info>>,
    ) -> Result<Self, ProgramError> {
        let treasury = next_account_info(accounts)?;
        let (expected, bump) =
            Pubkey::find_program_address(&[TREASURY_SEED, config.as_ref()], program_id);
        check_key(treasury, &expected)?;
        if treasury.owner != &system_program::ID || !treasury.data_is_empty() {
            return Err(ProgramError::InvalidAccountOwner);
        }
        Ok(Self {
            program_id,
            config,
            treasury,
            treasury_bump: [bump],
        })
    }

    fn treasury_seeds(&self) -> [&[u8]; 3] {
        [TREASURY_SEED, self.config.as_ref(), &self.treasury_bump]
    }

    fn execute(&self, action: &Action, accounts: &mut Iter<AccountInfo<'info>>) -> ProgramResult {
        match action {
            Action::Transfer { recipient, amount } => {
                let destination = next_account_info(accounts)?;
                let system = next_account_info(accounts)?;
                check_key(destination, recipient)?;
                check_key(system, &system_program::ID)?;
                invoke_signed(
                    &system_instruction::transfer(self.treasury.key, destination.key, *amount),
                    &[self.treasury.clone(), destination.clone(), system.clone()],
                    &[&self.treasury_seeds()],
                )
            }
            Action::WithdrawStake {
                stake_id,
                recipient,
                amount,
            } => self.withdraw_stake(*stake_id, recipient, *amount, accounts),
        }
    }
}

impl Vault {
    fn propose(&mut self, action: Action, config: &Pubkey, now: i64) -> ProgramResult {
        if self.action.is_some() && now < self.expires_at {
            return Err(VaultError::PendingProposal.into());
        }
        let (recipient, amount) = match &action {
            Action::Transfer { recipient, amount }
            | Action::WithdrawStake {
                recipient, amount, ..
            } => (recipient, amount),
        };
        if *amount == 0 || recipient == config || *recipient == Pubkey::default() {
            return Err(ProgramError::InvalidArgument);
        }
        self.id = self
            .id
            .checked_add(1)
            .ok_or(ProgramError::ArithmeticOverflow)?;
        self.not_before = now
            .checked_add(DELAY_SECONDS)
            .ok_or(ProgramError::ArithmeticOverflow)?;
        self.expires_at = now
            .checked_add(PROPOSAL_LIFETIME_SECONDS)
            .ok_or(ProgramError::ArithmeticOverflow)?;
        self.action = Some(action);
        Ok(())
    }

    fn check_id(&self, id: u64) -> Result<&Action, ProgramError> {
        if self.id != id {
            return Err(VaultError::WrongProposal.into());
        }
        self.action.as_ref().ok_or(VaultError::WrongProposal.into())
    }

    fn check_live(&self, id: u64, now: i64) -> Result<&Action, ProgramError> {
        let action = self.check_id(id)?;
        if now < self.not_before {
            return Err(VaultError::TooEarly.into());
        }
        if now >= self.expires_at {
            return Err(VaultError::Expired.into());
        }
        Ok(action)
    }
}
