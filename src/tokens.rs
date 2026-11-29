use super::{check_key, Wallet};
use solana_program::{
    account_info::{next_account_info, AccountInfo},
    entrypoint::ProgramResult,
    program::{invoke, invoke_signed},
    program_error::ProgramError,
    program_pack::Pack,
    pubkey::Pubkey,
};
use spl_associated_token_account_client::{
    address::get_associated_token_address_with_program_id,
    instruction::create_associated_token_account_idempotent, program as associated_token_program,
};
use spl_token::{instruction::transfer_checked, state::Mint};
use std::slice::Iter;

impl<'a, 'info> Wallet<'a, 'info> {
    pub(super) fn transfer_token(
        &self,
        authority: &AccountInfo<'info>,
        mint: &Pubkey,
        recipient: &Pubkey,
        amount: u64,
        accounts: &mut Iter<AccountInfo<'info>>,
    ) -> ProgramResult {
        let mint_account = next_account_info(accounts)?;
        let source = next_account_info(accounts)?;
        let destination = next_account_info(accounts)?;
        let recipient_account = next_account_info(accounts)?;
        let token_program = next_account_info(accounts)?;
        let associated_program = next_account_info(accounts)?;
        let system = next_account_info(accounts)?;

        check_key(mint_account, mint)?;
        check_key(recipient_account, recipient)?;
        check_key(token_program, &spl_token::ID)?;
        check_key(associated_program, &associated_token_program::ID)?;
        check_key(system, &solana_system_interface::program::ID)?;
        let token_id = token_program.key;
        if mint_account.owner != token_id || source.owner != token_id {
            return Err(ProgramError::IncorrectProgramId);
        }
        if recipient == self.treasury.key {
            return Err(ProgramError::InvalidArgument);
        }
        check_key(
            source,
            &get_associated_token_address_with_program_id(self.treasury.key, mint, token_id),
        )?;
        check_key(
            destination,
            &get_associated_token_address_with_program_id(recipient, mint, token_id),
        )?;
        let decimals = Mint::unpack(&mint_account.try_borrow_data()?)?.decimals;

        invoke(
            &create_associated_token_account_idempotent(authority.key, recipient, mint, token_id),
            &[
                authority.clone(),
                destination.clone(),
                recipient_account.clone(),
                mint_account.clone(),
                system.clone(),
                token_program.clone(),
                associated_program.clone(),
            ],
        )?;
        invoke_signed(
            &transfer_checked(
                token_id,
                source.key,
                mint,
                destination.key,
                self.treasury.key,
                &[],
                amount,
                decimals,
            )?,
            &[
                source.clone(),
                mint_account.clone(),
                destination.clone(),
                self.treasury.clone(),
                token_program.clone(),
            ],
            &[&self.treasury_seeds()],
        )
    }
}
