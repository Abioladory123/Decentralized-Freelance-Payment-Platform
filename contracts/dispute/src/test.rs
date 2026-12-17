//! Unit tests for the dispute contract.
//!
//! These deploy a real escrow contract so the cross-contract verification and
//! the `escrow.resolve()` call are exercised for real.

#![cfg(test)]

use crate::{
    Approved, ArbitratorAdded, ArbitratorRemoved, DataKey, DisputeContract, DisputeContractClient,
    DisputeError, DisputeStatus, ThresholdUpdated, TTL_EXTEND_TO, TTL_THRESHOLD,
};
use escrow::{EscrowContract, EscrowContractClient, Milestone};
use soroban_sdk::{
    testutils::{storage::Persistent as _, Address as _, Events as _, Ledger},
    token::{Client as TokenClient, StellarAssetClient},
    Address, BytesN, Env, Event as _, String, Vec,
};

struct Fx {
    env: Env,
    escrow: Address,
    dispute: Address,
    admin: Address,
    client: Address,
    freelancer: Address,
    token: Address,
    arbitrators: Vec<Address>,
    threshold: u32,
}

fn milestones(env: &Env, amounts: &[i128]) -> Vec<Milestone> {
    let mut v = Vec::new(env);
    for a in amounts {
        v.push_back(Milestone {
            amount: *a,
            released: false,
            released_amount: 0,
            deadline: 0,
        });
    }
    v
}

fn setup() -> Fx {
    setup_panel(1, 1)
}

fn setup_panel(arbitrator_count: u32, threshold: u32) -> Fx {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(1_000);

    let client = Address::generate(&env);
    let freelancer = Address::generate(&env);
    let token = env
        .register_stellar_asset_contract_v2(Address::generate(&env))
        .address();
    StellarAssetClient::new(&env, &token).mint(&client, &10_000);

    let mut arbitrators = Vec::new(&env);
    for _ in 0..arbitrator_count {
        arbitrators.push_back(Address::generate(&env));
    }
    let admin = Address::generate(&env);

    let escrow = env.register(EscrowContract, (&admin,));
    let dispute = env.register(DisputeContract, (&admin,));

    EscrowContractClient::new(&env, &escrow).init(&admin, &dispute);
    DisputeContractClient::new(&env, &dispute).init(&admin, &arbitrators, &threshold);

    Fx {
        env,
        escrow,
        dispute,
        admin,
        client,
        freelancer,
        token,
        arbitrators,
        threshold,
    }
}

impl Fx {
    fn escrow_client(&self) -> EscrowContractClient<'_> {
        EscrowContractClient::new(&self.env, &self.escrow)
    }
    fn dispute_client(&self) -> DisputeContractClient<'_> {
        DisputeContractClient::new(&self.env, &self.dispute)
    }
    fn arbitrator(&self) -> Address {
        self.arbitrators.get(0).unwrap()
    }
    fn balance(&self, addr: &Address) -> i128 {
        TokenClient::new(&self.env, &self.token).balance(addr)
    }
    fn reason(&self) -> String {
        String::from_str(&self.env, "work not delivered as agreed")
    }

    /// An escrow that has been funded and then frozen by a dispute.
    fn disputed(&self) -> u64 {
        let ec = self.escrow_client();
        let id = ec.create(
            &self.client,
            &self.freelancer,
            &self.token,
            &milestones(&self.env, &[1_000]),
            &10_000,
        );
        ec.fund(&id);
        ec.open_dispute(&id, &self.client);
        id
    }

    /// A funded (not frozen) escrow.
    fn funded(&self) -> u64 {
        let ec = self.escrow_client();
        let id = ec.create(
            &self.client,
            &self.freelancer,
            &self.token,
            &milestones(&self.env, &[1_000]),
            &10_000,
        );
        ec.fund(&id);
        id
    }

    /// Raise a dispute and return its id.
    fn raised(&self) -> (u64, u64) {
        let id = self.disputed();
        let dispute_id =
            self.dispute_client()
                .raise(&id, &self.escrow, &self.client, &self.reason());
        (id, dispute_id)
    }
}

// ---------------------------------------------------------------------------
// init
// ---------------------------------------------------------------------------

#[test]
fn init_twice_is_rejected() {
    let f = setup();
    let res = f
        .dispute_client()
        .try_init(&f.admin, &f.arbitrators, &f.threshold);
    assert!(matches!(res, Err(Ok(DisputeError::AlreadyInitialized))));
}

#[test]
fn init_rejects_a_front_runner() {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let dispute = env.register(DisputeContract, (&admin,));
    let client = DisputeContractClient::new(&env, &dispute);
    let attacker = Address::generate(&env);
    let mut panel = Vec::new(&env);
    panel.push_back(attacker.clone());
    let res = client.try_init(&attacker, &panel, &1);
    assert!(matches!(res, Err(Ok(DisputeError::Unauthorized))));
    // The deployer can still initialize afterwards.
    client.init(&admin, &panel, &1);
}

#[test]
fn init_rejects_empty_panel() {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let dispute = env.register(DisputeContract, (&admin,));
    let res =
        DisputeContractClient::new(&env, &dispute).try_init(&admin, &Vec::<Address>::new(&env), &1);
    assert!(matches!(res, Err(Ok(DisputeError::InvalidPanel))));
}

#[test]
fn init_rejects_duplicate_panel_members() {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let dispute = env.register(DisputeContract, (&admin,));
    let arbitrator = Address::generate(&env);
    let mut panel = Vec::new(&env);
    panel.push_back(arbitrator.clone());
    panel.push_back(arbitrator);

    let res = DisputeContractClient::new(&env, &dispute).try_init(&admin, &panel, &2);
    assert!(matches!(res, Err(Ok(DisputeError::InvalidPanel))));
}

#[test]
fn init_rejects_bad_threshold() {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let dispute = env.register(DisputeContract, (&admin,));
    let advocate = Address::generate(&env);
    let mut panel = Vec::new(&env);
    panel.push_back(advocate);
    // Threshold of 0 and more than the panel size are both invalid.
    for threshold in [0u32, 2] {
        let res = DisputeContractClient::new(&env, &dispute).try_init(&admin, &panel, &threshold);
        assert!(matches!(res, Err(Ok(DisputeError::InvalidThreshold))));
    }
}

#[test]
#[should_panic]
fn init_requires_admin_auth() {
    let env = Env::default();
    let admin = Address::generate(&env);
    let dispute = env.register(DisputeContract, (&admin,));
    let mut panel = Vec::new(&env);
    panel.push_back(Address::generate(&env));
    DisputeContractClient::new(&env, &dispute).init(&admin, &panel, &1);
}

#[test]
fn panel_updates_replace_members_and_invalidate_existing_approvals() {
    let f = setup();
    let (_, dispute_id) = f.raised();
    let old_arbitrator = f.arbitrator();
    f.dispute_client()
        .approve(&dispute_id, &old_arbitrator, &400, &600);

    let new_arbitrator = Address::generate(&f.env);
    let mut panel = Vec::new(&f.env);
    panel.push_back(new_arbitrator.clone());
    f.dispute_client().set_panel(&panel, &1);

    assert_eq!(f.dispute_client().arbitrators(), panel);
    assert_eq!(f.dispute_client().threshold(), 1);
    let res = f.dispute_client().try_arbitrate(&dispute_id, &400, &600);
    assert!(matches!(res, Err(Ok(DisputeError::InsufficientApprovals))));

    f.dispute_client()
        .approve(&dispute_id, &new_arbitrator, &400, &600);
    f.dispute_client().arbitrate(&dispute_id, &400, &600);
}

#[test]
fn panel_update_rejects_duplicate_members_and_invalid_threshold() {
    let f = setup();
    let arbitrator = Address::generate(&f.env);
    let mut duplicate_panel = Vec::new(&f.env);
    duplicate_panel.push_back(arbitrator.clone());
    duplicate_panel.push_back(arbitrator);
    let res = f.dispute_client().try_set_panel(&duplicate_panel, &1);
    assert!(matches!(res, Err(Ok(DisputeError::InvalidPanel))));

    let mut panel = Vec::new(&f.env);
    panel.push_back(Address::generate(&f.env));
    let res = f.dispute_client().try_set_panel(&panel, &0);
    assert!(matches!(res, Err(Ok(DisputeError::InvalidThreshold))));
}

#[test]
fn set_threshold_rejects_values_outside_panel_size() {
    let f = setup();
    for threshold in [0u32, 2] {
        let res = f.dispute_client().try_set_threshold(&threshold);
        assert!(matches!(res, Err(Ok(DisputeError::InvalidThreshold))));
    }
}

#[test]
fn set_threshold_updates_the_configured_value() {
    let f = setup_panel(3, 1);
    f.dispute_client().set_threshold(&2);
    assert_eq!(f.dispute_client().threshold(), 2);
}

#[test]
fn set_threshold_emits_threshold_updated_event() {
    let f = setup_panel(3, 1);
    f.dispute_client().set_threshold(&2);

    // Inspect the log before any further invocation clears it.
    let expected = ThresholdUpdated {
        admin: f.admin.clone(),
        old_threshold: 1,
        new_threshold: 2,
    }
    .to_xdr(&f.env, &f.dispute);
    assert!(
        f.env.events().all().events().contains(&expected),
        "set_threshold must emit threshold_updated"
    );
}

#[test]
fn rejected_set_threshold_emits_no_event() {
    let f = setup();
    let res = f.dispute_client().try_set_threshold(&0);
    assert!(matches!(res, Err(Ok(DisputeError::InvalidThreshold))));
    assert!(f.env.events().all().events().is_empty());
}

#[test]
fn set_panel_before_init_is_rejected() {
    let env = Env::default();
    env.mock_all_auths();
    let dispute = env.register(DisputeContract, (Address::generate(&env),));
    let mut panel = Vec::new(&env);
    panel.push_back(Address::generate(&env));
    let res = DisputeContractClient::new(&env, &dispute).try_set_panel(&panel, &1);
    assert!(matches!(res, Err(Ok(DisputeError::NotInitialized))));
}

#[test]
fn pause_blocks_raising_until_admin_unpauses() {
    let f = setup();
    let escrow_id = f.disputed();
    let dispute_id = f
        .dispute_client()
        .raise(&escrow_id, &f.escrow, &f.client, &f.reason());

    f.dispute_client().pause();
    assert!(f.dispute_client().is_paused());
    assert!(matches!(
        f.dispute_client()
            .try_raise(&escrow_id, &f.escrow, &f.client, &f.reason()),
        Err(Ok(DisputeError::Paused))
    ));
    assert!(matches!(
        f.dispute_client()
            .try_approve(&dispute_id, &f.arbitrator(), &1_000, &0),
        Err(Ok(DisputeError::Paused))
    ));
    assert!(matches!(
        f.dispute_client().try_arbitrate(&dispute_id, &1_000, &0),
        Err(Ok(DisputeError::Paused))
    ));

    f.dispute_client().unpause();
    assert!(!f.dispute_client().is_paused());
    f.dispute_client()
        .approve(&dispute_id, &f.arbitrator(), &1_000, &0);
    f.dispute_client().arbitrate(&dispute_id, &1_000, &0);
    assert_eq!(
        f.dispute_client().get(&dispute_id).status,
        DisputeStatus::Resolved
    );
}

#[test]
#[should_panic]
fn pause_requires_admin_authorization() {
    let f = setup();
    f.env.set_auths(&[]);
    f.dispute_client().pause();
}

// ---------------------------------------------------------------------------
// raise
// ---------------------------------------------------------------------------

#[test]
fn raise_requires_a_disputed_escrow() {
    let f = setup();
    let id = f.funded();
    let res = f
        .dispute_client()
        .try_raise(&id, &f.escrow, &f.client, &f.reason());
    assert!(matches!(res, Err(Ok(DisputeError::EscrowNotDisputed))));
}

#[test]
fn raise_by_stranger_is_rejected() {
    let f = setup();
    let id = f.disputed();
    let stranger = Address::generate(&f.env);
    let res = f
        .dispute_client()
        .try_raise(&id, &f.escrow, &stranger, &f.reason());
    assert!(matches!(res, Err(Ok(DisputeError::Unauthorized))));
}

#[test]
fn raise_twice_for_same_escrow_is_rejected() {
    let f = setup();
    let id = f.disputed();
    f.dispute_client()
        .raise(&id, &f.escrow, &f.client, &f.reason());
    let res = f
        .dispute_client()
        .try_raise(&id, &f.escrow, &f.client, &f.reason());
    assert!(matches!(res, Err(Ok(DisputeError::AlreadyRaised))));
}

#[test]
fn raise_unknown_escrow_is_rejected() {
    let f = setup();
    let res = f
        .dispute_client()
        .try_raise(&999, &f.escrow, &f.client, &f.reason());
    assert!(matches!(res, Err(Ok(DisputeError::EscrowNotFound))));
}

#[test]
fn raise_records_expected_state() {
    let f = setup();
    let (id, dispute_id) = f.raised();

    let d = f.dispute_client().get(&dispute_id);
    assert_eq!(d.status, DisputeStatus::Raised);
    assert_eq!(d.escrow_id, id);
    assert_eq!(d.raised_by, f.client);
    assert_eq!(f.dispute_client().dispute_for(&f.escrow, &id), dispute_id);
}

#[test]
fn two_escrow_contracts_can_each_raise_for_the_same_escrow_id() {
    let f = setup();
    // The first escrow contract raises a dispute for its escrow (id 0).
    let (id, first) = f.raised();

    // A second, unrelated escrow contract — a redeploy, or a staging instance —
    // whose first escrow happens to get the same id.
    let escrow2 = f.env.register(EscrowContract, (&f.arbitrator(),));
    EscrowContractClient::new(&f.env, &escrow2).init(&f.arbitrator(), &f.dispute);
    let ec2 = EscrowContractClient::new(&f.env, &escrow2);
    let id2 = ec2.create(
        &f.client,
        &f.freelancer,
        &f.token,
        &milestones(&f.env, &[1_000]),
        &10_000,
    );
    ec2.fund(&id2);
    ec2.open_dispute(&id2, &f.client);
    assert_eq!(id2, id, "both contracts number their first escrow the same");

    // Must not be blocked by the dispute on the other escrow contract.
    let second = f
        .dispute_client()
        .raise(&id2, &escrow2, &f.client, &f.reason());
    assert_ne!(second, first);

    // Each escrow contract resolves to its own dispute.
    assert_eq!(f.dispute_client().dispute_for(&f.escrow, &id), first);
    assert_eq!(f.dispute_client().dispute_for(&escrow2, &id2), second);
    assert_eq!(f.dispute_client().get(&second).escrow_id, id2);
}

// ---------------------------------------------------------------------------
// approve / arbitrate
// ---------------------------------------------------------------------------

#[test]
fn approve_by_non_panelist_is_rejected() {
    let f = setup();
    let (_, dispute_id) = f.raised();
    let stranger = Address::generate(&f.env);
    let res = f
        .dispute_client()
        .try_approve(&dispute_id, &stranger, &400, &600);
    assert!(matches!(res, Err(Ok(DisputeError::Unauthorized))));
}

#[test]
#[should_panic]
fn approve_requires_arbitrator_auth() {
    // Set up a raised dispute while auths are mocked, then disable mocking so
    // the missing panel authorization must panic.
    let f = setup();
    let (_, dispute_id) = f.raised();
    let arbitrator = f.arbitrator();
    f.env.set_auths(&[]);
    f.dispute_client()
        .approve(&dispute_id, &arbitrator, &400, &600);
}

#[test]
fn arbitrate_without_approvals_is_rejected() {
    let f = setup();
    let (_, dispute_id) = f.raised();
    let res = f.dispute_client().try_arbitrate(&dispute_id, &400, &600);
    assert!(matches!(res, Err(Ok(DisputeError::InsufficientApprovals))));
}

#[test]
fn arbitrate_reaching_threshold_distributes_funds_via_escrow() {
    let f = setup_panel(3, 2);
    let (id, dispute_id) = f.raised();

    // One approval is not enough...
    f.dispute_client()
        .approve(&dispute_id, &f.arbitrators.get(0).unwrap(), &400, &600);
    let res = f.dispute_client().try_arbitrate(&dispute_id, &400, &600);
    assert!(matches!(res, Err(Ok(DisputeError::InsufficientApprovals))));

    // ...a second matching approval reaches the 2-of-3 threshold.
    f.dispute_client()
        .approve(&dispute_id, &f.arbitrators.get(1).unwrap(), &400, &600);
    f.dispute_client().arbitrate(&dispute_id, &400, &600);

    assert_eq!(
        f.dispute_client().get(&dispute_id).status,
        DisputeStatus::Resolved
    );
    assert_eq!(f.balance(&f.client), 9_000 + 400);
    assert_eq!(f.balance(&f.freelancer), 600);
    assert_eq!(f.balance(&f.escrow), 0);
    assert_eq!(
        f.escrow_client().get(&id).status,
        escrow::EscrowStatus::Completed
    );
}

#[test]
fn first_approval_moves_dispute_to_under_review() {
    let f = setup_panel(3, 2);
    let (_, dispute_id) = f.raised();
    assert_eq!(
        f.dispute_client().get(&dispute_id).status,
        DisputeStatus::Raised
    );

    f.dispute_client()
        .approve(&dispute_id, &f.arbitrators.get(0).unwrap(), &400, &600);
    assert_eq!(
        f.dispute_client().get(&dispute_id).status,
        DisputeStatus::UnderReview
    );

    // A second approval keeps it UnderReview and is still accepted.
    f.dispute_client()
        .approve(&dispute_id, &f.arbitrators.get(1).unwrap(), &400, &600);
    assert_eq!(
        f.dispute_client().get(&dispute_id).status,
        DisputeStatus::UnderReview
    );
}

#[test]
fn rejected_approval_leaves_dispute_raised() {
    let f = setup_panel(3, 2);
    let (_, dispute_id) = f.raised();
    let outsider = Address::generate(&f.env);
    let res = f
        .dispute_client()
        .try_approve(&dispute_id, &outsider, &400, &600);
    assert!(matches!(res, Err(Ok(DisputeError::Unauthorized))));
    assert_eq!(
        f.dispute_client().get(&dispute_id).status,
        DisputeStatus::Raised
    );
}

#[test]
fn arbitrate_resolves_an_under_review_dispute_and_blocks_further_approvals() {
    let f = setup();
    let (_, dispute_id) = f.raised();
    f.dispute_client()
        .approve(&dispute_id, &f.arbitrator(), &400, &600);
    assert_eq!(
        f.dispute_client().get(&dispute_id).status,
        DisputeStatus::UnderReview
    );

    f.dispute_client().arbitrate(&dispute_id, &400, &600);
    assert_eq!(
        f.dispute_client().get(&dispute_id).status,
        DisputeStatus::Resolved
    );

    let res = f
        .dispute_client()
        .try_approve(&dispute_id, &f.arbitrator(), &400, &600);
    assert!(matches!(res, Err(Ok(DisputeError::InvalidStatus))));
}

#[test]
fn arbitrate_ignores_approvals_for_a_different_split() {
    let f = setup_panel(3, 2);
    let (_, dispute_id) = f.raised();
    f.dispute_client()
        .approve(&dispute_id, &f.arbitrators.get(0).unwrap(), &1_000, &0);
    f.dispute_client()
        .approve(&dispute_id, &f.arbitrators.get(1).unwrap(), &0, &1_000);

    // Each arbitrator approved a *different* split, so nobody has approved
    // (400, 600).
    let res = f.dispute_client().try_arbitrate(&dispute_id, &400, &600);
    assert!(matches!(res, Err(Ok(DisputeError::InsufficientApprovals))));
}

#[test]
fn raise_rejects_blank_or_oversized_reasons() {
    let f = setup();
    let id = f.disputed();
    let too_long = [b'a'; 1_001];
    let too_long = core::str::from_utf8(&too_long).unwrap();
    for text in ["", " \t\r\n ", too_long] {
        let reason = String::from_str(&f.env, text);
        let res = f
            .dispute_client()
            .try_raise(&id, &f.escrow, &f.client, &reason);
        assert!(matches!(res, Err(Ok(DisputeError::InvalidReason))));
    }
    // Exactly at the cap is accepted.
    let reason = String::from_str(&f.env, &too_long[..1_000]);
    f.dispute_client().raise(&id, &f.escrow, &f.client, &reason);
}

#[test]
fn approve_rejects_shares_that_do_not_match_the_balance() {
    let f = setup();
    let (_, dispute_id) = f.raised();
    let arbitrator = f.arbitrator();
    // 1000 is held in escrow: short, over, and negative splits are all refused.
    for (client_share, freelancer_share) in [(400, 400), (600, 600), (-1, 1_001)] {
        let res = f.dispute_client().try_approve(
            &dispute_id,
            &arbitrator,
            &client_share,
            &freelancer_share,
        );
        assert!(matches!(res, Err(Ok(DisputeError::InvalidShares))));
    }
    let res = f
        .dispute_client()
        .try_approve(&dispute_id, &arbitrator, &i128::MAX, &1);
    assert!(matches!(res, Err(Ok(DisputeError::Overflow))));

    assert_eq!(
        f.dispute_client().get(&dispute_id).status,
        DisputeStatus::Raised
    );
    assert_eq!(f.balance(&f.escrow), 1_000);
}

#[test]
fn arbitrate_twice_is_rejected() {
    let f = setup();
    let (_, dispute_id) = f.raised();
    f.dispute_client()
        .approve(&dispute_id, &f.arbitrator(), &1_000, &0);
    f.dispute_client().arbitrate(&dispute_id, &1_000, &0);
    let res = f.dispute_client().try_arbitrate(&dispute_id, &1_000, &0);
    assert!(matches!(res, Err(Ok(DisputeError::InvalidStatus))));
}

// ---------------------------------------------------------------------------
// views
// ---------------------------------------------------------------------------

#[test]
fn panel_and_threshold_are_readable() {
    let f = setup_panel(3, 2);
    assert_eq!(f.dispute_client().threshold(), 2);
    assert_eq!(f.dispute_client().arbitrators(), f.arbitrators);
}

#[test]
#[should_panic]
fn set_panel_requires_admin_auth() {
    let f = setup();
    let mut panel = Vec::new(&f.env);
    panel.push_back(Address::generate(&f.env));
    f.env.set_auths(&[]);
    f.dispute_client().set_panel(&panel, &1);
}

#[test]
fn dispute_for_an_escrow_without_a_dispute_is_not_found() {
    let f = setup();
    f.disputed(); // frozen, but never raised
    let res = f.dispute_client().try_dispute_for(&f.escrow, &0);
    assert!(matches!(res, Err(Ok(DisputeError::NotFound))));
}

// ---------------------------------------------------------------------------
// staged panel changes (admin-only, no member signatures)
// ---------------------------------------------------------------------------

#[test]
fn set_panel_needs_only_admin_auth() {
    use soroban_sdk::{testutils::MockAuth, testutils::MockAuthInvoke, IntoVal};

    let f = setup();
    let mut panel = Vec::new(&f.env);
    panel.push_back(Address::generate(&f.env));
    panel.push_back(Address::generate(&f.env));

    // Only the admin signs; the incoming members never do.
    f.env.set_auths(&[]);
    f.dispute_client()
        .mock_auths(&[MockAuth {
            address: &f.admin,
            invoke: &MockAuthInvoke {
                contract: &f.dispute,
                fn_name: "set_panel",
                args: (panel.clone(), 2u32).into_val(&f.env),
                sub_invokes: &[],
            },
        }])
        .set_panel(&panel, &2);
    assert_eq!(f.dispute_client().arbitrators(), panel);
    assert_eq!(f.dispute_client().threshold(), 2);
}

#[test]
fn add_arbitrator_grows_panel_and_emits_event() {
    let f = setup();
    let new_member = Address::generate(&f.env);
    f.dispute_client().add_arbitrator(&new_member);
    // Inspect the log before any further invocation clears it.
    let events = f.env.events().all();

    let panel = f.dispute_client().arbitrators();
    assert_eq!(panel.len(), 2);
    assert!(panel.contains(&new_member));
    assert_eq!(f.dispute_client().threshold(), 1);

    let expected = ArbitratorAdded {
        admin: f.admin.clone(),
        arbitrator: new_member,
        panel_size: 2,
    }
    .to_xdr(&f.env, &f.dispute);
    assert!(events.events().contains(&expected));
}

#[test]
fn add_arbitrator_rejects_existing_member() {
    let f = setup();
    let res = f.dispute_client().try_add_arbitrator(&f.arbitrator());
    assert!(matches!(res, Err(Ok(DisputeError::ArbitratorExists))));
}

#[test]
fn add_arbitrator_keeps_existing_votes() {
    let f = setup_panel(2, 2);
    let (_, dispute_id) = f.raised();
    let a = f.arbitrators.get(0).unwrap();
    let b = f.arbitrators.get(1).unwrap();
    f.dispute_client().approve(&dispute_id, &a, &400, &600);

    f.dispute_client()
        .add_arbitrator(&Address::generate(&f.env));

    f.dispute_client().approve(&dispute_id, &b, &400, &600);
    f.dispute_client().arbitrate(&dispute_id, &400, &600);
}

#[test]
fn remove_arbitrator_shrinks_panel_and_emits_event() {
    let f = setup_panel(3, 2);
    let removed = f.arbitrators.get(2).unwrap();
    f.dispute_client().remove_arbitrator(&removed);
    // Inspect the log before any further invocation clears it.
    let events = f.env.events().all();

    let panel = f.dispute_client().arbitrators();
    assert_eq!(panel.len(), 2);
    assert!(!panel.contains(&removed));

    let expected = ArbitratorRemoved {
        admin: f.admin.clone(),
        arbitrator: removed,
        panel_size: 2,
    }
    .to_xdr(&f.env, &f.dispute);
    assert!(events.events().contains(&expected));
}

#[test]
fn remove_arbitrator_rejects_unknown_member() {
    let f = setup_panel(2, 1);
    let res = f
        .dispute_client()
        .try_remove_arbitrator(&Address::generate(&f.env));
    assert!(matches!(res, Err(Ok(DisputeError::ArbitratorNotFound))));
}

#[test]
fn remove_arbitrator_cannot_drop_panel_below_threshold() {
    let f = setup_panel(2, 2);
    let res = f.dispute_client().try_remove_arbitrator(&f.arbitrator());
    assert!(matches!(res, Err(Ok(DisputeError::InvalidThreshold))));

    // Lowering the threshold first makes the removal legal.
    f.dispute_client().set_threshold(&1);
    f.dispute_client().remove_arbitrator(&f.arbitrator());
    assert_eq!(f.dispute_client().arbitrators().len(), 1);
}

#[test]
fn remove_arbitrator_cannot_empty_the_panel() {
    let f = setup();
    let res = f.dispute_client().try_remove_arbitrator(&f.arbitrator());
    assert!(matches!(res, Err(Ok(DisputeError::InvalidPanel))));
}

#[test]
fn removing_an_arbitrator_invalidates_votes_and_blocks_revival() {
    let f = setup_panel(3, 2);
    let (_, dispute_id) = f.raised();
    let a = f.arbitrators.get(0).unwrap();
    let b = f.arbitrators.get(1).unwrap();
    let c = f.arbitrators.get(2).unwrap();
    f.dispute_client().approve(&dispute_id, &a, &400, &600);
    f.dispute_client().approve(&dispute_id, &b, &400, &600);

    f.dispute_client().remove_arbitrator(&a);
    let res = f.dispute_client().try_arbitrate(&dispute_id, &400, &600);
    assert!(matches!(res, Err(Ok(DisputeError::InsufficientApprovals))));

    // The removed member cannot vote any more.
    let res = f.dispute_client().try_approve(&dispute_id, &a, &400, &600);
    assert!(matches!(res, Err(Ok(DisputeError::Unauthorized))));

    // Re-adding does not revive the old vote; remaining members re-approve.
    f.dispute_client().add_arbitrator(&a);
    let res = f.dispute_client().try_arbitrate(&dispute_id, &400, &600);
    assert!(matches!(res, Err(Ok(DisputeError::InsufficientApprovals))));
    f.dispute_client().approve(&dispute_id, &b, &400, &600);
    f.dispute_client().approve(&dispute_id, &c, &400, &600);
    f.dispute_client().arbitrate(&dispute_id, &400, &600);
}

#[test]
#[should_panic]
fn add_arbitrator_requires_admin_auth() {
    let f = setup();
    f.env.set_auths(&[]);
    f.dispute_client()
        .add_arbitrator(&Address::generate(&f.env));
}

#[test]
#[should_panic]
fn remove_arbitrator_requires_admin_auth() {
    let f = setup_panel(2, 1);
    f.env.set_auths(&[]);
    f.dispute_client().remove_arbitrator(&f.arbitrator());
}

#[test]
fn staged_panel_changes_before_init_are_rejected() {
    let env = Env::default();
    env.mock_all_auths();
    let dispute = env.register(DisputeContract, (Address::generate(&env),));
    let client = DisputeContractClient::new(&env, &dispute);
    let who = Address::generate(&env);
    assert!(matches!(
        client.try_add_arbitrator(&who),
        Err(Ok(DisputeError::NotInitialized))
    ));
    assert!(matches!(
        client.try_remove_arbitrator(&who),
        Err(Ok(DisputeError::NotInitialized))
    ));
}

#[test]
fn panel_version_tracks_set_panel_and_removal() {
    let f = setup_panel(2, 1);
    // The panel configured in `init` is version 0; replacements bump it.
    assert_eq!(f.dispute_client().panel_version(), 0);

    let mut new_panel = Vec::new(&f.env);
    new_panel.push_back(Address::generate(&f.env));
    f.dispute_client().set_panel(&new_panel, &1);
    assert_eq!(f.dispute_client().panel_version(), 1);

    let extra = Address::generate(&f.env);
    f.dispute_client().add_arbitrator(&extra);
    // Adding a member leaves existing votes valid, so it does not rotate.
    assert_eq!(f.dispute_client().panel_version(), 1);

    f.dispute_client().remove_arbitrator(&extra);
    assert_eq!(f.dispute_client().panel_version(), 2);
}

#[test]
fn panel_version_before_init_is_rejected() {
    let env = Env::default();
    let dispute = env.register(DisputeContract, (Address::generate(&env),));
    let res = DisputeContractClient::new(&env, &dispute).try_panel_version();
    assert!(matches!(res, Err(Ok(DisputeError::NotInitialized))));
}

#[test]
fn approved_event_carries_escrow_panel_version_and_shares() {
    let f = setup_panel(2, 1);
    let (escrow_id, dispute_id) = f.raised();
    let arbitrator = f.arbitrator();
    f.dispute_client()
        .approve(&dispute_id, &arbitrator, &400, &600);

    let expected = Approved {
        dispute_id,
        escrow_id,
        arbitrator,
        panel_version: 0,
        client_share: 400,
        freelancer_share: 600,
    }
    .to_xdr(&f.env, &f.dispute);
    assert!(f.env.events().all().events().contains(&expected));
}

#[test]
fn approval_after_panel_rotation_uses_new_panel_version() {
    let f = setup_panel(2, 1);
    let (escrow_id, dispute_id) = f.raised();
    let old_arbitrator = f.arbitrator();
    let new_arbitrator = Address::generate(&f.env);
    f.dispute_client()
        .approve(&dispute_id, &old_arbitrator, &400, &600);

    let mut new_panel = Vec::new(&f.env);
    new_panel.push_back(new_arbitrator.clone());
    f.dispute_client().set_panel(&new_panel, &1);

    // The vote from panel v1 no longer counts toward the threshold.
    let res = f.dispute_client().try_arbitrate(&dispute_id, &400, &600);
    assert!(matches!(res, Err(Ok(DisputeError::InsufficientApprovals))));

    f.dispute_client()
        .approve(&dispute_id, &new_arbitrator, &400, &600);
    let expected = Approved {
        dispute_id,
        escrow_id,
        arbitrator: new_arbitrator,
        panel_version: 1,
        client_share: 400,
        freelancer_share: 600,
    }
    .to_xdr(&f.env, &f.dispute);
    assert!(f.env.events().all().events().contains(&expected));
    f.dispute_client().arbitrate(&dispute_id, &400, &600);
    assert_eq!(
        f.escrow_client().get(&escrow_id).status,
        escrow::EscrowStatus::Completed
    );
}

#[test]
fn votes_and_rulings_are_refused_after_a_timeout_refund() {
    let f = setup();
    let (escrow_id, dispute_id) = f.raised();
    let deadline = f.escrow_client().dispute_deadline(&escrow_id);
    f.env.ledger().set_timestamp(deadline + 1);
    f.escrow_client().reclaim_after_dispute_timeout(&escrow_id);

    let vote = f
        .dispute_client()
        .try_approve(&dispute_id, &f.arbitrator(), &1_000, &0);
    assert!(matches!(vote, Err(Ok(DisputeError::EscrowNotDisputed))));
    let ruling = f.dispute_client().try_arbitrate(&dispute_id, &1_000, &0);
    assert!(matches!(ruling, Err(Ok(DisputeError::EscrowNotDisputed))));
}

#[test]
fn dispute_for_extends_the_lookup_ttl() {
    use crate::DataKey;
    use soroban_sdk::testutils::storage::Persistent as _;

    let f = setup();
    let (escrow_id, dispute_id) = f.raised();
    // Age the entry below the 30 day threshold.
    f.env
        .ledger()
        .with_mut(|ledger| ledger.sequence_number += 70 * 17_280);

    assert_eq!(
        f.dispute_client().dispute_for(&f.escrow, &escrow_id),
        dispute_id
    );
    let key = DataKey::EscrowDispute(f.escrow.clone(), escrow_id);
    let ttl = f
        .env
        .as_contract(&f.dispute, || f.env.storage().persistent().get_ttl(&key));
    assert_eq!(ttl, 90 * 17_280);
}

// ---------------------------------------------------------------------------
// set_code (upgradeability)
// ---------------------------------------------------------------------------

#[test]
fn set_code_before_init_is_rejected() {
    let env = Env::default();
    env.mock_all_auths();
    let dispute = env.register(DisputeContract, (Address::generate(&env),));
    let hash = BytesN::from_array(&env, &[7u8; 32]);
    let res = DisputeContractClient::new(&env, &dispute).try_set_code(&hash);
    assert!(matches!(res, Err(Ok(DisputeError::NotInitialized))));
}

#[test]
#[should_panic]
fn set_code_requires_admin_auth() {
    let f = setup();
    f.env.set_auths(&[]);
    f.dispute_client()
        .set_code(&BytesN::from_array(&f.env, &[7u8; 32]));
}

proptest::proptest! {
    #![proptest_config(proptest::test_runner::Config::with_cases(10_000))]

    #[test]
    fn dispute_split_conserves_the_remaining_balance(
        balance in 1i128..=i128::MAX,
        seed in proptest::prelude::any::<u128>(),
        client_share in 0i128..=i128::MAX,
        freelancer_share in 0i128..=i128::MAX,
    ) {
        use escrow::{validate_resolution_split, EscrowError};

        let valid_client = (seed % (balance as u128 + 1)) as i128;
        let valid_freelancer = balance - valid_client;
        proptest::prop_assert_eq!(
            validate_resolution_split(balance, valid_client, valid_freelancer),
            Ok(())
        );

        // Widen the oracle so two positive i128 shares can never overflow it.
        let proposed_total = client_share as u128 + freelancer_share as u128;
        let expected = if proposed_total == balance as u128 {
            Ok(())
        } else if proposed_total > i128::MAX as u128 {
            Err(EscrowError::Overflow)
        } else {
            Err(EscrowError::InvalidShares)
        };
        proptest::prop_assert_eq!(
            validate_resolution_split(balance, client_share, freelancer_share),
            expected
        );
        proptest::prop_assert_eq!(
            validate_resolution_split(balance, valid_client, -1),
            Err(EscrowError::InvalidShares)
        );
    }
}

// ---------------------------------------------------------------------------
// persistent entry TTL and archival behavior
// ---------------------------------------------------------------------------
// The test host restores/keeps expired persistent entries rather than evicting
// them, so actual archival is simulated by removing a persistent key. TTL
// refresh itself is tested by advancing the ledger sequence until an entry is
// below the refresh threshold but still live (the same approach as escrow's
// dispute-deadline TTL tests).

/// TTL of `key` in the dispute contract's persistent storage.
fn persistent_ttl(f: &Fx, key: &DataKey) -> u32 {
    f.env
        .as_contract(&f.dispute, || f.env.storage().persistent().get_ttl(key))
}

/// Move the ledger forward until `key`'s TTL sits below the refresh threshold,
/// leaving it still live. Returns the reduced TTL.
fn age_below_ttl_threshold(f: &Fx, key: &DataKey) -> u32 {
    let ttl = persistent_ttl(f, key);
    assert!(ttl > TTL_THRESHOLD, "entry should start with TTL headroom");
    let seq = f.env.ledger().sequence();
    f.env
        .ledger()
        .set_sequence_number(seq + (ttl - TTL_THRESHOLD) + 1);
    let low = persistent_ttl(f, key);
    assert!(low < TTL_THRESHOLD, "entry should now need a refresh");
    low
}

/// Simulate an archived/missing persistent entry.
fn remove_persistent(f: &Fx, key: &DataKey) {
    f.env
        .as_contract(&f.dispute, || f.env.storage().persistent().remove(key));
}

fn assert_ttl_refreshed(renewed: u32, previous: u32) {
    assert!(
        renewed > previous,
        "read/write should extend the TTL, not leave it stale"
    );
    assert!(renewed >= TTL_THRESHOLD);
    assert!(renewed <= TTL_EXTEND_TO);
}

#[test]
fn raise_sets_ttl_on_dispute_and_escrow_mapping() {
    let f = setup();
    let (escrow_id, dispute_id) = f.raised();

    let dispute_ttl = persistent_ttl(&f, &DataKey::Dispute(dispute_id));
    assert!(dispute_ttl >= TTL_THRESHOLD);
    assert!(dispute_ttl <= TTL_EXTEND_TO);

    let mapping_ttl = persistent_ttl(&f, &DataKey::EscrowDispute(f.escrow.clone(), escrow_id));
    assert!(mapping_ttl >= TTL_THRESHOLD);
    assert!(mapping_ttl <= TTL_EXTEND_TO);
}

#[test]
fn get_extends_dispute_ttl_when_read_below_threshold() {
    let f = setup();
    let (escrow_id, dispute_id) = f.raised();
    let key = DataKey::Dispute(dispute_id);

    let low = age_below_ttl_threshold(&f, &key);
    let dispute = f.dispute_client().get(&dispute_id);
    assert_eq!(dispute.escrow_id, escrow_id);
    assert_ttl_refreshed(persistent_ttl(&f, &key), low);
}

#[test]
fn dispute_for_extends_mapping_ttl_when_read_below_threshold() {
    let f = setup();
    let (escrow_id, dispute_id) = f.raised();
    let key = DataKey::EscrowDispute(f.escrow.clone(), escrow_id);

    let low = age_below_ttl_threshold(&f, &key);
    let found = f.dispute_client().dispute_for(&f.escrow, &escrow_id);
    assert_eq!(found, dispute_id);
    assert_ttl_refreshed(persistent_ttl(&f, &key), low);
}

#[test]
fn approve_sets_and_refreshes_approval_ttl() {
    let f = setup_panel(2, 1);
    let (_, dispute_id) = f.raised();
    let arbitrator = f.arbitrator();
    let key = DataKey::Approval(dispute_id, 0, arbitrator.clone());

    f.dispute_client()
        .approve(&dispute_id, &arbitrator, &400, &600);
    let initial = persistent_ttl(&f, &key);
    assert!(initial >= TTL_THRESHOLD);
    assert!(initial <= TTL_EXTEND_TO);

    let low = age_below_ttl_threshold(&f, &key);
    // Re-approving is a write to the same approval key and must refresh it.
    f.dispute_client()
        .approve(&dispute_id, &arbitrator, &500, &500);
    assert_ttl_refreshed(persistent_ttl(&f, &key), low);
}

#[test]
fn arbitrate_extends_approval_ttl_before_counting_it() {
    let f = setup();
    let (escrow_id, dispute_id) = f.raised();
    let arbitrator = f.arbitrator();
    f.dispute_client()
        .approve(&dispute_id, &arbitrator, &400, &600);
    let key = DataKey::Approval(dispute_id, 0, arbitrator);

    let low = age_below_ttl_threshold(&f, &key);
    f.dispute_client().arbitrate(&dispute_id, &400, &600);
    assert_eq!(
        f.escrow_client().get(&escrow_id).status,
        escrow::EscrowStatus::Completed
    );
    assert_ttl_refreshed(persistent_ttl(&f, &key), low);
}

#[test]
fn duplicate_raise_still_blocks_mapping_below_threshold_and_lookup_refreshes_it() {
    let f = setup();
    let (escrow_id, dispute_id) = f.raised();
    let key = DataKey::EscrowDispute(f.escrow.clone(), escrow_id);
    let low = age_below_ttl_threshold(&f, &key);

    // The guard still sees the live entry below the refresh threshold. The
    // failed call rolls back, so its TTL is unchanged.
    let res = f
        .dispute_client()
        .try_raise(&escrow_id, &f.escrow, &f.client, &f.reason());
    assert!(matches!(res, Err(Ok(DisputeError::AlreadyRaised))));
    assert_eq!(persistent_ttl(&f, &key), low);

    // A successful lookup refreshes the mapping.
    assert_eq!(
        f.dispute_client().dispute_for(&f.escrow, &escrow_id),
        dispute_id
    );
    assert_ttl_refreshed(persistent_ttl(&f, &key), low);
}

#[test]
fn archived_entries_return_errors_without_panicking() {
    let f = setup_panel(2, 1);
    let (escrow_id, dispute_id) = f.raised();
    let arbitrator = f.arbitrator();
    f.dispute_client()
        .approve(&dispute_id, &arbitrator, &400, &600);

    // Missing mapping: lookup returns NotFound, not a trap.
    remove_persistent(&f, &DataKey::EscrowDispute(f.escrow.clone(), escrow_id));
    let res = f.dispute_client().try_dispute_for(&f.escrow, &escrow_id);
    assert!(matches!(res, Err(Ok(DisputeError::NotFound))));

    // Missing approval: arbitrate sees no vote instead of panicking.
    remove_persistent(&f, &DataKey::Approval(dispute_id, 0, arbitrator.clone()));
    let res = f.dispute_client().try_arbitrate(&dispute_id, &400, &600);
    assert!(matches!(res, Err(Ok(DisputeError::InsufficientApprovals))));

    // Missing dispute data: all paths that load it return NotFound.
    remove_persistent(&f, &DataKey::Dispute(dispute_id));
    let res = f.dispute_client().try_get(&dispute_id);
    assert!(matches!(res, Err(Ok(DisputeError::NotFound))));
    let res = f.dispute_client().try_arbitrate(&dispute_id, &400, &600);
    assert!(matches!(res, Err(Ok(DisputeError::NotFound))));
    let res = f
        .dispute_client()
        .try_approve(&dispute_id, &arbitrator, &400, &600);
    assert!(matches!(res, Err(Ok(DisputeError::NotFound))));
}

#[test]
fn split_validation_handles_i128_boundaries() {
    use escrow::{validate_resolution_split, EscrowError};

    assert_eq!(validate_resolution_split(i128::MAX, i128::MAX, 0), Ok(()));
    assert_eq!(
        validate_resolution_split(i128::MAX, i128::MAX - 1, 0),
        Err(EscrowError::InvalidShares)
    );
    assert_eq!(
        validate_resolution_split(i128::MAX, i128::MAX, 1),
        Err(EscrowError::Overflow)
    );
}
