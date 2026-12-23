"""The files kept on disk so that they are downloaded once.

They are in ``IGLOO_CACHE_DIR``, or ``igloo`` in the system's cache folder. Files of private
datasets are kept apart from the rest.
"""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path

from ._igloo import cache_clear, cache_usage

__all__ = ["Usage", "clear", "usage"]


@dataclass(frozen=True)
class Usage:
    """What the cache holds. Sizes are in bytes."""

    path: Path
    public_bytes: int
    public_files: int
    private_bytes: int
    private_files: int

    @property
    def bytes(self) -> int:
        return self.public_bytes + self.private_bytes

    @property
    def files(self) -> int:
        return self.public_files + self.private_files


def usage() -> Usage:
    """How much the cache holds, and where it is."""
    return Usage(*cache_usage())


def clear(private_only: bool = False) -> None:
    """Delete everything in the cache, or only what came from private datasets."""
    cache_clear(private_only)
