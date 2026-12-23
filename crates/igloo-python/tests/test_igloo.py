from __future__ import annotations

import io
import multiprocessing
import os
import re
import signal
import subprocess
import sys
import threading
import time

import duckdb
import igloo
import polars
import pyarrow as pa
import pyarrow.csv
import pyarrow.parquet as pq
import pytest
from conftest import NAME, OWNER, sign_in


def noise(start: int, rows: int) -> pa.Table:
    """An index and three columns that do not compress."""
    names = {"id": range(start, start + rows), "site": ["elk", "bear"] * (rows // 2)}
    for column, seed in {"a": 3, "b": 5, "c": 7}.items():
        names[column] = [(n * seed * 0x5851F42D4C957F2D) % 2**63 for n in range(rows)]
    return pa.table(names)


def parquet(table: pa.Table) -> bytes:
    out = io.BytesIO()
    pq.write_table(table, out, row_group_size=50_000)
    return out.getvalue()


BIG = noise(0, 100_000)
BIG_PARQUET = parquet(BIG)


def test_load(world, flows):
    table = igloo.load(NAME)
    assert table.to_pydict() == pa.csv.read_csv(io.BytesIO(flows)).to_pydict()
    assert table.schema.metadata[b"igloo.pinned"].decode() == world.pinned
    assert igloo.load(world.pinned).equals(table)
    assert igloo.resolve(NAME) == world.pinned
    assert igloo.load(NAME, limit=1, columns=["flow"]).shape == (1, 1)


def test_describe(world, flows):
    dataset = igloo.dataset(NAME)
    assert (dataset.name, dataset.pinned, dataset.version) == (NAME, world.pinned, 1)
    assert dataset.title == "Reservoir flows"
    assert dataset.description == "Daily flows."
    assert dataset.license == "CC-BY-4.0"
    assert dataset.tags == ["water"]
    assert dataset.readme is None
    assert dataset.private is False
    assert dataset.problems == []
    [file] = dataset.files
    assert (file.path, file.size, file.format, file.rows) == ("flows.csv", 43, "csv", 2)
    assert file.sha256.startswith("e3e73d56")
    assert file.schema == [("site", "VARCHAR"), ("flow", "BIGINT")]
    assert repr(dataset) == "<igloo.Dataset maya.test/usbr version 1, 1 file(s)>"
    assert igloo.dataset(world.pinned).name == f"{OWNER}/usbr"
    assert re.match(r"\d+\.\d+\.\d+", igloo.__version__)


def test_hand_over_to_other_libraries(world):
    world.publish({"t.parquet": BIG_PARQUET})
    dataset = igloo.dataset(NAME)
    total = sum(BIG["id"].to_pylist())

    assert dataset.to_arrow().equals(BIG)
    assert dataset.to_polars()["id"].sum() == total
    assert dataset.to_pandas()["id"].sum() == total
    assert polars.DataFrame(dataset).shape == (100_000, 5)
    assert pa.table(dataset.scan("t.parquet", columns=["id"])).num_rows == 100_000

    con = duckdb.connect()
    relation = dataset.to_duckdb(con, columns=["id", "site"])
    assert relation.columns == ["id", "site"]
    query = "SELECT sum(id) FROM usbr WHERE site = 'elk'"
    expected = sum(range(0, 100_000, 2))
    # More than once: the view does not use itself up.
    assert con.sql(query).fetchall() == con.sql(query).fetchall() == [(expected,)]
    dataset.to_duckdb(view="mine")
    assert duckdb.sql("SELECT count(*) FROM mine").fetchall() == [(100_000,)]
    assert con.from_arrow(dataset).aggregate("max(id)").fetchall() == [(99_999,)]


def test_pyarrow_is_not_needed_for_polars_and_duckdb(world):
    world.publish({"t.parquet": parquet(BIG.slice(0, 1000))})
    script = f"""
import sys
sys.modules["pyarrow"] = None  # importing it now fails
import duckdb, igloo
dataset = igloo.dataset({NAME!r})
assert dataset.to_polars().shape == (1000, 5)
assert dataset.to_duckdb().aggregate("count(*)").fetchall() == [(1000,)]
"""
    subprocess.run([sys.executable, "-c", script], check=True, timeout=60)


def test_one_column_without_the_whole_file(world):
    world.publish({"t.parquet": BIG_PARQUET})
    before = world.sent
    table = igloo.load(NAME, columns=["b"])
    assert table["b"].equals(BIG["b"])
    assert world.sent - before < len(BIG_PARQUET) * 0.5
    with pytest.raises(igloo.IglooError, match="nope"):
        igloo.load(NAME, columns=["nope"])


def test_several_files(world):
    small = {
        "1.parquet": parquet(noise(0, 10)),
        "2.parquet": parquet(noise(10, 10)),
        "readme.txt": b"not a table",
    }
    world.publish(small)
    table = igloo.load(NAME)
    assert table["id"].to_pylist() == list(range(20))
    assert igloo.load(NAME, limit=13)["id"].to_pylist() == list(range(13))
    assert igloo.load(NAME, files="2.parquet").num_rows == 10

    world.publish({**small, "3.csv": b"x\n1\n"}, version=2)
    with pytest.raises(igloo.IglooError, match=r'the same columns \("3.csv" differs.*files='):
        igloo.load(NAME)
    files = ["2.parquet", "1.parquet"]
    assert igloo.load(NAME, files=files)["id"].to_pylist() == [*range(10, 20), *range(10)]
    assert igloo.load(f"{NAME}@1").num_rows == 20


def test_scan(world):
    world.publish({"t.parquet": BIG_PARQUET})
    dataset = igloo.dataset(NAME)
    with dataset.scan("t.parquet", columns=["id"], limit=20_000) as reader:
        assert reader.schema.names == ["id"]
        first = reader.read_next_batch()
        assert isinstance(first, pa.RecordBatch)
        assert first.num_rows + sum(batch.num_rows for batch in reader) == 20_000
        with pytest.raises(StopIteration):
            reader.read_next_batch()
    with pytest.raises(igloo.IglooError, match="closed"):
        reader.read_all()
    # As a stream, without reading it all first.
    reader = pa.RecordBatchReader.from_stream(dataset.scan("t.parquet"))
    assert reader.read_next_batch()["id"][0].as_py() == 0
    with pytest.raises(igloo.IglooError, match="cannot be read as a table"):
        world.publish({"a.txt": b"x"}, version=2)
        igloo.dataset(NAME).scan("a.txt")
    with pytest.raises(igloo.IglooError, match="no files that can be read as a table"):
        igloo.load(NAME)


def test_open(world):
    world.publish({"t.parquet": BIG_PARQUET, "e.txt": b""})
    dataset = igloo.dataset(NAME)
    before = world.sent
    with dataset.open("t.parquet") as file:
        assert file.read(4) == b"PAR1"
        assert file.seek(-4, io.SEEK_END) == len(BIG_PARQUET) - 4
        assert file.read() == b"PAR1"
        assert file.read(1) == b""
        file.seek(1_000_000)
        assert file.read(300_000) == BIG_PARQUET[1_000_000:1_300_000]
        assert world.sent - before < len(BIG_PARQUET) * 0.5
        file.seek(0)
        assert file.read() == BIG_PARQUET
    with pytest.raises(ValueError):
        file.read()
    assert pq.read_table(dataset.open("t.parquet"), columns=["c"])["c"].equals(BIG["c"])
    assert dataset.open("e.txt").read() == b""


def test_download(world, tmp_path):
    files = {"a/b.csv": b"x\n1\n", "t.parquet": BIG_PARQUET}
    world.publish(files)
    dataset = igloo.dataset(NAME)
    assert dataset.download(tmp_path / "one", files="a/b.csv") == [tmp_path / "one/a/b.csv"]
    written = dataset.download(str(tmp_path / "all"))
    assert [path.read_bytes() for path in written] == list(files.values())


def test_survives_losing_a_location(world):
    world.publish({"t.parquet": BIG_PARQUET})
    dataset = igloo.dataset(NAME)
    world.locations[0].down = True
    assert dataset.to_arrow().equals(BIG)
    assert dataset.problems[0].kind == "missing"
    assert dataset.problems[0].location == world.locations[0].url
    # From the start, too.
    igloo.cache.clear()
    assert igloo.load(NAME).equals(BIG)


def test_a_corrupt_byte_in_a_partial_read(world):
    world.publish({"t.parquet": BIG_PARQUET})
    dataset = igloo.dataset(NAME)
    at = len(BIG_PARQUET) * 9 // 10  # in the last column
    world.corrupt(0, BIG_PARQUET, at)
    file = dataset.open("t.parquet")
    file.seek(at - 10)
    assert file.read(20) == BIG_PARQUET[at - 10 : at + 10]
    assert [problem.kind for problem in dataset.problems] == ["corrupt"]

    # Both are bad now, so there is nothing to fall back to.
    world.corrupt(1, BIG_PARQUET, at)
    file = igloo.dataset(NAME, cache=False).open("t.parquet")
    file.seek(at - 10)
    with pytest.raises(igloo.VerificationError, match="failed verification"):
        file.read(20)
    # The same through a table reader, whose own errors wrap ours. The rest can still be read.
    with pytest.raises(igloo.VerificationError):
        igloo.load(NAME, cache=False)
    assert igloo.load(NAME, columns=["id"], cache=False).num_rows == 100_000


def test_parts_that_cannot_be_verified(world):
    world.publish({"t.parquet": BIG_PARQUET}, outboards=False)
    size = len(BIG_PARQUET)
    before = world.sent
    assert igloo.dataset(NAME, verify=False, cache=False).open("t.parquet").read(9)[:4] == b"PAR1"
    assert world.sent - before < size / 2
    # By default the whole file is fetched instead, to check it.
    before = world.sent
    assert igloo.dataset(NAME, cache=False).open("t.parquet").read(9)[:4] == b"PAR1"
    assert world.sent - before > size


def test_a_corrupt_whole_file(world, flows):
    world.corrupt(0, flows, 5)
    assert igloo.load(NAME).num_rows == 2
    igloo.cache.clear()
    world.corrupt(1, flows, 6)
    with pytest.raises(igloo.VerificationError):
        igloo.load(NAME)


def test_the_cache(world, flows, tmp_path):
    assert igloo.cache.usage().files == 0
    first = igloo.load(NAME)
    usage = igloo.cache.usage()
    assert usage.path == tmp_path / "cache"
    assert (usage.public_files, usage.private_files, usage.files) == (2, 0, 2)
    assert usage.bytes == usage.public_bytes > len(flows)

    for location in world.locations:
        location.requests.clear()
        location.down = True
    assert igloo.load(NAME).equals(first)
    assert all(location.requests == [] for location in world.locations)

    igloo.cache.clear(private_only=True)
    assert igloo.cache.usage() == usage
    igloo.cache.clear()
    assert igloo.cache.usage().files == 0
    with pytest.raises(igloo.IglooError):
        igloo.load(NAME)
    for location in world.locations:
        location.down = False
    igloo.load(NAME, cache=False)
    assert igloo.cache.usage().files == 0


def test_not_found(world, flows):
    wording = re.escape("not found, or you do not have access")
    with pytest.raises(igloo.NotFound, match=wording):
        igloo.load("maya.test/other")
    with pytest.raises(igloo.NotFound, match="no version 9"):
        igloo.load(f"{NAME}@9")
    with pytest.raises(igloo.NotFound, match="nope.csv"):
        igloo.load(NAME, files="nope.csv")
    with pytest.raises(igloo.IglooError, match="invalid name"):
        igloo.load("not a name")
    assert issubclass(igloo.NotFound, igloo.IglooError)
    assert issubclass(igloo.VerificationError, igloo.IglooError)


def test_other_threads_run_while_loading(world, flows):
    for location in world.locations:
        location.delay = 0.3
    ticks = 0
    done = threading.Event()

    def tick() -> None:
        nonlocal ticks
        while not done.is_set():
            ticks += 1
            time.sleep(0.01)

    thread = threading.Thread(target=tick)
    thread.start()
    # The fixture's own servers are threads of this process too: without letting go of the
    # interpreter this would hang.
    igloo.load(NAME)
    done.set()
    thread.join()
    assert ticks > 20


@pytest.mark.skipif(os.name == "nt", reason="sends a Unix signal")
def test_ctrl_c(world, flows):
    for location in world.locations:
        location.delay = 20
    timer = threading.Timer(0.5, os.kill, (os.getpid(), signal.SIGINT))
    timer.start()
    started = time.monotonic()
    with pytest.raises(KeyboardInterrupt):
        igloo.load(NAME)
    assert time.monotonic() - started < 5
    for location in world.locations:
        location.delay = 0
    assert igloo.load(NAME).num_rows == 2


def _load_in_child(name: str, queue) -> None:
    queue.put(igloo.load(name, cache=False).num_rows)


@pytest.mark.skipif(not hasattr(os, "fork"), reason="there is no fork")
@pytest.mark.filterwarnings("ignore:.*multi-threaded.*fork:DeprecationWarning")
def test_after_a_fork(world, flows):
    igloo.load(NAME)
    context = multiprocessing.get_context("fork")
    queue = context.Queue()
    child = context.Process(target=_load_in_child, args=(NAME, queue))
    child.start()
    assert queue.get(timeout=20) == 2
    child.join(timeout=20)
    assert child.exitcode == 0


def test_private(world, drafts, monkeypatch):
    refused = "maya.test/drafts: not found, or you do not have access"
    with pytest.raises(igloo.NotFound, match=refused):
        igloo.load("maya.test/drafts")
    # `igloo login` in a terminal is enough, also while this process is running.
    sign_in(world)
    dataset = igloo.dataset("maya.test/drafts")
    assert dataset.private
    assert dataset.to_arrow().to_pydict() == {"site": ["Hoover"], "flow": [1]}
    assert igloo.load(dataset.pinned).num_rows == 1
    assert igloo.cache.usage().private_files > 0
    assert igloo.cache.usage().public_files == 0

    # Taking access away counts at once, even for what is in the cache.
    drafts.shared = False
    with pytest.raises(igloo.NotFound, match=refused):
        igloo.load("maya.test/drafts")

    monkeypatch.setenv("IGLOO_ACCOUNT", "lee.test")
    with pytest.raises(igloo.IglooError, match="lee.test is not signed in; run `igloo login"):
        igloo.load("maya.test/drafts")


def test_public_data_needs_no_working_sign_in(world, flows):
    sign_in(world)
    credentials = os.path.join(os.environ["IGLOO_CONFIG_DIR"], "credentials.json")
    with open(credentials, "w") as file:
        file.write("damaged")
    with pytest.warns(RuntimeWarning, match="going on without your account"):
        assert igloo.load(NAME).num_rows == 2
