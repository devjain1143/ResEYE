import os
import sys
import tempfile
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

import psycopg
import requests

sys.path.insert(0, str(Path(__file__).resolve().parent / "scripts" / "pipeline"))
from processor import extract_pdf_record, format_consolidated_dataframe

AUTH_URL = "https://academic.iiitbhopal.ac.in/abctdefoghikjklemnoncba"
BASE_URL = "https://academic.iiitbhopal.ac.in/api/StudentPortal/GetMarkSheetPdf?FormNo=250158&id="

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

if len(sys.argv) > 1 and Path(sys.argv[1]).is_file():
    target_ids = [int(line.strip()) for line in Path(sys.argv[1]).read_text(encoding="utf-8").splitlines() if line.strip().isdigit()]
else:
    start_id = int(sys.argv[1]) if len(sys.argv) > 1 else 58999
    end_id = int(sys.argv[2]) if len(sys.argv) > 2 else 60000
    target_ids = list(range(start_id, end_id))
workers = int(os.environ.get("PROBE_WORKERS", "8"))

auth_res = requests.post(
    AUTH_URL,
    headers={"Accept": "application/json, text/plain, */*", "Content-Type": "application/x-www-form-urlencoded"},
    data={
        "grant_type": "password",
        "username": "devjain11443@gmail.com",
        "password": "Devjain@123456",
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
        rec = extract_pdf_record(pdf_path)
        return pid, rec
    except Exception as exc:
        print(f"  [warn] failed to parse id={pid}: {exc}")
        return pid, None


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


from urllib.parse import parse_qsl, urlencode, urlparse, urlunparse

raw_db_url = os.environ.get("RESBOT_DATABASE_URL") or os.environ["DATABASE_URL"]
_u = urlparse(raw_db_url)
_q = [(k, v) for k, v in parse_qsl(_u.query, keep_blank_values=True) if k.lower() != "schema"]
db_url = urlunparse(_u._replace(query=urlencode(_q)))
found_ids = []
upserted = 0

with tempfile.TemporaryDirectory() as tmpdir, psycopg.connect(db_url) as conn:
    with ThreadPoolExecutor(max_workers=workers) as pool:
        futures = [pool.submit(probe_and_parse, pid, tmpdir) for pid in target_ids]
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
                VALUES ('last_pdf_id', %s, 'probe_and_update.py', now())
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
