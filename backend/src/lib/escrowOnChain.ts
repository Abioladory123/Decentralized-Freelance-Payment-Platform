/**
 * On-chain escrow reads. The canonical implementation lives in `lib/soroban.ts`;
 * this module keeps the route import path stable.
 */
export {
  readOnChainEscrow as readEscrowOnChain,
  isEscrowFunded,
  type OnChainEscrowState,
} from "./soroban";
