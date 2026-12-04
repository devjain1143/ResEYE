-- Phase 3: Durable per-PDF extraction state for resumable batch processing

CREATE TABLE IF NOT EXISTS pipeline_pdf_processing (
  id                BIGSERIAL PRIMARY KEY,
  release_id        TEXT NOT NULL REFERENCES pipeline_releases(release_id) ON DELETE CASCADE,
  pdf_id            TEXT NOT NULL,
  status            TEXT NOT NULL DEFAULT 'PENDING' CHECK (
                      status IN ('PENDING', 'PROCESSED', 'FAILED')
                    ),
  extracted_row     JSONB,
  last_error        TEXT,
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (release_id, pdf_id)
);

CREATE INDEX IF NOT EXISTS idx_pipeline_processing_release_status
  ON pipeline_pdf_processing (release_id, status);
