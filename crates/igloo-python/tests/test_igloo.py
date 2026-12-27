import signal
import subprocess
import sys
import threading
import time

import duckdb
import polars
import pyarrow as pa
import pytest
from conftest import TOKEN

import igloo


@pytest.fixture
def name(instance):
    return f"{instance.host}/flows"


def test_load(instance, name):
    table = igloo.load(name)
    assert isinstance(table, pa.Table)
    assert table.num_rows == 60_000
    assert table.column_names == ["id", "flow", "site"]
    whole = instance.sent
    instance.sent = 0
    table = igloo.load(name, files="2026/may.*", columns=["id"], limit=10)
    assert table.to_pydict() == {"id": list(range(10))}
    assert instance.sent < whole / 2
    assert igloo.load(f"{name}/2026/june.parquet", columns=["id"])["id"][0].as_py() == 30_000
    with pytest.raises(ValueError):
        igloo.load(f"{name}/2026/june.parquet", files="x")
    with pytest.raises(igloo.IglooError, match="there are id, flow, site"):
        igloo.load(name, columns=["ID"])


def test_dataset(instance, name):
    ds = igloo.dataset(name)
    assert (ds.name, ds.title, ds.public, ds.tags) == (name, "River flows", True, ["water"])
    assert ds.readme == "# Hello\n"
    assert ds.description is None and ds.license is None
    assert [file.path for file in ds.files] == [
        "2026/june.parquet",
        "2026/may.parquet",
        "notes.txt",
    ]
    assert ds.files[2].format is None and ds.files[2].size == 18
    assert ds.files[2].url == f"{instance.url}/flows/notes.txt"
    assert "3 file(s)" in repr(ds)
    with ds.open("notes.txt") as file:
        file.seek(9)
        assert file.read() == b"by hand.\n"


def test_other_libraries(name):
    ds = igloo.dataset(name)
    assert ds.to_pandas(columns=["flow"]).shape == (60_000, 1)
    assert ds.to_polars(limit=5).height == 5
    assert polars.DataFrame(ds).height == 60_000
    con = duckdb.connect()
    assert ds.to_duckdb(con).aggregate("count(*)").fetchall() == [(60_000,)]
    assert con.sql("select max(id) from flows").fetchall() == [(59_999,)]


def test_scan(name):
    ds = igloo.dataset(name)
    with ds.scan(["2026/"], columns=["site", "id"]) as reader:
        assert reader.schema.names == ["site", "id"]
        rows = [batch.num_rows for batch in reader]
    assert sum(rows) == 60_000 and len(rows) > 2
    with pytest.raises(igloo.NotFound):
        ds.scan("nope.csv")
    with pytest.raises(igloo.IglooError, match="cannot be read as a table"):
        ds.scan("notes.txt")
    with pytest.raises(ValueError):
        ds.scan([])
    with pytest.raises(TypeError):
        ds.scan(columns="id")


def test_download(instance, name, tmp_path):
    ds = igloo.dataset(name)
    paths = ds.download(tmp_path / "all")
    assert [path.name for path in paths] == ["june.parquet", "may.parquet", "notes.txt"]
    assert paths[0].read_bytes() == instance.objects["flows/2026/june.parquet"]
    instance.sent = 0
    assert ds.download(tmp_path / "all") == paths
    assert instance.sent == 0
    assert len(ds.download(tmp_path / "some", "*.txt")) == 1


def test_query(instance, monkeypatch):
    table = igloo.query("select count(*) as n from flows where id >= 100", instance=instance.host)
    assert table.to_pydict() == {"n": [59_900]}
    monkeypatch.setenv("IGLOO_INSTANCE", instance.host)
    monkeypatch.setenv("IGLOO_TOKEN", TOKEN)
    assert igloo.query("select zip from drafts")["zip"].to_pylist() == ["01234"]
    with pytest.raises(igloo.IglooError, match="Datasets: flows, drafts"):
        igloo.query("select * from nope")
    with pytest.raises(igloo.IglooError, match="SELECT"):
        igloo.query("drop table flows")


def test_private_datasets_and_tokens(instance, monkeypatch):
    assert [d.name for d in igloo.datasets(instance.url)] == [f"{instance.host}/flows"]
    found = igloo.datasets(instance.host, token=TOKEN)
    assert [d.public for d in found] == [True, False]
    drafts = f"{instance.host}/drafts"
    with pytest.raises(igloo.NotFound, match="igloo login") as error:
        igloo.load(drafts)
    assert isinstance(error.value, igloo.IglooError)
    assert igloo.load(drafts, token=TOKEN)["zip"].to_pylist() == ["01234"]
    with pytest.raises(igloo.IglooError, match="isn't valid") as error:
        igloo.load(drafts, token="igloo_wrong")
    assert "igloo_wrong" not in str(error.value)
    with pytest.raises(igloo.IglooError, match="not signed in"):
        igloo.datasets()
    monkeypatch.setenv("IGLOO_TOKEN", TOKEN)
    with pytest.raises(igloo.IglooError, match="IGLOO_INSTANCE"):
        igloo.load(drafts)
    monkeypatch.setenv("IGLOO_INSTANCE", instance.host)
    assert igloo.load("drafts").num_rows == 1


def test_other_threads_run_meanwhile(instance, name):
    instance.delay = 0.3
    ticks = []
    done = threading.Event()

    def tick():
        while not done.wait(0.01):
            ticks.append(1)

    thread = threading.Thread(target=tick)
    thread.start()
    igloo.load(name)
    done.set()
    thread.join()
    assert len(ticks) > 10


@pytest.mark.skipif(sys.platform == "win32", reason="signals are different")
def test_ctrl_c_stops_it(instance, name):
    instance.delay = 30
    script = f"import igloo; print('go', flush=True); igloo.load({name!r})"
    child = subprocess.Popen(
        [sys.executable, "-c", script], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True
    )
    assert child.stdout.readline() == "go\n"
    time.sleep(0.5)
    child.send_signal(signal.SIGINT)
    _, error = child.communicate(timeout=10)
    assert "KeyboardInterrupt" in error
