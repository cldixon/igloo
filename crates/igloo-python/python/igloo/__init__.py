"""Load datasets by name from people's own storage, verified, as Arrow tables.

>>> import igloo
>>> table = igloo.load("cldixon.com/usbr")  # doctest: +SKIP
"""

from __future__ import annotations

import logging
from collections.abc import Sequence
from typing import TYPE_CHECKING

from . import cache
from ._dataset import Dataset, File, Problem, Reader
from ._igloo import IglooError, NotFound, VerificationError, __version__, open_dataset

if TYPE_CHECKING:
    import pyarrow

__all__ = [
    "Dataset",
    "File",
    "IglooError",
    "NotFound",
    "Problem",
    "Reader",
    "VerificationError",
    "__version__",
    "cache",
    "dataset",
    "load",
    "resolve",
]

_log = logging.getLogger("igloo")


def dataset(name: str, *, verify: bool = True, cache: bool = True) -> Dataset:
    """Look up a dataset by name, such as ``cldixon.com/usbr`` or ``cldixon.com/usbr@3``.

    Only its description and list of files are fetched. The result stays on the version it found,
    even if a newer one is published.

    ``verify=False`` also accepts parts of files that cannot be checked on their own because the
    publisher left out the data for it. Whatever can be checked still is. ``cache=False`` keeps
    nothing on disk.
    """
    found = Dataset(open_dataset(name, verify, cache))
    _log.info("opened %s", found.pinned)
    return found


def load(
    name: str,
    *,
    files: str | Sequence[str] | None = None,
    columns: Sequence[str] | None = None,
    limit: int | None = None,
    verify: bool = True,
    cache: bool = True,
) -> pyarrow.Table:
    """Load a dataset into memory as a pyarrow Table.

    All its tables (Parquet, CSV, TSV, JSON Lines and Arrow files) are read as one if they have the
    same columns. Otherwise pick some with ``files``, by path. For Parquet, only the chosen
    ``columns`` are downloaded.

    The table's schema metadata has the exact name of what was read under ``igloo.pinned``.
    """
    found = dataset(name, verify=verify, cache=cache)
    table = found.to_arrow(files, columns=columns, limit=limit)
    for problem in found.problems:
        _log.warning("a location failed, another one was used: %s", problem)
    return table


def resolve(name: str) -> str:
    """The pinned form of a name, which will always mean exactly the same bytes."""
    return dataset(name).pinned
