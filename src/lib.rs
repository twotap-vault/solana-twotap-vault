use borsh::{BorshDeserialize, BorshSerialize};
use solana_program::{
    account_info::{next_account_info, AccountInfo},
    clock::Clock,
    entrypoint,
    entrypoint::ProgramResult,
    instruction::{get_stack_height, TRANSACTION_LEVEL_STACK_HEIGHT},
    msg,
    program::invoke_signed,
    program_error::ProgramError,
    program_pack::Pack,
    pubkey,
    pubkey::Pubkey,
    rent::Rent,
    sysvar::{instructions::load_instruction_at_checked, slot_hashes, Sysvar},
};
use solana_system_interface::{instruction as system_instruction, program as system_program};
use std::slice::Iter;

mod staking;
mod tokens;

entrypoint!(process_instruction);

const VAULT_SEED: &[u8] = b"vault";
const TREASURY_SEED: &[u8] = b"treasury";
const DELAY_BLOCKS: usize = 250;
const PROPOSAL_LIFETIME_SECONDS: i64 = 15 * 60;
const MAGIC: [u8; 8] = *b"SOLVLT03";
// Storage for a vault with the largest action (WithdrawStake).
const STATE_LEN: usize = 8 + 32 + 4 * 8 + 1 + 1 + 8 + 32 + 8;
const TOKEN_STATE_LEN: usize = STATE_LEN + 24;

#[derive(BorshDeserialize, BorshSerialize)]
pub enum VaultInstruction {
    Initialize,
    Propose { action: Action },
    Execute { id: u64 },
    Reserved, // Keep the existing ManageStake instruction discriminator.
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
    TransferToken {
        mint: Pubkey,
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
    // Older proposals store a Unix timestamp. New proposals store the bitwise complement of the slot.
    delay_anchor: i64,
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
            let token_mint = match &action {
                Action::TransferToken { mint, .. } => Some(*mint),
                _ => None,
            };
            vault.propose(action, config.key, &Clock::get()?)?;
            let decimals = if let Some(mint) = token_mint {
                let mint_account = next_account_info(accounts)?;
                check_key(mint_account, &mint)?;
                if mint_account.owner != &spl_token::ID {
                    return Err(ProgramError::IncorrectProgramId);
                }
                let mint = spl_token::state::Mint::unpack(&mint_account.try_borrow_data()?)?;
                let system = next_account_info(accounts)?;
                check_key(system, &system_program::ID)?;
                if config.data_len() < TOKEN_STATE_LEN {
                    let top_up = Rent::get()?
                        .minimum_balance(TOKEN_STATE_LEN)
                        .saturating_sub(config.lamports());
                    if top_up > 0 {
                        solana_program::program::invoke(
                            &system_instruction::transfer(authority.key, config.key, top_up),
                            &[authority.clone(), config.clone(), system.clone()],
                        )?;
                    }
                    config.resize(TOKEN_STATE_LEN)?;
                }
                mint.decimals
            } else {
                9 // SOL has nine decimal places.
            };
            save(config, &vault)?;
            if let Some(action) = &vault.action {
                log_proposal(vault.id, action, decimals);
            }
            return Ok(());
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
            if vault.delay_anchor < 0 {
                check_block_delay(next_account_info(accounts)?, (!vault.delay_anchor) as u64)?;
            }

            let wallet = Wallet::load(program_id, config.key, accounts)?;
            wallet.execute(action, authority, accounts)?;
            vault.action = None;
        }
        VaultInstruction::Reserved => return Err(ProgramError::InvalidInstructionData),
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
            delay_anchor: 0,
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

fn display_amount(amount: u64, decimals: u8) -> String {
    let decimals = usize::from(decimals);
    let digits = format!("{amount:0>width$}", width = decimals + 1);
    let (whole, fraction) = digits.split_at(digits.len() - decimals);
    let fraction = fraction.trim_end_matches('0');
    if fraction.is_empty() {
        whole.to_owned()
    } else {
        format!("{whole}.{fraction}")
    }
}

fn log_proposal(id: u64, action: &Action, decimals: u8) {
    match action {
        Action::Transfer { recipient, amount } => msg!(
            "TwoTap Vault proposal #{id}: withdraw {} SOL to {recipient}",
            display_amount(*amount, decimals)
        ),
        Action::WithdrawStake {
            stake_id,
            recipient,
            amount,
        } => msg!(
            "TwoTap Vault proposal #{id}: withdraw {} SOL from stake #{stake_id} to {recipient}",
            display_amount(*amount, decimals)
        ),
        Action::TransferToken {
            mint,
            recipient,
            amount,
        } => {
            let amount = display_amount(*amount, decimals);
            // Only issuer-published mint addresses may use these tickers in trusted logs.
            const USDC_MAINNET: Pubkey = pubkey!("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
            const USDC_DEVNET: Pubkey = pubkey!("4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU");
            const USDT_MAINNET: Pubkey = pubkey!("Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB");
            match *mint {
                USDC_MAINNET | USDC_DEVNET => {
                    msg!("TwoTap Vault proposal #{id}: withdraw {} USDC to {recipient}", amount);
                }
                USDT_MAINNET => {
                    msg!("TwoTap Vault proposal #{id}: withdraw {} USDT to {recipient}", amount);
                }
                _ => {
                    msg!(
                        "TwoTap Vault proposal #{id}: withdraw {} tokens (mint {mint}) to {recipient}",
                        amount
                    );
                }
            }
        }
    }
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

    fn execute(
        &self,
        action: &Action,
        authority: &AccountInfo<'info>,
        accounts: &mut Iter<AccountInfo<'info>>,
    ) -> ProgramResult {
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
            Action::TransferToken {
                mint,
                recipient,
                amount,
            } => self.transfer_token(authority, mint, recipient, *amount, accounts),
        }
    }
}

fn check_block_delay(history: &AccountInfo, proposed_slot: u64) -> ProgramResult {
    check_key(history, &slot_hashes::ID)?;
    let data = history.try_borrow_data()?;
    // SlotHashes encodes a u64 count and descending (u64 slot, 32-byte hash) entries.
    const COUNT_LEN: usize = 8;
    const ENTRY_LEN: usize = 8 + 32;
    const INDEX: usize = COUNT_LEN + (DELAY_BLOCKS - 1) * ENTRY_LEN;
    let read_u64 = |offset| {
        data.get(offset..offset + 8)
            .and_then(|bytes| bytes.try_into().ok())
            .map(u64::from_le_bytes)
            .ok_or(ProgramError::InvalidAccountData)
    };
    if read_u64(0)? < DELAY_BLOCKS as u64 || read_u64(INDEX)? <= proposed_slot {
        return Err(VaultError::TooEarly.into());
    }
    Ok(())
}

impl Vault {
    fn propose(&mut self, action: Action, config: &Pubkey, clock: &Clock) -> ProgramResult {
        let now = clock.unix_timestamp;
        if self.action.is_some() && now < self.expires_at {
            return Err(VaultError::PendingProposal.into());
        }
        let (recipient, amount) = match &action {
            Action::Transfer { recipient, amount }
            | Action::WithdrawStake {
                recipient, amount, ..
            }
            | Action::TransferToken {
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
        let slot = i64::try_from(clock.slot).map_err(|_| ProgramError::ArithmeticOverflow)?;
        self.delay_anchor = !slot;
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
        if self.delay_anchor >= 0 && now < self.delay_anchor {
            return Err(VaultError::TooEarly.into());
        }
        if now >= self.expires_at {
            return Err(VaultError::Expired.into());
        }
        Ok(action)
    }
}
