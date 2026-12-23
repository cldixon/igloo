"""A small AT Protocol network and public storage locations, all on localhost."""

from __future__ import annotations

import json
import os
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qsl, urlsplit

import pytest

# Any request that would leave this machine must fail. Set before igloo is imported.
for name in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"):
    os.environ.pop(name, None)
    os.environ.pop(name.lower(), None)

from igloo import _igloo  # noqa: E402

FIXTURES = Path(__file__).parents[3] / "spec" / "fixtures"
OWNER = "did:plc:ewvi7nxzyoun6zhxrhs64oiz"
READER = "did:plc:44ybard66vv44zksje25o7dz"
HANDLE = "maya.test"
NAME = f"{HANDLE}/usbr"
NAMESPACE = "dev.cldixon.igloo"
NOW = "2026-12-23T18:12:00Z"


class Server:
    """Answers requests on a free port and counts what it sent."""

    def __init__(self) -> None:
        self.requests: list[str] = []
        self.sent = 0
        owner = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def do_GET(self) -> None:
                url = urlsplit(self.path)
                owner.requests.append(url.path)
                wanted = self.headers.get("range")
                status, body = owner.answer(url.path[1:], dict(parse_qsl(url.query)))
                headers = {}
                if status == 200 and wanted:
                    first, _, last = wanted.removeprefix("bytes=").partition("-")
                    end = min(int(last) + 1, len(body))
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
                owner.sent += len(body)

            def do_POST(self) -> None:
                url = urlsplit(self.path)
                owner.requests.append(url.path)
                body = json.loads(self.rfile.read(int(self.headers["content-length"])))
                status, body = owner.answer_post(url.path[1:], body)
                self.send_response(status)
                self.send_header("content-length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *_: object) -> None:
                pass

        self._http = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self._http.daemon_threads = True
        self.url = f"http://127.0.0.1:{self._http.server_port}"
        threading.Thread(target=self._http.serve_forever, args=(0.02,), daemon=True).start()

    def answer(self, path: str, query: dict[str, str]) -> tuple[int, bytes]:
        raise NotImplementedError

    def answer_post(self, path: str, body: dict) -> tuple[int, bytes]:
        return 404, b'{"error":"NotFound"}'

    def close(self) -> None:
        self._http.shutdown()
        self._http.server_close()


class Location(Server):
    """A public bucket."""

    def __init__(self) -> None:
        super().__init__()
        self.objects: dict[str, bytearray] = {}
        self.down = False
        self.delay = 0.0

    def answer(self, path: str, query: dict[str, str]) -> tuple[int, bytes]:
        time.sleep(self.delay)
        if self.down or path not in self.objects:
            return 404, b""
        return 200, bytes(self.objects[path])


class Network(Server):
    """A PLC directory and a PDS in one."""

    def __init__(self) -> None:
        super().__init__()
        self.records: dict[str, dict] = {}
        self.instances: list[str] = []
        self.tokens = 0

    def answer(self, path: str, query: dict[str, str]) -> tuple[int, bytes]:
        if path == OWNER:
            return self._json(
                id=OWNER,
                alsoKnownAs=[f"at://{HANDLE}"],
                service=[
                    {
                        "id": "#atproto_pds",
                        "type": "AtprotoPersonalDataServer",
                        "serviceEndpoint": self.url,
                    }
                ],
            )
        if path == "xrpc/com.atproto.identity.resolveHandle" and query["handle"] == HANDLE:
            return self._json(did=OWNER)
        if path == "xrpc/com.atproto.repo.getRecord":
            key = f"{query['collection']}/{query['rkey']}"
            if key in self.records:
                return self._json(uri=f"at://{OWNER}/{key}", value=self.records[key])
            return 400, b'{"error":"RecordNotFound","message":"no"}'
        if path == "xrpc/com.atproto.repo.listRecords":
            collection = f"{NAMESPACE}.instance"
            records = [
                {
                    "uri": f"at://{OWNER}/{collection}/{urlsplit(url).netloc}",
                    "value": {"$type": collection, "url": url, "name": "Maya", "createdAt": NOW},
                }
                for url in self.instances
            ]
            return self._json(records=records)
        if path == "xrpc/com.atproto.space.getDelegationToken":
            self.tokens += 1
            return self._json(token=f"{self.tokens} for {query['space']}")
        return 404, b'{"error":"NotFound"}'

    @staticmethod
    def _json(**body: object) -> tuple[int, bytes]:
        return 200, json.dumps(body).encode()


class Gate(Server):
    """An instance that lets one signed-in reader load the private dataset `drafts`."""

    def __init__(self, location: Location) -> None:
        super().__init__()
        self.location = location
        self.record: dict = {}
        self.version: dict = {}
        self.files: list[dict] = []
        self.used: set[str] = set()
        self.shared = True

    def answer_post(self, path: str, body: dict) -> tuple[int, bytes]:
        token = body.get("delegationToken", "")
        space = f"at:space/{OWNER}/{NAMESPACE}.dataset/drafts"
        allowed = self.shared and token.endswith(f" for {space}") and token not in self.used
        self.used.add(token)
        if path != "igloo/v1/links" or body["dataset"] != "drafts" or not allowed:
            return 404, b'{"error":"NotFound"}'
        reference = self.version["manifest"]
        chosen = [f for f in self.files if body["files"] == "*" or f["path"] in body["files"]]
        answer = {
            "expiresAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(time.time() + 300)),
            "dataset": self.record,
            "version": self.version,
            "manifest": {
                **reference,
                "url": f"{self.location.url}/igloo/v1/manifests/{reference['sha256']}.json",
            },
            "files": [
                {
                    "path": file["path"],
                    "sha256": file["sha256"],
                    "size": file["size"],
                    "url": f"{self.location.url}/{file['key']}",
                }
                for file in chosen
            ],
        }
        return 200, json.dumps(answer).encode()


class World:
    """An owner with one dataset, `usbr`, stored at two locations."""

    def __init__(self) -> None:
        self.network = Network()
        self.locations = [Location(), Location()]
        self.pinned = ""

    def publish(
        self,
        files: dict[str, bytes],
        *,
        version: int = 1,
        outboards: bool = True,
        **meta: object,
    ) -> None:
        """Publish files the way the format says. Extra arguments go into the dataset record."""
        objects, entries = {}, []
        for path, data in sorted(files.items(), key=lambda item: item[0].encode()):
            sha256, blake3, outboard = _igloo.hashes(data)
            entry = {
                "path": path,
                "key": f"igloo/v1/blobs/{sha256[:2]}/{sha256}",
                "size": len(data),
                "sha256": sha256,
                "blake3": blake3,
            }
            if outboard and outboards:
                key = f"igloo/v1/outboards/{blake3}.obao"
                entry["outboard"] = {"key": key, "size": len(outboard)}
                objects[key] = outboard
            objects[entry["key"]] = data
            entries.append(entry)
        manifest = {
            "igloo": 1,
            "owner": OWNER,
            "dataset": "usbr",
            "version": version,
            "createdAt": NOW,
            "files": entries,
        }
        self.publish_manifest(json.dumps(manifest).encode(), objects, **meta)

    def publish_manifest(self, manifest: bytes, objects: dict[str, bytes], **meta: object) -> None:
        sha256 = _igloo.hashes(manifest)[0]
        parsed = json.loads(manifest)
        version, files = parsed["version"], parsed["files"]
        objects = {**objects, f"igloo/v1/manifests/{sha256}.json": manifest}
        for location in self.locations:
            location.objects.update({key: bytearray(data) for key, data in objects.items()})
        reference = {"sha256": sha256, "size": len(manifest)}
        self.network.records[f"{NAMESPACE}.version/usbr:{version}"] = {
            "$type": f"{NAMESPACE}.version",
            "dataset": "usbr",
            "version": version,
            "manifest": reference,
            "files": len(files),
            "bytes": sum(file["size"] for file in files),
            "createdAt": NOW,
        }
        self.network.records[f"{NAMESPACE}.dataset/usbr"] = {
            "$type": f"{NAMESPACE}.dataset",
            "name": "usbr",
            "locations": [{"type": "https", "url": location.url} for location in self.locations],
            "latest": {"version": version, "manifest": reference, "createdAt": NOW},
            "createdAt": NOW,
            **meta,
        }
        self.pinned = f"{OWNER}/usbr@sha256:{sha256}"

    def corrupt(self, location: int, data: bytes, at: int) -> None:
        """Change one byte of a file at one location."""
        sha256 = _igloo.hashes(data)[0]
        self.locations[location].objects[f"igloo/v1/blobs/{sha256[:2]}/{sha256}"][at] ^= 1

    @property
    def sent(self) -> int:
        """Bytes both locations sent so far."""
        return sum(location.sent for location in self.locations)


@pytest.fixture
def world(tmp_path, monkeypatch):
    world = World()
    monkeypatch.setenv("IGLOO_PLC_URL", world.network.url)
    monkeypatch.setenv("IGLOO_HANDLE_RESOLVER", world.network.url)
    monkeypatch.setenv("IGLOO_DOH_URL", "http://127.0.0.1:1/")
    monkeypatch.setenv("IGLOO_CACHE_DIR", str(tmp_path / "cache"))
    monkeypatch.setenv("IGLOO_ALLOW_LOOPBACK", "1")
    # Nobody is signed in, whoever runs the tests.
    monkeypatch.setenv("IGLOO_CONFIG_DIR", str(tmp_path / "config"))
    monkeypatch.setenv("IGLOO_KEYCHAIN", "0")
    monkeypatch.delenv("IGLOO_ACCOUNT", raising=False)
    # Nothing listens there: loading must never need the main site.
    monkeypatch.setenv("IGLOO_MAIN_SITE", "http://127.0.0.1:1")
    yield world
    for server in (world.network, *world.locations):
        server.close()


@pytest.fixture
def drafts(world):
    """A private dataset, `maya.test/drafts`, behind a gate. Nobody is signed in yet."""
    data = b"site,flow\nHoover,1\n"
    sha256 = _igloo.hashes(data)[0]
    file = {
        "path": "a.csv",
        "key": f"igloo/v1/blobs/{sha256[:2]}/{sha256}",
        "size": len(data),
        "sha256": sha256,
    }
    manifest = json.dumps(
        {
            "igloo": 1,
            "owner": OWNER,
            "dataset": "drafts",
            "version": 1,
            "createdAt": NOW,
            "files": [file],
        }
    ).encode()
    reference = {"sha256": _igloo.hashes(manifest)[0], "size": len(manifest)}
    bucket = Location()
    bucket.objects[file["key"]] = bytearray(data)
    bucket.objects[f"igloo/v1/manifests/{reference['sha256']}.json"] = bytearray(manifest)
    gate = Gate(bucket)
    gate.files = [file]
    gate.version = {
        "$type": f"{NAMESPACE}.version",
        "dataset": "drafts",
        "version": 1,
        "manifest": reference,
        "files": 1,
        "bytes": len(data),
        "createdAt": NOW,
    }
    gate.record = {
        "$type": f"{NAMESPACE}.dataset",
        "name": "drafts",
        "locations": [{"type": "gate", "url": gate.url}],
        "latest": {"version": 1, "manifest": reference, "createdAt": NOW},
        "createdAt": NOW,
    }
    world.network.instances.append(gate.url)
    yield gate
    gate.close()
    bucket.close()


def sign_in(world: World) -> None:
    """Leave behind what `igloo login` does, where there is no keychain."""
    path = Path(os.environ["IGLOO_CONFIG_DIR"]) / "credentials.json"
    path.parent.mkdir(exist_ok=True)
    account = {
        "did": READER,
        "handle": "sam.test",
        "pds": world.network.url,
        "kind": "password",
        "secret": json.dumps({"accessJwt": "a", "refreshJwt": "r"}),
    }
    path.write_text(json.dumps({"accounts": [account], "instances": []}))


@pytest.fixture
def flows(world):
    """The dataset from the shared fixtures, with its exact manifest."""
    data = (FIXTURES / "data" / "flows.csv").read_bytes()
    manifest = (FIXTURES / "manifest.valid.json").read_bytes()
    key = json.loads(manifest)["files"][0]["key"]
    world.publish_manifest(
        manifest,
        {key: data},
        title="Reservoir flows",
        description="Daily flows.",
        license="CC-BY-4.0",
        tags=["water"],
    )
    return data
