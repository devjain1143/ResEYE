"""Phase 4: Safe atomic database publication with idempotent upserts and watermark update."""

import math
import tempfile
from datetime import datetime, timezone
from pathlib import Path

import pandas as pd
import psycopg

from storage import StorageClient


def _safe_str(val) -> str | None:
    if val is None or (isinstance(val, float) and math.isnan(val)):
        return None
    s = str(val).strip()
    return s if s else None


def _safe_num(val) -> float | None:
    if val is None or (isinstance(val, float) and math.isnan(val)):
        return None
    s = str(val).strip()
    if not s:
        return None
    try:
        num = float(s)
        return None if math.isnan(num) else num
    except ValueError:
        return None


def run_publication(conn: psycopg.Connection, release_id: str) -> dict:
    storage = StorageClient()

    with conn.cursor() as cur:
        cur.execute(
            "SELECT status FROM pipeline_releases WHERE release_id = %s",
            (release_id,),
        )
        row = cur.fetchone()
        if not row:
            raise RuntimeError(f"Release {release_id} not found")
        if row[0] not in ("OUTPUT_VALIDATION", "PUBLISHING", "PUBLISHED"):
            raise RuntimeError(f"Cannot publish from state {row[0]}")

        cur.execute(
            "UPDATE pipeline_releases SET status = 'PUBLISHING', updated_at = now() WHERE release_id = %s",
            (release_id,),
        )
    conn.commit()

    with tempfile.TemporaryDirectory(prefix=f"reseye_pub_{release_id}_") as tmp:
        xlsx_path = Path(tmp) / "processed-data.xlsx"
        storage.download_file(f"releases/{release_id}/output/processed-data.xlsx", xlsx_path)
        df = pd.read_excel(xlsx_path)

    if df.empty:
        raise ValueError("Cannot publish empty processed-data.xlsx")

    romans = ["", "I", "II", "III", "IV", "V", "VI", "VII", "VIII"]
    records = []
    skipped = 0

    for _, r in df.iterrows():
        scholar_no = _safe_str(r.get("Scholar No."))
        name = _safe_str(r.get("Name of Candidate"))
        if not scholar_no or not name:
            skipped += 1
            continue

        spi_vals = [_safe_num(r.get(f"SPI_sem_{romans[i]}")) for i in range(1, 9)]
        res_vals = [_safe_str(r.get(f"Result_sem_{romans[i]}")) for i in range(1, 9)]

        records.append(
            (
                _safe_str(r.get("Degree")),
                _safe_str(r.get("Specialization")),
                scholar_no,
                name.upper(),
                *spi_vals,
                *res_vals,
                _safe_num(r.get("CPI_final")),
            )
        )

    if not records:
        raise ValueError("No valid student records found to publish")

    upsert_sql = """
        INSERT INTO students (
          degree, specialization, scholar_no, name,
          spi_sem_1, spi_sem_2, spi_sem_3, spi_sem_4,
          spi_sem_5, spi_sem_6, spi_sem_7, spi_sem_8,
          result_sem_1, result_sem_2, result_sem_3, result_sem_4,
          result_sem_5, result_sem_6, result_sem_7, result_sem_8,
          cpi_final
        ) VALUES (
          %s, %s, %s, %s,
          %s, %s, %s, %s,
          %s, %s, %s, %s,
          %s, %s, %s, %s,
          %s, %s, %s, %s,
          %s
        )
        ON CONFLICT (scholar_no) DO UPDATE SET
          degree = EXCLUDED.degree,
          specialization = EXCLUDED.specialization,
          name = EXCLUDED.name,
          spi_sem_1 = EXCLUDED.spi_sem_1,
          spi_sem_2 = EXCLUDED.spi_sem_2,
          spi_sem_3 = EXCLUDED.spi_sem_3,
          spi_sem_4 = EXCLUDED.spi_sem_4,
          spi_sem_5 = EXCLUDED.spi_sem_5,
          spi_sem_6 = EXCLUDED.spi_sem_6,
          spi_sem_7 = EXCLUDED.spi_sem_7,
          spi_sem_8 = EXCLUDED.spi_sem_8,
          result_sem_1 = EXCLUDED.result_sem_1,
          result_sem_2 = EXCLUDED.result_sem_2,
          result_sem_3 = EXCLUDED.result_sem_3,
          result_sem_4 = EXCLUDED.result_sem_4,
          result_sem_5 = EXCLUDED.result_sem_5,
          result_sem_6 = EXCLUDED.result_sem_6,
          result_sem_7 = EXCLUDED.result_sem_7,
          result_sem_8 = EXCLUDED.result_sem_8,
          cpi_final = EXCLUDED.cpi_final
    """

    try:
        with conn.cursor() as cur:
            cur.executemany(upsert_sql, records)

            # Advance detector watermark to highest completed pdf_id of this release
            cur.execute(
                "SELECT MAX(pdf_id::bigint) FROM pipeline_pdf_manifest WHERE release_id = %s AND status = 'COMPLETED'",
                (release_id,),
            )
            max_pdf_id = cur.fetchone()[0]
            if max_pdf_id is not None:
                cur.execute(
                    """
                    INSERT INTO app_settings (key, value, updated_by, updated_at)
                    VALUES ('pipeline_last_id', to_jsonb(%s::bigint), 'pipeline_publisher', now())
                    ON CONFLICT (key) DO UPDATE
                      SET value = EXCLUDED.value,
                          updated_by = EXCLUDED.updated_by,
                          updated_at = now()
                    """,
                    (int(max_pdf_id),),
                )

            cur.execute(
                """
                INSERT INTO app_settings (key, value, updated_by, updated_at)
                VALUES ('active_release_id', to_jsonb(%s::text), 'pipeline_publisher', now())
                ON CONFLICT (key) DO UPDATE
                  SET value = EXCLUDED.value,
                      updated_by = EXCLUDED.updated_by,
                      updated_at = now()
                """,
                (release_id,),
            )

            cur.execute(
                """
                UPDATE pipeline_releases
                SET status = 'PUBLISHED',
                    published_at = COALESCE(published_at, now()),
                    last_error = NULL,
                    updated_at = now()
                WHERE release_id = %s
                """,
                (release_id,),
            )
        conn.commit()
    except Exception as exc:
        conn.rollback()
        with conn.cursor() as cur:
            cur.execute(
                "UPDATE pipeline_releases SET status = 'RETRYABLE_FAILED', last_error = %s, updated_at = now() WHERE release_id = %s",
                (f"Publication failed: {str(exc)[:250]}", release_id),
            )
        conn.commit()
        raise

    publication_meta = {
        "release_id": release_id,
        "rows_upserted": len(records),
        "rows_skipped": skipped,
        "last_pdf_id": int(max_pdf_id) if max_pdf_id is not None else None,
        "published_at": datetime.now(timezone.utc).isoformat(),
    }
    storage.upload_json(publication_meta, f"releases/{release_id}/status/publication.json")
    print(f"[publication] release={release_id} published atomically: {publication_meta}")
    return publication_meta
