"""Phase 3: Resumable batch PDF extraction, consolidation (data_formatter logic), and output validation."""

import json
import os
import tempfile
from pathlib import Path

import pandas as pd
import pdfplumber
import psycopg

from storage import StorageClient

SEM_MAP = {
    "I": "I", "II": "II", "III": "III", "IV": "IV",
    "V": "V", "VI": "VI", "VII": "VII", "VIII": "VIII",
}
SEM_ORDER = list(SEM_MAP.keys())
KEY_COLS = ["Degree", "Specialization", "Scholar No.", "Name of Candidate"]
MAX_PDF_BYTES = 20 * 1024 * 1024  # 20 MB guard against unexpectedly large PDFs


def extract_pdf_record(pdf_path: Path) -> dict:
    """Extract a single marksheet record using the exact table layout from auper_new_excel.py."""
    size = pdf_path.stat().st_size
    if size <= 0 or size > MAX_PDF_BYTES:
        raise ValueError(f"PDF size out of bounds: {size} bytes")

    with pdfplumber.open(pdf_path) as pdf:
        if not pdf.pages:
            raise ValueError("PDF has no pages")
        page = pdf.pages[0]
        tabs = page.extract_tables()
        if not tabs or len(tabs) < 3:
            raise ValueError(f"Expected >=3 tables, found {len(tabs) if tabs else 0}")

        info_list = [r[1] for r in tabs[0]]
        if len(info_list) < 7:
            raise ValueError(f"Expected >=7 info rows, found {len(info_list)}")

        if len(tabs[2]) < 2 or len(tabs[2][1]) < 3:
            raise ValueError("Performance table missing expected row/columns")
        perf_row = tabs[2][1]

        return {
            "Degree": info_list[0],
            "Specialization": info_list[1],
            "Scholar No.": info_list[2],
            "Semester": info_list[3],
            "Academic Year": info_list[4],
            "Name of Candidate": info_list[5],
            "Status": info_list[6],
            "SPI": perf_row[0],
            "CPI": perf_row[1],
            "Result": perf_row[2],
        }


def _status_priority_for_spi(status: str) -> int:
    s = status.lower()
    return 0 if "ex" in s and "regular" not in s else 1


def _status_priority_for_result(status: str) -> int:
    return 0 if "regular" in status.lower() else 1


def format_consolidated_dataframe(rows: list[dict]) -> pd.DataFrame:
    """Transform raw extracted rows into wide student-level format (exact data_formatter.py logic)."""
    if not rows:
        raise ValueError("No extracted rows available to consolidate")

    df = pd.DataFrame(rows)
    df["Semester"] = df["Semester"].astype(str).str.strip()
    df["Status"] = df["Status"].astype(str).str.strip()

    df["_spi_priority"] = df["Status"].apply(_status_priority_for_spi)
    df["_result_priority"] = df["Status"].apply(_status_priority_for_result)

    df_for_spi = df.sort_values(KEY_COLS + ["Semester", "_spi_priority"])
    df_for_result = df.sort_values(KEY_COLS + ["Semester", "_result_priority"])

    spi_rows = df_for_spi.groupby(KEY_COLS + ["Semester"], as_index=False).first()
    result_rows = df_for_result.groupby(KEY_COLS + ["Semester"], as_index=False).first()

    pivot_spi = spi_rows.pivot_table(
        index=KEY_COLS, columns="Semester", values="SPI", aggfunc="first"
    )
    pivot_spi.columns = ["SPI_sem_" + SEM_MAP.get(c, c) for c in pivot_spi.columns]
    pivot_spi = pivot_spi.reset_index()

    pivot_result = result_rows.pivot_table(
        index=KEY_COLS, columns="Semester", values="Result", aggfunc="first"
    )
    pivot_result.columns = ["Result_sem_" + SEM_MAP.get(c, c) for c in pivot_result.columns]
    pivot_result = pivot_result.reset_index()

    spi_cols_present = [f"SPI_sem_{s}" for s in SEM_ORDER if f"SPI_sem_{s}" in pivot_spi.columns]
    result_cols_present = [f"Result_sem_{s}" for s in SEM_ORDER if f"Result_sem_{s}" in pivot_result.columns]

    sem_rank = {s: i for i, s in enumerate(SEM_ORDER)}
    spi_rows["_sem_rank"] = spi_rows["Semester"].map(sem_rank)
    latest = (
        spi_rows.sort_values("_sem_rank")
        .groupby(KEY_COLS, as_index=False)
        .last()[KEY_COLS + ["CPI"]]
        .rename(columns={"CPI": "CPI_final"})
    )

    final_df = (
        pivot_spi[KEY_COLS + spi_cols_present]
        .merge(pivot_result[KEY_COLS + result_cols_present], on=KEY_COLS)
        .merge(latest, on=KEY_COLS)
    )
    final_cols = KEY_COLS + spi_cols_present + result_cols_present + ["CPI_final"]
    return final_df[final_cols]


def validate_output_dataframe(final_df: pd.DataFrame) -> dict:
    if final_df.empty:
        raise ValueError("Consolidated output is empty")

    for col in KEY_COLS + ["CPI_final"]:
        if col not in final_df.columns:
            raise ValueError(f"Missing required output column: {col}")

    if final_df["Scholar No."].isna().any() or (final_df["Scholar No."].astype(str).str.strip() == "").any():
        raise ValueError("Output contains blank Scholar No. values")

    dup_count = int(final_df.duplicated(subset=KEY_COLS).sum())
    if dup_count > 0:
        raise ValueError(f"Output contains {dup_count} duplicate student key rows")

    return {
        "student_rows": int(len(final_df)),
        "columns": list(final_df.columns),
    }


def upsert_processing_batch(conn: psycopg.Connection, release_id: str, outcomes: list[dict]) -> None:
    if not outcomes:
        return
    with conn.cursor() as cur:
        cur.executemany(
            """
            INSERT INTO pipeline_pdf_processing (release_id, pdf_id, status, extracted_row, last_error, updated_at)
            VALUES (%s, %s, %s, %s::jsonb, %s, now())
            ON CONFLICT (release_id, pdf_id) DO UPDATE
              SET status = EXCLUDED.status,
                  extracted_row = COALESCE(EXCLUDED.extracted_row, pipeline_pdf_processing.extracted_row),
                  last_error = EXCLUDED.last_error,
                  updated_at = now()
            """,
            [
                (
                    release_id,
                    o["pdf_id"],
                    o["status"],
                    json.dumps(o["extracted_row"]) if o["extracted_row"] is not None else None,
                    o["last_error"],
                )
                for o in outcomes
            ],
        )
    conn.commit()


def run_processing(conn: psycopg.Connection, release_id: str) -> dict:
    batch_size = int(os.environ.get("PIPELINE_PROCESS_BATCH_SIZE", "100"))
    storage = StorageClient()

    # Verify acquisition completeness gate
    with conn.cursor() as cur:
        cur.execute(
            """
            SELECT
              COUNT(*) FILTER (WHERE status = 'COMPLETED')::int,
              COUNT(*) FILTER (WHERE status != 'COMPLETED')::int
            FROM pipeline_pdf_manifest
            WHERE release_id = %s
            """,
            (release_id,),
        )
        completed_pdfs, incomplete_pdfs = cur.fetchone()
        if completed_pdfs == 0 or incomplete_pdfs > 0:
            raise RuntimeError(
                f"Cannot start processing: completed={completed_pdfs}, incomplete={incomplete_pdfs}"
            )

        cur.execute(
            "UPDATE pipeline_releases SET status = 'PROCESSING', updated_at = now() WHERE release_id = %s",
            (release_id,),
        )
    conn.commit()

    # Fetch COMPLETED manifest items that are not yet PROCESSED
    with conn.cursor() as cur:
        cur.execute(
            """
            SELECT m.pdf_id, m.object_key
            FROM pipeline_pdf_manifest m
            LEFT JOIN pipeline_pdf_processing p
              ON p.release_id = m.release_id AND p.pdf_id = m.pdf_id
            WHERE m.release_id = %s
              AND m.status = 'COMPLETED'
              AND (p.status IS NULL OR p.status != 'PROCESSED')
            ORDER BY m.pdf_id::bigint ASC
            """,
            (release_id,),
        )
        pending_items = cur.fetchall()

    print(f"[processing] release={release_id} pending_pdfs={len(pending_items)}")

    with tempfile.TemporaryDirectory(prefix=f"reseye_proc_{release_id}_") as tmp:
        work_dir = Path(tmp)

        for i in range(0, len(pending_items), batch_size):
            batch = pending_items[i : i + batch_size]
            outcomes = []
            for pdf_id, object_key in batch:
                local_pdf = work_dir / f"{pdf_id}.pdf"
                try:
                    storage.download_file(object_key, local_pdf)
                    record = extract_pdf_record(local_pdf)
                    outcomes.append(
                        {
                            "pdf_id": pdf_id,
                            "status": "PROCESSED",
                            "extracted_row": record,
                            "last_error": None,
                        }
                    )
                except Exception as exc:
                    outcomes.append(
                        {
                            "pdf_id": pdf_id,
                            "status": "FAILED",
                            "extracted_row": None,
                            "last_error": str(exc)[:300],
                        }
                    )
                finally:
                    local_pdf.unlink(missing_ok=True)

            upsert_processing_batch(conn, release_id, outcomes)
            print(
                f"[processing] release={release_id} batch_end={i + len(batch)}/{len(pending_items)}"
            )

        # Load all processed rows & check for malformed PDFs
        with conn.cursor() as cur:
            cur.execute(
                """
                SELECT
                  COUNT(*) FILTER (WHERE status = 'PROCESSED')::int,
                  COUNT(*) FILTER (WHERE status = 'FAILED')::int
                FROM pipeline_pdf_processing
                WHERE release_id = %s
                """,
                (release_id,),
            )
            processed_count, failed_count = cur.fetchone()

            if failed_count > 0:
                with conn.cursor() as cur_upd:
                    cur_upd.execute(
                        "UPDATE pipeline_releases SET status = 'RETRYABLE_FAILED', last_error = %s, updated_at = now() WHERE release_id = %s",
                        (f"{failed_count} PDF(s) failed extraction", release_id),
                    )
                conn.commit()
                raise RuntimeError(f"Processing isolated {failed_count} malformed/failed PDF(s)")

            cur.execute(
                """
                SELECT extracted_row
                FROM pipeline_pdf_processing
                WHERE release_id = %s AND status = 'PROCESSED'
                ORDER BY pdf_id::bigint ASC
                """,
                (release_id,),
            )
            raw_rows = [r[0] for r in cur.fetchall()]

        with conn.cursor() as cur:
            cur.execute(
                "UPDATE pipeline_releases SET status = 'OUTPUT_VALIDATION', updated_at = now() WHERE release_id = %s",
                (release_id,),
            )
        conn.commit()

        final_df = format_consolidated_dataframe(raw_rows)
        validation = validate_output_dataframe(final_df)

        output_xlsx = work_dir / "processed-data.xlsx"
        final_df.to_excel(output_xlsx, index=False)

        summary = {
            "release_id": release_id,
            "processed_pdfs": processed_count,
            "failed_pdfs": failed_count,
            **validation,
        }

        storage.upload_file(
            output_xlsx,
            f"releases/{release_id}/output/processed-data.xlsx",
            content_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        )
        storage.upload_json(
            summary,
            f"releases/{release_id}/output/processing-summary.json",
        )

        print(f"[processing] release={release_id} output validated & uploaded: {summary}")
        return summary
