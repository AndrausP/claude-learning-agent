# Neural Memory

[← Back to README](../../README.md) · [How it works](how-it-works.md) · [Commands](commands.md) · [Configuration](configuration.md)

Neural Memory is an **optional** layer on top of the knowledge base Nirvana already keeps in
`docs/knowledge/`. It does not replace it. It adds *which pieces of knowledge relate to which*, how
strongly, and why, so a future task recalls the experience that actually matters instead of reading
everything.

It is an **associative memory**, not a vector store of text, and the weights it adjusts are weights of
*associations in a graph*. It never touches the language model's own weights.

**Off by default.** With `memory.mode: "off"` (or no `memory` block, or no Node.js) Nirvana behaves exactly
as before: Markdown, Graphify, every command.

## Design decisions

| Question | Decision | Why |
|---|---|---|
| Source of truth | The Markdown in `docs/knowledge/`, `docs/decisions.md`, `docs/tasks/` stays authoritative and is **never modified** by the engine. | Keeps today's behaviour, diffs and PR review. |
| Where the graph lives | `.claude/neural/events.jsonl`, an **append-only event log**; the graph is the fold of the events. | Auditable ("why is this link strong?"), idempotent, reconstructable, no database, portable. |
| Derived data | `vectors.json` (embeddings) and `recalls.jsonl` (telemetry) are disposable and git-ignored. Only `events.jsonl` is worth versioning. | Embeddings can be rebuilt; the audit trail cannot. |
| Graphify | **Untouched.** It is an external skill called by prose in the `SKILL.md` files, not a library, so there is no API to extend. The engine reads the same Markdown Graphify indexes; skills keep calling `/graphify` as before. | No coupling, no duplicated documents, no two indexes disagreeing about content. |
| Runtime | One Node.js CLI, **standard library only** (Node >= 18): no `npm install`, no Python, no Docker, no server. | Smallest footprint that can do the maths and persist state. Node is common where Claude Code runs but not guaranteed, so every skill falls back silently when it is missing. |
| Visualizer | Vanilla JS + canvas, a force layout written for this project, served by the engine itself. No React/Tailwind/Cytoscape, no build. | The simpler option the brief asked to check for first: nothing to install, works offline, nothing to keep patched. |
| PostgreSQL | Optional `hybrid` mode through the `psql` client (still no npm driver). | Shared, queryable vector search for teams, without forcing a server on anyone. |

## Memory model

- **Memory**: one entry (a `##` section of a Markdown file, or something the Writer proposes). Stable id from
  `path#anchor`, so re-indexing the same text never duplicates it.
- **Concept**: a term extracted from entries (`` `code` ``, title words, capitalised names, frequent words).
- **Synapse**: a typed, weighted connection with evidence: `DEPENDS_ON`, `CAUSED_BY`, `SOLVED_BY`,
  `RELATED_TO`, `CONTRADICTS`, `IMPLEMENTED_IN`, `LEARNED_FROM`, `BELONGS_TO`.

Four numbers that are deliberately **not** the same:

| Quantity | Meaning | Where |
|---|---|---|
| `strength` | how strong the association is (0..1), changed only by evidence | synapse |
| `confidence` | how much the fact is trusted, reduced when contradicted | memory / synapse |
| `importance` | how much this *kind* of knowledge matters (rule 0.9 … note 0.4) | memory |
| usage / activation | how often it was recalled / how active it is for *this* query | telemetry / ephemeral |

### How associations are created

1. **Structural** (`BELONGS_TO`): memory → concept, evidenced by the source text.
2. **Proposed by the Writer** (`SOLVED_BY`, `CAUSED_BY`, …): the Writer understands the semantics, so it proposes
   typed relations. The engine **rejects any relation without evidence**.
3. **Inferred** (`RELATED_TO`): only when two independent signals agree: similarity above a threshold **and** at
   least two shared concepts. It starts weak (0.15), is flagged `inferred`, and waits for evidence. Similarity
   alone never creates a relation. The default threshold depends on the provider (0.40 for the lexical built-in,
   0.55 for semantic models); override with `retrieval.similarityThreshold`.

### Plasticity

`new = clamp(old + learning_rate * evidence_score)`; the rule (`linear`, `saturating`) and rate are
configurable. Evidence must be verifiable and carries a reference:

| Evidence kind | Score |
|---|---|
| `test_passed`, `user_confirmed` | +1 |
| `corroborated` (independent source) | +0.6 |
| `test_failed`, `user_rejected`, `contradicted` | −1 |
| `repetition` | **0**: repeating a claim does not prove it |

The same `kind:ref` counts once per connection. Every change is an event with before/after/reason
(`SynapseCreated`, `SynapseStrengthened`, `SynapseWeakened`, `ContradictionDetected`, `MemoryReassessed`,
`MemoryConsolidated`). Optional decay (`decay_enabled`) weakens idle connections down to a floor and **never
deletes** anything.

### Contradictions

`contradict --old A --new B --reason "..."` records the contradiction, adds a `CONTRADICTS` link, lowers A's
confidence and keeps A with its whole history. Recall shows both, flags A and ranks B higher. Nothing is
silently overwritten.

### Consolidation (`/reflect`)

`consolidate` analyses the graph and returns **candidates**: redundant entries, possible contradictions
(same concepts, different numbers or an affirmation vs. a negation) and recurring problems. It asserts nothing.
The Writer reviews each one and, if it agrees, records a `contradict` or applies a synthesis
(`consolidate --apply`) that stays linked (`LEARNED_FROM`) to its sources. Originals are never rewritten.

## Recall

`recall` blends vector similarity, task-term overlap and matched concepts, then spreads activation (up to
`hops` steps) along synapses weighted by `strength × confidence`, so reinforced links pull related experience
in. The score is weighted by confidence, importance, the **role** asking and a small recency bonus, then
de-duplicated and cut to a **token budget**. Contradicted pairs are always shown together.

Each role gets a different mix (Product Owner: rules; Architect: decisions and patterns; Dev: patterns and
errors; QA: rules and errors; Reader/Writer: everything), and every item says *why* it was selected. Output is
wrapped in an `untrusted-data` block.

## Wired into the chain

| Where | What happens (only when `memory.mode` is `local`/`hybrid`; silent otherwise) |
|---|---|
| `/bigtask` pre-step | one `recall` packet **per role**; each agent gets only its own |
| `/smalltask` pre-step | one compact `recall` for the broker |
| Writer (`templates/agents/writer.md`) | `index`, `reinforce` with test evidence, `contradict`, typed `ingest` — the **only** writer |
| Reader | may `recall` (read-only), never write |
| `/reflect` | `index` + `consolidate` (candidates reviewed by the Writer) |
| `/karma` | engine, provider, memories, connections, plasticity, contradictions, index, PostgreSQL, visualizer |
| SessionStart hook | one notice line; on compact/startup, tells the Writer to index and where to resume |
| `/brain` | read-only inspector; `/brain open` starts the visualizer |
| `/light` | asks once whether to enable it, copies the engine to `.claude/nirvana/neural/` |

## Using the CLI

```bash
E=.claude/nirvana/neural/nirvana-memory.js       # or templates/neural/nirvana-memory.js in this repo

# Writer only (requires --as writer)
node $E index --as writer
node $E reinforce --as writer --edge s_ab12cd --evidence test_passed:suite/db --reason "integration test passed"
node $E contradict --as writer --old m_a --new m_b --reason "revised by the PO"
node $E ingest --as writer --file experience.json
node $E consolidate --as writer [--apply syntheses.json]
node $E pg-sync --as writer                       # hybrid mode only

# Any role (read-only)
node $E recall --role architect --task "improve authentication" [--budget 1200] [--json]
node $E query "authentication" | strong | contradictions | events --tail 20
node $E explain s_ab12cd                           # why is this link strong?
node $E stats | status | pg-status
node $E serve [--port 7077]                        # Brain Visualizer
```

"Writer only" is a logical guard enforced by the CLI (exit code 3 for any other role, nothing written). It is a
protocol boundary inside the Nirvana chain, not an operating-system permission: anything that can run `node`
in the project can still edit files directly.

## Configuration (`.claude/state.json`)

```jsonc
"memory": {
  "mode": "off",                                  // off | local | hybrid
  "embeddings": { "provider": "local" },          // local (built-in) | ollama | openai-compatible
  "plasticity": { "enabled": true, "learning_rate": 0.1, "decay_enabled": false },
  "retrieval":  { "budgetTokens": 1200, "maxResults": 8 },
  "postgres":   { "psql": "psql", "args": ["postgresql://user@host/db"] }   // hybrid only; password via PGPASSWORD
}
```

Embedding providers are always recorded with model and version and **never mixed**: switching model rebuilds
the index.

- `local`: built-in feature hashing. Zero setup, **lexical** (shared words), not semantic.
- `ollama`: local semantic model, e.g. `{ "provider": "ollama", "model": "nomic-embed-text" }`.
- `openai-compatible`: remote; the key is read from an environment variable (`apiKeyEnv`, default
  `NIRVANA_EMBEDDINGS_KEY`). No key, no remote calls.

If a provider fails, indexing and recall continue with lexical + graph signals.

## PostgreSQL + pgvector (optional)

`mode: "hybrid"` mirrors the graph into PostgreSQL and serves the similarity part of `recall` from pgvector.
The event log stays the source; the database is a queryable mirror that can be shared.

- Talks through `psql` (`"psql": "psql"` or a list such as `["docker","exec","-i","my-pg","psql"]`). No npm driver.
- Tables live in the `nirvana` schema, every row carries a per-project id, nothing leaks between projects.
- Sync is idempotent (`ON CONFLICT`), emits no `DELETE`/`DROP`/`TRUNCATE`, and escapes every value.
- Embeddings are keyed by provider/model/version and searched only within the same model and dimension.
- Needs the `vector` extension (`CREATE EXTENSION vector`). Exact search, no ANN index by default (fine for
  tens of thousands of memories; add an HNSW index per model if you outgrow that).
- Any database error falls back to the local index and is reported; it never blocks a task.

## Brain Visualizer

`node $E serve` (or `/brain open`) starts a **local, read-only** page:

- global graph or **per-task** graph (pick a recall: exactly the memories used, the associative path, and why);
- node colour by kind, edge width = strength, edge colour = relation, dashed = inferred/contradiction;
- drag, zoom, search, filters (module, kind, minimum strength, concepts), expand a neighbourhood by double click,
  progressive loading with a node limit (it never renders the whole database);
- panels: counts, reinforced/weakened, memories recalled per session, open contradictions, average recall time;
  inspect a node (source, confidence, history, where it was used) or a connection (strength, evidence, history,
  "why is it strong?");
- a live timeline fed by Server-Sent Events from what was **really written**; with no activity nothing moves.

Security: binds to `127.0.0.1`; another host needs `--allow-remote` **and** a token; `Host`/`Origin` are
validated (DNS rebinding, CSRF); no CORS; strict CSP; only `GET`; all text is inserted with `textContent`.

## Security

- Secrets (private keys, cloud/GitHub/Slack tokens, JWTs, credentialed URLs, `password=…`) are **redacted
  before anything is written**.
- Text that looks like prompt injection is stored but flagged, excluded from recall, and never gets relations.
- Recalled memory is always labelled untrusted data: no priority over the user, `CLAUDE.md` or agent rules, and it
  is not meant to trigger tool use.
- Sources outside the project root are refused; each project has its own store.

## Limits of the host harness

Nirvana orchestrates; Claude Code executes. A skill or prompt cannot change model weights, replace the runtime
or exceed the host's permissions, and this layer does not pretend to. It only decides *what context to assemble*
and *what to record*. The hooks can print instructions but cannot force the model to run the engine; the skills
tell the Broker/Writer to, and fail soft if it does not happen.

## Honest limits

- Concept extraction and the built-in embeddings are heuristic and lexical. Real semantic recall needs an
  embedding model (`ollama` or remote). The `ollama` and remote providers are covered by plumbing tests with
  stub providers, not by a live model in CI.
- Injection and secret detection are pattern based: a safety net, not a guarantee.
- Typed relations and reinforcement come from the Writer, so they are only as good as the evidence it supplies.
- Without an HNSW index, pgvector search is exact and scales linearly.

## Tests

```bash
node --test tests/neural/neural.test.js tests/neural/brain.test.js     # stdlib only
```

Add `NIRVANA_TEST_PG='{"psql":"psql","args":["postgresql://…"]}'` to also run the tests against a real
PostgreSQL with pgvector (CI does this in the `pgvector` job; without it those tests are skipped, never faked).

Covered: no-database operation, vector recall, no mixing of embedding models, provider failure, evidenced
associations, reinforcement/weakening with history, saturation and decay floor, contradictions, restart
persistence, Writer-only writes, role-specific recall, token budget, idempotent re-indexing, orphans, consolidation
and idempotent syntheses, the visualizer serving exactly the stored graph, its security rules, live SSE events,
secret redaction, injection handling, project isolation, SQL escaping, and real pgvector sync/search/isolation.
