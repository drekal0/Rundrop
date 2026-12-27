#![cfg(test)]
extern crate std;

use super::*;
use soroban_sdk::testutils::{Address as _, Events as _, Ledger, MockAuth, MockAuthInvoke};
use soroban_sdk::{map, token, vec, Address, Bytes, BytesN, Env, IntoVal, Map, Symbol, Val, Vec};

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

    let contract_id = env.register(RundropEscrow, ());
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

// --- Events ---

// Asserts the last call emitted exactly one escrow event, spelled out as raw topics and
// data. This is the format the indexer reads, so a change here breaks the backend.
fn assert_event(f: &Fixture, name: &str, did: &BytesN<32>, data: Map<Symbol, Val>) {
    let env = &f.env;
    assert_eq!(
        env.events().all().filter_by_contract(&f.client.address),
        vec![
            env,
            (
                f.client.address.clone(),
                (Symbol::new(env, "rundrop"), Symbol::new(env, name), did.clone()).into_val(env),
                data.into_val(env),
            ),
        ],
    );
}

fn released_data(env: &Env, rider: i128, merchant: i128, platform: i128) -> Map<Symbol, Val> {
    map![
        env,
        (Symbol::new(env, "rider_amt"), rider.into_val(env)),
        (Symbol::new(env, "merchant_amt"), merchant.into_val(env)),
        (Symbol::new(env, "platform_amt"), platform.into_val(env)),
    ]
}

fn refunded_data(f: &Fixture, total: i128) -> Map<Symbol, Val> {
    map![
        &f.env,
        (Symbol::new(&f.env, "funder"), f.funder.into_val(&f.env)),
        (Symbol::new(&f.env, "total"), total.into_val(&f.env)),
    ]
}

fn create_pending(f: &Fixture, delivery: u8, funder: &Address, token: &Address, rider_amt: i128) -> BytesN<32> {
    let did = id(&f.env, delivery);
    let (_, code_hash) = make_code(&f.env, delivery);
    f.client.create_delivery(
        &did, funder, &f.rider, &f.merchant, &f.platform, token,
        &Split { rider: rider_amt, merchant: 2_0000000, platform: 1_0000000 }, &code_hash, &1000,
    );
    did
}

#[test]
fn create_emits_created() {
    let f = setup();
    let env = &f.env;
    let did = create_pending(&f, 20, &f.funder, &f.token, 5_0000000);
    let split = Split { rider: 5_0000000, merchant: 2_0000000, platform: 1_0000000 };
    assert_event(&f, "created", &did, map![
        env,
        (Symbol::new(env, "funder"), f.funder.into_val(env)),
        (Symbol::new(env, "rider"), f.rider.into_val(env)),
        (Symbol::new(env, "merchant"), f.merchant.into_val(env)),
        (Symbol::new(env, "platform"), f.platform.into_val(env)),
        (Symbol::new(env, "token"), f.token.into_val(env)),
        (Symbol::new(env, "split"), split.into_val(env)),
        (Symbol::new(env, "timeout_ledger"), 1000u32.into_val(env)),
    ]);
}

#[test]
fn fund_emits_funded() {
    let f = setup();
    let (did, _p) = create_funded(&f, 21, 5_0000000, 2_0000000, 1_0000000, 1000);
    assert_event(&f, "funded", &did, map![
        &f.env,
        (Symbol::new(&f.env, "total"), 8_0000000i128.into_val(&f.env)),
    ]);
}

#[test]
fn confirm_emits_released() {
    let f = setup();
    let (did, preimage) = create_funded(&f, 22, 5_0000000, 2_0000000, 1_0000000, 1000);
    f.client.confirm_delivery(&did, &preimage);
    assert_event(&f, "released", &did, released_data(&f.env, 5_0000000, 2_0000000, 1_0000000));
}

#[test]
fn cancel_emits_refunded() {
    let f = setup();
    let (did, _p) = create_funded(&f, 23, 5_0000000, 2_0000000, 1_0000000, 1000);
    f.client.cancel(&did);
    assert_event(&f, "refunded", &did, refunded_data(&f, 8_0000000));
}

#[test]
fn timeout_then_resolve_emits_disputed_then_outcome() {
    for outcome in [Outcome::Release, Outcome::Refund] {
        let f = setup();
        let (did, _p) = create_funded(&f, 24, 5_0000000, 2_0000000, 1_0000000, 1000);
        f.env.ledger().with_mut(|l| l.sequence_number = 1001);

        f.client.timeout(&did);
        assert_event(&f, "disputed", &did, map![
            &f.env,
            (Symbol::new(&f.env, "timeout_ledger"), 1000u32.into_val(&f.env)),
        ]);

        f.client.resolve(&did, &outcome);
        match outcome {
            Outcome::Release => assert_event(
                &f, "released", &did, released_data(&f.env, 5_0000000, 2_0000000, 1_0000000),
            ),
            Outcome::Refund => assert_event(&f, "refunded", &did, refunded_data(&f, 8_0000000)),
        }
    }
}

#[test]
fn rejected_call_emits_no_event() {
    let f = setup();
    let (did, _p) = create_funded(&f, 25, 5_0000000, 0, 0, 1000);
    let (bad_preimage, _) = make_code(&f.env, 99);
    assert!(f.client.try_confirm_delivery(&did, &bad_preimage).is_err());
    assert_eq!(f.env.events().all().events().len(), 0);
}

// --- Batch funding ---

// The whole batch was rejected: every delivery is still Pending and no money moved.
fn assert_nothing_funded(f: &Fixture, pending: &[&BytesN<32>], funder_balance: i128) {
    for did in pending {
        assert_eq!(f.client.get_delivery(did).status, Status::Pending);
    }
    assert_eq!(f.token_client.balance(&f.funder), funder_balance);
    assert_eq!(f.token_client.balance(&f.client.address), 0);
}

#[test]
fn fund_batch_funds_all_with_one_event_each() {
    let f = setup();
    let env = &f.env;
    let a = create_pending(&f, 30, &f.funder, &f.token, 5_0000000);
    let b = create_pending(&f, 31, &f.funder, &f.token, 7_0000000);
    f.token_admin.mint(&f.funder, &20_0000000);

    f.client.fund_batch(&vec![env, a.clone(), b.clone()]);

    let funded = |did: &BytesN<32>, total: i128| -> (Address, Vec<Val>, Val) {
        (
            f.client.address.clone(),
            (Symbol::new(env, "rundrop"), Symbol::new(env, "funded"), did.clone()).into_val(env),
            map![env, (Symbol::new(env, "total"), total)].into_val(env),
        )
    };
    assert_eq!(
        env.events().all().filter_by_contract(&f.client.address),
        vec![env, funded(&a, 8_0000000), funded(&b, 10_0000000)],
    );
    assert_eq!(f.client.get_delivery(&a).status, Status::Funded);
    assert_eq!(f.client.get_delivery(&b).status, Status::Funded);
    assert_eq!(f.token_client.balance(&f.funder), 2_0000000);
    assert_eq!(f.token_client.balance(&f.client.address), 18_0000000);
}

#[test]
fn batch_funded_delivery_settles_normally() {
    let f = setup();
    let a = create_pending(&f, 32, &f.funder, &f.token, 5_0000000);
    let b = create_pending(&f, 33, &f.funder, &f.token, 5_0000000);
    f.token_admin.mint(&f.funder, &16_0000000);
    f.client.fund_batch(&vec![&f.env, a.clone(), b.clone()]);

    f.client.confirm_delivery(&a, &make_code(&f.env, 32).0);
    f.client.cancel(&b);

    assert_eq!(f.token_client.balance(&f.rider), 5_0000000);
    assert_eq!(f.token_client.balance(&f.funder), 8_0000000);
    assert_eq!(f.token_client.balance(&f.client.address), 0);
}

#[test]
fn fund_batch_needs_only_one_funder_signature() {
    let f = setup();
    let env = &f.env;
    let a = create_pending(&f, 34, &f.funder, &f.token, 5_0000000);
    let b = create_pending(&f, 35, &f.funder, &f.token, 5_0000000);
    f.token_admin.mint(&f.funder, &16_0000000);
    let ids = vec![env, a.clone(), b.clone()];
    let sign_as = |signer: &Address| {
        f.client
            .mock_auths(&[MockAuth {
                address: signer,
                invoke: &MockAuthInvoke {
                    contract: &f.client.address,
                    fn_name: "fund_batch",
                    args: (ids.clone(),).into_val(env),
                    sub_invokes: &[MockAuthInvoke {
                        contract: &f.token,
                        fn_name: "transfer",
                        args: (f.funder.clone(), f.client.address.clone(), 16_0000000i128).into_val(env),
                        sub_invokes: &[],
                    }],
                },
            }])
            .try_fund_batch(&ids)
    };

    assert!(sign_as(&f.rider).is_err());
    assert_nothing_funded(&f, &[&a, &b], 16_0000000);

    assert_eq!(sign_as(&f.funder), Ok(Ok(())));
    assert_eq!(f.token_client.balance(&f.client.address), 16_0000000);
}

#[test]
fn fund_batch_reverts_if_one_delivery_is_bad() {
    let f = setup();
    let env = &f.env;
    let good = create_pending(&f, 36, &f.funder, &f.token, 5_0000000);
    f.token_admin.mint(&f.funder, &100_0000000);

    let missing = id(env, 200);
    let other_funder = create_pending(&f, 37, &f.merchant, &f.token, 5_0000000);
    let other_token = env.register_stellar_asset_contract_v2(f.admin.clone()).address();
    let other_token = create_pending(&f, 38, &f.funder, &other_token, 5_0000000);
    // The good delivery itself, a second time.
    let duplicate = good.clone();

    for (bad, err) in [
        (missing, Error::DeliveryNotFound),
        (other_funder, Error::BatchMismatch),
        (other_token, Error::BatchMismatch),
        (duplicate, Error::InvalidStatus),
    ] {
        let res = f.client.try_fund_batch(&vec![env, good.clone(), bad]);
        assert_eq!(res, Err(Ok(err)));
        assert_eq!(env.events().all().events().len(), 0);
        assert_nothing_funded(&f, &[&good], 100_0000000);
    }
}

#[test]
fn fund_batch_reverts_if_balance_is_short() {
    let f = setup();
    let a = create_pending(&f, 39, &f.funder, &f.token, 5_0000000);
    let b = create_pending(&f, 40, &f.funder, &f.token, 5_0000000);
    // Enough for one delivery, not both.
    f.token_admin.mint(&f.funder, &8_0000000);
    assert!(f.client.try_fund_batch(&vec![&f.env, a.clone(), b.clone()]).is_err());
    assert_nothing_funded(&f, &[&a, &b], 8_0000000);
}

#[test]
fn fund_batch_rejects_empty_batch() {
    let f = setup();
    let res = f.client.try_fund_batch(&Vec::new(&f.env));
    assert_eq!(res, Err(Ok(Error::EmptyBatch)));
}

// The test environment enforces the SDK's snapshot of mainnet limits (50 ledger writes
// per transaction), so this fails if a batch this size becomes too heavy.
#[test]
fn fund_batch_of_40_fits_network_limits() {
    let f = setup();
    let mut ids = Vec::new(&f.env);
    for n in 100..140 {
        ids.push_back(create_pending(&f, n, &f.funder, &f.token, 5_0000000));
    }
    f.token_admin.mint(&f.funder, &320_0000000);
    f.client.fund_batch(&ids);
    assert_eq!(f.token_client.balance(&f.client.address), 320_0000000);
}
