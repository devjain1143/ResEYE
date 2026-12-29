"""Standalone tester.py for local or Google Colab.
Colab setup:
  !pip install -q requests
  Set UPSTREAM_USERNAME and UPSTREAM_PASSWORD in Colab Secrets (or os.environ).
"""
import os
import sys
import requests

os.environ.setdefault("UPSTREAM_USERNAME", "devjain11443@gmail.com")
os.environ.setdefault("UPSTREAM_PASSWORD", "Devjain@123456")


def _get_secret(name: str) -> str:
    if name in os.environ and os.environ[name]:
        return os.environ[name]
    try:
        from google.colab import userdata
        val = userdata.get(name)
        if val:
            return val
    except Exception:
        pass
    raise KeyError(f"Missing required secret/env var: {name}")


AUTH_URL = "https://academic.iiitbhopal.ac.in/abctdefoghikjklemnoncba"
BASE_URL = "https://academic.iiitbhopal.ac.in/api/StudentPortal/GetMarkSheetPdf?FormNo=250158&id="

start_id = int(sys.argv[1]) if len(sys.argv) > 1 and sys.argv[1].isdigit() else int(os.environ.get("START_ID", "57319"))
end_id = int(sys.argv[2]) if len(sys.argv) > 2 and sys.argv[2].isdigit() else int(os.environ.get("END_ID", "57339"))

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

for pid in range(start_id, end_id, 1):
    r = requests.get(f"{BASE_URL}{pid}", headers=headers, timeout=30)
    print(f"id={pid} -> HTTP {r.status_code} ({r.status_code == 200})")
