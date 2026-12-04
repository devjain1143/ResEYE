"""Phase 5 failure-mode unit tests for Python acquisition, processing, and publication."""

import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch

import sys
sys.path.insert(0, str(Path(__file__).resolve().parent))

import downloader
import processor
import publisher
from storage import StorageClient


class TestPipelineResilience(unittest.TestCase):
    def test_validate_pdf_rejects_corrupt_header(self):
        with tempfile.TemporaryDirectory() as tmp:
            bad = Path(tmp) / "bad.pdf"
            bad.write_bytes(b"NOT_A_PDF" * 30)
            with self.assertRaises(ValueError):
                downloader.validate_pdf_file(bad)

    def test_validate_pdf_accepts_valid_header(self):
        with tempfile.TemporaryDirectory() as tmp:
            good = Path(tmp) / "good.pdf"
            good.write_bytes(b"%PDF-1.4\n" + b"0" * 200)
            size, digest = downloader.validate_pdf_file(good)
            self.assertEqual(size, 209)
            self.assertEqual(len(digest), 64)

    def test_download_retries_429_and_succeeds(self):
        os.environ["PIPELINE_ALLOW_LOCAL_STORAGE"] = "true"
        with tempfile.TemporaryDirectory() as tmp:
            os.environ["PIPELINE_LOCAL_STORAGE_DIR"] = tmp
            storage = StorageClient()
            controller = downloader.AdaptiveController(max_concurrency=5)

            resp_429 = MagicMock(status_code=429, headers={"Retry-After": "0"})
            resp_429.__enter__ = MagicMock(return_value=resp_429)
            resp_429.__exit__ = MagicMock(return_value=False)

            resp_200 = MagicMock(status_code=200, headers={})
            resp_200.iter_content.return_value = [b"%PDF-1.4\n" + b"A" * 150]
            resp_200.__enter__ = MagicMock(return_value=resp_200)
            resp_200.__exit__ = MagicMock(return_value=False)

            session = MagicMock()
            session.get.side_effect = [resp_429, resp_200]

            with patch("time.sleep", return_value=None):
                res = downloader.download_single_pdf(
                    session, storage, controller, "rel_1", "https://example.test/api",
                    "250158", 55419, {}, Path(tmp), max_attempts=3, connect_timeout=1, read_timeout=1
                )

            self.assertEqual(res["status"], "COMPLETED")
            self.assertEqual(res["attempt_count"], 2)
            self.assertTrue(storage.object_exists("releases/rel_1/pdfs/55419.pdf"))

    def test_download_aborts_on_401_auth_error(self):
        os.environ["PIPELINE_ALLOW_LOCAL_STORAGE"] = "true"
        with tempfile.TemporaryDirectory() as tmp:
            os.environ["PIPELINE_LOCAL_STORAGE_DIR"] = tmp
            storage = StorageClient()
            controller = downloader.AdaptiveController(max_concurrency=5)

            resp_401 = MagicMock(status_code=401, headers={})
            resp_401.__enter__ = MagicMock(return_value=resp_401)
            resp_401.__exit__ = MagicMock(return_value=False)
            session = MagicMock()
            session.get.return_value = resp_401

            with self.assertRaises(downloader.AuthExpiredError):
                downloader.download_single_pdf(
                    session, storage, controller, "rel_1", "https://example.test/api",
                    "250158", 55419, {}, Path(tmp), max_attempts=3, connect_timeout=1, read_timeout=1
                )

    def test_formatter_priority_ex_vs_regular(self):
        rows = [
            {
                "Degree": "B.Tech", "Specialization": "CSE", "Scholar No.": "22U01",
                "Semester": "I", "Academic Year": "2023", "Name of Candidate": "TEST STUDENT",
                "Status": "Regular", "SPI": 7.1, "CPI": 7.1, "Result": "PASS",
            },
            {
                "Degree": "B.Tech", "Specialization": "CSE", "Scholar No.": "22U01",
                "Semester": "I", "Academic Year": "2024", "Name of Candidate": "TEST STUDENT",
                "Status": "Ex", "SPI": 8.4, "CPI": 8.4, "Result": "PASS BY GRACE",
            },
        ]
        df = processor.format_consolidated_dataframe(rows)
        val = processor.validate_output_dataframe(df)
        self.assertEqual(val["student_rows"], 1)
        self.assertEqual(df.iloc[0]["SPI_sem_I"], 8.4)
        self.assertEqual(df.iloc[0]["Result_sem_I"], "PASS")
        self.assertEqual(df.iloc[0]["CPI_final"], 8.4)


if __name__ == "__main__":
    unittest.main()
