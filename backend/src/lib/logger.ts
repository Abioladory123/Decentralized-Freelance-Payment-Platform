/**
 * Minimal structured logger. Request middleware and jobs write one JSON line
 * per event; tests replace this module with a spy.
 */
type LogFn = (message: unknown, ...args: unknown[]) => void;

function write(level: "info" | "warn" | "error"): LogFn {
  return (message, ...args) => {
    const line = typeof message === "string" ? message : JSON.stringify(message);
    const out = level === "info" ? console.log : level === "warn" ? console.warn : console.error;
    out(level === "info" ? line : `[${level}] ${line}`, ...args);
  };
}

export const logger = {
  info: write("info"),
  warn: write("warn"),
  error: write("error"),
};
