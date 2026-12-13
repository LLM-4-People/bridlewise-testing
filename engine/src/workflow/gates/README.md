# Gate execution identity

This folder owns the canonical gate input document used to identify execution inputs. A matching digest binds the supplied facts; it does not establish local execution equivalence, a passing result or a hosted attestation.

## What each file does

- `key.ts` — validates and hashes the completed-verdict owner's document layout using target-tree files and explicit catalogue, runtime and runner facts.

Local baseline acquisition combines this key with facts from its execution owner. Missing facts leave the original independent execution route in control.
