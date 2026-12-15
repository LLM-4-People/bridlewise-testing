# Suite planning tests

The tests exercise the restored planner with the supported web population and
weight reader. They cover unequal durations, reader estimates and exclusions,
provenance, unmeasured Engine files, deterministic packing and malformed inputs.
The public shard tests separately exercise the production adapter and receipt
replay without package resolution. They make no full-suite or CI claim.
