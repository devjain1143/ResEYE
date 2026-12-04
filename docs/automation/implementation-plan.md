# Automated PDF Pipeline — Phase-Wise Implementation Plan

**Source Architecture:** [pdf_pipeline_architecture.md](../../pdf_pipeline_architecture.md)  
**Scope:** End-to-end acquisition, validation, processing, and atomic publication of ~8,000 PDFs (~800 MB) triggered by the Render-hosted service and executed on GitHub Actions.

---

## Phase 0 — Source Discovery & Infrastructure Provisioning

Lock down the open source-specific decisions (Architecture §20) and provision external dependencies before writing pipeline code.

### Tasks
1. **Confirm Upstream Behaviour**
   - Determine PDF URL lifetime (long-lived vs. short-lived/signed).
   - Confirm authentication mechanism (public vs. token/session) and token refresh rules.
   - Measure/document rate limits, `Retry-After` support, and HTTP `Range` request support.
   - Verify whether the URL-list API provides pagination, checksums, file sizes, stable `pdf_id`, and stable `release_id`, and whether the list can mutate mid-release.
2. **Provision External Object Storage**
   - Select and provision Tigris
   use tigris for external storage.
   - Define bucket layout: `releases/<release_id>/{manifest,pdfs,output,status}/`.
   - Create least-privilege credentials for GitHub Actions (read/write to `releases/*`).
3. **Configure GitHub Trigger Authentication**
   - Create a GitHub App installed on the target repository with `Actions: write` (or a fine-grained PAT for initial prototyping).
   - Store credentials in Render environment variables; store object storage and upstream secrets in GitHub Actions secrets.
4. **Confirm GitHub Actions Runner & DB Strategy**
   - Verify repository plan Actions minutes, runner disk/memory limits, and job timeout strategy.
   - Confirm database publishing strategy (staging tables vs. versioned active-release pointer in PostgreSQL).

### Exit Criteria
- All 7 items in Architecture §20 documented and signed off.
- Object storage bucket accessible from a test GitHub Actions job.
- Render can mint/use credentials to call GitHub `workflow_dispatch`.

---

## Phase 1 — State Model, Trigger & Workflow Orchestration

Establish persistent state outside ephemeral runners and wire reliable, idempotent Render-to-GitHub triggering.

### Tasks
1. **Database Schema & Migrations (`migrations/`)**
   - Add `pipeline_releases` table: `release_id` (PK), `status`, `source_release_id`, `expected_file_count`, `completed_file_count`, `failed_file_count`, `workflow_run_id`, `created_at`, `updated_at`, `published_at`.
   - Add `pipeline_pdf_manifest` table: `release_id`, `pdf_id`, `download_url` (only if long-lived/safe), `status` (`PENDING`, `DOWNLOADING`, `VALIDATING`, `COMPLETED`, `RETRY_WAIT`, `FAILED`), `attempt_count`, `http_status`, `file_size`, `checksum`, `object_key`, `last_error`, `updated_at`, with unique constraint on `(release_id, pdf_id)`.
   - Enforce the release state machine (`DETECTED` → `QUEUED` → `FETCHING_URLS` → `DOWNLOADING` → `DOWNLOAD_VALIDATION` → `PROCESSING` → `OUTPUT_VALIDATION` → `PUBLISHING` → `PUBLISHED`, plus `RETRYABLE_FAILED` / `FAILED`).
2. **Render Trigger Service (`server/`)**
   - Persist `DETECTED` release record before dispatching.
   - Check if `release_id` is already queued/running to prevent duplicate dispatches.
   - Call `POST /repos/{owner}/{repo}/actions/workflows/process.yml/dispatches` with `release_id` input.
   - Record dispatch result/timestamp; retry failed dispatches with bounded backoff; do not treat HTTP timeouts as guaranteed non-delivery.
3. **GitHub Actions Workflows (`.github/workflows/`)**
   - Create `process.yml` accepting `release_id` via `workflow_dispatch`.
   - Create `recovery.yml` accepting `release_id` for manual/targeted recovery runs.
   - Configure workflow `concurrency` groups keyed by `release_id` (supplemented by DB-level locking/idempotency).
   - On workflow start, load or initialize the release record and persist `workflow_run_id`.

### Exit Criteria
- Triggering from Render creates a `pipeline_releases` row and launches `process.yml`.
- Duplicate triggers or timeout retries for the same `release_id` load the existing release without resetting progress.

---

## Phase 2 — URL-List Acquisition & Resilient Downloader

Acquire the 8,000-file manifest and download/verify every PDF into durable object storage with bounded concurrency and resumability.

### Tasks
1. **URL-List Acquisition**
   - Fetch all pages from the upstream URL-list API; validate response schema and confirm match with `release_id`.
   - Check for duplicate or missing `pdf_id` values.
   - Persist `source-manifest.json` to object storage and bulk-upsert all `pipeline_pdf_manifest` rows before starting downloads.
   - If URLs are short-lived, store stable `pdf_id`s and implement on-demand URL refresh.
2. **Bounded Concurrent Downloader (Python)**
   - Process manifest in logical batches of `100`, with max `5` concurrent downloads.
   - Stream downloads to `<pdf_id>.pdf.part`; use separate connection (`15s`) and read (`60s`) timeouts.
   - Support HTTP `Range` resume where upstream allows; otherwise restart individual PDF cleanly.
   - Validate each downloaded file (non-empty, valid PDF header/structure, expected size/checksum if available) before removing `.part`.
   - Upload verified PDF immediately to `releases/<release_id>/pdfs/<pdf_id>.pdf` and mark `COMPLETED` in DB only after upload succeeds.
3. **Retry, Congestion Control & Circuit Breaker**
   - Classify errors per Architecture §8:
     - `429`: respect `Retry-After`, reduce concurrency.
     - `500/502/503/504` & timeouts/resets: capped exponential backoff + jitter (e.g., 2s → 5s → 10s → 20s → 40s), max `5` attempts per PDF.
     - `401/403`: refresh credentials/URLs without tight-loop retries.
     - `404` / permanent `4xx` / corrupt PDF / checksum mismatch: record error and isolate.
   - Implement adaptive concurrency based on 429/503 rates, timeouts, and throughput.
   - Implement circuit breaker to pause new downloads on sustained high failure rates, cool down, probe, and gradually resume.
4. **Reconciliation & Acquisition Completeness Gate**
   - On startup (including recovery runs), reconcile DB manifest against existing objects in storage and skip verified `COMPLETED` PDFs.
   - Block transition to `PROCESSING` unless all expected PDFs are `COMPLETED` in DB and verified in object storage.

### Exit Criteria
- Test batch and full 8,000-file acquisition complete with bounded concurrency.
- Terminated/cancelled runner resumes from object storage + DB manifest without redownloading verified PDFs.
- Failed files remain isolated in `FAILED` / `RETRY_WAIT` without blocking verified files.

---

## Phase 3 — Batch PDF Processing & Output Validation

Run existing Python extraction scripts in isolated batches over stored PDFs and validate consolidated outputs.

### Tasks
1. **Batch Processing Runner (Python on GitHub Actions)**
   - Verify acquisition completeness gate before starting.
   - Read PDFs from object storage in manageable batches to temporary runner disk.
   - Execute existing Python extraction/transformation scripts with resource limits (memory/timeout guards against malformed or oversized PDFs).
   - Persist per-file/per-batch processing outcomes and intermediate results durably so interrupted processing can resume without duplicating work.
   - Isolate and report malformed PDFs rather than silently corrupting the release.
2. **Output Consolidation & Validation**
   - Combine batch results and generate final artifacts (`processed-data.xlsx`, `processing-summary.json`) in `releases/<release_id>/output/`.
   - Validate output schema, expected row counts, uniqueness, and key constraints before advancing to `PUBLISHING`.

### Exit Criteria
- Processing resumes cleanly if interrupted mid-batch.
- Malformed PDFs are flagged and isolated; valid releases produce validated output artifacts in object storage.

---

## Phase 4 — Safe Atomic Publication

Publish validated release data to the live application database without exposing partial state or breaking rollback.

### Tasks
1. **Staging & Pre-Publication Checks**
   - Load transformed records into release-specific staging tables or versioned release partition.
   - Run count, uniqueness, required-field, and referential-integrity checks.
2. **Atomic Activation & Idempotency**
   - Publish/activate the new release inside a database transaction (or atomic active-release pointer swap).
   - Ensure re-running publication for the same `release_id` is idempotent (no duplicate rows).
   - Retain the previous active release until the new release passes all checks and is marked `PUBLISHED` (also write `releases/<release_id>/status/publication.json`).

### Exit Criteria
- Live application serves the previous release throughout acquisition, processing, and staging.
- Publication failure leaves the previous active release intact; retry completes cleanly without duplicate data.

---

## Phase 5 — Observability, Operator Controls & Failure Testing

Add operational visibility/recovery tooling and verify resilience against all required failure scenarios before production cutover.

### Tasks
1. **Observability & Secret Hygiene**
   - Emit structured logs and metrics per `release_id` and `pdf_id`: release state, total/completed/pending/failed counts, throughput, HTTP status distribution, active concurrency, processing progress, publication status, and GitHub workflow run URL/ID.
   - Audit all logs to ensure tokens, `Authorization` headers, and signed URLs are never printed.
2. **Operator Controls**
   - Provide CLI/admin endpoints or workflow inputs to: inspect a release, list failed PDFs with errors, requeue failed/pending PDFs, restart a failed processing stage, re-run publication safely, and confirm the active release.
3. **Mandatory Failure Testing (Architecture §19 Phase 5)**
   Execute and verify all 11 scenarios:
   - [ ] Render sends the same trigger twice.
   - [ ] GitHub accepts a trigger while Render times out waiting for the response.
   - [ ] URL-list API fails or returns an incomplete list.
   - [ ] Multiple PDFs return HTTP `429` or `503`.
   - [ ] A download times out mid-transfer.
   - [ ] A signed/expiring URL expires before retry.
   - [ ] GitHub Actions runner is cancelled during acquisition.
   - [ ] Object storage upload fails after a successful download.
   - [ ] A PDF is corrupt or unexpectedly large.
   - [ ] Database publication fails midway.
   - [ ] A recovery run is started while another run is active.

### Exit Criteria
- All 11 failure test cases pass with zero data corruption, zero duplicate publication, and verified recovery.
- Production runbook documented for 6-month release cycles and manual recovery.
