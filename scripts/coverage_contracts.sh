#!/usr/bin/env bash
#
# Contract bytecode coverage report + CI gate (issue #557).
#
# Usage:
#   scripts/coverage_contracts.sh            # enforce baseline, write lcov/html
#   scripts/coverage_contracts.sh --summary  # workspace summary only
#
# Requirements:
#   rustup component add llvm-tools-preview
#   cargo install cargo-llvm-cov --locked
#
# Environment:
#   CONTRACT_COVERAGE_MIN_LINES  minimum line coverage percentage (default: 60)
#   CONTRACT_COVERAGE_MIN_FUNCTIONS  minimum function coverage percentage (default: 55)
#
# Exclusions are limited to test harness files and the ABI-only interface crate:
#   contracts/interface/**, **/tests/**, **/src/test.rs
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CONTRACTS_DIR="$REPO_ROOT/contracts"
OUT_DIR="$CONTRACTS_DIR/target/coverage"
MIN_LINES="${CONTRACT_COVERAGE_MIN_LINES:-60}"
MIN_FUNCTIONS="${CONTRACT_COVERAGE_MIN_FUNCTIONS:-55}"
EXCLUDE_REGEX='(contracts/interface/|/tests/|/src/test\.rs$)'

command -v cargo >/dev/null 2>&1 || {
  echo "error: cargo is required for contract coverage" >&2
  exit 1
}
cargo llvm-cov --version >/dev/null 2>&1 || {
  echo "error: cargo-llvm-cov is required. Install: cargo install cargo-llvm-cov --locked" >&2
  echo "       and run: rustup component add llvm-tools-preview" >&2
  exit 1
}

mkdir -p "$OUT_DIR"

echo "==> Running workspace coverage (gate: >=${MIN_LINES}% lines, >=${MIN_FUNCTIONS}% functions)"
(
  cd "$CONTRACTS_DIR"
  cargo llvm-cov \
    --workspace \
    --all-targets \
    --ignore-filename-regex "$EXCLUDE_REGEX" \
    --fail-under-lines "$MIN_LINES" \
    --fail-under-functions "$MIN_FUNCTIONS" \
    --lcov \
    --output-path "$OUT_DIR/lcov.info"
)

if [ "${1:-}" = "--summary" ]; then
  exit 0
fi

echo "==> Generating HTML report"
(
  cd "$CONTRACTS_DIR"
  cargo llvm-cov \
    --workspace \
    --all-targets \
    --ignore-filename-regex "$EXCLUDE_REGEX" \
    --html \
    --output-dir "$OUT_DIR/html"
)

# Per-contract reports make it clear where untested branches live.
for crate in escrow dispute reputation; do
  echo "==> Coverage for $crate"
  (
    cd "$CONTRACTS_DIR"
    cargo llvm-cov \
      -p "$crate" \
      --all-targets \
      --ignore-filename-regex "$EXCLUDE_REGEX" \
      --lcov \
      --output-path "$OUT_DIR/${crate}.lcov.info"
  )
done

echo "Coverage reports written to $OUT_DIR"
