"""An instance and a bucket, both on localhost."""

from __future__ import annotations

import io
import json
import os
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, quote, unquote, urlsplit

import pyarrow as pa
import pyarrow.parquet as pq
import pytest

TOKEN = "igloo_owner"
NOW = "2026-12-24T05:00:00.000Z"


class Instance:
    """Serves `/api/v1` and files, and as `/bucket/…` the bucket that signed links lead to."""

    def __init__(self) -> None:
        self.objects: dict[str, bytes] = {}
        self.datasets = {
            "flows": {"public": True, "title": "River flows", "tags": ["water"]},
            "drafts": {"public": False, "tags": []},
        }
        self.sent = 0
        self.delay = 0.0
        self.requests: list[tuple[str, str]] = []
        owner = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def do_GET(self) -> None:
                url = urlsplit(self.path)
                query = {k: v[0] for k, v in parse_qs(url.query).items()}
                authorization = self.headers.get("authorization", "")
                owner.requests.append((unquote(url.path), authorization))
                status, headers, body = owner.answer(unquote(url.path), query, authorization)
                wanted = self.headers.get("range")
                if status == 200 and wanted and url.path.startswith("/bucket/"):
                    first, _, last = wanted.removeprefix("bytes=").partition("-")
                    end = min(int(last or len(body)) + 1, len(body))
                    headers["content-range"] = f"bytes {first}-{end - 1}/{len(body)}"
                    status, body = 206, body[int(first) : end]
                self.send_response(status)
                self.send_header("content-length", str(len(body)))
                for name, value in headers.items():
                    self.send_header(name, value)
                self.end_headers()
                try:
                    self.wfile.write(body)
                except ConnectionError:
                    pass
                if url.path.startswith("/bucket/"):
                    owner.sent += len(body)

            def log_message(self, *_: object) -> None:
                pass

        self._http = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self._http.daemon_threads = True
        self.host = f"127.0.0.1:{self._http.server_port}"
        self.url = f"http://{self.host}"
        threading.Thread(target=self._http.serve_forever, args=(0.02,), daemon=True).start()

    def answer(self, path: str, query: dict[str, str], authorization: str):
        def reply(status: int, body: object):
            return status, {}, json.dumps(body).encode()

        if path.startswith("/bucket/"):
            assert not authorization, "the token went to the bucket"
            time.sleep(self.delay)
            assert query["X-Amz-Signature"] == "secret"
            return 200, {}, self.objects[path.removeprefix("/bucket/")]
        if authorization not in ("", f"Bearer {TOKEN}"):
            return reply(401, {"error": "InvalidToken", "message": "This token isn't valid."})
        missing = reply(404, {"error": "NotFound", "message": "There is no such dataset."})
        seen = {
            slug: {"slug": slug, "createdAt": NOW, "updatedAt": NOW, **about}
            for slug, about in self.datasets.items()
            if about["public"] or authorization
        }
        parts = path.removeprefix("/api/v1/").split("/") if path.startswith("/api/") else None
        if parts is None:
            slug = path.split("/")[1]
            if slug not in seen:
                return missing
            link = f"{self.url}/bucket{quote(path)}?X-Amz-Signature=secret"
            return 302, {"location": link}, b""
        if parts == ["datasets"]:
            return reply(200, {"datasets": list(seen.values())})
        slug = parts[1]
        if slug not in seen:
            return missing
        if parts[2:] == []:
            return reply(200, seen[slug] | {"readme": "# Hello\n", "readmeFrom": "bucket"})
        assert parts[2:] == ["files"], path
        files = [
            {"path": key.removeprefix(f"{slug}/"), "size": len(body), "lastModified": NOW}
            for key, body in sorted(self.objects.items())
            if key.startswith(f"{slug}/")
        ]
        for file in files:
            end = file["path"].rpartition(".")[2]
            if end in ("parquet", "csv", "tsv", "json", "jsonl", "arrow"):
                file["format"] = end
        return reply(200, {"files": files})

    def close(self) -> None:
        self._http.shutdown()
        self._http.server_close()


def parquet(start: int, rows: int) -> bytes:
    ids = range(start, start + rows)
    table = pa.table(
        {
            "id": pa.array(ids, pa.int64()),
            "flow": [i * 1.37 % 97 for i in ids],
            "site": [f"site {i * 7919 % 9973}" for i in ids],
        }
    )
    out = io.BytesIO()
    pq.write_table(table, out, row_group_size=rows)
    return out.getvalue()


@pytest.fixture
def instance(monkeypatch, tmp_path):
    for name in list(os.environ):
        if name.startswith("IGLOO_"):
            monkeypatch.delenv(name)
    monkeypatch.setenv("IGLOO_CONFIG_DIR", str(tmp_path / "config"))
    monkeypatch.setenv("IGLOO_KEYCHAIN", "0")
    server = Instance()
    server.objects["flows/2026/may.parquet"] = parquet(0, 30_000)
    server.objects["flows/2026/june.parquet"] = parquet(30_000, 30_000)
    server.objects["flows/notes.txt"] = b"Measured by hand.\n"
    server.objects["drafts/zips.csv"] = b"zip,n\n01234,1\n"
    yield server
    server.close()
