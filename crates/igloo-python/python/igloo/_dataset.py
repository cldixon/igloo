from __future__ import annotations

import io
import os
import re
from collections.abc import Iterator, Sequence
from pathlib import Path
from typing import TYPE_CHECKING, Any, NamedTuple

from . import _igloo
from ._igloo import IglooError

if TYPE_CHECKING:
    import duckdb
    import pandas
    import polars
    import pyarrow

_PINNED = b"igloo.pinned"


class File(NamedTuple):
    """One file of a dataset, as its publisher described it."""

    path: str
    size: int
    sha256: str
    format: str | None
    rows: int | None
    schema: list[tuple[str, str]] | None
    """Column names and their DuckDB types."""


class Problem(NamedTuple):
    """A location that failed. What was read came from another one."""

    location: str
    what: str
    """A file's path, or ``manifest``."""
    kind: str
    """``corrupt``, ``missing`` or ``unavailable``."""
    message: str

    def __str__(self) -> str:
        return f"{self.location} ({self.what}): {self.message}"


class Dataset:
    """One version of a dataset. Get one from :func:`igloo.dataset`.

    Libraries that read Arrow streams, such as Polars and DuckDB, accept it as a table.
    """

    def __init__(self, native: _igloo.Dataset) -> None:
        self._native = native

    @property
    def name(self) -> str:
        """``owner/dataset``."""
        return self._native.name

    @property
    def pinned(self) -> str:
        """The name that will always mean exactly these bytes. Cite this one."""
        return self._native.pinned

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
    def version(self) -> int:
        return self._native.version

    @property
    def private(self) -> bool:
        return self._native.private

    @property
    def files(self) -> list[File]:
        """The files, sorted by path."""
        return [File(*file) for file in self._native.files()]

    @property
    def problems(self) -> list[Problem]:
        """Locations that failed or served wrong bytes so far, even if reading worked."""
        return [Problem(*problem) for problem in self._native.problems()]

    def __repr__(self) -> str:
        return f"<igloo.Dataset {self.name} version {self.version}, {len(self.files)} file(s)>"

    def scan(
        self,
        path: str | Sequence[str] | None = None,
        *,
        columns: Sequence[str] | None = None,
        limit: int | None = None,
    ) -> Reader:
        """Read a file batch by batch, or several, or by default every table in the dataset.

        Files are read one after the other and must have the same columns.
        """
        if path is None:
            paths = self._native.tables()
            if not paths:
                raise IglooError(f"{self.name} has no files that can be read as a table")
        else:
            paths = [path] if isinstance(path, str) else list(path)
            if not paths:
                raise ValueError("no files were chosen")
        if isinstance(columns, str):
            raise TypeError("columns must be a list of names")
        chosen = None if columns is None else list(columns)
        return Reader(self._native.scan(paths, chosen, limit))

    def to_arrow(
        self,
        path: str | Sequence[str] | None = None,
        *,
        columns: Sequence[str] | None = None,
        limit: int | None = None,
    ) -> pyarrow.Table:
        """Read into a pyarrow Table. Which files: see :meth:`scan`."""
        table = self.scan(path, columns=columns, limit=limit).read_all()
        metadata = {**(table.schema.metadata or {}), _PINNED: self.pinned.encode()}
        return table.replace_schema_metadata(metadata)

    def to_polars(
        self,
        path: str | Sequence[str] | None = None,
        *,
        columns: Sequence[str] | None = None,
        limit: int | None = None,
    ) -> polars.DataFrame:
        """Read into a Polars DataFrame. Which files: see :meth:`scan`."""
        import polars

        return polars.DataFrame(self.scan(path, columns=columns, limit=limit)._collect())

    def to_pandas(
        self,
        path: str | Sequence[str] | None = None,
        *,
        columns: Sequence[str] | None = None,
        limit: int | None = None,
    ) -> pandas.DataFrame:
        """Read into a pandas DataFrame. Which files: see :meth:`scan`."""
        return self.to_arrow(path, columns=columns, limit=limit).to_pandas()

    def to_duckdb(
        self,
        con: duckdb.DuckDBPyConnection | None = None,
        *,
        view: str | None = None,
        path: str | Sequence[str] | None = None,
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
        con.register(view, self.scan(path, columns=columns, limit=limit)._collect())
        return con.table(view)

    def open(self, path: str) -> io.BufferedReader:
        """Open a file for reading, like ``open(path, "rb")``. Every byte returned is verified.

        Only the parts that are read are downloaded, if the publisher made that possible.
        """
        return io.BufferedReader(_RawFile(self._native.open(path), path), 256 * 1024)

    def download(
        self, dir: str | os.PathLike[str], files: str | Sequence[str] | None = None
    ) -> list[Path]:
        """Download the files to a folder, below which they keep their paths.

        Files already there with the right contents are kept, so calling this again continues an
        interrupted download. Returns where the files are.
        """
        if files is not None:
            files = [files] if isinstance(files, str) else list(files)
        return [Path(path) for path in self._native.download(dir, files)]

    def __arrow_c_stream__(self, requested_schema: object = None) -> object:
        return self.scan().__arrow_c_stream__(requested_schema)

    def __arrow_c_schema__(self) -> object:
        return self.scan().__arrow_c_schema__()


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
