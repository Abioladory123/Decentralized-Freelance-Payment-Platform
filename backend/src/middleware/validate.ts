import { RequestHandler } from "express";
import { ZodSchema } from "zod";
import { AppError } from "./errorHandler";

/** Validates req.body against a Zod schema; attaches parsed value back to req.body. */
export function validate(schema: ZodSchema): RequestHandler {
  return async (req, _res, next) => {
    let result;
    try {
      result = await schema.safeParseAsync(req.body);
    } catch (err) {
      return next(err);
    }
    if (!result.success) {
      const details = result.error.issues.map((i) => ({
        field: i.path.join("."),
        issue: i.message,
      }));
      return next(
        new AppError(
          400,
          result.error.issues.map((i) => i.message).join(", "),
          "VALIDATION_ERROR",
          details,
        ),
      );
    }
    req.body = result.data;
    next();
  };
}
