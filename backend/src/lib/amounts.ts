/**
 * Shared strict amount helpers for the SDK builders.
 */
import { AmountValidationError, I128_MIN, I128_MAX, parseDecimalToBaseUnits } from "./assets";

export {
  parseDecimalToBaseUnits,
  AmountValidationError,
  I128_MIN,
  I128_MAX,
  I128_MIN as MIN_I128,
  I128_MAX as MAX_I128,
} from "./assets";

/** Parse a decimal amount and validate it fits in a Soroban i128. */
export function parseAmountToBaseUnits(value: string, decimals: number, label?: string): bigint {
  try {
    return parseDecimalToBaseUnits(value, decimals, { allowZero: true, allowNegative: false });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new AmountValidationError(label ? `${label}: ${message}` : message);
  }
}

/** Validate that a value is a bigint inside the Soroban i128 range. */
export function assertI128(value: bigint, label = "amount"): bigint {
  if (typeof value !== "bigint") {
    throw new AmountValidationError(`${label} must be a bigint in base units`);
  }
  if (value < I128_MIN || value > I128_MAX) {
    throw new AmountValidationError(`${label} exceeds i128 bounds`);
  }
  return value;
}
