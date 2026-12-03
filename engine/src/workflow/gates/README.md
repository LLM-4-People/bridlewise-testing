# Suite planning

This is the bounded planning continuation of [#67](https://github.com/LLM-4-People/bridlewise-testing/pull/67).
It owns the web and Engine suite planning declarations, deterministic packing,
and the read-only allocation plan. It does not own every qualification gate,
workflow, action pin, exclusion, executor or reuse decision.
The typed plan is an in-process result, with no persisted or wire protocol.

The supported shard script remains the owner of web selection, recorded
weights, exclusions and estimates. Its public plan and receipt shapes remain
unchanged. The package-free packing leaf is shared with its assignment replay.

Inter-suite cells are allocated by file count. Recorded web wall durations
balance files within web cells; unknown costs retain the reader's estimates
and explicit unmeasured names. Engine costs remain unmeasured. A measurement's
head and date are not replaced with the planned run's head or current time.
