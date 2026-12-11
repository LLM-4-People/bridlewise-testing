import { ForgeError, isForgeError } from "./codes.ts";
import type { ForgeMethod } from "./port.ts";

/** The only outage details the status page and publication diagnostics may expose. */
export type GithubUnavailableDiagnostic =
  | Readonly<{ cause: "http-response"; status: number }>
  | Readonly<{ cause: "transport" | "deadline" }>;

/** A connection failure or the adapter's own deadline, at the point that distinguishes them. */
export function unansweredGithubRequest(cause: "transport" | "deadline" | undefined, message: string, method: ForgeMethod, path: string): ForgeError {
  return new ForgeError("github_unavailable", message, { method, path, ...(cause === undefined ? {} : { unavailableCause: cause }) });
}

export function githubUnavailableDiagnostic(error: unknown): GithubUnavailableDiagnostic | undefined {
  if (!isForgeError(error, "github_unavailable")) return undefined;
  const { status, unavailableCause } = error.facts;
  // The HTTP classifier already records the status, including in older errors.
  if (unavailableCause === undefined && typeof status === "number" && Number.isInteger(status) && status >= 500 && status <= 599) {
    return Object.freeze({ cause: "http-response", status });
  }
  if (status === undefined && (unavailableCause === "transport" || unavailableCause === "deadline")) {
    return Object.freeze({ cause: unavailableCause });
  }
  return undefined;
}
