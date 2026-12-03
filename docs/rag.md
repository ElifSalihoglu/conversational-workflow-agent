# Knowledge and RAG

Answering questions from documents, with citations. **It is disabled:** the application configures no relevance gate, so with `RAG_ENABLED=true` the server refuses to start. The pipeline was [evaluated once](#evaluation) with the real models, and the result did not support enabling it.

See also: [architecture](architecture.md), [security](security.md#document-answering-rag), [evaluation](evaluation.md).

## Pipeline

```text
ingestion   knowledge-base/ + manifest → load → chunk → embed → PostgreSQL + pgvector
a question  router or interpreter: DOCUMENT_QUESTION
            → sanitize → full-text + vector search → RRF → relevance gate (none exists yet)
            → generation over the evidence → citation check → code-appended notices
```

| Step | Module (`src/rag/`) | Behaviour |
|---|---|---|
| Load | `load.ts`, `provenance.ts` | One document per Markdown heading section, JSON entry or PDF page (text layer only, no OCR). A file that is empty, malformed, of an unsupported type or missing from the manifest is skipped with a reason, never partially used |
| Chunk | `chunk.ts` | At most 500 estimated tokens (characters / 3) with up to 75 of overlap, inside one section or page. Each chunk has a SHA-256 content hash |
| Ingest | `ingest.ts`, `embeddings.ts`, `store.ts` | `text-embedding-3-small` (1536 dimensions). Embeddings of known content hashes are reused; only changed rows are written. Each source is replaced in one transaction, so a failed run keeps that source's old rows and can be rerun |
| Retrieve | `retrieve.ts`, `rrf.ts` | The question is sanitized, then German full-text search and exact cosine search return 20 candidates each, merged by Reciprocal Rank Fusion (k = 60); the best `RAG_TOP_K` remain |
| Gate | `generate.ts` (`RelevanceGate`) | Required, with no default. It can only remove chunks. Vector search always returns its nearest chunks and RRF scores are not confidence, so nothing is answered ungated |
| Generate | `generate.ts` | Whole chunks up to 3 000 estimated tokens of evidence. The answer is accepted only with at least one citation, all of them ids that were supplied. Source metadata is built by code. The output lists the citations before the text, so that a [streamed preview](architecture.md#streaming) can be checked against them |
| Compose | `runtime.ts`, `src/app/knowledgeService.ts` | The only production wiring. Replies have type `knowledge` with `citations` |

## In the conversation

- The entry router and the workflow interpreter can propose `DOCUMENT_QUESTION`: an informational question about the provider that no approved FAQ answers, not about the customer's own data and not a request. Approved FAQs stay verbatim and never consult documents.
- **While disabled** (the default) such a question gets the same fixed "keine Information" reply as an unsupported one. Nothing is searched and no database is needed.
- When enabled, a question that also carries a change request or credentials is clarified, not answered. Inside a workflow the answer is followed by the prompt for what is still missing; the workflow state is not touched and numbers in the question fill no slot.
- Retrieval, gate and generation share the turn deadline. Missing evidence and temporary failures (including an unreachable database) give a fixed reply; authentication, quota and configuration failures of the model APIs fail the turn.

## Knowledge base

40 German documents in `knowledge-base/` (Markdown, JSON and text PDF), 186 chunks, about 7 450 words without URLs. Topics: billing, contracts, tariffs, photovoltaics, payments, metering, moving, customer service and regulation.

| Classification | Documents | Chunks | Meaning |
|---|---|---|---|
| `industry_fact` | 25 | 123 | Original summaries of public sources (gesetze-im-internet.de, Bundesnetzagentur, Verbraucherzentrale, Bundestag), headed "Branchenwissen", with source URLs, checked on 2026-12-03. Not legal advice |
| `fictional_policy` | 15 | 63 | Invented rules, tariffs, prices and fees of the demo utility. They describe no real company. The FAQ catalog and the workflow rules in `src/` stay authoritative |

## Provenance

`knowledge-sources/manifest.json` (outside the ingestion directory) lists every document with its `classification`, `sources`, `verifiedOn`, and where applicable `validFrom`, `validUntil` and a German `validityNote`. An `industry_fact` needs sources and a verification date; an invalid or duplicate entry stops ingestion, and a file without an entry is skipped.

These fields are copied to every chunk and its stored metadata, and given to the model with the evidence. The prompt requires company rules to be attributed to the company and never presented as law. Independently of what the model writes, **code appends a notice** when a cited chunk is a fictional policy, is expired or not yet valid (date in Europe/Berlin), or carries a time limit. Citations returned to the client contain the location (file, section, entry or page), not the provenance fields.

To add or change a document: edit the file, add or update its manifest entry (keeping `sources` equal to the URLs named in the document), and run a dry run. `provenance.test.ts` checks that the shipped knowledge base is fully classified.

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `RAG_ENABLED` | `false` | `true` or `false`. `true` currently stops the start (no relevance gate) |
| `DATABASE_URL` | – | `postgres://` URL; required when enabled and for ingestion |
| `RAG_TOP_K` | `5` | 1 – 20; read only when enabled |
| `RAG_DB_PASSWORD`, `RAG_DB_PORT` | – , `5432` | Used by `docker-compose.yml` (PostgreSQL 17 + pgvector, published on `127.0.0.1` only) |
| `RAG_TEST_DATABASE_URL` | – | Database for `npm run test:rag` and `npm run test:db` |

Embedding calls use the `OPENAI_*` timeout and retry settings; generation also uses `OPENAI_MODEL`. The embedding model is fixed, because the column is `vector(1536)`.

## Ingestion and pruning

Set `RAG_DB_PASSWORD` and `DATABASE_URL` in `.env` (see `.env.example`), then:

```bash
docker compose up -d --wait               # the schema comes from db/migrations/, applied by ingestion or the server
npm run rag:ingest -- --dry-run           # calls no API, writes nothing
npm run rag:ingest                        # paid: embeds new or changed text
npm run rag:ingest -- --dry-run --prune   # also lists rows that would be removed
npm run rag:ingest -- --prune             # ingests, then removes them
```

With Docker Compose the same tool runs in the backend image ([commands](../README.md#docker-compose)).

Without a database or `.env`, `npx tsx src/rag/ingestCli.ts --dry-run` checks loading and chunking only; it assumes an empty store and cannot say what pruning would delete.

Rows of deleted or renamed files are **kept** by default and reported. `--prune` removes them, each source in one transaction, only after every file was ingested. It is refused, before anything is embedded, written or deleted (in a dry run too), when:

- any file was skipped (empty, malformed, unsupported or unclassified),
- the knowledge base yielded no documents, or
- none of the stored sources is present any more (typically a wrong or partly mounted directory).

A rename keeps the stored embedding of unchanged text. If every file really was renamed or replaced at once, ingest without `--prune` first; the next `--prune` then finds the new sources and removes the old ones.

## Evaluation

Run once on 2026-12-03 ([figures, failed cases and limits](evaluation.md#final-evaluation)). A cosine-similarity threshold of 0.52, chosen on the calibration set, served as candidate gate; it exists only in `eval/final/`.

| Held-out | Result |
|---|---|
| Retrieval, top 5 | hit and recall 100 %, MRR 0.95 |
| Answerable questions answered correctly | 75 % (15/20), target 80 % |
| Unanswerable questions declined | 7/7 |
| Invented facts found in replies | none (reviewed by the assistant, not independently) |

**Decision: RAG stays disabled.** The errors were mostly refusals to answer, but the target set beforehand was missed, and the sample is small. Enabling it later means choosing to accept that or improving the answer step, adding the gate to the application, and measuring again on new cases.

## Known limitations

- Cannot be enabled: the application has no relevance gate, and the [evaluated threshold](#evaluation) was not adopted.
- Citations show which passages the model points to, not that every statement follows from them.
- The knowledge base is not a legal review. Long statutes were checked only in the cited sections, and the information reflects 2026-12-03. Review it by 2027-01-01: the EEG 2023 is approved only until 2026-12-31 and its successor was not law at the time of checking.
- Nothing re-checks sources or removes expired documents; validity only affects the prompt and the notices.
- The invented company values are demonstration data and have not been approved as business rules.
- German only. Vector search is exact (sequential), without an ANN index, which suits only a small corpus.
- Token counts are estimates. The five largest evidence entries come close to the 3 000-token budget; a chunk that does not fit is left out.
- A dry run applies no migrations, so with `DATABASE_URL` it needs a database that has been migrated.
- Rows stored without a classification are not presented as law, but get no notice. Ingestion from the shipped manifest creates none.
- The citation display and the streamed preview in the frontend have not been checked visually.
