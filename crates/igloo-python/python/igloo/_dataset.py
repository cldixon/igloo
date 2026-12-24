from __future__ import annotations

import io
import os
import re
from collections.abc import Iterator, Sequence
from pathlib import Path
from typing import TYPE_CHECKING, Any, NamedTuple

from . import _igloo

if TYPE_CHECKING:
    import duckdb
    import pandas
    import polars
    import pyarrow


class File(NamedTuple):
    """One file of a dataset."""

    path: str
    size: int
    format: str | None
    """parquet, csv, tsv, json, jsonl or arrow, from the file's name."""
    last_modified: str | None
    url: str
    """Its lasting address. Private files need an ``authorization: Bearer <token>`` header."""


class DatasetSummary(NamedTuple):
    """A dataset in a list. See :func:`igloo.datasets`."""

    name: str
    """Its full name, to pass to :func:`igloo.load`."""
    title: str | None
    description: str | None
    public: bool
    files: int | None
    """None until the instance has counted them. ``bytes`` too."""
    bytes: int | None


class Dataset:
    """A dataset's description and files, as they were when it was opened.

    Get one from :func:`igloo.dataset`. Libraries that read Arrow streams, such as Polars and
    DuckDB, accept it as a table.
    """

    def __init__(self, native: _igloo.Dataset) -> None:
        self._native = native

    @property
    def name(self) -> str:
        """The full name, such as ``data.example.com/flows``."""
        return self._native.name

    @property
    def title(self) -> str | None:
        return self._native.title

    @property
    def description(self) -> str | None:
        return self._native.description

    @property
    def license(self) -> str | None:
        return self._native.license

    @property
    def tags(self) -> list[str]:
        return self._native.tags

    @property
    def readme(self) -> str | None:
        """Markdown."""
        return self._native.readme

    @property
    def public(self) -> bool:
        """Whether anyone can read it."""
        return self._native.public

    @property
    def files(self) -> list[File]:
        return [File(*file) for file in self._native.files()]

    def __repr__(self) -> str:
        return f"<igloo.Dataset {self.name}, {len(self.files)} file(s)>"

    def scan(
        self,
        files: str | Sequence[str] | None = None,
        *,
        columns: Sequence[str] | None = None,
        limit: int | None = None,
    ) -> Reader:
        """Read batch by batch, for data that does not fit in memory.

        ``files`` is a path, a folder ending in ``/``, a pattern such as ``2026/*.parquet``, or a
        list of these. By default it is every file that is a table: Parquet, CSV, TSV, JSON Lines
        and Arrow files. They are read one after the other and must have the same columns.
        """
        if isinstance(columns, str):
            raise TypeError("columns must be a list of names")
        chosen = None if columns is None else list(columns)
        return Reader(self._native.scan(_patterns(files), chosen, limit))

    def to_arrow(
        self,
        files: str | Sequence[str] | None = None,
        *,
        columns: Sequence[str] | None = None,
        limit: int | None = None,
    ) -> pyarrow.Table:
        """Read into a pyarrow Table. Which files: see :meth:`scan`."""
        return self.scan(files, columns=columns, limit=limit).read_all()

    def to_polars(
        self,
        files: str | Sequence[str] | None = None,
        *,
        columns: Sequence[str] | None = None,
        limit: int | None = None,
    ) -> polars.DataFrame:
        """Read into a Polars DataFrame. Which files: see :meth:`scan`."""
        import polars

        return polars.DataFrame(self.scan(files, columns=columns, limit=limit)._collect())

    def to_pandas(
        self,
        files: str | Sequence[str] | None = None,
        *,
        columns: Sequence[str] | None = None,
        limit: int | None = None,
    ) -> pandas.DataFrame:
        """Read into a pandas DataFrame. Which files: see :meth:`scan`."""
        return self.to_arrow(files, columns=columns, limit=limit).to_pandas()

    def to_duckdb(
        self,
        con: duckdb.DuckDBPyConnection | None = None,
        *,
        view: str | None = None,
        files: str | Sequence[str] | None = None,
        columns: Sequence[str] | None = None,
        limit: int | None = None,
    ) -> duckdb.DuckDBPyRelation:
        """Read into memory and register it in DuckDB, so that SQL can use it by name.

        The view is called ``view``, or else after the dataset, with ``_`` for characters SQL
        would need quotes for: ``water-2026`` becomes ``water_2026``. Without ``con``, DuckDB's
        default connection is used, the one behind ``duckdb.sql``. Returns the view.
        """
        import duckdb

        if con is None:
            con = duckdb.default_connection()
        if view is None:
            view = re.sub(r"\W", "_", self.name.rpartition("/")[2])
            if view[0].isdigit():
                view = f"_{view}"
        con.register(view, self.scan(files, columns=columns, limit=limit)._collect())
        return con.table(view)

    def open(self, path: str) -> io.BufferedReader:
        """Open a file for reading, like ``open(path, "rb")``. Only what is read is fetched."""
        return io.BufferedReader(_RawFile(self._native.open(path), path), 256 * 1024)

    def download(
        self, dir: str | os.PathLike[str], files: str | Sequence[str] | None = None
    ) -> list[Path]:
        """Download files to a folder, below which they keep their paths. Returns where they are.

        ``files`` is as for :meth:`scan`. Files that are there already are skipped, and broken off
        downloads go on where they were.
        """
        return [Path(path) for path in self._native.download(dir, _patterns(files))]

    def __arrow_c_stream__(self, requested_schema: object = None) -> object:
        return self.scan().__arrow_c_stream__(requested_schema)

    def __arrow_c_schema__(self) -> object:
        return self.scan().__arrow_c_schema__()


def _patterns(files: str | Sequence[str] | None) -> list[str] | None:
    if files is None:
        return None
    chosen = [files] if isinstance(files, str) else list(files)
    if not chosen:
        raise ValueError("no files were chosen")
    return chosen


class Reader:
    """Record batches that are read as you go. Can be gone through once.

    Libraries that read Arrow streams accept it. Iterating gives ``pyarrow.RecordBatch``.
    """

    def __init__(self, native: _igloo.Reader) -> None:
        self._native = native

    @property
    def schema(self) -> pyarrow.Schema:
        import pyarrow

        return pyarrow.schema(self._native)

    def read_next_batch(self) -> pyarrow.RecordBatch:
        """The next batch. Raises ``StopIteration`` at the end."""
        import pyarrow

        batch = self._native.next_batch()
        if batch is None:
            raise StopIteration
        return pyarrow.record_batch(batch)

    def read_all(self) -> pyarrow.Table:
        """Everything that is left, in memory."""
        import pyarrow

        return pyarrow.table(self._collect())

    def _collect(self) -> _igloo.Batches:
        # Unlike handing out the stream itself, this stops on Ctrl-C, and the result can be read
        # more than once.
        return self._native.collect()

    def close(self) -> None:
        self._native.close()

    def __iter__(self) -> Iterator[pyarrow.RecordBatch]:
        return self

    __next__ = read_next_batch

    def __enter__(self) -> Reader:
        return self

    def __exit__(self, *_: object) -> None:
        self.close()

    def __arrow_c_stream__(self, requested_schema: object = None) -> object:
        return self._native.__arrow_c_stream__(requested_schema)

    def __arrow_c_schema__(self) -> object:
        return self._native.__arrow_c_schema__()


class _RawFile(io.RawIOBase):
    def __init__(self, native: _igloo.DatasetFile, name: str) -> None:
        self._native = native
        self._at = 0
        self.name = name
        self.mode = "rb"

    def readable(self) -> bool:
        return True

    def seekable(self) -> bool:
        return True

    def tell(self) -> int:
        self._check_open()
        return self._at

    def seek(self, offset: int, whence: int = io.SEEK_SET) -> int:
        self._check_open()
        base = {io.SEEK_SET: 0, io.SEEK_CUR: self._at, io.SEEK_END: self._native.size}[whence]
        if base + offset < 0:
            raise ValueError("cannot seek to before the start")
        self._at = base + offset
        return self._at

    def readinto(self, buffer: Any) -> int:
        view = memoryview(buffer).cast("B")
        data = self._read(len(view))
        view[: len(data)] = data
        return len(data)

    def readall(self) -> bytes:
        return self._read(self._native.size)

    def _read(self, length: int) -> bytes:
        self._check_open()
        end = min(self._at + length, self._native.size)
        if self._at >= end:
            return b""
        data = self._native.read_range(self._at, end)
        self._at = end
        return data

    def _check_open(self) -> None:
        if self.closed:
            raise ValueError("I/O operation on closed file")
