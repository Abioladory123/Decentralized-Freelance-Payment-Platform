//! Events for the admin pause switch and for replacing the panel.

#![cfg(test)]

use crate::{DisputeContract, DisputeContractClient, PanelUpdated, Paused, Unpaused};
use soroban_sdk::{
    testutils::{Address as _, Events as _},
    Address, Env, Event as _, Vec,
};

fn setup() -> (Env, Address, Address) {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let id = env.register(DisputeContract, (&admin,));
    let mut panel = Vec::new(&env);
    panel.push_back(Address::generate(&env));
    DisputeContractClient::new(&env, &id).init(&admin, &panel, &1);
    (env, admin, id)
}

#[test]
fn pause_and_unpause_emit_events() {
    let (env, admin, id) = setup();
    let dispute = DisputeContractClient::new(&env, &id);

    dispute.pause();
    let expected = Paused {
        admin: admin.clone(),
    }
    .to_xdr(&env, &id);
    // Events are read before any other call replaces the recorded invocation.
    assert!(env.events().all().events().contains(&expected));
    assert!(dispute.is_paused());

    dispute.unpause();
    let expected = Unpaused { admin }.to_xdr(&env, &id);
    assert!(env.events().all().events().contains(&expected));
    assert!(!dispute.is_paused());
}

#[test]
fn set_panel_emits_the_new_panel_state() {
    let (env, admin, id) = setup();
    let dispute = DisputeContractClient::new(&env, &id);
    let mut panel = Vec::new(&env);
    panel.push_back(Address::generate(&env));
    panel.push_back(Address::generate(&env));
    let version_before = dispute.panel_version();

    dispute.set_panel(&panel, &2);
    let expected = PanelUpdated {
        admin,
        panel_size: 2,
        threshold: 2,
        panel_version: version_before + 1,
    }
    .to_xdr(&env, &id);
    assert!(env.events().all().events().contains(&expected));
}
