"""
Strip top header date/time timestamps and PDF metadata from result PDFs.

Usage:
  Local folder (in-place or to --out):
    python scripts/strip_pdf_timestamps.py --dir ./downloaded_pdfs [--out ./cleaned_pdfs]

  Google Drive folder (reads .env for GOOGLE_DRIVE_FOLDER_ID & GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON):
    python scripts/strip_pdf_timestamps.py --drive --in-place
    python scripts/strip_pdf_timestamps.py --drive --out ./cleaned_pdfs
"""

import argparse
import json
import os
import re
import time
from pathlib import Path

import fitz
import jwt
import requests
from dotenv import load_dotenv

DATE_RE = re.compile(
    r"\d{1,2}[-/][A-Za-z0-9]{2,3}[-/]\d{2,4}\s+\d{1,2}:\d{2}(?::\d{2})?\s*(?:AM|PM)?",
    re.IGNORECASE,
)
DRIVE_API = "https://www.googleapis.com/drive/v3"
DRIVE_UPLOAD_API = "https://www.googleapis.com/upload/drive/v3"
TOKEN_URL = "https://oauth2.googleapis.com/token"


def clean_pdf_bytes(pdf_bytes: bytes) -> tuple[bytes, int]:
    """Redact top date/time blocks and clear PDF metadata. Returns (new_bytes, redacted_count)."""
    doc = fitz.open(stream=pdf_bytes, filetype="pdf")
    removed = 0
    for page in doc:
        for b in page.get_text("blocks"):
            x0, y0, x1, y1, text = b[:5]
            if y0 < 60 and DATE_RE.search(text or ""):
                page.add_redact_annot(fitz.Rect(x0 - 2, y0 - 2, x1 + 2, y1 + 2), fill=(1, 1, 1))
                removed += 1
        page.apply_redactions()
    doc.set_metadata({})
    out = doc.tobytes(garbage=4, deflate=True)
    doc.close()
    return out, removed


def extract_folder_id(raw: str) -> str:
    val = (raw or "").strip()
    m = re.search(r"/folders/([a-zA-Z0-9_-]+)", val)
    if m:
        return m.group(1)
    m = re.search(r"[?&]id=([a-zA-Z0-9_-]+)", val)
    if m:
        return m.group(1)
    return val


def get_drive_token(sa_path_or_json: str, scope: str) -> str:
    raw = sa_path_or_json.strip()
    if raw.startswith("{"):
        creds = json.loads(raw)
    else:
        creds = json.loads(Path(raw).read_text(encoding="utf-8"))

    now = int(time.time())
    assertion = jwt.encode(
        {
            "iss": creds["client_email"],
            "scope": scope,
            "aud": TOKEN_URL,
            "iat": now,
            "exp": now + 3600,
        },
        creds["private_key"],
        algorithm="RS256",
    )
    r = requests.post(
        TOKEN_URL,
        data={
            "grant_type": "urn:ietf:params:oauth:grant-type:jwt-bearer",
            "assertion": assertion,
        },
        timeout=15,
    )
    r.raise_for_status()
    return r.json()["access_token"]


def list_drive_pdfs(folder_id: str, headers: dict) -> list[dict]:
    pdfs = []
    queue = [folder_id]
    visited = set()

    while queue:
        fid = queue.pop(0)
        if fid in visited:
            continue
        visited.add(fid)

        page_token = None
        while True:
            params = {
                "q": f"'{fid}' in parents and trashed = false",
                "fields": "nextPageToken,files(id,name,mimeType)",
                "pageSize": 1000,
                "supportsAllDrives": "true",
                "includeItemsFromAllDrives": "true",
            }
            if page_token:
                params["pageToken"] = page_token
            r = requests.get(f"{DRIVE_API}/files", params=params, headers=headers, timeout=30)
            r.raise_for_status()
            data = r.json()
            for f in data.get("files", []):
                if f.get("mimeType") == "application/vnd.google-apps.folder":
                    queue.append(f["id"])
                elif f.get("mimeType") == "application/pdf" or f.get("name", "").lower().endswith(".pdf"):
                    pdfs.append(f)
            page_token = data.get("nextPageToken")
            if not page_token:
                break
    return pdfs


def process_local(src_dir: Path, out_dir: Path | None):
    if not src_dir.is_dir():
        raise SystemExit(f"Directory not found: {src_dir}")
    if out_dir:
        out_dir.mkdir(parents=True, exist_ok=True)

    files = sorted(src_dir.glob("*.pdf"))
    cleaned = 0
    for p in files:
        new_bytes, removed = clean_pdf_bytes(p.read_bytes())
        dest = (out_dir / p.name) if out_dir else p
        dest.write_bytes(new_bytes)
        cleaned += 1
        print(f"[OK] {p.name} (redacted {removed} timestamp(s))")
    print(f"Done: processed {cleaned} PDF(s).")


def process_drive(in_place: bool, out_dir: Path | None):
    load_dotenv(override=True)
    folder_id = extract_folder_id(os.environ.get("GOOGLE_DRIVE_FOLDER_ID", ""))
    sa = os.environ.get("GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON", "")
    if not folder_id or not sa:
        raise SystemExit("GOOGLE_DRIVE_FOLDER_ID and GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON must be set in .env")

    scope = "https://www.googleapis.com/auth/drive" if in_place else "https://www.googleapis.com/auth/drive.readonly"
    token = get_drive_token(sa, scope)
    headers = {"Authorization": f"Bearer {token}"}

    pdfs = list_drive_pdfs(folder_id, headers)
    print(f"Found {len(pdfs)} PDF(s) in Google Drive.")
    if out_dir:
        out_dir.mkdir(parents=True, exist_ok=True)

    for idx, f in enumerate(pdfs, 1):
        dl = requests.get(
            f"{DRIVE_API}/files/{f['id']}?alt=media&supportsAllDrives=true",
            headers=headers,
            timeout=60,
        )
        dl.raise_for_status()
        new_bytes, removed = clean_pdf_bytes(dl.content)

        if out_dir:
            (out_dir / f["name"]).write_bytes(new_bytes)

        if in_place:
            if removed == 0:
                print(f"[{idx}/{len(pdfs)}] {f['name']}: no timestamp found, skipped upload")
                continue
            up = requests.patch(
                f"{DRIVE_UPLOAD_API}/files/{f['id']}?uploadType=media&supportsAllDrives=true",
                headers={**headers, "Content-Type": "application/pdf"},
                data=new_bytes,
                timeout=60,
            )
            if up.status_code == 403:
                raise SystemExit(
                    "403 Forbidden uploading to Drive. Grant the service account 'Editor' access on the Drive folder."
                )
            up.raise_for_status()
            print(f"[{idx}/{len(pdfs)}] {f['name']}: updated in Drive (redacted {removed})")
        else:
            print(f"[{idx}/{len(pdfs)}] {f['name']}: saved locally (redacted {removed})")


def main():
    parser = argparse.ArgumentParser(description="Strip top date/time timestamps from result PDFs.")
    parser.add_argument("--dir", type=Path, help="Local folder of PDFs to clean")
    parser.add_argument("--drive", action="store_true", help="Process PDFs from configured Google Drive folder")
    parser.add_argument("--in-place", action="store_true", help="Overwrite Drive files in-place (requires Editor role)")
    parser.add_argument("--out", type=Path, help="Output directory (optional for --dir, saves copies for --drive)")
    args = parser.parse_args()

    if args.drive:
        if not args.in_place and not args.out:
            raise SystemExit("With --drive, specify --in-place and/or --out <dir>")
        process_drive(args.in_place, args.out)
    elif args.dir:
        process_local(args.dir, args.out)
    else:
        parser.print_help()


if __name__ == "__main__":
    main()
