"""Phase 1 orchestrator entrypoint for GitHub Actions PDF pipeline."""

import os
import sys
import psycopg

from downloader import run_acquisition
from processor import run_processing
from publisher import run_publication


def require_env(name: str) -> str:
    value = os.environ.get(name, "").strip()
    if not value:
        raise RuntimeError(f"Missing required environment variable: {name}")
    return value


def load_or_init_release(conn: psycopg.Connection, release_id: str, run_id: str, run_url: str) -> dict:
    with conn.cursor() as cur:
        cur.execute(
            """
            INSERT INTO pipeline_releases (release_id, status, workflow_run_id, workflow_run_url)
            VALUES (%s, 'QUEUED', %s, %s)
            ON CONFLICT (release_id) DO UPDATE
              SET workflow_run_id = EXCLUDED.workflow_run_id,
                  workflow_run_url = EXCLUDED.workflow_run_url,
                  updated_at = now()
            RETURNING release_id, status, expected_file_count, completed_file_count, failed_file_count
            """,
            (release_id, run_id, run_url),
        )
        row = cur.fetchone()
    conn.commit()
    return {
        "release_id": row[0],
        "status": row[1],
        "expected_file_count": row[2],
        "completed_file_count": row[3],
        "failed_file_count": row[4],
    }


def main() -> int:
    release_id = require_env("RELEASE_ID")
    db_url = require_env("RESBOT_DATABASE_URL")
    mode = os.environ.get("PIPELINE_MODE", "process").strip()
    run_id = os.environ.get("GITHUB_RUN_ID", "").strip() or None
    run_url = os.environ.get("GITHUB_RUN_URL", "").strip() or None

    with psycopg.connect(db_url) as conn:
        release = load_or_init_release(conn, release_id, run_id, run_url)

        print(
            f"[pipeline] mode={mode} release_id={release['release_id']} "
            f"status={release['status']} expected={release['expected_file_count']} "
            f"completed={release['completed_file_count']} failed={release['failed_file_count']} "
            f"run_id={run_id}"
        )

        if release["status"] == "PUBLISHED" and mode != "recovery":
            print(f"[pipeline] release_id={release_id} is already PUBLISHED; exiting idempotently.")
            return 0

        if release["status"] not in ("PROCESSING", "OUTPUT_VALIDATION", "PUBLISHING"):
            counts = run_acquisition(conn, release_id, mode=mode)
            print(f"[pipeline] Phase 2 acquisition complete for release_id={release_id}: {counts}")

        if release["status"] not in ("OUTPUT_VALIDATION", "PUBLISHING"):
            summary = run_processing(conn, release_id)
            print(f"[pipeline] Phase 3 processing complete for release_id={release_id}: {summary}")

        pub_result = run_publication(conn, release_id)
        print(f"[pipeline] Phase 4 publication complete for release_id={release_id}: {pub_result}")

    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:
        print(f"[pipeline] ERROR: {exc}", file=sys.stderr)
        sys.exit(1)
