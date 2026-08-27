#![cfg(test)]
extern crate std;

use super::*;
use soroban_sdk::testutils::{Address as _, Ledger};
use soroban_sdk::{token, Address, Bytes, BytesN, Env};

#[allow(dead_code)]
struct Fixture {
    env: Env,
    client: RundropEscrowClient<'static>,
    token: Address,
    token_admin: token::StellarAssetClient<'static>,
    token_client: token::TokenClient<'static>,
    admin: Address,
    funder: Address,
    rider: Address,
    merchant: Address,
    platform: Address,
}

fn setup() -> Fixture {
    let env = Env::default();
    env.mock_all_auths();

    let admin = Address::generate(&env);
    let funder = Address::generate(&env);
    let rider = Address::generate(&env);
    let merchant = Address::generate(&env);
    let platform = Address::generate(&env);

    // Test USDC issued as a Stellar Asset Contract.
    let issuer = Address::generate(&env);
    let sac = env.register_stellar_asset_contract_v2(issuer);
    let token = sac.address();
    let token_admin = token::StellarAssetClient::new(&env, &token);
    let token_client = token::TokenClient::new(&env, &token);

    let contract_id = env.register_contract(None, RundropEscrow);
    let client = RundropEscrowClient::new(&env, &contract_id);
    client.init(&admin);

    Fixture {
        env,
        client,
        token,
        token_admin,
        token_client,
        admin,
        funder,
        rider,
        merchant,
        platform,
    }
}

fn id(env: &Env, n: u8) -> BytesN<32> {
    let mut a = [0u8; 32];
    a[31] = n;
    BytesN::from_array(env, &a)
}

// Returns (preimage, code_hash).
fn make_code(env: &Env, seed: u8) -> (Bytes, BytesN<32>) {
    // A 16-byte high-entropy preimage (stand-in for the 128-bit QR payload).
    let mut p = [0u8; 16];
    for (i, b) in p.iter_mut().enumerate() {
        *b = seed.wrapping_add(i as u8).wrapping_mul(37).wrapping_add(11);
    }
    let preimage = Bytes::from_array(env, &p);
    let hash: BytesN<32> = env.crypto().sha256(&preimage).into();
    (preimage, hash)
}

fn create_funded(f: &Fixture, delivery: u8, rider_amt: i128, merch_amt: i128, plat_amt: i128, timeout: u32) -> (BytesN<32>, Bytes) {
    let did = id(&f.env, delivery);
    let (preimage, code_hash) = make_code(&f.env, delivery);
    let total = rider_amt + merch_amt + plat_amt;
    f.token_admin.mint(&f.funder, &total);
    f.client.create_delivery(
        &did,
        &f.funder,
        &f.rider,
        &f.merchant,
        &f.platform,
        &f.token,
        &Split { rider: rider_amt, merchant: merch_amt, platform: plat_amt },
        &code_hash,
        &timeout,
    );
    f.client.fund(&did);
    (did, preimage)
}

#[test]
fn happy_path_confirm_splits_atomically() {
    let f = setup();
    let (did, preimage) = create_funded(&f, 1, 24_0000000, 3_2000000, 0_8000000, 1000);

    // Everything is locked in the contract before confirm.
    assert_eq!(f.token_client.balance(&f.funder), 0);
    assert_eq!(f.token_client.balance(&f.rider), 0);

    f.client.confirm_delivery(&did, &preimage);

    assert_eq!(f.token_client.balance(&f.rider), 24_0000000);
    assert_eq!(f.token_client.balance(&f.merchant), 3_2000000);
    assert_eq!(f.token_client.balance(&f.platform), 0_8000000);
    assert_eq!(f.client.get_delivery(&did).status, Status::Released);
}

#[test]
fn wrong_code_is_rejected_and_funds_stay_locked() {
    let f = setup();
    let (did, _correct) = create_funded(&f, 2, 10_0000000, 0, 0, 1000);

    let (bad_preimage, _) = make_code(&f.env, 99);
    let res = f.client.try_confirm_delivery(&did, &bad_preimage);
    assert_eq!(res, Err(Ok(Error::InvalidCode)));

    // Nothing moved; still Funded.
    assert_eq!(f.token_client.balance(&f.rider), 0);
    assert_eq!(f.client.get_delivery(&did).status, Status::Funded);
}

#[test]
fn cancel_refunds_the_funder() {
    let f = setup();
    let (did, _p) = create_funded(&f, 3, 15_0000000, 0, 0, 1000);

    f.client.cancel(&did);

    assert_eq!(f.token_client.balance(&f.funder), 15_0000000);
    assert_eq!(f.token_client.balance(&f.rider), 0);
    assert_eq!(f.client.get_delivery(&did).status, Status::Refunded);
}

#[test]
fn timeout_before_cutoff_fails() {
    let f = setup();
    let (did, _p) = create_funded(&f, 4, 5_0000000, 0, 0, 1000);

    f.env.ledger().with_mut(|l| l.sequence_number = 500);
    let res = f.client.try_timeout(&did);
    assert_eq!(res, Err(Ok(Error::NotTimedOut)));
    assert_eq!(f.client.get_delivery(&did).status, Status::Funded);
}

#[test]
fn timeout_locks_to_disputed_no_auto_refund() {
    let f = setup();
    let (did, _p) = create_funded(&f, 5, 5_0000000, 0, 0, 1000);

    f.env.ledger().with_mut(|l| l.sequence_number = 1001);
    f.client.timeout(&did);

    // Disputed = locked. No money moved in either direction.
    assert_eq!(f.client.get_delivery(&did).status, Status::Disputed);
    assert_eq!(f.token_client.balance(&f.funder), 0);
    assert_eq!(f.token_client.balance(&f.rider), 0);
}

#[test]
fn resolve_release_pays_the_split() {
    let f = setup();
    let (did, _p) = create_funded(&f, 6, 20_0000000, 5_0000000, 1_0000000, 1000);

    f.env.ledger().with_mut(|l| l.sequence_number = 1001);
    f.client.timeout(&did);
    f.client.resolve(&did, &Outcome::Release);

    assert_eq!(f.token_client.balance(&f.rider), 20_0000000);
    assert_eq!(f.token_client.balance(&f.merchant), 5_0000000);
    assert_eq!(f.token_client.balance(&f.platform), 1_0000000);
    assert_eq!(f.client.get_delivery(&did).status, Status::Released);
}

#[test]
fn resolve_refund_returns_to_funder() {
    let f = setup();
    let (did, _p) = create_funded(&f, 7, 20_0000000, 5_0000000, 1_0000000, 1000);

    f.env.ledger().with_mut(|l| l.sequence_number = 1001);
    f.client.timeout(&did);
    f.client.resolve(&did, &Outcome::Refund);

    assert_eq!(f.token_client.balance(&f.funder), 26_0000000);
    assert_eq!(f.token_client.balance(&f.rider), 0);
    assert_eq!(f.client.get_delivery(&did).status, Status::Refunded);
}

#[test]
fn cannot_confirm_before_funding() {
    let f = setup();
    let did = id(&f.env, 8);
    let (preimage, code_hash) = make_code(&f.env, 8);
    f.client.create_delivery(
        &did, &f.funder, &f.rider, &f.merchant, &f.platform, &f.token,
        &Split { rider: 5_0000000, merchant: 0, platform: 0 }, &code_hash, &1000,
    );
    let res = f.client.try_confirm_delivery(&did, &preimage);
    assert_eq!(res, Err(Ok(Error::InvalidStatus)));
}

#[test]
fn cannot_double_fund() {
    let f = setup();
    let (did, _p) = create_funded(&f, 9, 5_0000000, 0, 0, 1000);
    let res = f.client.try_fund(&did);
    assert_eq!(res, Err(Ok(Error::InvalidStatus)));
}

#[test]
fn duplicate_delivery_id_is_rejected() {
    let f = setup();
    let (did, _p) = create_funded(&f, 10, 5_0000000, 0, 0, 1000);
    let (_p2, code_hash) = make_code(&f.env, 10);
    let res = f.client.try_create_delivery(
        &did, &f.funder, &f.rider, &f.merchant, &f.platform, &f.token,
        &Split { rider: 1_0000000, merchant: 0, platform: 0 }, &code_hash, &1000,
    );
    assert_eq!(res, Err(Ok(Error::DeliveryExists)));
}

#[test]
fn zero_rider_amount_is_rejected() {
    let f = setup();
    let did = id(&f.env, 11);
    let (_p, code_hash) = make_code(&f.env, 11);
    let res = f.client.try_create_delivery(
        &did, &f.funder, &f.rider, &f.merchant, &f.platform, &f.token,
        &Split { rider: 0, merchant: 1_0000000, platform: 0 }, &code_hash, &1000,
    );
    assert_eq!(res, Err(Ok(Error::InvalidAmount)));
}

// Cross-stack check: the contract's on-chain sha256 over these exact 16 bytes must
// equal what the coordinator (Node) computes for the same bytes. Guards the whole
// hashlock against an encoding mismatch (hashing the hex text vs the raw bytes).
#[test]
fn sha256_matches_coordinator_vector() {
    let env = Env::default();
    let preimage = Bytes::from_array(
        &env,
        &[0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
    );
    let computed: BytesN<32> = env.crypto().sha256(&preimage).into();
    let expected = BytesN::from_array(
        &env,
        &[
            0xbe, 0x45, 0xcb, 0x26, 0x05, 0xbf, 0x36, 0xbe, 0xbd, 0xe6, 0x84, 0x84, 0x1a, 0x28,
            0xf0, 0xfd, 0x43, 0xc6, 0x98, 0x50, 0xa3, 0xdc, 0xe5, 0xfe, 0xdb, 0xa6, 0x99, 0x28,
            0xee, 0x3a, 0x89, 0x91,
        ],
    );
    assert_eq!(computed, expected);
}
