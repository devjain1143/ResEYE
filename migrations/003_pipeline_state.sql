-- Phase 1: Persistent state for automated PDF acquisition and processing pipeline

CREATE TABLE IF NOT EXISTS pipeline_releases (
  release_id            TEXT PRIMARY KEY,
  status                TEXT NOT NULL DEFAULT 'DETECTED' CHECK (
                          status IN (
                            'DETECTED',
                            'QUEUED',
                            'FETCHING_URLS',
                            'DOWNLOADING',
                            'DOWNLOAD_VALIDATION',
                            'PROCESSING',
                            'OUTPUT_VALIDATION',
                            'PUBLISHING',
                            'PUBLISHED',
                            'RETRYABLE_FAILED',
                            'FAILED'
                          )
                        ),
  source_release_id     TEXT,
  expected_file_count   INTEGER NOT NULL DEFAULT 0,
  completed_file_count  INTEGER NOT NULL DEFAULT 0,
  failed_file_count     INTEGER NOT NULL DEFAULT 0,
  workflow_run_id       TEXT,
  workflow_run_url      TEXT,
  dispatch_attempts     INTEGER NOT NULL DEFAULT 0,
  last_dispatched_at    TIMESTAMPTZ,
  last_error            TEXT,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  published_at          TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_pipeline_releases_status
  ON pipeline_releases (status, updated_at DESC);

CREATE TABLE IF NOT EXISTS pipeline_pdf_manifest (
  id             BIGSERIAL PRIMARY KEY,
  release_id     TEXT NOT NULL REFERENCES pipeline_releases(release_id) ON DELETE CASCADE,
  pdf_id         TEXT NOT NULL,
  download_url   TEXT,
  status         TEXT NOT NULL DEFAULT 'PENDING' CHECK (
                   status IN (
                     'PENDING',
                     'DOWNLOADING',
                     'VALIDATING',
                     'COMPLETED',
                     'RETRY_WAIT',
                     'FAILED'
                   )
                 ),
  attempt_count  INTEGER NOT NULL DEFAULT 0,
  http_status    INTEGER,
  file_size      BIGINT,
  checksum       TEXT,
  object_key     TEXT,
  last_error     TEXT,
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (release_id, pdf_id)
);

CREATE INDEX IF NOT EXISTS idx_pipeline_manifest_release_status
  ON pipeline_pdf_manifest (release_id, status);
