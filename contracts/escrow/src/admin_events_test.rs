//! Events for the admin pause switch.

#![cfg(test)]

use crate::{EscrowContract, EscrowContractClient, Paused, Unpaused};
use soroban_sdk::{
    testutils::{Address as _, Events as _},
    Address, Env, Event as _,
};

#[test]
fn pause_and_unpause_emit_events() {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let id = env.register(EscrowContract, (&admin,));
    let escrow = EscrowContractClient::new(&env, &id);
    escrow.init(&admin, &Address::generate(&env));

    escrow.pause();
    let expected = Paused {
        admin: admin.clone(),
    }
    .to_xdr(&env, &id);
    // Events are read before any other call replaces the recorded invocation.
    assert!(env.events().all().events().contains(&expected));
    assert!(escrow.is_paused());

    escrow.unpause();
    let expected = Unpaused { admin }.to_xdr(&env, &id);
    assert!(env.events().all().events().contains(&expected));
    assert!(!escrow.is_paused());
}
