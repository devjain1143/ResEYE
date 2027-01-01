"""Phase 4: Safe atomic database publication with idempotent upserts and watermark update."""

import math
import os
import tempfile
from datetime import datetime, timezone
from pathlib import Path

import pandas as pd
import psycopg
import requests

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
          degree = COALESCE(EXCLUDED.degree, students.degree),
          specialization = COALESCE(EXCLUDED.specialization, students.specialization),
          name = COALESCE(EXCLUDED.name, students.name),
          spi_sem_1 = COALESCE(EXCLUDED.spi_sem_1, students.spi_sem_1),
          spi_sem_2 = COALESCE(EXCLUDED.spi_sem_2, students.spi_sem_2),
          spi_sem_3 = COALESCE(EXCLUDED.spi_sem_3, students.spi_sem_3),
          spi_sem_4 = COALESCE(EXCLUDED.spi_sem_4, students.spi_sem_4),
          spi_sem_5 = COALESCE(EXCLUDED.spi_sem_5, students.spi_sem_5),
          spi_sem_6 = COALESCE(EXCLUDED.spi_sem_6, students.spi_sem_6),
          spi_sem_7 = COALESCE(EXCLUDED.spi_sem_7, students.spi_sem_7),
          spi_sem_8 = COALESCE(EXCLUDED.spi_sem_8, students.spi_sem_8),
          result_sem_1 = COALESCE(EXCLUDED.result_sem_1, students.result_sem_1),
          result_sem_2 = COALESCE(EXCLUDED.result_sem_2, students.result_sem_2),
          result_sem_3 = COALESCE(EXCLUDED.result_sem_3, students.result_sem_3),
          result_sem_4 = COALESCE(EXCLUDED.result_sem_4, students.result_sem_4),
          result_sem_5 = COALESCE(EXCLUDED.result_sem_5, students.result_sem_5),
          result_sem_6 = COALESCE(EXCLUDED.result_sem_6, students.result_sem_6),
          result_sem_7 = COALESCE(EXCLUDED.result_sem_7, students.result_sem_7),
          result_sem_8 = COALESCE(EXCLUDED.result_sem_8, students.result_sem_8),
          cpi_final = COALESCE(EXCLUDED.cpi_final, students.cpi_final)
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

    _notify_telegram_after_publish(conn, release_id, publication_meta)
    _verify_next_100_ids(publication_meta)
    return publication_meta


def _send_tg(token: str, chat_id: str | int, text: str, parse_mode: str | None = None) -> None:
    payload: dict = {"chat_id": chat_id, "text": text}
    if parse_mode:
        payload["parse_mode"] = parse_mode
    try:
        requests.post(
            f"https://api.telegram.org/bot{token}/sendMessage",
            json=payload,
            timeout=10,
        )
    except Exception:
        pass


def _notify_telegram_after_publish(conn: psycopg.Connection, release_id: str, meta: dict) -> None:
    bot_token = (os.environ.get("BOT_TOKEN") or os.environ.get("TELEGRAM_ALERT_BOT_TOKEN") or "").strip()
    admin_chat = (
        os.environ.get("TELEGRAM_ALERT_CHAT_ID")
        or os.environ.get("ADMIN_CHAT_ID")
        or os.environ.get("ADMIN_ID")
        or ""
    ).strip()
    if bot_token and admin_chat:
        msg = "The results for this semester has been published and updates in the resbot and reseye.onrender.com"
        _send_tg(bot_token, admin_chat, msg)

    alert_token = (os.environ.get("TELEGRAM_ALERT_BOT_TOKEN") or "").strip()
    alert_chat = (os.environ.get("TELEGRAM_ALERT_CHAT_ID") or "").strip()
    if alert_token and alert_chat:
        with conn.cursor() as cur:
            cur.execute(
                "SELECT pdf_id FROM pipeline_pdf_manifest WHERE release_id = %s AND status != 'COMPLETED' ORDER BY pdf_id::bigint ASC LIMIT 50",
                (release_id,),
            )
            failed_dl = [r[0] for r in cur.fetchall()]
            cur.execute(
                "SELECT pdf_id FROM pipeline_pdf_processing WHERE release_id = %s AND status != 'PROCESSED' ORDER BY pdf_id::bigint ASC LIMIT 50",
                (release_id,),
            )
            failed_proc = [r[0] for r in cur.fetchall()]

        last_id = meta.get("last_pdf_id")
        next_start = (last_id + 1) if last_id is not None else "unknown"
        report = (
            f"<b>Pipeline Publication Report</b>\n"
            f"Release: <code>{release_id}</code>\n"
            f"Students upserted: <code>{meta.get('rows_upserted')}</code>\n"
            f"New upstream start ID: <code>{next_start}</code>\n"
            f"Unprocessed/failed download IDs: <code>{', '.join(failed_dl) if failed_dl else 'none'}</code>\n"
            f"Unprocessed/failed extraction IDs: <code>{', '.join(failed_proc) if failed_proc else 'none'}</code>"
        )
        _send_tg(alert_token, alert_chat, report, parse_mode="HTML")


def _verify_next_100_ids(meta: dict) -> None:
    last_id = meta.get("last_pdf_id")
    if last_id is None:
        return
    username = (os.environ.get("UPSTREAM_USERNAME") or "").strip()
    password = (os.environ.get("UPSTREAM_PASSWORD") or "").strip()
    form_no = (os.environ.get("UPSTREAM_FORM_NO") or "250158").strip()
    auth_url = (os.environ.get("UPSTREAM_AUTH_URL") or "https://academic.iiitbhopal.ac.in/abctdefoghikjklemnoncba").strip()
    base_url = (os.environ.get("UPSTREAM_BASE_URL") or "https://academic.iiitbhopal.ac.in/api/StudentPortal/GetMarkSheetPdf").strip()
    if not (username and password):
        return

    try:
        auth_res = requests.post(
            auth_url,
            headers={"Accept": "application/json, text/plain, */*", "Content-Type": "application/x-www-form-urlencoded"},
            data={"grant_type": "password", "username": username, "password": password, "usertype": "Student"},
            timeout=20,
        )
        auth_res.raise_for_status()
        token = auth_res.json().get("access_token")
        if not token:
            return
    except Exception:
        return

    start_id = int(last_id) + 1
    found_200 = []
    headers = {"Accept": "application/json, text/plain, */*", "Authorization": f"bearer {token}"}
    for pid in range(start_id, start_id + 100):
        try:
            r = requests.get(f"{base_url}?FormNo={form_no}&id={pid}", headers=headers, timeout=15)
            if r.status_code == 200:
                found_200.append(pid)
        except Exception:
            pass

    alert_token = (os.environ.get("TELEGRAM_ALERT_BOT_TOKEN") or "").strip()
    alert_chat = (os.environ.get("TELEGRAM_ALERT_CHAT_ID") or "").strip()
    if alert_token and alert_chat:
        summary = (
            f"<b>Post-Pipeline 100-ID Verification</b>\n"
            f"Probed: <code>{start_id}..{start_id + 99}</code>\n"
            f"HTTP 200 found: <code>{', '.join(map(str, found_200)) if found_200 else 'none'}</code>"
        )
        _send_tg(alert_token, alert_chat, summary, parse_mode="HTML")
