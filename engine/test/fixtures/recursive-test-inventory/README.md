# recursive test inventory

This fixture executes a supplied test inventory through the real coverage
runner, so recursive inventory tests can inspect its accounting and exit status.

## What each file does

- `coverage-runner.ts` — accepts `ROOT INVENTORY`, parses and validates the
  inventory file, then executes it against the supplied root with coverage and
  the spec reporter. It emits canonical accounting with the reporter's byte
  count and exits according to the accounting's `passed` flag.

## Where it lives and what consumes it

The folder lives at `engine/test/fixtures/recursive-test-inventory/` and is
consumed by `engine/test/verification/recursive-test-inventory.test.ts`.
