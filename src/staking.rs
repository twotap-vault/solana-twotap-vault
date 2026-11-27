use solana_program::sysvar::{clock, rent, stake_history};
use solana_stake_interface::{
    config as stake_config, instruction as stake_instruction, program as stake_program,
    state::{Authorized, Lockup, StakeStateV2},
};

use super::*;

const STAKE_SEED: &[u8] = b"stake";

impl<'info> Wallet<'_, 'info> {
    fn stake_address(&self, id: &[u8; 8]) -> (Pubkey, u8) {
        Pubkey::find_program_address(&[STAKE_SEED, self.config.as_ref(), id], self.program_id)
    }

    pub(super) fn delegate(
        &self,
        id: u64,
        validator: &Pubkey,
        amount: u64,
        accounts: &mut Iter<AccountInfo<'info>>,
    ) -> ProgramResult {
        if amount == 0 {
            return Err(ProgramError::InvalidArgument);
        }
        let stake = next_account_info(accounts)?;
        let vote = next_account_info(accounts)?;
        let clock = next_account_info(accounts)?;
        let history = next_account_info(accounts)?;
        let config = next_account_info(accounts)?;
        let rent = next_account_info(accounts)?;
        let system = next_account_info(accounts)?;
        let program = next_account_info(accounts)?;
        let id_bytes = id.to_le_bytes();
        let (stake_key, bump) = self.stake_address(&id_bytes);
        check_key(stake, &stake_key)?;
        check_key(vote, validator)?;
        check_key(clock, &clock::ID)?;
        check_key(history, &stake_history::ID)?;
        check_key(config, &stake_config::ID)?;
        check_key(rent, &rent::ID)?;
        check_key(system, &system_program::ID)?;
        check_key(program, &stake_program::ID)?;

        let stake_seeds: &[&[u8]] = &[STAKE_SEED, self.config.as_ref(), &id_bytes, &[bump]];
        fund_and_assign(
            self.treasury,
            stake,
            system,
            &stake_program::ID,
            amount,
            StakeStateV2::size_of(),
            &[&self.treasury_seeds(), stake_seeds],
        )?;
        invoke_signed(
            &stake_instruction::initialize(
                stake.key,
                &Authorized::auto(self.treasury.key),
                &Lockup::default(),
            ),
            &[stake.clone(), rent.clone(), program.clone()],
            &[],
        )?;
        invoke_signed(
            &stake_instruction::delegate_stake(stake.key, self.treasury.key, vote.key),
            &[
                stake.clone(),
                vote.clone(),
                clock.clone(),
                history.clone(),
                config.clone(),
                self.treasury.clone(),
                program.clone(),
            ],
            &[&self.treasury_seeds()],
        )
    }

    pub(super) fn deactivate(
        &self,
        id: u64,
        accounts: &mut Iter<AccountInfo<'info>>,
    ) -> ProgramResult {
        let stake = next_account_info(accounts)?;
        let clock = next_account_info(accounts)?;
        let program = next_account_info(accounts)?;
        check_key(stake, &self.stake_address(&id.to_le_bytes()).0)?;
        check_key(clock, &clock::ID)?;
        check_key(program, &stake_program::ID)?;
        invoke_signed(
            &stake_instruction::deactivate_stake(stake.key, self.treasury.key),
            &[
                stake.clone(),
                clock.clone(),
                self.treasury.clone(),
                program.clone(),
            ],
            &[&self.treasury_seeds()],
        )
    }

    pub(super) fn withdraw_stake(
        &self,
        id: u64,
        recipient: &Pubkey,
        amount: u64,
        accounts: &mut Iter<AccountInfo<'info>>,
    ) -> ProgramResult {
        if amount == 0 {
            return Err(ProgramError::InvalidArgument);
        }
        let stake = next_account_info(accounts)?;
        let destination = next_account_info(accounts)?;
        let clock = next_account_info(accounts)?;
        let history = next_account_info(accounts)?;
        let program = next_account_info(accounts)?;
        check_key(stake, &self.stake_address(&id.to_le_bytes()).0)?;
        check_key(destination, recipient)?;
        check_key(clock, &clock::ID)?;
        check_key(history, &stake_history::ID)?;
        check_key(program, &stake_program::ID)?;
        invoke_signed(
            &stake_instruction::withdraw(
                stake.key,
                self.treasury.key,
                destination.key,
                amount,
                None,
            ),
            &[
                stake.clone(),
                destination.clone(),
                clock.clone(),
                history.clone(),
                self.treasury.clone(),
                program.clone(),
            ],
            &[&self.treasury_seeds()],
        )
    }
}
