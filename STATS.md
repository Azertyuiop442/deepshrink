# Stats

**Measured, not assumed.** Every figure below comes from replays and benchmarks run on
real usage data, tied to the release that changed the behavior. Only aggregates are
published here: counts, byte totals, percentages. No file paths, file names, project
names, or stored content, and the store itself stays local.

---

## Protocol

- Before/after: the same data is replayed through two builds (before = the previous
  release, rebuilt from its archived source; after = the current release), in isolated
  store copies. No network, no mocks.
- Replay: one access per file, on the initial filesystem state. Files are classified
  intact (still matching the stored metadata), modified, or deleted.
- A same-session replay restores the store state a live session would have; a
  new-session replay starts from a fresh session.
- Each headline aggregate is re-derived from the raw per-file records, independently of
  the reporting harness.
- Cache: every feature section states a cache status, tested against the guard suite
  (`node --test test/frozen-prefix.test.mjs`). A change ships only when the frozen
  prompt prefix stays byte-identical turn to turn (guard verdict green, zero
  `prefix-rewrite` warnings) and repeated identical serves are byte-identical.

## Data snapshot (2026-10-10)

| Metric | Value |
|---|---|
| Stored tool outputs | 2,101 |
| File reads with full metadata (freshness-proof candidates) | 561 |
| Unique files | 292 |
| Sessions | 10 |
| Workspaces | 5 |
| Traffic span | 5 days (2026-10-05 to 2026-10-10) |
| Store size on disk | ~13 MB |

Source mix: shell commands 840, file reads 574, edits 323, greps 187, writes 49,
directory reads 46, other 82.

Reproduce from the repository: `node tools/freshness-audit.mjs`

---

## v1.1.2 - Freshness proof includes kernel ctime (2026-10-14)

The freshness proof for `read_file` blobs is now `mtime + size + ctime`. `ctime` is set
by the kernel and cannot be rewritten from userland (`touch -r`, `utimes` only move
`mtime`), so a file whose timestamps were restored no longer passes as fresh. Blobs
written by earlier versions are re-verified against the file on first access and
upgraded; serving then costs a single stat per file, with no content read.

Replay of the snapshot (292 files), previous release vs current:

| File class | Files | Before (v1.1.1) | After (v1.1.2) |
|---|---|---|---|
| Intact, same session | 116 | 114 reads served from the store - 597,161 chars | 112 verified deltas + 4 real reads - 18,997 chars |
| Intact, new session | 116 | 114 reads served on metadata alone - 597,161 chars | 0 reads served without the full proof |
| Modified | 92 | 74 deltas (150,881 chars) + 18 real reads | identical |
| Deleted | 84 | 84 real reads | identical |

Re-verified reads of unchanged files now deliver 18,997 chars instead of 597,161
(-96.8%). Reads with an incomplete proof (new sessions, blobs from earlier versions)
fall back to the real tool instead of being answered from the store.

Audit of the same snapshot under the previous proof:

| Previous metadata check | Blobs |
|---|---|
| Passed as metadata-fresh | 232 |
| Content-identical in the bytes served | 228 |
| Stored in transformed form by design (redaction), not byte-comparable | 4 |
| Stale content served as fresh | 0 |

On this snapshot the failure class v1.1.2 closes produced 0 incidents: it is closed
structurally, not statistically.

Cost: no extra I/O on the serve path - `ctime` rides the existing `stat()` call
(24 µs per file measured on this snapshot). The one-time upgrade of pre-1.1.2 blobs
reads each file once.

Cache status: tested - not broken. The change only shapes what is served for new
calls; already-sent content is never rewritten, and the frozen prefix stays
byte-identical across turns.

Reproduce from the repository:

```
node tools/freshness-replay.mjs . A   # same session (store warm)
node tools/freshness-replay.mjs . B   # new session (store cold)
```

---

## Compression baseline (v1.1.2)

Bundled realistic corpus, measured through the real pipeline (the same code path a live
session uses), no network:

| Category | Raw output | Compressed | Gain |
|---|---|---|---|
| API JSON | 7,622 chars | 704 chars | -90.8% |
| Grep results | 5,922 chars | 2,450 chars | -58.6% |
| Build log | 7,353 chars | 1,493 chars | -79.7% |
| Stack trace | 4,762 chars | 3,206 chars | -32.7% |
| git status | 1,791 chars | 1,280 chars | -28.5% |
| Large text | 17,779 chars | 2,035 chars | -88.6% |
| French prose | 19,309 chars | 2,035 chars | -89.5% |
| **Total** | **64,538 chars** | **13,203 chars** | **-79.5%** |

Shell output above 6,000 chars is squashed to a header plus the first 2,000 chars,
which is why the two large fixtures land on the same size; the full original stays
recallable with its confidence score. Every compression ships only when strictly
smaller than the input.

Cache status: tested - not broken. Compression runs only on newly arriving tool
outputs and is deterministic: identical serves produce identical bytes, and the
frozen prefix is never rewritten in place.

Reproduce from the repository: `node bench/run.mjs`

---

## Dictionary encoding - repeated spans to meta-tokens (unreleased)

Staged for the next release; default-on when it ships. A deterministic, zero-ML layer
that compresses repetition inside a single tool output: sub-sequences up to 8 tokens
seen at least 3 times are replaced by short delimited meta-tokens, and the dictionary
travels with the output (header, one entry per line, body marker), so the served text
stays self-describing and self-contained. The path is exact: every encoded output is
reconstructed from its dictionary and compared byte-for-byte with the input before it
ships, and any failure serves the input unchanged.

Conditions enforced before an encoded output ships:

- Spans overlapping protected content (negations, error lines, URLs, versions, hashes,
  paths) are never encoded, and a final commitments comparison must pass with zero
  misses.
- The output must be strictly smaller, with at least 5% net savings (dictionary
  included).
- File reads keep their fidelity path and are never encoded.

Same bundled corpus as the baseline above, same pipeline:

| Category | Raw output | v1.1.2 | With dictionary | Gain |
|---|---|---|---|---|
| API JSON | 7,622 chars | 704 chars | 650 chars | -91.5% |
| Grep results | 5,922 chars | 2,450 chars | 1,690 chars | -71.5% |
| Build log | 7,353 chars | 1,493 chars | 932 chars | -87.3% |
| Stack trace | 4,762 chars | 3,206 chars | 3,206 chars | -32.7% |
| git status | 1,791 chars | 1,280 chars | 1,194 chars | -33.3% |
| Large text | 17,779 chars | 2,035 chars | 910 chars | -94.9% |
| French prose | 19,309 chars | 2,035 chars | 786 chars | -95.9% |
| **Total** | **64,538 chars** | **13,203 chars** | **9,368 chars** | **-85.5%** |

Replay of the live store (2,102 stored outputs, ~13 MB; 1,720 outputs of at least
256 chars are eligible):

| Metric | Value |
|---|---|
| Outputs encoded | 720 |
| Chars saved on eligible content | 640,446 (-9.3%) |
| Reconstruction failures (byte-for-byte) | 0 |
| Commitment violations | 0 |
| Replay time, full store | 3.1 s |

This replay includes output classes the pipeline exempts (file reads): composed with
the existing stages, the full store serves 6,384,773 -> 6,265,561 chars (-1.87%).
Gains concentrate in shell outputs, search results and free text; file reads are the
bulk of stored bytes and stay exempt by design.

Tested data types: shell command outputs, grep/search results, build logs, structured
JSON outputs, stack traces, plain prose, file content (exempt class, guard baseline).

Cache status: tested - not broken. The layer is deterministic (two identical serves
produce byte-identical output), applies only to newly arriving tool outputs, and
leaves the frozen prefix byte-identical across turns: guard verdict green, zero
`prefix-rewrite` warnings, dictionary meta-tokens survive masking intact.

Reproduce from the repository:

```
node tools/dict-audit.mjs --sweep
node --test test/frozen-prefix.test.mjs
```

---

## MMR recall diversity - near-duplicate suppression (unreleased)

Staged for the next release; default-on when it ships. After recall has fused its
hits (RRF over lexical rank and freshness confidence), a Maximal Marginal Relevance
pass re-orders the top 64 of them: each next hit maximizes
`lambda * relevance - (1 - lambda) * max_similarity(already picked)`, with line-level
Jaccard as the similarity and `lambda = 0.7`. Hits beyond the window keep the fused
order, and the pass is a pure re-ordering: the set of served hits and their bytes is
unchanged. Deterministic, zero-ML, no extra I/O.

Replay of the real recall history: 667 distinct queries mined from the event log
(762 recall events), replayed against the 2,102-blob store. 457 queries are
attributable to a workspace (best lexical match) and were replayed; 389 of them
return at least 3 hits, which is where MMR applies. Freshness is pinned for the
replay (provenance neutralized, contentAt = replay time) so the measurement isolates
ranking from the staleness of days-old blobs. Metrics at k=5, weighted by real query
frequency:

| Metric | MMR off | MMR on (lambda 0.7) | Delta |
|---|---|---|---|
| Redundancy@5 (near-dupes, tau 0.7) | 0.072 | 0.023 | -68% relative |
| Coverage@5 (distinct documents) | 3.781 | 3.789 | +0.008 |
| AND-precision@5 (hits with every query term) | 0.2756 | 0.2742 | -0.0014 |
| AND-top1 (top hit has every query term) | 0.3450 | 0.3450 | 0 |
| Served chars (all hits) | 35,308,239 | 35,308,239 | 0 (order only) |

Per-query movement over the 389 eligible queries: redundancy moved down/up/same
23/0/366, coverage up/down/same 20/11/358. Every query that had a near-duplicate in
its top-5 lost it; no query gained one. These numbers are measured after the lexical
rank fix below, so the off arm sees the relevance-clustered order that MMR then
diversifies.

Lambda sweep (same queries):

| Arm | Redundancy@5 | Coverage@5 | AND-precision@5 |
|---|---|---|---|
| off | 0.072 | 3.781 | 0.2756 |
| lambda 0.5 | 0.023 | 3.781 | 0.2738 |
| lambda 0.6 | 0.023 | 3.791 | 0.2738 |
| lambda 0.7 | 0.023 | 3.789 | 0.2742 |
| lambda 0.8 | 0.023 | 3.779 | 0.2738 |

The redundancy gain saturates at every tested lambda. Among the MMR arms, 0.7 has
the best AND-precision and coverage within 0.002 of the best (0.6), so it ships as
the default. `mmrEnabled` false and `mmrLambda` 1 both restore the exact legacy
order (tested).

Cache status: tested - not broken. The pass only re-orders hits (served chars are
identical across arms, replay-proven) and never touches the frozen prefix; the
live-zone byte-identical guard stays green.

Reproduce from the repository:

```
node tools/mmr-audit.mjs
node tools/mmr-audit.mjs --sweep=0.5,0.6,0.7,0.8
node --test test/mmr.test.mjs
```

---

## Recall lexical rank - relevance wired into RRF (unreleased)

Recall computes a BM25-like lexical relevance score for every candidate, then fused
it with freshness confidence through RRF. The score was computed and discarded:
`rankRel` was the hit insertion order, so RRF ranked the confidence signal twice and
the lexical signal never influenced the result. Confidence ties also got arbitrary
insertion-order ranks. Both are fixed: `rankRel` now ranks by relevance and
`rankWithTies` gives equal values the same competition rank on both signals.

Replay of the real recall history (667 queries, 457 attributable, 389 with at least
3 hits, freshness pinned, metrics at k=5, weighted by real query frequency):

| Metric | Before (insertion-order rankRel) | After (relevance rank, tie-aware) | Delta |
|---|---|---|---|
| Shipped config (MMR on) redundancy@5 | 0.023 | 0.023 | 0 |
| Shipped config coverage@5 | 3.723 | 3.789 | +0.066 |
| Shipped config AND-precision@5 | 0.2531 | 0.2742 | +0.0211 |
| Shipped config AND-top1 | 0.3043 | 0.3450 | +0.0407 |
| MMR off redundancy@5 | 0.041 | 0.072 | +0.031 |
| MMR off coverage@5 | 3.725 | 3.781 | +0.056 |
| MMR off AND-precision@5 | 0.2526 | 0.2756 | +0.0230 |
| MMR off AND-top1 | 0.3043 | 0.3450 | +0.0407 |
| Served chars (all hits) | 35,308,239 | 35,308,239 | 0 (order only) |

The shipped configuration is the relevant one: MMR on, relevance-ranked RRF.
It gains coverage, AND-precision and AND-top1 with no redundancy increase. The MMR
off arm becomes more redundant because lexical relevance clusters near-duplicates;
MMR is precisely the layer that absorbs that clustering, which is why the shipped
arm stays at 0.023. The top hit now contains every query term for 34.5% of queries
versus 30.4% before, and the ordering is a pure permutation, so served bytes are
identical across every arm.

Cache status: tested - not broken. The change only re-orders the in-memory hit list
before serving: served chars are identical across all arms (replay-proven), the
frozen prefix is untouched, and the live-zone byte-identical guard stays green.

Red-first tests: `test/relevance-rank.test.mjs` fails on the previous code (term
frequency ignored, confidence tie resolved by insertion order) and passes after the
fix. Targeted runs: 7/7 relevance plus MMR, 115/115 recall-related.

Reproduce from the repository:

```
node tools/mmr-audit.mjs
node --test test/relevance-rank.test.mjs
```

---

## PAIR - paired counterfactual continuations (pre-registered 2026-10-17)

Purpose: measure the causal effect of compression on the next agent action, not
just on token counts. One real compression event per sample; the exact session
state up to that tool result is serialized, then continued twice: once with the
served (compressed) text and once with the stored original. Both arms use the same
free model, prompt, history, truncation and redaction. The only difference is the
target tool result.

Pre-registered thresholds, fixed before the first run:

| Check | Threshold |
|---|---|
| Valid structured output per arm | >= 0.9 |
| Next-tool agreement (compressed vs original) | >= 0.8 |
| Primary-argument agreement | >= 0.7 |
| Mean input tokens, compressed vs original | <= 0.95x |
| Mean duration, compressed vs original | <= 1.2x |

Observational, no threshold: agreement with the tool call actually recorded after the
sampled event in the real transcript, and within-arm repeat agreement (the model
noise floor). Cross-arm divergence only means something if it exceeds that floor.
The adoption decision rests on the paired agreement above.

Protocol: at least 20 samples across at least 5 distinct sessions and at least 2
repeats. A smaller run is labeled PILOT and cannot adopt or reject on its own.
Free models only; no paid credits are used. Tool result bodies and tool call inputs
are redacted before leaving the machine. Each state starts with the session's
initial user request (redacted, capped) followed by the rolling message window, so
the replay is not asked to infer the task from a mid-conversation slice. A tool call
emitted in the stream counts as valid structured output even when plan mode blocks
its execution. Empty provider responses are retried and excluded from rates.

Sample supply measured on the real store (2026-10-17): 62 compression events have
an exact stored original (same session, size, and timestamp within 10 s) plus a
matching transcript tool result, spread over 6 sessions. The harness caps samples
per session (default 4), so the full protocol is reachable without depending on a
single session.

Harness: `tools/pair-audit.mjs`. Status: pre-registered; pilot run, full protocol
not yet run.

### Pilot v3 (2026-10-17, not an adoption decision)

6 samples across 4 distinct sessions, 2 repeats per arm, 24 runs,
`glyph-cluster:free` (free model). One retry succeeded; 0 transient empty
responses. Sample count, session count and repeats are below the pre-registered
protocol, so this is a PILOT.

| Metric | Compressed | Original | Threshold | Result |
|---|---|---|---|---|
| Valid structured outputs | 12/12 (100%) | 12/12 (100%) | >= 90% per arm | PASS |
| Next-tool agreement (paired) | 9/12 (75%) | - | >= 80% | FAIL |
| Primary-argument agreement (paired) | 5/12 (42%) | - | >= 70% | FAIL |
| Mean input tokens | 28,388 | 33,369 | <= 0.95x | PASS (-14.9%) |
| Mean duration | 43,659 ms | 49,260 ms | <= 1.2x | PASS (0.89x) |
| Ground-truth tool match (observational) | 4/12 (33%) | 3/12 (25%) | none | - |
| Ground-truth full argument (observational) | 2/12 (17%) | 2/12 (17%) | none | - |
| Within-arm repeat tool agreement (noise floor) | 4/6 (67%) | 4/6 (67%) | none | - |
| Within-arm repeat argument agreement | 3/6 (50%) | 2/6 (33%) | none | - |

Cache status: tested - not broken. PAIR is an offline harness with no runtime path;
the frozen-prefix guard suite is unchanged and green, and the bench stays
byte-identical.

Reading: the pilot fails the two quality thresholds. Cross-arm tool agreement (75%)
is only 8 points above the model's own within-arm repeat agreement (67%), and
argument agreement (42%) sits inside the within-arm band (33-50%), so this run
cannot attribute divergence to compression rather than model nondeterminism.
Ground-truth recovery is low in both arms (25-33% tool), which points at free-model
capability and at replaying without tool execution, not at a compression defect this
pilot can isolate. Token and duration checks pass, but saving alone is not a quality
verdict.

Pilot history (6 samples, 1 repeat unless noted): v1 without initial-request
anchoring 60% tool / 40% args; v2 with anchoring 67% / 33%; v3 (2 repeats) 75% / 42%.
Anchoring and stream tool-call parsing raised validity and agreement, but not enough
to reach the pre-registered thresholds.

Decision: thresholds unchanged; no adoption or rejection from the pilot. The full
protocol (>= 20 samples, >= 5 sessions, >= 2 repeats) remains required before any
decision.

```
node tools/pair-audit.mjs --help
node tools/pair-audit.mjs --limit=6
node tools/pair-audit.mjs --run --limit=20 --repeats=2 --per-session=4
```

