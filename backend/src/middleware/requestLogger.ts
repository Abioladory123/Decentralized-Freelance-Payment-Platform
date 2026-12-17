/**
 * Request logger middleware (stable import path).
 *
 * The app exports a `requestLogger()` factory; tests and older modules import a
 * ready-to-use handler from here.
 */
import type { RequestHandler } from "express";
import { requestLogger as createRequestLogger } from "../app";

export const requestLogger: RequestHandler = createRequestLogger();
export { createRequestLogger };
