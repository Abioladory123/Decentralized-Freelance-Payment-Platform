//! `raise` only accepts an escrow that names this contract as its resolver.

#![cfg(test)]

use crate::{DisputeContract, DisputeContractClient, DisputeError};
use escrow::{EscrowContract, EscrowContractClient, Milestone};
use interface::{EscrowData, EscrowStatus};
use soroban_sdk::{
    contract, contractimpl, symbol_short,
    testutils::{Address as _, Ledger},
    token::StellarAssetClient,
    Address, Env, String, Vec,
};

#[contract]
pub struct FakeEscrow;

#[contractimpl]
impl FakeEscrow {
    pub fn init(env: Env, data: EscrowData) {
        env.storage().instance().set(&symbol_short!("data"), &data);
    }

    pub fn get(env: Env, _escrow_id: u64) -> EscrowData {
        env.storage()
            .instance()
            .get(&symbol_short!("data"))
            .unwrap()
    }
}

struct Fx {
    env: Env,
    admin: Address,
    client: Address,
    freelancer: Address,
    token: Address,
    dispute: Address,
}

fn setup() -> Fx {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(1_000);
    let admin = Address::generate(&env);
    let client = Address::generate(&env);
    let freelancer = Address::generate(&env);
    let token = env
        .register_stellar_asset_contract_v2(Address::generate(&env))
        .address();
    StellarAssetClient::new(&env, &token).mint(&client, &10_000);
    let dispute = env.register(DisputeContract, (&admin,));
    let mut panel = Vec::new(&env);
    panel.push_back(Address::generate(&env));
    DisputeContractClient::new(&env, &dispute).init(&admin, &panel, &1);
    Fx {
        env,
        admin,
        client,
        freelancer,
        token,
        dispute,
    }
}

impl Fx {
    fn c(&self) -> DisputeContractClient<'_> {
        DisputeContractClient::new(&self.env, &self.dispute)
    }

    fn reason(&self) -> String {
        String::from_str(&self.env, "work not delivered as agreed")
    }

    /// A real escrow whose resolver is `resolver`, frozen by a dispute.
    fn disputed_escrow(&self, resolver: &Address) -> (Address, u64) {
        let escrow = self.env.register(EscrowContract, (&self.admin,));
        let ec = EscrowContractClient::new(&self.env, &escrow);
        ec.init(&self.admin, resolver);
        let mut milestones = Vec::new(&self.env);
        milestones.push_back(Milestone {
            amount: 1_000,
            released: false,
            released_amount: 0,
            deadline: 0,
        });
        let id = ec.create(
            &self.client,
            &self.freelancer,
            &self.token,
            &milestones,
            &10_000,
        );
        ec.fund(&id);
        ec.open_dispute(&id, &self.client);
        (escrow, id)
    }
}

#[test]
fn canonical_escrow_can_raise() {
    let f = setup();
    let (escrow, id) = f.disputed_escrow(&f.dispute);
    let dispute_id = f.c().raise(&id, &escrow, &f.client, &f.reason());
    assert_eq!(f.c().dispute_for(&escrow, &id), dispute_id);
}

#[test]
fn escrow_with_another_resolver_is_rejected() {
    let f = setup();
    let other_resolver = Address::generate(&f.env);
    let (escrow, id) = f.disputed_escrow(&other_resolver);
    let res = f.c().try_raise(&id, &escrow, &f.client, &f.reason());
    assert!(matches!(res, Err(Ok(DisputeError::EscrowRejected))));
    assert!(f.c().try_dispute_for(&escrow, &id).is_err());
}

#[test]
fn contract_without_a_resolver_is_rejected() {
    let f = setup();
    let fake = f.env.register(FakeEscrow, ());
    FakeEscrowClient::new(&f.env, &fake).init(&EscrowData {
        client: f.client.clone(),
        freelancer: f.freelancer.clone(),
        token: f.token.clone(),
        total_amount: 1_000,
        milestones: Vec::new(&f.env),
        status: EscrowStatus::Disputed,
        created_at: 0,
        expiry: 10_000,
    });
    let res = f.c().try_raise(&0, &fake, &f.client, &f.reason());
    assert!(matches!(res, Err(Ok(DisputeError::EscrowRejected))));
    assert!(f.c().try_dispute_for(&fake, &0).is_err());
}
