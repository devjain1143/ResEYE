"""External object storage adapter (S3 / Cloudflare R2) with optional local fallback."""

import json
import os
import shutil
from pathlib import Path

import boto3
from botocore.exceptions import ClientError


class StorageClient:
    def __init__(self):
        self.bucket = os.environ.get("S3_BUCKET", "").strip()
        self.allow_local = os.environ.get("PIPELINE_ALLOW_LOCAL_STORAGE", "false").lower() == "true"

        if self.bucket:
            endpoint = os.environ.get("S3_ENDPOINT", "").strip() or None
            region = os.environ.get("S3_REGION", "auto").strip() or "auto"
            self.client = boto3.client(
                "s3",
                endpoint_url=endpoint,
                region_name=region,
                aws_access_key_id=os.environ.get("S3_ACCESS_KEY_ID"),
                aws_secret_access_key=os.environ.get("S3_SECRET_ACCESS_KEY"),
            )
            self.local_root = None
        elif self.allow_local:
            self.client = None
            self.local_root = Path(os.environ.get("PIPELINE_LOCAL_STORAGE_DIR", "tmp_pipeline_storage"))
            self.local_root.mkdir(parents=True, exist_ok=True)
        else:
            raise RuntimeError("S3_BUCKET is required (or set PIPELINE_ALLOW_LOCAL_STORAGE=true for local testing)")

    def object_exists(self, key: str) -> bool:
        if self.client:
            try:
                self.client.head_object(Bucket=self.bucket, Key=key)
                return True
            except ClientError as exc:
                code = exc.response.get("Error", {}).get("Code", "")
                if code in ("404", "NoSuchKey", "NotFound"):
                    return False
                raise
        return (self.local_root / key).is_file()

    def upload_file(self, local_path: Path, key: str, content_type: str = "application/pdf") -> None:
        if self.client:
            self.client.upload_file(
                str(local_path),
                self.bucket,
                key,
                ExtraArgs={"ContentType": content_type},
            )
            return
        dest = self.local_root / key
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(local_path, dest)

    def upload_json(self, payload: dict, key: str) -> None:
        data = json.dumps(payload, indent=2).encode("utf-8")
        if self.client:
            self.client.put_object(
                Bucket=self.bucket,
                Key=key,
                Body=data,
                ContentType="application/json",
            )
            return
        dest = self.local_root / key
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(data)

    def download_file(self, key: str, local_path: Path) -> None:
        local_path.parent.mkdir(parents=True, exist_ok=True)
        if self.client:
            self.client.download_file(self.bucket, key, str(local_path))
            return
        src = self.local_root / key
        if not src.is_file():
            raise FileNotFoundError(f"Missing local object: {key}")
        shutil.copy2(src, local_path)
