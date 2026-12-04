"""Phase 2: Bounded concurrent PDF acquisition with retry, backoff, circuit breaker, and DB manifest."""

import hashlib
import os
import random
import tempfile
import threading
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

import psycopg
import requests

from storage import StorageClient
from processor import extract_pdf_record, upsert_processing_batch

DEFAULT_BASE_URL = "https://academic.iiitbhopal.ac.in/api/StudentPortal/GetMarkSheetPdf"
DEFAULT_AUTH_URL = "https://academic.iiitbhopal.ac.in/abctdefoghikjklemnoncba"


def fetch_upstream_token() -> str | None:
    username = os.environ.get("UPSTREAM_USERNAME", "").strip()
    password = os.environ.get("UPSTREAM_PASSWORD", "").strip()
    if not username or not password:
        return None

    auth_url = os.environ.get("UPSTREAM_AUTH_URL", DEFAULT_AUTH_URL).strip()
    res = requests.post(
        auth_url,
        headers={
            "Accept": "application/json, text/plain, */*",
            "Content-Type": "application/x-www-form-urlencoded",
        },
        data={"grant_type": "password", "username": username, "password": password, "usertype": "Student"},
        timeout=15,
    )
    res.raise_for_status()
    token = res.json().get("access_token")
    if not token:
        raise RuntimeError("Upstream login response missing access_token")
    return token


class AuthExpiredError(RuntimeError):
    """Raised when upstream returns 401/403 so we do not mistake auth failure for end-of-release."""


class AdaptiveController:
    """Tracks concurrency, cooldowns, and circuit-breaker state across worker threads."""

    def __init__(self, max_concurrency: int = 5):
        self.lock = threading.Lock()
        self.max_concurrency = max(1, max_concurrency)
        self.current_concurrency = self.max_concurrency
        self.recent_outcomes: list[bool] = []
        self.cooldown_until = 0.0

    def wait_if_cooling(self) -> None:
        with self.lock:
            remaining = self.cooldown_until - time.monotonic()
        if remaining > 0:
            time.sleep(remaining)

    def record_success(self) -> None:
        with self.lock:
            self.recent_outcomes.append(True)
            self.recent_outcomes = self.recent_outcomes[-50:]
            if len(self.recent_outcomes) >= 20 and sum(self.recent_outcomes[-20:]) == 20:
                if self.current_concurrency < self.max_concurrency:
                    self.current_concurrency += 1

    def record_congestion(self, retry_after_s: float = 0.0) -> None:
        with self.lock:
            self.recent_outcomes.append(False)
            self.recent_outcomes = self.recent_outcomes[-50:]
            self.current_concurrency = max(1, self.current_concurrency - 1)
            delay = max(retry_after_s, 5.0)
            # Circuit breaker: if >= 60% of last 20 requests failed, cool down 30s
            if len(self.recent_outcomes) >= 20:
                fail_rate = 1.0 - (sum(self.recent_outcomes[-20:]) / 20.0)
                if fail_rate >= 0.6:
                    delay = max(delay, 30.0)
            self.cooldown_until = max(self.cooldown_until, time.monotonic() + delay)


def parse_retry_after(header_val: str | None) -> float:
    if not header_val:
        return 0.0
    try:
        return max(0.0, float(header_val.strip()))
    except ValueError:
        return 0.0


def validate_pdf_file(path: Path) -> tuple[int, str]:
    size = path.stat().st_size
    if size < 100:
        raise ValueError(f"Downloaded file too small ({size} bytes)")
    hasher = hashlib.sha256()
    with path.open("rb") as f:
        header = f.read(5)
        if header != b"%PDF-":
            raise ValueError("Invalid PDF header")
        hasher.update(header)
        while chunk := f.read(65536):
            hasher.update(chunk)
    return size, hasher.hexdigest()


def download_single_pdf(
    session: requests.Session,
    storage: StorageClient,
    controller: AdaptiveController,
    release_id: str,
    base_url: str,
    form_no: str,
    pdf_id: int,
    headers: dict,
    work_dir: Path,
    max_attempts: int,
    connect_timeout: float,
    read_timeout: float,
) -> dict:
    object_key = f"releases/{release_id}/pdfs/{pdf_id}.pdf"
    url = f"{base_url}?FormNo={form_no}&id={pdf_id}"
    part_path = work_dir / f"{pdf_id}.pdf.part"

    last_status = None
    last_error = None

    for attempt in range(1, max_attempts + 1):
        controller.wait_if_cooling()
        try:
            with session.get(
                url,
                headers=headers,
                stream=True,
                timeout=(connect_timeout, read_timeout),
            ) as res:
                last_status = res.status_code

                if res.status_code in (401, 403):
                    raise AuthExpiredError(f"Upstream auth rejected (HTTP {res.status_code})")

                if res.status_code == 429:
                    retry_after = parse_retry_after(res.headers.get("Retry-After"))
                    controller.record_congestion(retry_after)
                    last_error = "HTTP 429 rate limited"
                elif res.status_code in (502, 503, 504):
                    controller.record_congestion()
                    last_error = f"HTTP {res.status_code}"
                elif res.status_code == 200:
                    with part_path.open("wb") as out:
                        for chunk in res.iter_content(chunk_size=65536):
                            if chunk:
                                out.write(chunk)
                    file_size, checksum = validate_pdf_file(part_path)
                    storage.upload_file(part_path, object_key, content_type="application/pdf")
                    extracted_row = None
                    proc_error = None
                    try:
                        extracted_row = extract_pdf_record(part_path)
                    except Exception as proc_exc:
                        proc_error = str(proc_exc)[:300]
                    part_path.unlink(missing_ok=True)
                    controller.record_success()
                    return {
                        "pdf_id": str(pdf_id),
                        "status": "COMPLETED",
                        "attempt_count": attempt,
                        "http_status": 200,
                        "file_size": file_size,
                        "checksum": checksum,
                        "object_key": object_key,
                        "last_error": None,
                        "terminal_miss": False,
                        "extracted_row": extracted_row,
                        "proc_error": proc_error,
                    }
                else:
                    # Non-retryable 4xx (e.g. 404): ID does not exist
                    return {
                        "pdf_id": str(pdf_id),
                        "status": "FAILED",
                        "attempt_count": attempt,
                        "http_status": res.status_code,
                        "file_size": None,
                        "checksum": None,
                        "object_key": None,
                        "last_error": f"HTTP {res.status_code}",
                        "terminal_miss": True,
                    }
        except AuthExpiredError:
            part_path.unlink(missing_ok=True)
            raise
        except Exception as exc:
            part_path.unlink(missing_ok=True)
            last_error = str(exc)[:300]
            controller.record_congestion()

        if attempt < max_attempts:
            backoff = min(40.0, 2.0 * (2 ** (attempt - 1))) + random.uniform(0.0, 1.5)
            time.sleep(backoff)

    return {
        "pdf_id": str(pdf_id),
        "status": "FAILED",
        "attempt_count": max_attempts,
        "http_status": last_status,
        "file_size": None,
        "checksum": None,
        "object_key": None,
        "last_error": last_error or "Exhausted retries",
        "terminal_miss": False,
    }


def upsert_manifest_batch(conn: psycopg.Connection, release_id: str, results: list[dict]) -> None:
    if not results:
        return
    with conn.cursor() as cur:
        cur.executemany(
            """
            INSERT INTO pipeline_pdf_manifest (
              release_id, pdf_id, status, attempt_count, http_status,
              file_size, checksum, object_key, last_error, updated_at
            )
            VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, now())
            ON CONFLICT (release_id, pdf_id) DO UPDATE
              SET status = EXCLUDED.status,
                  attempt_count = pipeline_pdf_manifest.attempt_count + EXCLUDED.attempt_count,
                  http_status = EXCLUDED.http_status,
                  file_size = COALESCE(EXCLUDED.file_size, pipeline_pdf_manifest.file_size),
                  checksum = COALESCE(EXCLUDED.checksum, pipeline_pdf_manifest.checksum),
                  object_key = COALESCE(EXCLUDED.object_key, pipeline_pdf_manifest.object_key),
                  last_error = EXCLUDED.last_error,
                  updated_at = now()
            """,
            [
                (
                    release_id,
                    r["pdf_id"],
                    r["status"],
                    r["attempt_count"],
                    r["http_status"],
                    r["file_size"],
                    r["checksum"],
                    r["object_key"],
                    r["last_error"],
                )
                for r in results
            ],
        )
    conn.commit()

    proc_outcomes = [
        {
            "pdf_id": r["pdf_id"],
            "status": "PROCESSED" if r.get("extracted_row") is not None else "FAILED",
            "extracted_row": r.get("extracted_row"),
            "last_error": r.get("proc_error"),
        }
        for r in results
        if r["status"] == "COMPLETED"
    ]
    upsert_processing_batch(conn, release_id, proc_outcomes)


def sync_release_counts(conn: psycopg.Connection, release_id: str, new_status: str | None = None) -> dict:
    with conn.cursor() as cur:
        cur.execute(
            """
            SELECT
              COUNT(*) FILTER (WHERE status = 'COMPLETED')::int AS completed_count,
              COUNT(*) FILTER (WHERE status = 'FAILED')::int AS failed_count,
              COUNT(*) FILTER (WHERE status IN ('PENDING', 'DOWNLOADING', 'VALIDATING', 'RETRY_WAIT'))::int AS pending_count,
              COUNT(*)::int AS total_count
            FROM pipeline_pdf_manifest
            WHERE release_id = %s
            """,
            (release_id,),
        )
        completed_count, failed_count, pending_count, total_count = cur.fetchone()
        cur.execute(
            """
            UPDATE pipeline_releases
            SET expected_file_count = GREATEST(expected_file_count, %s),
                completed_file_count = %s,
                failed_file_count = %s,
                status = COALESCE(%s, status),
                updated_at = now()
            WHERE release_id = %s
            """,
            (total_count, completed_count, failed_count, new_status, release_id),
        )
    conn.commit()
    return {
        "completed": completed_count,
        "failed": failed_count,
        "pending": pending_count,
        "total": total_count,
    }


def run_acquisition(conn: psycopg.Connection, release_id: str, mode: str = "process") -> dict:
    token = fetch_upstream_token() or os.environ.get("UPSTREAM_BEARER_TOKEN", "").strip()
    if not token:
        raise RuntimeError("Missing UPSTREAM_USERNAME/UPSTREAM_PASSWORD or UPSTREAM_BEARER_TOKEN")

    base_url = os.environ.get("UPSTREAM_BASE_URL", DEFAULT_BASE_URL).strip()
    form_no = os.environ.get("UPSTREAM_FORM_NO", "").strip()
    if not form_no and release_id.startswith("release_"):
        parts = release_id.split("_")
        if len(parts) >= 3:
            form_no = parts[1]
    if not form_no:
        raise RuntimeError("Missing UPSTREAM_FORM_NO")

    concurrency = int(os.environ.get("PIPELINE_CONCURRENCY", "5"))
    batch_size = int(os.environ.get("PIPELINE_BATCH_SIZE", "100"))
    max_attempts = int(os.environ.get("PIPELINE_MAX_ATTEMPTS", "5"))
    connect_timeout = float(os.environ.get("PIPELINE_CONNECT_TIMEOUT", "15"))
    read_timeout = float(os.environ.get("PIPELINE_READ_TIMEOUT", "60"))
    max_misses = int(os.environ.get("PIPELINE_MAX_CONSECUTIVE_MISSES", "100"))

    storage = StorageClient()
    controller = AdaptiveController(max_concurrency=concurrency)
    headers = {
        "Accept": "application/json, text/plain, */*",
        "Accept-Language": "en-US,en;q=0.5",
        "Accept-Encoding": "gzip, deflate, br",
        "Authorization": f"bearer {token}",
    }

    with conn.cursor() as cur:
        cur.execute(
            "UPDATE pipeline_releases SET status = 'DOWNLOADING', updated_at = now() WHERE release_id = %s",
            (release_id,),
        )
    conn.commit()

    session = requests.Session()
    try:
        with tempfile.TemporaryDirectory(prefix=f"reseye_{release_id}_") as tmp:
            work_dir = Path(tmp)

            # 1. Retry any incomplete manifest rows first (skipping already-verified objects)
            with conn.cursor() as cur:
                cur.execute(
                    """
                    SELECT pdf_id FROM pipeline_pdf_manifest
                    WHERE release_id = %s AND status IN ('PENDING', 'DOWNLOADING', 'VALIDATING', 'RETRY_WAIT', 'FAILED')
                    ORDER BY pdf_id::bigint ASC
                    """,
                    (release_id,),
                )
                retry_ids = [int(r[0]) for r in cur.fetchall()]

            for i in range(0, len(retry_ids), batch_size):
                batch = retry_ids[i : i + batch_size]
                batch_results = []
                with ThreadPoolExecutor(max_workers=controller.current_concurrency) as pool:
                    futures = {
                        pool.submit(
                            download_single_pdf,
                            session,
                            storage,
                            controller,
                            release_id,
                            base_url,
                            form_no,
                            pid,
                            headers,
                            work_dir,
                            max_attempts,
                            connect_timeout,
                            read_timeout,
                        ): pid
                        for pid in batch
                    }
                    for fut in as_completed(futures):
                        batch_results.append(fut.result())
                upsert_manifest_batch(conn, release_id, batch_results)
                sync_release_counts(conn, release_id)

            # 2. Sequential scan from next unscanned ID in manifest (or release start_id)
            if mode == "process":
                with conn.cursor() as cur:
                    cur.execute(
                        "SELECT COALESCE(MAX(pdf_id::bigint), 0) FROM pipeline_pdf_manifest WHERE release_id = %s",
                        (release_id,),
                    )
                    max_seen = cur.fetchone()[0]
                    cur.execute(
                        "SELECT source_release_id FROM pipeline_releases WHERE release_id = %s",
                        (release_id,),
                    )
                    src_id = cur.fetchone()[0]

                start_id = int(src_id or os.environ.get("UPSTREAM_START_ID", "0"))
                if start_id <= 0:
                    raise RuntimeError("Missing start ID (source_release_id or UPSTREAM_START_ID)")

                curr = max(start_id, max_seen + 1) if max_seen > 0 else start_id
                consecutive_misses = 0

                while consecutive_misses < max_misses:
                    batch = list(range(curr, curr + batch_size))
                    curr += batch_size

                    results_by_id: dict[int, dict] = {}
                    with ThreadPoolExecutor(max_workers=controller.current_concurrency) as pool:
                        futures = {
                            pool.submit(
                                download_single_pdf,
                                session,
                                storage,
                                controller,
                                release_id,
                                base_url,
                                form_no,
                                pid,
                                headers,
                                work_dir,
                                max_attempts,
                                connect_timeout,
                                read_timeout,
                            ): pid
                            for pid in batch
                        }
                        for fut in as_completed(futures):
                            pid = futures[fut]
                            results_by_id[pid] = fut.result()

                    # Evaluate consecutive terminal misses in ID order; stop recording trailing misses once threshold reached
                    to_persist = []
                    for pid in batch:
                        res = results_by_id[pid]
                        if res["status"] == "COMPLETED":
                            consecutive_misses = 0
                            to_persist.append(res)
                        elif res["terminal_miss"]:
                            consecutive_misses += 1
                            if consecutive_misses >= max_misses:
                                break
                        else:
                            # Transient/exhausted error (not a 404 miss) — persist for recovery
                            to_persist.append(res)

                    upsert_manifest_batch(conn, release_id, to_persist)
                    counts = sync_release_counts(conn, release_id)
                    print(
                        f"[acquisition] release={release_id} scanned_up_to={batch[-1]} "
                        f"completed={counts['completed']} failed={counts['failed']} misses={consecutive_misses}/{max_misses}"
                    )

            # 3. Acquisition completeness gate
            counts = sync_release_counts(conn, release_id, new_status="DOWNLOAD_VALIDATION")
            storage.upload_json(
                {"release_id": release_id, "form_no": form_no, "counts": counts},
                f"releases/{release_id}/manifest/source-manifest.json",
            )

            if counts["failed"] > 0 or counts["pending"] > 0 or counts["completed"] == 0:
                sync_release_counts(conn, release_id, new_status="RETRYABLE_FAILED")
                raise RuntimeError(
                    f"Acquisition incomplete: completed={counts['completed']}, "
                    f"failed={counts['failed']}, pending={counts['pending']}"
                )

            return counts
    finally:
        session.close()
