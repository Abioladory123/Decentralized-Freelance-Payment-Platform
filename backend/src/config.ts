import { formatConfigErrors, parseConfig, type AppConfig } from "./lib/configSchema";

/**
 * Validated runtime configuration (issue #39, hardened by issue #558).
 *
 * Validation lives in `lib/configSchema.ts`; this module parses `process.env`
 * once at startup and exits with a complete, actionable list of problems when
 * configuration is invalid. Production refuses to start with missing/insecure
 * secrets, insecure URLs, missing contract/asset pointers or unauthenticated
 * metrics.
 */
const parsed = parseConfig(process.env);
if (!parsed.success) {
  console.error(formatConfigErrors(parsed));
  process.exit(1);
}

export const config: AppConfig = parsed.data;
