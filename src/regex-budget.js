import { AsyncLocalStorage } from "node:async_hooks";
import { createContext, Script } from "node:vm";

export const DEFAULT_REGEX_TIMEOUT_MS = 15000;

const budgets = new AsyncLocalStorage();
const script = new Script("run()", { filename: "objy-regex-budget" });
let context;
let active = false;

export function normalizeRegexTimeoutMs(value = DEFAULT_REGEX_TIMEOUT_MS) {
  if (!Number.isInteger(value) || value <= 0 || value > 0xffff_ffff) {
    throw new TypeError("server.regexTimeoutMs must be an integer between 1 and 4294967295");
  }
  return value;
}

export function withRegexBudget(timeoutMs, run) {
  return budgets.run(timeoutMs, run);
}

export function regexBudgetActive() {
  return active;
}

// Only synchronous, read-only work belongs here: V8 termination skips inner finally blocks.
export function guardRegexMatch(run) {
  if (active) return run();
  context ||= createContext({ run: null }, { codeGeneration: { strings: false, wasm: false } });
  const timeoutMs = budgets.getStore() ?? DEFAULT_REGEX_TIMEOUT_MS;
  context.run = run;
  active = true;
  try {
    return script.runInContext(context, { timeout: timeoutMs });
  } catch (error) {
    if (error?.code !== "ERR_SCRIPT_EXECUTION_TIMEOUT") throw error;
    const message = `regex execution exceeded ${timeoutMs}ms`;
    throw Object.assign(new Error(message), {
      code: "E_REGEX_TIMEOUT", status: 422, body: { error: message, code: "E_REGEX_TIMEOUT" },
    });
  } finally {
    context.run = null;
    active = false;
  }
}
