"""Load datasets from an Igloo instance as Arrow tables.

>>> import igloo
>>> table = igloo.load("data.example.com/flows")  # doctest: +SKIP
"""

from __future__ import annotations

from collections.abc import Sequence
from typing import TYPE_CHECKING

from . import _igloo
from ._dataset import Dataset, DatasetSummary, File, Reader
from ._igloo import IglooError, NotFound, __version__

if TYPE_CHECKING:
    import pyarrow

__all__ = [
    "Dataset",
    "DatasetSummary",
    "File",
    "IglooError",
    "NotFound",
    "Reader",
    "__version__",
    "dataset",
    "datasets",
    "load",
    "query",
]


def load(
    name: str,
    *,
    files: str | Sequence[str] | None = None,
    columns: Sequence[str] | None = None,
    limit: int | None = None,
    token: str | None = None,
) -> pyarrow.Table:
    """Load a dataset into memory as a pyarrow Table.

    ``name`` is ``data.example.com/flows``, or ``flows`` in the instance you signed in to last. A
    file can follow: ``data.example.com/flows/2026/may.parquet``.

    All files that are tables are read as one if they have the same columns. Otherwise choose with
    ``files``: a path, a folder ending in ``/``, a pattern such as ``2026/*.parquet``, or a list of
    these. Of Parquet files, only the chosen ``columns`` are downloaded.

    ``token`` is for private datasets when you are not signed in with the ``igloo`` command.
    """
    native = _igloo.open_dataset(name, token)
    if native.path:
        if files is not None:
            raise ValueError("choose files in the name or with files=, not both")
        files = native.path
    return Dataset(native).to_arrow(files, columns=columns, limit=limit)


def dataset(name: str, *, token: str | None = None) -> Dataset:
    """Look up a dataset. Only its description and list of files are fetched."""
    native = _igloo.open_dataset(name, token)
    if native.path:
        raise ValueError(f"{name!r} names a file; give the dataset, then use its scan() or open()")
    return Dataset(native)


def datasets(instance: str | None = None, *, token: str | None = None) -> list[DatasetSummary]:
    """The datasets you may read in an instance, by default the one you signed in to last."""
    return [DatasetSummary(*found) for found in _igloo.list_datasets(instance, token)]


def query(sql: str, *, instance: str | None = None, token: str | None = None) -> pyarrow.Table:
    """Run a SELECT statement over datasets, on this computer.

    A dataset is a table, and so is one of its files in double quotes: ``flows``,
    ``"flows/2026/may.parquet"``, ``"data.example.com/flows"``. Names without an address are in
    ``instance``, by default the one you signed in to last.
    """
    import pyarrow

    return pyarrow.table(_igloo.query(sql, instance, token))
