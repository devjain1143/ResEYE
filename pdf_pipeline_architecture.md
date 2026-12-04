# Automated PDF Data Acquisition and Processing Architecture

**Status:** Proposed architecture\
**Last updated:** 4 December 2026

## 1. Purpose

Automate the acquisition and processing of a new data release containing
approximately **8,000 individual PDF files (about 800 MB total)**.

The existing Render-hosted service already checks the upstream data
source and detects when a new release becomes available. GitHub Actions
is therefore **not responsible for monitoring the source**. It is
triggered by the existing service only after a release is detected.

A release is expected approximately once every six months. The system
must tolerate heavy upstream traffic, transient HTTP failures,
interrupted downloads, duplicate triggers, and processing-runner
failures without restarting the entire acquisition process.

## 2. Goals and non-goals

### Goals

-   Trigger a processing run from the existing Render service.
-   Acquire the list of 8,000 PDF download URLs from the upstream API.
-   Download files with bounded concurrency and respectful retry
    behaviour.
-   Resume after failures without redownloading already verified files.
-   Keep PDFs and progress records in durable external storage.
-   Process the acquired PDFs and publish the resulting data to the
    existing database.
-   Support manual runs and recovery runs.
-   Prevent duplicate processing or publication of the same release.

### Non-goals

-   GitHub Actions will not poll or monitor the upstream source.
-   GitHub Actions artifacts will not be used as permanent storage for
    the PDF collection.
-   The system will not send thousands of simultaneous requests to the
    upstream source.
-   Kubernetes or a permanently running worker cluster is not required
    for the initial implementation.

## 3. High-level architecture

``` mermaid
flowchart TD
    A[Existing Render service] -->|Detects new release| B[Trigger GitHub Actions]
    B --> C[GitHub Actions workflow]
    C --> D[Create or load release record]
    D --> E[Fetch 8,000 PDF URLs]
    E --> F[Persist manifest]
    F --> G[Bounded downloader: batches of 100]
    G --> H[Validate each PDF]
    H -->|Valid| I[External object storage]
    H -->|Retryable failure| G
    I --> J{All required PDFs acquired?}
    J -->|No| G
    J -->|Yes| K[Process stored PDFs in batches]
    K --> L[Generate and validate structured output]
    L --> M[Publish to staging and activate release]
    M --> N[Mark release published]
```

### Component responsibilities

  -----------------------------------------------------------------------
  Component                           Responsibility
  ----------------------------------- -----------------------------------
  Existing Render service             Detect release availability and
                                      initiate a workflow

  GitHub Actions                      Orchestrate acquisition,
                                      processing, and publication

  Upstream API                        Return the list of PDF URLs and
                                      serve the PDFs

  Persistent manifest/database        Track release state and per-PDF
                                      progress

  Object storage                      Store downloaded PDFs and generated
                                      release artifacts

  Python downloader                   Download, retry, validate, and
                                      store individual PDFs

  Python processing scripts           Extract and transform PDF data

  Existing application database       Store the final data consumed by
                                      the web service
  -----------------------------------------------------------------------

## 4. Triggering GitHub Actions from Render

Use GitHub's `workflow_dispatch` REST API. The Render service sends an
authenticated `POST` request when it detects a new release.

Endpoint:

``` http
POST https://api.github.com/repos/OWNER/REPOSITORY/actions/workflows/process.yml/dispatches
Accept: application/vnd.github+json
Authorization: Bearer <GITHUB_TOKEN>
X-GitHub-Api-Version: 2022-11-28
Content-Type: application/json
```

Example body:

``` json
{
  "ref": "main",
  "inputs": {
    "release_id": "upstream-release-identifier"
  }
}
```

The workflow should accept a `release_id` input. Use the upstream's
stable release identifier if available. Otherwise, derive a stable
identifier from authoritative release metadata; do not generate a new
random ID for every trigger.

### Authentication

Preferred production option:

-   Create a GitHub App.
-   Install it only on the required repository.
-   Grant the minimum required repository permission: **Actions:
    write**.
-   Generate a short-lived installation token in the Render service when
    triggering the workflow.

A fine-grained personal access token with Actions write permission can
be used for an initial prototype, but a GitHub App is preferable for
long-term operation.

Store credentials in Render environment variables or a secret manager.
Never put them in frontend code, source files, workflow logs, or
committed configuration.

### Trigger reliability

The Render service should:

1.  Persist that the release has been detected.
2.  Check whether the same release is already queued or running.
3.  Send the workflow dispatch request.
4.  Record the dispatch result and timestamp.
5.  Retry a failed dispatch with bounded backoff.
6.  Avoid treating an HTTP timeout as proof that GitHub did not receive
    the request.

Because a client can time out after GitHub accepted a dispatch, the
workflow itself must be idempotent. Duplicate workflow runs for the same
release must safely load the same release record and avoid duplicating
work.

A successful dispatch response means GitHub accepted the request; it
does not mean processing has completed. Track workflow run status
separately.

## 5. Release and manifest data model

Keep the release state and per-file state outside the GitHub runner. The
runner filesystem is temporary and must not be the only place where
progress is recorded.

A relational database is suitable for this metadata. Object storage
holds the PDF bytes.

### Release record

Suggested fields:

  -----------------------------------------------------------------------
  Field                               Purpose
  ----------------------------------- -----------------------------------
  `release_id`                        Stable unique identifier for the
                                      release

  `status`                            Current overall pipeline state

  `source_release_id`                 Upstream release identifier, if
                                      available

  `expected_file_count`               Expected number of PDFs

  `completed_file_count`              Number of verified files

  `failed_file_count`                 Number of files currently in
                                      terminal/retry state

  `created_at`                        First detection time

  `updated_at`                        Most recent state update

  `workflow_run_id`                   GitHub Actions run identifier, when
                                      known

  `published_at`                      Successful publication time
  -----------------------------------------------------------------------

### Per-PDF manifest record

Suggested fields:

  Field             Purpose
  ----------------- ----------------------------------------------------
  `release_id`      Parent release
  `pdf_id`          Stable file identifier
  `download_url`    URL, if safe and necessary to persist
  `status`          `pending`, `downloading`, `completed`, or `failed`
  `attempt_count`   Number of download attempts
  `http_status`     Last HTTP response code
  `file_size`       Verified byte count
  `checksum`        SHA-256 or source-provided checksum
  `object_key`      Durable object-storage key
  `last_error`      Sanitized error summary
  `updated_at`      Last state update

Use a unique constraint on `(release_id, pdf_id)`. If the upstream
provides signed or short-lived URLs, avoid storing them in logs or
long-lived records. Store stable identifiers and refresh URLs when
necessary.

### Example release state

``` json
{
  "release_id": "release_2026_12",
  "expected_file_count": 8000,
  "completed_file_count": 6240,
  "failed_file_count": 35,
  "status": "downloading"
}
```

## 6. URL-list acquisition

At the start of a release run:

1.  Request the upstream API endpoint that returns the 8,000 PDF URLs.
2.  Validate the API response and expected schema.
3.  Confirm the returned release corresponds to the `release_id` being
    processed.
4.  Check for duplicate or missing PDF identifiers.
5.  Persist the manifest before starting bulk downloads.
6.  Record the retrieval timestamp and any pagination or version
    metadata.

If the API response is paginated, retrieve every page and verify that
the manifest is complete before downloading. Do not assume that
receiving the first response means all 8,000 URLs have been collected.

If the upstream supplies a checksum, file size, or stable document ID,
retain it in the manifest.

## 7. Download strategy

### Initial configuration

Use the following as the initial configuration for a test release:

| Setting | Initial value |
|---|---:|
| Total PDFs | 8,000 |
| Concurrent downloads | 5 |
| Batch size | 100 |
| Maximum attempts | 5 |
| Connection timeout | 15 seconds |
| Read timeout | 60 seconds |
| Retry strategy | Exponential backoff + jitter |

These are starting values, not guaranteed optimal settings. Adjust them
based on the source's actual rate limits, response behaviour, PDF sizes,
and observed failure rates. The maximum-attempt count should be applied
per PDF, not to the entire release.

### Bounded concurrency and batches

Do not start 8,000 simultaneous downloads. Start with a maximum of 5
simultaneous downloads. Process the manifest in logical batches of 100
PDFs. Batch size and concurrency are different concepts: a batch contains
100 file records, while no more than 5 downloads should be active at once.

The downloader should:

1. Select the next batch of up to 100 pending or retryable PDF records.
2. Download files in that batch with a maximum of 5 active requests.
3. Validate each downloaded file.
4. Upload each verified PDF to external object storage.
5. Mark that PDF complete in the persistent manifest only after the
   object upload and validation succeed.
6. Move to the next batch, while preserving retry state for failures.

Use an object key such as:

```text
releases/<release_id>/pdfs/<pdf_id>.pdf
```

Write temporary downloads using a `.part` suffix. Do not expose or
process a partial file as a completed PDF.

### Example download status

| PDF | Status | Action |
|---|---|---|
| PDF 001 | Completed | Skip |
| PDF 002 | Completed | Skip |
| PDF 003 | HTTP 503 | Retry later |
| PDF 004 | Downloading | Continue |
| PDF 005 | HTTP 429 | Respect `Retry-After` |
| PDF 006 | Completed | Skip |

A completed and verified PDF is skipped on subsequent runs. A failed
PDF is retried individually; its failure must not force the entire
release to be downloaded again.

### Timeouts

Use separate connection and read timeouts rather than one unlimited
timeout. Initial values are 15 seconds for connection establishment and
60 seconds for reading response data. Tune these against observed PDF
sizes and upstream response behaviour. A read timeout should not be
interpreted as proof that the server did not receive the request.

### Acquisition completion gate

The downloader must not start the release's PDF-processing stage until
all required manifest entries have reached the verified `completed`
state, all expected files are present in object storage, and the release
completeness checks pass. Files that have exhausted automatic retries
remain failed and must be recovered or explicitly resolved before the
release can proceed to processing and publication.

## 8. Retry and congestion strategy

Classify failures instead of retrying every error in the same way.

  -----------------------------------------------------------------------
  Failure                             Recommended handling
  ----------------------------------- -----------------------------------
  Connection timeout / connection     Retry with exponential backoff and
  reset                               jitter

  Read timeout                        Retry the individual PDF; resume
                                      only if supported

  HTTP 429                            Respect `Retry-After`; reduce
                                      concurrency

  HTTP 500, 502, 503, 504             Retry with backoff; reduce
                                      concurrency if widespread

  HTTP 401 / 403                      Refresh credentials or URLs if
                                      applicable; do not rapidly retry

  HTTP 404                            Check whether the URL expired or
                                      the document is genuinely
                                      unavailable

  Invalid PDF / truncated response    Discard temporary file and retry;
                                      record validation failure

  Checksum mismatch                   Do not mark complete; retry and
                                      investigate repeated mismatches

  Other permanent 4xx                 Record for investigation rather
                                      than retrying indefinitely
  -----------------------------------------------------------------------

### Exponential backoff with jitter

Use capped exponential backoff with random jitter. For example, a retry
schedule might grow approximately from 2 seconds to 5, 10, 20, and 40
seconds, subject to a maximum delay and the upstream's `Retry-After`
value.

Do not let thousands of failed requests retry at the same instant.
Jitter spreads retries over time.

### Adaptive concurrency

Monitor:

-   429 and 503 response rates.
-   Connection and read timeout rates.
-   Average and percentile response times.
-   Successful downloads per minute.

Reduce concurrency when the source is overloaded. Increase it gradually
only when the source is responding consistently.

### Circuit breaker

If a high proportion of requests fail within a short period:

1.  Pause new downloads.
2.  Record the source as temporarily unhealthy.
3.  Wait for a cooldown.
4.  Retry a small number of requests.
5.  Resume gradually if those requests succeed.

This prevents the downloader from worsening an upstream outage.

### Retry limits and manual recovery

Use a bounded number of automatic attempts per file. After the limit is
reached, mark the file as `failed` with its last error. The release
should remain incomplete until the failed files are recovered or
explicitly resolved.

Provide a recovery run that selects only pending and retryable files. It
must not redownload already verified files.

## 9. Resumability and runner failure

GitHub-hosted runners are ephemeral. Local files disappear when the job
ends, is cancelled, or the runner is replaced.

Therefore:

-   Store the manifest in persistent metadata storage.
-   Upload verified PDFs to object storage as soon as practical.
-   Treat object storage plus manifest state as the source of truth.
-   On a new run, reconcile manifest records against objects already
    present.
-   Skip files that are already verified.
-   Retry only pending or retryable files.

If the upstream supports HTTP Range requests, a partially downloaded
file may be resumed. Verify the server's range response and validate the
final file. If Range is unsupported, restart only that individual PDF
from the beginning.

Do not depend on GitHub Actions cache or artifacts for the authoritative
copy of the dataset.

## 10. URL expiry and authentication

The lifetime and authentication requirements of the 8,000 URLs have not
yet been confirmed. This is an important implementation decision.

### If URLs are long-lived

The manifest can retain the URLs for the duration of acquisition,
subject to the source's terms and security requirements.

### If URLs are short-lived or signed

Do not assume a saved URL will remain usable after a runner failure.
Persist stable PDF identifiers and reacquire fresh URLs from the
upstream API when restarting or retrying.

### If authentication is required

Keep upstream credentials in GitHub Actions secrets or a suitable secret
manager. Refresh expiring tokens as needed. Never print authorization
headers, tokens, or signed URLs in logs.

## 11. Object storage

Use external object storage for the permanent PDF collection and
generated artifacts. Cloudflare R2 or Amazon S3 are possible options;
select based on cost, account requirements, region, API compatibility,
and operational needs.

Suggested layout:

``` text
releases/
  <release_id>/
    manifest/
      source-manifest.json
    pdfs/
      <pdf_id>.pdf
    output/
      processed-data.xlsx
      processing-summary.json
    status/
      publication.json
```

The database manifest remains authoritative for per-file status. The
object layout is a storage convention, not a substitute for
transactional state.

Keep the original PDFs immutable. If a file must be replaced after
validation, record the new checksum and replacement event rather than
silently overwriting history.

## 12. PDF processing — batch-after-acquisition hybrid

### Where Python runs

The Python PDF-processing code runs on the GitHub Actions hosted runner.
The Render service triggers the workflow and continues to host the web
application; it does not perform the PDF extraction itself.

### Chosen execution model

Use a **hybrid, two-stage model**:

1. **Acquisition stage:** download PDFs individually, grouped into
   logical batches of 100, while limiting active downloads to 5.
2. **Persistence stage:** validate each PDF and upload it to external
   object storage as soon as it is complete. Update the persistent
   manifest for each file.
3. **Completeness gate:** finish acquisition and verify that all 8,000
   required PDFs are present and valid.
4. **Processing stage:** only after the completeness gate passes, Python
   reads the stored PDFs and processes them in manageable batches.
5. **Output stage:** combine the extracted results, generate the final
   Excel/structured output, validate it, and publish it to the database.

This means the pipeline is **not** `download one PDF -> process it ->
write its result to the live database -> repeat`. It is:

```text
Fetch and persist the 8,000-file manifest
    -> Download PDFs in batches (5 concurrent downloads)
    -> Validate and store each PDF in object storage
    -> Verify that the complete release has been acquired
    -> Process stored PDFs in batches using Python on GitHub Actions
    -> Consolidate and validate the output
    -> Publish the complete release to the database
```

The batch size for processing can be tuned independently from the
acquisition batch size. Processing batches are a memory and recovery
control; they do not mean that partial results should be published to
the live application database.

### Processing steps

1. Confirm the expected manifest count.
2. Confirm every required PDF is marked completed.
3. Confirm each referenced object exists and passes available size or
   checksum checks.
4. Read a manageable group of PDFs from object storage to the runner's
   temporary workspace.
5. Run the existing Python extraction and transformation scripts on
   those PDFs.
6. Persist per-file processing outcomes and intermediate results in a
   durable location or staging database so processing can resume safely.
7. Repeat until all required PDFs have been processed.
8. Generate the final Excel and other required outputs.
9. Validate output schema, row counts, uniqueness, and key constraints
   before publication.

If processing is expensive, process PDFs independently or in manageable
groups. Make each processing unit idempotent so a failed run can resume
without duplicating records. A malformed PDF should be isolated and
reported; it should not silently corrupt the entire release.

### Why this model

- A download failure is isolated to the affected PDF and does not force
  previously verified PDFs to be downloaded again.
- The original PDFs remain available for reprocessing without contacting
  the upstream provider again.
- Acquisition failures and PDF-extraction failures can be diagnosed
  independently.
- The complete release can be validated before it becomes visible to
  the application.
- Processing batches limit memory and local-disk pressure without
  coupling each download to a live database write.

## 13. Database publication

Do not publish partially processed data as if it were a complete
release.

Recommended publication sequence:

1.  Write transformed records into staging tables or a release-specific
    staging area.
2.  Validate counts, uniqueness, required fields, and referential
    integrity.
3.  Run any application-specific consistency checks.
4.  Publish the new release atomically where the database design
    permits.
5.  Update the application's active-release pointer or release metadata.
6.  Mark the release `published`.

Keep the previous published release available until the new release has
passed validation and publication. This gives the application a safe
fallback if a new release fails.

Use database transactions or an equivalent versioned-publication
approach. Retrying publication must not duplicate rows.

## 14. Release state machine

Suggested overall release states:

``` text
DETECTED
   |
   v
QUEUED
   |
   v
FETCHING_URLS
   |
   v
DOWNLOADING (batches of 100; max 5 concurrent)
   |
   v
DOWNLOAD_VALIDATION (all required PDFs verified)
   |
   v
PROCESSING (stored PDFs read in batches)
   |
   v
OUTPUT_VALIDATION
   |
   v
PUBLISHING
   |
   v
PUBLISHED
```

Any stage can transition to `RETRYABLE_FAILED` or `FAILED`, with a
recorded reason. A recovery run resumes from the last durable state
rather than resetting the entire release.

Suggested per-PDF states:

``` text
PENDING -> DOWNLOADING -> VALIDATING -> COMPLETED
                 |             |
                 v             v
             RETRY_WAIT     RETRY_WAIT
                 |
                 v
              FAILED
```

Define exactly which errors are retryable and how a manual operator can
requeue a terminally failed file.

## 15. GitHub Actions workflow considerations

Use separate workflow responsibilities if that makes the implementation
easier to maintain:

-   **Processing workflow:** accepts a `release_id` and runs
    acquisition, processing, and publication.
-   **Recovery workflow:** accepts a `release_id` and retries pending or
    failed work.
-   **Optional manual workflow:** allows an authorized operator to start
    or inspect a release manually.

Use workflow concurrency controls to prevent accidental simultaneous
publication of the same release. Do not rely on concurrency controls
alone for correctness: enforce uniqueness and idempotency in persistent
storage too.

Important GitHub-hosted runner constraints:

-   Standard hosted runner filesystems are temporary.
-   A job has a maximum execution duration; split long work into
    multiple jobs or runs if needed.
-   Private repositories have included Actions minutes and storage
    allowances that depend on the plan and runner type.
-   Scheduled-workflow delays are irrelevant to this design because
    Render initiates the workflow.
-   The 800 MB PDF collection should not be stored as a GitHub Actions
    artifact.

Check current GitHub limits and billing for the repository's plan before
deployment, since allowances and runner specifications can change.

## 16. Observability and operational controls

Record structured logs and metrics for each `release_id` and `pdf_id`.

At minimum, expose:

-   Current release state.
-   Total, completed, pending, and failed PDF counts.
-   Download throughput.
-   Retry count and last error by PDF.
-   HTTP status-code distribution.
-   Current concurrency.
-   Processing progress.
-   Publication status.
-   GitHub workflow run URL and run ID.

Never log access tokens, authorization headers, or full signed download
URLs.

Provide an operator-friendly way to:

-   Inspect a release.
-   See failed PDFs and their errors.
-   Retry failed or pending PDFs.
-   Restart a failed processing stage.
-   Re-run publication safely.
-   Confirm which release is currently active.

## 17. Security

-   Use a GitHub App or narrowly scoped token for workflow dispatch.
-   Store secrets only in protected environment variables or secret
    storage.
-   Restrict who can manually dispatch production workflows.
-   Validate upstream API responses and downloaded file types.
-   Treat PDF contents and filenames as untrusted input.
-   Avoid using upstream filenames directly as filesystem paths or
    object keys.
-   Apply resource limits to PDF parsing to protect against malformed or
    unusually large files.
-   Use TLS for API, object-storage, and database connections.
-   Keep logs free of secrets and signed URLs.

## 18. Suggested initial configuration

These are starting points to validate with a test release, not fixed
capacity guarantees.

  Setting                                                      Initial value
  ------------------------------ -------------------------------------------
  Expected PDFs                                                        8,000
  Approximate total size                                              800 MB
  Initial download concurrency                                             5
  Initial batch size                                                     100
  Connection timeout                                              15 seconds
  Read timeout                                                    60 seconds
  Automatic attempts per file                                              5
  Retry strategy                      Capped exponential backoff with jitter
  Storage                                            External object storage
  Progress metadata                                      Persistent database
  Trigger                               Render to GitHub `workflow_dispatch`
  Processing                       Existing Python scripts on GitHub Actions

Tune concurrency and timeout settings using measured upstream behaviour.
Confirm GitHub runner disk, memory, job duration, and billing limits
before running the full release.

## 19. Implementation plan

### Phase 1 --- Trigger and orchestration

-   Create the GitHub Actions workflow with a `release_id` input.
-   Configure secure Render-to-GitHub authentication.
-   Make trigger handling idempotent.
-   Persist release records and workflow run IDs.

### Phase 2 --- Manifest and downloader

-   Implement URL-list retrieval and validation.
-   Persist all 8,000 file records.
-   Implement bounded concurrent downloads.
-   Add retry classification, backoff, jitter, and adaptive concurrency.
-   Validate and upload each PDF to object storage.
-   Test interruption and recovery.

### Phase 3 --- Processing

-   Integrate the existing Python processing scripts.
-   Add per-file or per-batch progress tracking.
-   Validate generated Excel and structured data.
-   Test malformed PDFs and partial processing failures.

### Phase 4 --- Safe publication

-   Implement staging and validation.
-   Publish the new release atomically or through a versioned
    active-release pointer.
-   Ensure repeat publication is idempotent.
-   Retain the previous active release until the new one is verified.

### Phase 5 --- Failure testing

Test at least these cases before production:

-   Render sends the same trigger twice.
-   GitHub accepts a trigger but Render times out waiting for the
    response.
-   URL-list API fails or returns an incomplete list.
-   Several PDFs return 429 or 503.
-   A download times out halfway through.
-   A URL expires before a retry.
-   A runner is cancelled during acquisition.
-   Object storage upload fails after a successful download.
-   A PDF is corrupt or unexpectedly large.
-   Database publication fails midway.
-   A recovery run is started while another run is active.

## 20. Decisions still to confirm

The architecture is defined, but these source-specific details must be
established before implementation:

1.  **URL lifetime:** Do the PDF URLs remain valid for days, or do they
    expire after minutes or hours?
2.  **Authentication:** Are the PDF URLs public, or do they require a
    token/session?
3.  **Rate limits:** Does the provider document request limits or return
    `Retry-After`?
4.  **Resume support:** Do the PDF servers support HTTP Range requests?
5.  **Integrity metadata:** Does the URL-list API include file sizes,
    checksums, stable document IDs, or release IDs?
6.  **Release consistency:** Can the provider change the URL list while
    a release is being downloaded?
7.  **Database publishing:** Can the application use staging tables or a
    versioned active-release pointer?

These answers determine the exact downloader and recovery
implementation. They do not change the overall architecture.

------------------------------------------------------------------------

## Final recommendation

Use the existing Render service as the release detector and trigger,
GitHub Actions as the on-demand orchestration and compute layer, a
persistent database for release/file progress, and external object
storage for PDFs and generated artifacts.

The key reliability principle is:

**A release is a collection of independently tracked files, not one
indivisible download job.**

Persist progress outside the runner, verify each PDF before marking it
complete, and make every stage safe to retry. That way, a timeout or
runner failure affects only unfinished work rather than forcing all
8,000 PDFs to be downloaded and processed again.
