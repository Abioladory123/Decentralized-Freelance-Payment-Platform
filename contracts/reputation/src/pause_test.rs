//! Admin pause of rating submissions.

#![cfg(test)]

use crate::{Paused, ReputationContract, ReputationContractClient, ReputationError, Unpaused};
use soroban_sdk::{
    testutils::{Address as _, Events as _},
    Address, Env, Event as _,
};

fn setup() -> (Env, Address, Address) {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let id = env.register(ReputationContract, (&admin,));
    ReputationContractClient::new(&env, &id).init(&admin, &Address::generate(&env));
    (env, admin, id)
}

#[test]
fn paused_submit_is_rejected_and_unpause_recovers() {
    let (env, _admin, id) = setup();
    let rep = ReputationContractClient::new(&env, &id);
    let rater = Address::generate(&env);
    let ratee = Address::generate(&env);

    assert!(!rep.is_paused());
    rep.pause();
    assert!(rep.is_paused());
    let res = rep.try_submit(&rater, &ratee, &0, &5);
    assert!(matches!(res, Err(Ok(ReputationError::Paused))));
    // Reads still work.
    rep.escrow_contract();

    rep.unpause();
    assert!(!rep.is_paused());
    let res = rep.try_submit(&rater, &ratee, &0, &5);
    assert!(!matches!(res, Err(Ok(ReputationError::Paused))));
}

#[test]
fn pause_and_unpause_emit_events() {
    let (env, admin, id) = setup();
    let rep = ReputationContractClient::new(&env, &id);

    rep.pause();
    let expected = Paused {
        admin: admin.clone(),
    }
    .to_xdr(&env, &id);
    assert!(env.events().all().events().contains(&expected));

    rep.unpause();
    let expected = Unpaused { admin }.to_xdr(&env, &id);
    assert!(env.events().all().events().contains(&expected));
}

#[test]
#[should_panic]
fn pause_requires_admin_auth() {
    let (env, _admin, id) = setup();
    env.set_auths(&[]);
    ReputationContractClient::new(&env, &id).pause();
}
