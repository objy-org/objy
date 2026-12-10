# Regex VM Experiment

Measured on 2026-12-10, Apple M2 Pro, 32 GiB RAM, macOS 15.7.7, Node.js 22.17.1. Baseline: clean `main` at `f50d2b5`; candidate: `codex/regex-vm-protection`. Main and existing local peers were not changed or restarted.

## Design

One lazily created Node VM context and one fixed script invoke existing synchronous read-only callbacks against the existing heap. There are no additional object batches, data serialization, copied stores, third-party dependencies, or worker-owned data. Ordinary queries skip the VM. The shared matcher also protects regex used by reference predicates, vector filters, permission checks, and structure conditions.

Normal read paths guard a complete local selection/count/aggregate phase, not each object. Bulk permission preflight shares one guard per local batch. Writes, WAL work, replication, and asynchronous request handlers are never placed inside a terminating VM callback: V8 termination can skip inner JavaScript `finally` blocks. The host-side guard resets its callback and state after timeout.

`server.regexTimeoutMs` defaults to 15000 ms (changed from 1000 ms after the measurements below). Timeout returns HTTP `422` / `E_REGEX_TIMEOUT`, never a successful partial query. Existing query syntax, successful responses, invalid-regex errors, and NDJSON committed-chunk semantics remain unchanged.

This is an execution cutoff, **not** a worker, security sandbox, global request deadline, rate limit, or memory limit. The main thread remains blocked until evaluation ends or is interrupted. Node explicitly documents that [`node:vm` is not a security mechanism](https://nodejs.org/api/vm.html); the script here is fixed trusted code, not client-supplied JavaScript.

## Method

Three fresh baseline and three fresh candidate processes per object count, alternating AB/BA/AB. Each child has a 1536 MiB heap limit, bounded 5000-object input batches, explicit GC at memory checkpoints, and correctness assertions on every measured result. Existing unrelated applications and peers remained running; this is not dedicated hardware.

Data: dynamic objects with `_id`, `name`, `category`, `score`, and array `tags`. Regex `^Asset 1[0-9]$` matches 10% of objects. Index phase configures `name`/`category` field indexes and a `score` column. "Indexes configured" does not mean regex is answered exclusively from index postings. Operation logging and persistence are disabled identically for both variants to isolate in-memory query costs.

Reported latency is the median of three per-run p50 values, not pooled samples. Raw JSON also contains per-run p95/p99, throughput, CPU time, memory checkpoints, and signatures. Expensive queries have 30 measured samples per run at 100k and 12 at one million; those small samples do not establish production tail-latency guarantees. Synchronous calls are timed synchronously, without adding an artificial `await` per call.

```sh
node benchmarks/regex-vm.js --baseline=/path/to/clean-main --objects=100000 --samples=30 --repeats=3 --budget=1000
node benchmarks/regex-vm.js --baseline=/path/to/clean-main --objects=1000000 --samples=12 --repeats=3 --budget=10000
```

Reports: `.performance-results/regex-vm-100000.json` and `regex-vm-1000000.json`. `test:scale` clears that directory, so archive those reports first.

## Latency

| Workload | Objects | Baseline | VM | Difference |
| --- | ---: | ---: | ---: | ---: |
| HTTP page, no regex | 100,000 | 1.279 ms | 1.367 ms | +6.9% |
| HTTP regex page | 100,000 | 2.400 ms | 2.595 ms | +8.1% |
| HTTP regex sum/count | 100,000 | 37.981 ms | 43.066 ms | +13.4% |
| HTTP page, no regex | 1,000,000 | 29.986 ms | 30.214 ms | +0.8% |
| HTTP regex page | 1,000,000 | 599.880 ms | 638.764 ms | +6.5% |
| HTTP regex sum/count | 1,000,000 | 649.171 ms | 668.335 ms | +3.0% |
| Core early-limit regex page, indexes configured | 1,000,000 | 0.212 ms | 0.274 ms | +0.062 ms / +29.2% |
| Core regex count, indexes configured | 1,000,000 | 312.735 ms | 351.765 ms | +12.5% |
| Core regex sum/count, indexes configured | 1,000,000 | 610.438 ms | 632.966 ms | +3.7% |
| Core regex count, no indexes | 1,000,000 | 478.044 ms | 449.175 ms | -6.0% |
| Core regex sum/count, no indexes | 1,000,000 | 800.285 ms | 762.419 ms | -4.7% |
| Core page, no regex | 1,000,000 | 0.0896 ms | 0.0905 ms | +0.0009 ms |
| Core empty count | 1,000,000 | 0.000375 ms | 0.000500 ms | +0.000125 ms |

Do not interpret the faster scan measurements as an optimization: this change adds a cutoff, not a faster query engine. Process warmup, GC, scheduler work, and host load create variation. Short regex operations pay a noticeable fixed VM/watchdog cost; some expensive queries also show measurable overhead.

Core bulk insertion, before configuring indexes, took 498.2 / 513.1 ms at 100k and 5289.9 / 5350.5 ms at one million (baseline / VM). One-million index setup took 5839.0 / 6026.4 ms. Those paths were not reimplemented by this change; these are observed timings, not proof of zero regression or durable HTTP import throughput.

### Timeout Tradeoff

An initial one-million run with the then-default 1000 ms budget rejected a legitimate regex query with `422`. Successful large-query comparisons above therefore use 10000 ms. The subsequently agreed default is 15000 ms; those measurements have not been relabeled as 15000 ms runs. Raising the budget also permits a malicious regex to block longer. VM interruption does not distinguish an expensive legitimate query from an attack, and the budget covers a local phase rather than all phases or shards together.

## Memory

All heap numbers below are post-GC; RSS is process high-water usage.

| Metric | Baseline | VM |
| --- | ---: | ---: |
| Final heap, 100k objects | 110.93 MiB | 111.19 MiB |
| Final heap, one million objects | 909.08 MiB | 909.15 MiB |
| Peak RSS, 100k objects | 278.8 MiB | 282.6 MiB |
| Peak RSS, one million objects | 1419.8 MiB | 1391.8 MiB |

First-regex post-GC deltas indicate about **0.15 MiB** of additional retained context overhead after subtracting the baseline first-read delta. After 5000 fresh regex queries using one exact `_id`, candidate heap increased by approximately 0.10 MiB at 100k and 0.09 MiB at one million, not proportional to object count or query count. RSS variation is not evidence that the VM saves memory. These measurements do not impose a hard memory cap or prove absence of all leaks.

## Protection and Correctness

- `^(a+)+$` against 30 `a` characters followed by `!`: baseline child was still blocked and killed by the harness after about 4 seconds. With a 50 ms budget, the candidate returned `422` in about 67 ms including HTTP setup, then answered `/health` with `200`.
- All six final comparison processes at each object count produced identical checked result signatures, counts, and sums. At one million the main regex matched 100,000 objects with total score 46,450,000.
- Ten new regression tests cover operator detection versus literal JSON, flags, arrays, nested operators, error preservation, repeated interruption/recovery, result identity, field indexes, columns, references, vector filters, structure conditions, independent server budgets, bulk write preflight, NDJSON partial commits, and two-shard timeout propagation.
- Final complete suite: **789/789 passed**. An earlier overlapping test/benchmark run failed an existing live-resharding network-error assertion; subsequent complete runs passed without changes to that subsystem.
- `npm run test:scale -- --objects=100000`: source and packed package passed with identical correctness signatures, including CRUD, sorting, indexes, columns, compression, references, vector search, and aggregation. Source/package insertion was 26,996.6 / 30,181.4 objects/s; point-read p95 was about 0.4 ms; final heap 237.7 / 237.6 MiB. This checks packaging consistency, not a before/after speedup.

## Verdict

A small, reusable cutoff for individual blocking regex evaluations, with negligible dataset-related memory overhead and measurable query latency overhead. It does not isolate CPU load or stop sustained query abuse. Choose the timeout with real workloads before merging; keep the main-thread blocking and legitimate-query timeout tradeoffs explicit.
