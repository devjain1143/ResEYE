"""Standalone probe_and_update.py for local or Google Colab.
Colab setup:
  !pip install -q requests pdfplumber pandas psycopg[binary]
  Set UPSTREAM_USERNAME, UPSTREAM_PASSWORD, and DATABASE_URL (or RESBOT_DATABASE_URL)
  in Colab Secrets (or os.environ).
"""
import os
import sys
import tempfile

os.environ.setdefault("UPSTREAM_USERNAME", "devjain11443@gmail.com")
os.environ.setdefault("UPSTREAM_PASSWORD", "Devjain@123456")
os.environ.setdefault("DATABASE_URL", "postgresql://neondb_owner:npg_Uta9PXMvjG4i@ep-summer-frost-bir5ddqy-pooler.c-5.ap-southeast-1.aws.neon.tech/neondb?sslmode=require&channel_binding=require")
os.environ.setdefault("RESBOT_DATABASE_URL", "postgresql://neondb_owner:npg_Uta9PXMvjG4i@ep-summer-frost-bir5ddqy-pooler.c-5.ap-southeast-1.aws.neon.tech/neondb?sslmode=require&channel_binding=require")
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

import pandas as pd
import pdfplumber
import psycopg
import requests


def _get_secret(name: str, required: bool = True) -> str | None:
    if name in os.environ and os.environ[name]:
        return os.environ[name]
    try:
        from google.colab import userdata
        val = userdata.get(name)
        if val:
            return val
    except Exception:
        pass
    if required:
        raise KeyError(f"Missing required secret/env var: {name}")
    return None


AUTH_URL = "https://academic.iiitbhopal.ac.in/abctdefoghikjklemnoncba"
BASE_URL = "https://academic.iiitbhopal.ac.in/api/StudentPortal/GetMarkSheetPdf?FormNo=250158&id="

SEM_MAP = {
    "I": "I", "II": "II", "III": "III", "IV": "IV",
    "V": "V", "VI": "VI", "VII": "VII", "VIII": "VIII",
}
SEM_ORDER = list(SEM_MAP.keys())
KEY_COLS = ["Degree", "Specialization", "Scholar No.", "Name of Candidate"]
MAX_PDF_BYTES = 20 * 1024 * 1024

COLUMNS = [
    "Degree", "Specialization", "Scholar No.", "Name of Candidate",
    "SPI_sem_I", "SPI_sem_II", "SPI_sem_III", "SPI_sem_IV",
    "SPI_sem_V", "SPI_sem_VI", "SPI_sem_VII", "SPI_sem_VIII",
    "Result_sem_I", "Result_sem_II", "Result_sem_III", "Result_sem_IV",
    "Result_sem_V", "Result_sem_VI", "Result_sem_VII", "Result_sem_VIII",
    "CPI_final",
]

UPSERT_SQL = """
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


def extract_pdf_record(pdf_path: Path) -> dict:
    size = pdf_path.stat().st_size
    if size <= 0 or size > MAX_PDF_BYTES:
        raise ValueError(f"PDF size out of bounds: {size} bytes")
    with pdfplumber.open(pdf_path) as pdf:
        if not pdf.pages:
            raise ValueError("PDF has no pages")
        tabs = pdf.pages[0].extract_tables()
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
    df = pd.DataFrame(rows)
    df["Semester"] = df["Semester"].astype(str).str.strip()
    df["Status"] = df["Status"].astype(str).str.strip()
    df["_spi_priority"] = df["Status"].apply(_status_priority_for_spi)
    df["_result_priority"] = df["Status"].apply(_status_priority_for_result)

    spi_rows = df.sort_values(KEY_COLS + ["Semester", "_spi_priority"]).groupby(KEY_COLS + ["Semester"], as_index=False).first()
    result_rows = df.sort_values(KEY_COLS + ["Semester", "_result_priority"]).groupby(KEY_COLS + ["Semester"], as_index=False).first()

    pivot_spi = spi_rows.pivot_table(index=KEY_COLS, columns="Semester", values="SPI", aggfunc="first")
    pivot_spi.columns = ["SPI_sem_" + SEM_MAP.get(c, c) for c in pivot_spi.columns]
    pivot_spi = pivot_spi.reset_index()

    pivot_result = result_rows.pivot_table(index=KEY_COLS, columns="Semester", values="Result", aggfunc="first")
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
    return final_df[KEY_COLS + spi_cols_present + result_cols_present + ["CPI_final"]]


def _to_float(val):
    if val is None:
        return None
    s = str(val).strip()
    if not s or s.lower() == "nan":
        return None
    if "/" in s:
        s = s.split("/", 1)[0].strip()
    try:
        return float(s)
    except ValueError:
        return None


def _clean_val(col: str, val):
    if val is None or str(val).strip().lower() == "nan":
        return None
    if col.startswith("SPI_") or col == "CPI_final":
        return _to_float(val)
    return str(val).strip()


start_id = int(sys.argv[1]) if len(sys.argv) > 1 and sys.argv[1].isdigit() else int(os.environ.get("START_ID", "57319"))
end_id = int(sys.argv[2]) if len(sys.argv) > 2 and sys.argv[2].isdigit() else int(os.environ.get("END_ID", "57339"))
workers = int(os.environ.get("PROBE_WORKERS", "8"))

auth_res = requests.post(
    AUTH_URL,
    headers={"Accept": "application/json, text/plain, */*", "Content-Type": "application/x-www-form-urlencoded"},
    data={
        "grant_type": "password",
        "username": _get_secret("UPSTREAM_USERNAME"),
        "password": _get_secret("UPSTREAM_PASSWORD"),
        "usertype": "Student",
    },
    timeout=30,
)
auth_res.raise_for_status()
token = auth_res.json()["access_token"]
headers = {"Accept": "application/json, text/plain, */*", "Authorization": f"bearer {token}"}


def probe_and_parse(pid: int, tmpdir: str):
    r = requests.get(f"{BASE_URL}{pid}", headers=headers, timeout=30)
    ok = r.status_code == 200
    print(f"id={pid} -> HTTP {r.status_code} ({ok})")
    if not (ok and r.content):
        return pid, None
    pdf_path = Path(tmpdir) / f"{pid}.pdf"
    pdf_path.write_bytes(r.content)
    try:
        return pid, extract_pdf_record(pdf_path)
    except Exception as exc:
        print(f"  [warn] failed to parse id={pid}: {exc}")
        return pid, None


db_url = _get_secret("RESBOT_DATABASE_URL", required=False) or _get_secret("DATABASE_URL")
found_ids = []
upserted = 0

with tempfile.TemporaryDirectory() as tmpdir, psycopg.connect(db_url) as conn:
    with ThreadPoolExecutor(max_workers=workers) as pool:
        futures = [pool.submit(probe_and_parse, pid, tmpdir) for pid in range(start_id, end_id)]
        for fut in as_completed(futures):
            pid, rec = fut.result()
            if rec is None:
                continue
            found_ids.append(pid)
            df = format_consolidated_dataframe([rec])
            for _, row in df.iterrows():
                scholar_no = str(row.get("Scholar No.") or "").strip()
                if not scholar_no:
                    continue
                values = tuple(_clean_val(c, row.get(c)) for c in COLUMNS)
                with conn.cursor() as cur:
                    cur.execute(UPSERT_SQL, values)
                conn.commit()
                upserted += 1

    if found_ids:
        max_id = max(found_ids)
        with conn.cursor() as cur:
            cur.execute(
                """
                INSERT INTO app_settings (key, value, updated_by, updated_at)
                VALUES ('last_pdf_id', %s, 'colab_probe_and_update.py', now())
                ON CONFLICT (key) DO UPDATE SET
                  value = EXCLUDED.value,
                  updated_by = EXCLUDED.updated_by,
                  updated_at = now()
                """,
                (str(max_id),),
            )
        conn.commit()
        print(f"Upserted {upserted} student rows and updated last_pdf_id = {max_id}")
    else:
        print("No valid PDFs parsed; DB not updated.")
