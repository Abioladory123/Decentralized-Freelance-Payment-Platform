//! Settlement history, stalled disputes and hostile token behaviour.

#![cfg(test)]

use crate::{
    EscrowContract, EscrowContractClient, EscrowError, EscrowStatus, Milestone, MilestoneSettled,
    STALLED_DISPUTE_GRACE_SECONDS,
};
use soroban_sdk::{
    contract, contractimpl, contracttype,
    testutils::{Address as _, Events as _, Ledger},
    token::{Client as TokenClient, StellarAssetClient},
    Address, Env, Event as _, Vec,
};

struct Fx {
    env: Env,
    escrow: Address,
    client: Address,
    freelancer: Address,
    token: Address,
}

fn setup() -> Fx {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(1_000);
    let client = Address::generate(&env);
    let freelancer = Address::generate(&env);
    let token = env
        .register_stellar_asset_contract_v2(Address::generate(&env))
        .address();
    StellarAssetClient::new(&env, &token).mint(&client, &10_000);
    let admin = Address::generate(&env);
    let escrow = env.register(EscrowContract, (&admin,));
    EscrowContractClient::new(&env, &escrow).init(&admin, &Address::generate(&env));
    Fx {
        env,
        escrow,
        client,
        freelancer,
        token,
    }
}

impl Fx {
    fn c(&self) -> EscrowContractClient<'_> {
        EscrowContractClient::new(&self.env, &self.escrow)
    }

    /// An unfunded two milestone escrow of 400 and 600 in `token`.
    fn created(&self, token: &Address) -> u64 {
        let mut milestones = Vec::new(&self.env);
        for amount in [400, 600] {
            milestones.push_back(Milestone {
                amount,
                released: false,
                released_amount: 0,
                deadline: 0,
            });
        }
        self.c()
            .create(&self.client, &self.freelancer, token, &milestones, &10_000)
    }

    fn funded(&self) -> u64 {
        let id = self.created(&self.token);
        self.c().fund(&id);
        id
    }
}

#[test]
fn resolve_reports_what_each_milestone_had_already_paid() {
    let f = setup();
    let id = f.funded();
    f.c().release_partial(&id, &0, &150);
    f.c().open_dispute(&id, &f.client);
    f.c().resolve(&id, &500, &350);

    let events = f.env.events().all();
    for (index, released_before, settled) in [(0, 150, 250), (1, 0, 600)] {
        let expected = MilestoneSettled {
            escrow_id: id,
            index,
            released_before,
            settled,
        }
        .to_xdr(&f.env, &f.escrow);
        assert!(events.events().contains(&expected));
    }
}

#[test]
fn freelancer_splits_a_stalled_dispute_once_after_the_grace_period() {
    let f = setup();
    let id = f.funded();
    f.c().open_dispute(&id, &f.client);
    let claimable_after = f.c().dispute_deadline(&id) + STALLED_DISPUTE_GRACE_SECONDS;

    f.env.ledger().set_timestamp(claimable_after);
    let res = f.c().try_claim_stalled_dispute(&id);
    assert!(matches!(
        res,
        Err(Ok(EscrowError::DisputeTimeoutNotReached))
    ));

    f.env.ledger().set_timestamp(claimable_after + 1);
    f.c().claim_stalled_dispute(&id);
    let token = TokenClient::new(&f.env, &f.token);
    assert_eq!(token.balance(&f.freelancer), 500);
    assert_eq!(token.balance(&f.client), 9_500);
    assert_eq!(token.balance(&f.escrow), 0);
    assert_eq!(f.c().get(&id).status, EscrowStatus::Completed);

    // Neither a late ruling nor the client reclaim can pay a second time.
    assert!(f.c().try_claim_stalled_dispute(&id).is_err());
    assert!(f.c().try_reclaim_after_dispute_timeout(&id).is_err());
    assert!(f.c().try_resolve(&id, &500, &500).is_err());
}

// ---------------------------------------------------------------------------
// hostile tokens
// ---------------------------------------------------------------------------

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Behaviour {
    Honest,
    Refuse,
    TakeFee,
    Reenter,
}

#[contracttype]
pub enum TokenKey {
    Behaviour,
    Target,
    Balance(Address),
}

#[contract]
pub struct HostileToken;

#[contractimpl]
impl HostileToken {
    pub fn arm(env: Env, behaviour: Behaviour, escrow: Address, escrow_id: u64) {
        env.storage()
            .instance()
            .set(&TokenKey::Behaviour, &behaviour);
        env.storage()
            .instance()
            .set(&TokenKey::Target, &(escrow, escrow_id));
    }

    pub fn mint(env: Env, to: Address, amount: i128) {
        env.storage()
            .persistent()
            .set(&TokenKey::Balance(to), &amount);
    }

    pub fn balance(env: Env, id: Address) -> i128 {
        env.storage()
            .persistent()
            .get(&TokenKey::Balance(id))
            .unwrap_or(0)
    }

    pub fn transfer(env: Env, from: Address, to: Address, amount: i128) {
        let behaviour: Behaviour = env
            .storage()
            .instance()
            .get(&TokenKey::Behaviour)
            .unwrap_or(Behaviour::Honest);
        let mut received = amount;
        match behaviour {
            Behaviour::Honest => {}
            Behaviour::Refuse => panic!("transfer refused"),
            Behaviour::TakeFee => received -= 1,
            Behaviour::Reenter => {
                let (escrow, id): (Address, u64) =
                    env.storage().instance().get(&TokenKey::Target).unwrap();
                EscrowContractClient::new(&env, &escrow).release_milestone(&id, &1);
            }
        }
        let sent = Self::balance(env.clone(), from.clone()) - amount;
        Self::mint(env.clone(), from, sent);
        let held = Self::balance(env.clone(), to.clone()) + received;
        Self::mint(env, to, held);
    }
}

/// An escrow created on a hostile token that starts out behaving.
fn hostile(f: &Fx) -> (HostileTokenClient<'_>, u64) {
    let address = f.env.register(HostileToken, ());
    let token = HostileTokenClient::new(&f.env, &address);
    token.mint(&f.client, &1_000);
    (token, f.created(&address))
}

#[test]
fn a_refused_transfer_leaves_the_escrow_unfunded() {
    let f = setup();
    let (token, id) = hostile(&f);
    token.arm(&Behaviour::Refuse, &f.escrow, &id);

    assert!(f.c().try_fund(&id).is_err());
    assert_eq!(f.c().get(&id).status, EscrowStatus::Created);
}

#[test]
fn a_fee_on_transfer_token_cannot_fund() {
    let f = setup();
    let (token, id) = hostile(&f);
    token.arm(&Behaviour::TakeFee, &f.escrow, &id);

    let res = f.c().try_fund(&id);
    assert!(matches!(res, Err(Ok(EscrowError::UnsupportedToken))));
    assert_eq!(f.c().get(&id).status, EscrowStatus::Created);
    assert_eq!(token.balance(&f.client), 1_000);
}

#[test]
fn a_reentrant_token_cannot_release_twice() {
    let f = setup();
    let (token, id) = hostile(&f);
    f.c().fund(&id);
    token.arm(&Behaviour::Reenter, &f.escrow, &id);

    assert!(f.c().try_release_milestone(&id, &0).is_err());
    let data = f.c().get(&id);
    assert!(!data.milestones.get(0).unwrap().released);
    assert!(!data.milestones.get(1).unwrap().released);
    assert_eq!(token.balance(&f.freelancer), 0);
}

#[test]
fn reclaim_records_how_much_went_back_to_the_client() {
    let f = setup();
    let mut milestones = Vec::new(&f.env);
    for amount in [400, 600] {
        milestones.push_back(Milestone {
            amount,
            released: false,
            released_amount: 0,
            deadline: 2_000,
        });
    }
    let id = f
        .c()
        .create(&f.client, &f.freelancer, &f.token, &milestones, &10_000);
    f.c().fund(&id);
    f.c().release_partial(&id, &0, &150);
    f.env.ledger().set_timestamp(2_001);

    f.c().reclaim_milestone(&id, &0);
    f.c().reclaim_milestone(&id, &1);

    // Both settle in full on chain, but the refunded part is recorded.
    assert_eq!(
        f.c().get(&id).milestones.get(0).unwrap().released_amount,
        400
    );
    assert_eq!(f.c().refunded_amount(&id, &0), 250);
    assert_eq!(f.c().refunded_amount(&id, &1), 600);
    let token = TokenClient::new(&f.env, &f.token);
    assert_eq!(token.balance(&f.freelancer), 150);
    assert_eq!(token.balance(&f.client), 9_850);
}

#[test]
fn a_released_milestone_has_no_refund() {
    let f = setup();
    let id = f.funded();
    f.c().release_milestone(&id, &0);
    assert_eq!(f.c().refunded_amount(&id, &0), 0);
    assert_eq!(f.c().refunded_amount(&id, &1), 0);
}
