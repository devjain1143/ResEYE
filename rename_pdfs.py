import os
import re
import sys
import threading
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

import pdfplumber

MAX_PDF_BYTES = 20 * 1024 * 1024
rename_lock = threading.Lock()


def extract_meta(pdf_path: Path) -> tuple[str, str, str]:
    size = pdf_path.stat().st_size
    if size <= 0 or size > MAX_PDF_BYTES:
        raise ValueError(f"PDF size out of bounds: {size} bytes")
    with pdfplumber.open(pdf_path) as pdf:
        if not pdf.pages:
            raise ValueError("PDF has no pages")
        tabs = pdf.pages[0].extract_tables()
        if not tabs or len(tabs) < 1:
            raise ValueError("No tables found")
        info_list = [r[1] for r in tabs[0]]
        if len(info_list) < 7:
            raise ValueError(f"Expected >=7 info rows, found {len(info_list)}")
        scholar_no = str(info_list[2] or "").strip()
        semester = str(info_list[3] or "").strip()
        status = str(info_list[6] or "").strip()
        if not scholar_no:
            raise ValueError("Empty Scholar No.")
        return scholar_no, semester, status


def safe_part(s: str) -> str:
    return re.sub(r'[<>:"/\\|?*\s]+', "_", s).strip("_")


def process_one(pdf_path: Path, target_dir: Path) -> str:
    scholar_no, semester, status = extract_meta(pdf_path)
    base_name = f"{safe_part(scholar_no)}_{safe_part(semester)}_{safe_part(status)}"
    with rename_lock:
        dest = target_dir / f"{base_name}.pdf"
        if dest == pdf_path:
            return "skipped"
        idx = 2
        while dest.exists():
            dest = target_dir / f"{base_name}_{idx}.pdf"
            idx += 1
        pdf_path.rename(dest)
    print(f"{pdf_path.name} -> {dest.name}")
    return "renamed"


target_dir = Path(sys.argv[1] if len(sys.argv) > 1 else os.environ.get("DOWNLOAD_DIR", "downloaded_pdfs"))
if not target_dir.is_dir():
    raise SystemExit(f"Directory not found: {target_dir}")

workers = int(os.environ.get("RENAME_WORKERS", "8"))
pdfs = sorted(target_dir.glob("*.pdf"))

renamed = 0
failed = 0
with ThreadPoolExecutor(max_workers=workers) as pool:
    futures = {pool.submit(process_one, p, target_dir): p for p in pdfs}
    for fut in as_completed(futures):
        p = futures[fut]
        try:
            if fut.result() == "renamed":
                renamed += 1
        except Exception as exc:
            print(f"[warn] {p.name}: {exc}")
            failed += 1

print(f"Renamed {renamed} PDFs ({failed} failed)")
