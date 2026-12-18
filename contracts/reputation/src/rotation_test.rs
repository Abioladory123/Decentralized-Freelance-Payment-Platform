//! Validation and timelock of the trusted escrow contract.

#![cfg(test)]

use crate::{
    ReputationContract, ReputationContractClient, ReputationError, ESCROW_CONTRACT_TIMELOCK_SECONDS,
};
use soroban_sdk::{
    testutils::{Address as _, Ledger},
    Address, Env,
};

#[test]
fn rotation_waits_for_the_timelock() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(1_000);
    let admin = Address::generate(&env);
    let first = Address::generate(&env);
    let second = Address::generate(&env);
    let id = env.register(ReputationContract, (&admin,));
    let rep = ReputationContractClient::new(&env, &id);
    rep.init(&admin, &first);

    rep.set_escrow_contract(&second);
    assert_eq!(rep.escrow_contract(), first);
    let early = rep.try_apply_escrow_contract();
    assert!(matches!(
        early,
        Err(Ok(ReputationError::EscrowContractTimelockActive))
    ));

    env.ledger()
        .set_timestamp(1_000 + ESCROW_CONTRACT_TIMELOCK_SECONDS);
    rep.apply_escrow_contract();
    assert_eq!(rep.escrow_contract(), second);
    assert!(rep.pending_escrow_contract().is_none());
}

#[test]
fn unusable_escrow_contracts_are_rejected() {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let account = Address::from_str(
        &env,
        "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H",
    );
    let id = env.register(ReputationContract, (&admin,));
    let rep = ReputationContractClient::new(&env, &id);
    for bad in [admin.clone(), account, id.clone()] {
        let res = rep.try_init(&admin, &bad);
        assert!(matches!(
            res,
            Err(Ok(ReputationError::InvalidEscrowContract))
        ));
    }

    rep.init(&admin, &Address::generate(&env));
    let res = rep.try_set_escrow_contract(&admin);
    assert!(matches!(
        res,
        Err(Ok(ReputationError::InvalidEscrowContract))
    ));
    let res = rep.try_cancel_escrow_contract_change();
    assert!(matches!(
        res,
        Err(Ok(ReputationError::NoPendingEscrowContract))
    ));
}
