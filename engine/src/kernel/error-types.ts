/** The dependency-free error hierarchy; compatibility exports retain these same constructors. */
export class HarnessError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  readonly safeDetails: Readonly<Record<string, string | number | boolean>>;

  constructor(
    message: string,
    code = "harness_error",
    retryable = false,
    safeDetails: Readonly<Record<string, string | number | boolean>> = {},
  ) {
    super(message);
    this.name = new.target.name;
    this.code = code;
    this.retryable = retryable;
    this.safeDetails = Object.freeze({ ...safeDetails });
  }
}

export class InputError extends HarnessError {
  constructor(
    message: string,
    code = "input_invalid",
    safeDetails: Readonly<Record<string, string | number | boolean>> = {},
  ) {
    super(message, code, false, safeDetails);
  }
}

export class SecurityError extends HarnessError {
  constructor(
    message: string,
    code = "security_denied",
    safeDetails: Readonly<Record<string, string | number | boolean>> = {},
  ) {
    super(message, code, false, safeDetails);
  }
}

/**
 * The config file's cross-process write lock could not be acquired inside
 * the policy timeout — another process holds the lock and has not released
 * it (a live holder still writing, or a wedged one). Retryable: the
 * contention itself is normal, only its duration was not.
 */
export class ConfigWriteLockTimeout extends HarnessError {
  constructor(
    message: string,
    safeDetails: Readonly<Record<string, string | number | boolean>> = {},
  ) {
    super(message, "config_write_lock_timeout", true, safeDetails);
  }
}
