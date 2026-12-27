#![no_std]
//! Rundrop — code-gated USDC escrow for dispatch delivery.
//!
//! A delivery's payment is locked in this contract and released only when the
//! rider submits the receiver's code (a hashlock preimage). On release the funds
//! split atomically to rider, merchant, and platform. A timeout never auto-refunds:
//! it moves the escrow to a locked `Disputed` state for platform resolution.

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, token, Address, Bytes,
    BytesN, Env, Vec,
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
    EmptyBatch = 9,
    BatchMismatch = 10,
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

// Events: one per state change. Topics are ("rundrop", <name>, delivery_id), so an
// indexer can filter by event or by delivery. The data is a map keyed by field name.

/// A delivery was registered. No money has moved yet.
#[contractevent(topics = ["rundrop", "created"])]
pub struct Created {
    #[topic]
    pub delivery_id: BytesN<32>,
    pub funder: Address,
    pub rider: Address,
    pub merchant: Address,
    pub platform: Address,
    pub token: Address,
    pub split: Split,
    pub timeout_ledger: u32,
}

/// The payment is locked in the contract. Batch funding emits one per delivery.
#[contractevent(topics = ["rundrop", "funded"])]
pub struct Funded {
    #[topic]
    pub delivery_id: BytesN<32>,
    pub total: i128,
}

/// The split was paid out, by a valid code or by the admin resolving a dispute.
#[contractevent(topics = ["rundrop", "released"])]
pub struct Released {
    #[topic]
    pub delivery_id: BytesN<32>,
    pub rider_amt: i128,
    pub merchant_amt: i128,
    pub platform_amt: i128,
}

/// The funder got the money back, by cancelling or by the admin resolving a dispute.
#[contractevent(topics = ["rundrop", "refunded"])]
pub struct Refunded {
    #[topic]
    pub delivery_id: BytesN<32>,
    pub funder: Address,
    pub total: i128,
}

/// The delivery passed its cutoff and is locked until the admin resolves it.
#[contractevent(topics = ["rundrop", "disputed"])]
pub struct Disputed {
    #[topic]
    pub delivery_id: BytesN<32>,
    pub timeout_ledger: u32,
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
        let key = DataKey::Delivery(delivery_id.clone());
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
        Created {
            delivery_id,
            funder: d.funder,
            rider: d.rider,
            merchant: d.merchant,
            platform: d.platform,
            token: d.token,
            split: d.split,
            timeout_ledger: d.timeout_ledger,
        }
        .publish(&env);
        Ok(())
    }

    pub fn fund(env: Env, delivery_id: BytesN<32>) -> Result<(), Error> {
        let key = DataKey::Delivery(delivery_id.clone());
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
        Funded {
            delivery_id,
            total: d.split.total(),
        }
        .publish(&env);
        Ok(())
    }

    /// Funds many deliveries with one signature and one combined transfer.
    ///
    /// All or nothing: if any delivery can't be funded, none are. Every delivery must
    /// have the same funder and token. A repeated id is rejected, because the first
    /// occurrence has already moved it out of `Pending`.
    pub fn fund_batch(env: Env, delivery_ids: Vec<BytesN<32>>) -> Result<(), Error> {
        let first_id = delivery_ids.first().ok_or(Error::EmptyBatch)?;
        let first = Self::get_delivery(env.clone(), first_id)?;
        first.funder.require_auth();

        let mut batch_total: i128 = 0;
        for delivery_id in delivery_ids.iter() {
            let key = DataKey::Delivery(delivery_id.clone());
            let mut d: Delivery = env
                .storage()
                .persistent()
                .get(&key)
                .ok_or(Error::DeliveryNotFound)?;
            if d.status != Status::Pending {
                return Err(Error::InvalidStatus);
            }
            if d.funder != first.funder || d.token != first.token {
                return Err(Error::BatchMismatch);
            }
            let total = d.split.total();
            batch_total += total;
            d.status = Status::Funded;
            env.storage().persistent().set(&key, &d);
            Funded { delivery_id, total }.publish(&env);
        }

        token::TokenClient::new(&env, &first.token).transfer(
            &first.funder,
            &env.current_contract_address(),
            &batch_total,
        );
        Ok(())
    }

    pub fn confirm_delivery(
        env: Env,
        delivery_id: BytesN<32>,
        preimage: Bytes,
    ) -> Result<(), Error> {
        let key = DataKey::Delivery(delivery_id.clone());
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
        Self::publish_released(&env, delivery_id, &d);
        Ok(())
    }

    pub fn cancel(env: Env, delivery_id: BytesN<32>) -> Result<(), Error> {
        let key = DataKey::Delivery(delivery_id.clone());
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
        Self::publish_refunded(&env, delivery_id, &d);
        Ok(())
    }

    pub fn timeout(env: Env, delivery_id: BytesN<32>) -> Result<(), Error> {
        let key = DataKey::Delivery(delivery_id.clone());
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
        Disputed {
            delivery_id,
            timeout_ledger: d.timeout_ledger,
        }
        .publish(&env);
        Ok(())
    }

    pub fn resolve(env: Env, delivery_id: BytesN<32>, outcome: Outcome) -> Result<(), Error> {
        let admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .ok_or(Error::NotInitialized)?;
        admin.require_auth();
        let key = DataKey::Delivery(delivery_id.clone());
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
                Self::publish_released(&env, delivery_id, &d);
            }
            Outcome::Refund => {
                Self::refund(&env, &d);
                d.status = Status::Refunded;
                Self::publish_refunded(&env, delivery_id, &d);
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

    fn publish_released(env: &Env, delivery_id: BytesN<32>, d: &Delivery) {
        Released {
            delivery_id,
            rider_amt: d.split.rider,
            merchant_amt: d.split.merchant,
            platform_amt: d.split.platform,
        }
        .publish(env);
    }

    fn publish_refunded(env: &Env, delivery_id: BytesN<32>, d: &Delivery) {
        Refunded {
            delivery_id,
            funder: d.funder.clone(),
            total: d.split.total(),
        }
        .publish(env);
    }
}

#[cfg(test)]
mod test;
