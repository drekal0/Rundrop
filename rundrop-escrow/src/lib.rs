#![no_std]
//! Rundrop — code-gated USDC escrow for dispatch delivery.
//!
//! A delivery's payment is locked in this contract and released only when the
//! rider submits the receiver's code (a hashlock preimage). On release the funds
//! split atomically to rider, merchant, and platform. A timeout never auto-refunds:
//! it moves the escrow to a locked `Disputed` state for platform resolution.

use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, token, Address, Bytes, BytesN, Env,
};

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    AlreadyInitialized = 1,
    NotInitialized = 2,
    DeliveryExists = 3,
    DeliveryNotFound = 4,
    InvalidStatus = 5,
    InvalidAmount = 6,
    InvalidCode = 7,
    NotTimedOut = 8,
}

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Status {
    Pending,
    Funded,
    Released,
    Refunded,
    Disputed,
}

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Outcome {
    Release,
    Refund,
}

/// The three-way payout, in stroops of the escrow token (USDC has 7 decimals).
#[contracttype]
#[derive(Clone)]
pub struct Split {
    pub rider: i128,
    pub merchant: i128,
    pub platform: i128,
}

impl Split {
    fn total(&self) -> i128 {
        self.rider + self.merchant + self.platform
    }
}

#[contracttype]
#[derive(Clone)]
pub struct Delivery {
    pub funder: Address,
    pub rider: Address,
    pub merchant: Address,
    pub platform: Address,
    pub token: Address,
    pub split: Split,
    pub code_hash: BytesN<32>, // sha256(preimage)
    pub timeout_ledger: u32,   // dispute cutoff (ledger sequence)
    pub status: Status,
}

#[contracttype]
pub enum DataKey {
    Admin,
    Delivery(BytesN<32>),
}

#[contract]
pub struct RundropEscrow;

#[contractimpl]
impl RundropEscrow {
    pub fn init(env: Env, admin: Address) -> Result<(), Error> {
        if env.storage().instance().has(&DataKey::Admin) {
            return Err(Error::AlreadyInitialized);
        }
        env.storage().instance().set(&DataKey::Admin, &admin);
        Ok(())
    }

    pub fn create_delivery(
        env: Env,
        delivery_id: BytesN<32>,
        funder: Address,
        rider: Address,
        merchant: Address,
        platform: Address,
        token: Address,
        split: Split,
        code_hash: BytesN<32>,
        timeout_ledger: u32,
    ) -> Result<(), Error> {
        let key = DataKey::Delivery(delivery_id);
        if env.storage().persistent().has(&key) {
            return Err(Error::DeliveryExists);
        }
        if split.rider <= 0 || split.merchant < 0 || split.platform < 0 {
            return Err(Error::InvalidAmount);
        }
        let d = Delivery {
            funder,
            rider,
            merchant,
            platform,
            token,
            split,
            code_hash,
            timeout_ledger,
            status: Status::Pending,
        };
        env.storage().persistent().set(&key, &d);
        Ok(())
    }

    pub fn fund(env: Env, delivery_id: BytesN<32>) -> Result<(), Error> {
        let key = DataKey::Delivery(delivery_id);
        let mut d: Delivery = env
            .storage()
            .persistent()
            .get(&key)
            .ok_or(Error::DeliveryNotFound)?;
        if d.status != Status::Pending {
            return Err(Error::InvalidStatus);
        }
        d.funder.require_auth();
        token::TokenClient::new(&env, &d.token).transfer(
            &d.funder,
            &env.current_contract_address(),
            &d.split.total(),
        );
        d.status = Status::Funded;
        env.storage().persistent().set(&key, &d);
        Ok(())
    }

    pub fn confirm_delivery(
        env: Env,
        delivery_id: BytesN<32>,
        preimage: Bytes,
    ) -> Result<(), Error> {
        let key = DataKey::Delivery(delivery_id);
        let mut d: Delivery = env
            .storage()
            .persistent()
            .get(&key)
            .ok_or(Error::DeliveryNotFound)?;
        if d.status != Status::Funded {
            return Err(Error::InvalidStatus);
        }
        d.rider.require_auth();
        let computed: BytesN<32> = env.crypto().sha256(&preimage).into();
        if computed != d.code_hash {
            return Err(Error::InvalidCode);
        }
        Self::pay_split(&env, &d);
        d.status = Status::Released;
        env.storage().persistent().set(&key, &d);
        Ok(())
    }

    pub fn cancel(env: Env, delivery_id: BytesN<32>) -> Result<(), Error> {
        let key = DataKey::Delivery(delivery_id);
        let mut d: Delivery = env
            .storage()
            .persistent()
            .get(&key)
            .ok_or(Error::DeliveryNotFound)?;
        if d.status != Status::Funded {
            return Err(Error::InvalidStatus);
        }
        d.funder.require_auth();
        Self::refund(&env, &d);
        d.status = Status::Refunded;
        env.storage().persistent().set(&key, &d);
        Ok(())
    }

    pub fn timeout(env: Env, delivery_id: BytesN<32>) -> Result<(), Error> {
        let key = DataKey::Delivery(delivery_id);
        let mut d: Delivery = env
            .storage()
            .persistent()
            .get(&key)
            .ok_or(Error::DeliveryNotFound)?;
        if d.status != Status::Funded {
            return Err(Error::InvalidStatus);
        }
        if env.ledger().sequence() <= d.timeout_ledger {
            return Err(Error::NotTimedOut);
        }
        d.status = Status::Disputed;
        env.storage().persistent().set(&key, &d);
        Ok(())
    }

    pub fn resolve(env: Env, delivery_id: BytesN<32>, outcome: Outcome) -> Result<(), Error> {
        let admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .ok_or(Error::NotInitialized)?;
        admin.require_auth();
        let key = DataKey::Delivery(delivery_id);
        let mut d: Delivery = env
            .storage()
            .persistent()
            .get(&key)
            .ok_or(Error::DeliveryNotFound)?;
        if d.status != Status::Disputed {
            return Err(Error::InvalidStatus);
        }
        match outcome {
            Outcome::Release => {
                Self::pay_split(&env, &d);
                d.status = Status::Released;
            }
            Outcome::Refund => {
                Self::refund(&env, &d);
                d.status = Status::Refunded;
            }
        }
        env.storage().persistent().set(&key, &d);
        Ok(())
    }

    pub fn get_delivery(env: Env, delivery_id: BytesN<32>) -> Result<Delivery, Error> {
        env.storage()
            .persistent()
            .get(&DataKey::Delivery(delivery_id))
            .ok_or(Error::DeliveryNotFound)
    }

    pub fn get_admin(env: Env) -> Result<Address, Error> {
        env.storage()
            .instance()
            .get(&DataKey::Admin)
            .ok_or(Error::NotInitialized)
    }
}

impl RundropEscrow {
    fn pay_split(env: &Env, d: &Delivery) {
        let client = token::TokenClient::new(env, &d.token);
        let from = env.current_contract_address();
        if d.split.rider > 0 {
            client.transfer(&from, &d.rider, &d.split.rider);
        }
        if d.split.merchant > 0 {
            client.transfer(&from, &d.merchant, &d.split.merchant);
        }
        if d.split.platform > 0 {
            client.transfer(&from, &d.platform, &d.split.platform);
        }
    }

    fn refund(env: &Env, d: &Delivery) {
        token::TokenClient::new(env, &d.token).transfer(
            &env.current_contract_address(),
            &d.funder,
            &d.split.total(),
        );
    }
}

#[cfg(test)]
mod test;
