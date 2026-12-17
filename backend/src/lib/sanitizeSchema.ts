import { z } from "zod";
import { sanitizeText } from "./sanitize";

/**
 * Reusable Zod field for free-text values that must be stored as plain text.
 * Sanitization runs before length validation so markup cannot hide or inflate
 * the stored value, while oversized plain text is still rejected.
 */
export function sanitizedTextSchema(options: {
  min?: number;
  max: number;
  message?: string;
}) {
  const { min = 0, max, message } = options;
  const lengthCheck = z.string().min(min, message).max(max);
  return z
    .string()
    .transform((value) => sanitizeText(value))
    .pipe(lengthCheck);
}
