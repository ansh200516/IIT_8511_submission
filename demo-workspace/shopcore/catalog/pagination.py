"""Cursor pagination and page caching for GET /products (TICKET-401)."""

from __future__ import annotations

import base64
import json
import time
from dataclasses import dataclass
from typing import Callable

from shopcore.catalog.repository import Product, list_products

DEFAULT_PAGE_SIZE = 20
MAX_PAGE_SIZE = 50


@dataclass(frozen=True)
class Page:
    items: list[Product]
    next_cursor: str | None


class InvalidCursor(ValueError):
    """Raised when a client sends a cursor this server did not issue."""


def encode_cursor(last_id: int) -> str:
    """Opaque cursor for the page that starts after `last_id`."""
    raw = json.dumps({"after": last_id}, separators=(",", ":")).encode()
    return base64.urlsafe_b64encode(raw).decode().rstrip("=")


def decode_cursor(cursor: str | None) -> int | None:
    """The product id a cursor points after, or None for the first page.

    Raises InvalidCursor for anything encode_cursor could not have produced.
    """
    raise NotImplementedError("TICKET-401")


def _clamp_page_size(page_size: int | None) -> int:
    """DEFAULT_PAGE_SIZE when missing, never below 1 and never above MAX_PAGE_SIZE."""
    raise NotImplementedError("TICKET-401")


def paginate_with_cursor(cursor: str | None, page_size: int | None = None) -> Page:
    """One page of products after `cursor`, plus the cursor for the next page (None on the last page)."""
    raise NotImplementedError("TICKET-401")


class PageCache:
    """Keeps pages for `ttl_seconds` so repeated requests skip the repository."""

    def __init__(self, ttl_seconds: float = 30.0, clock: Callable[[], float] = time.monotonic) -> None:
        self.ttl_seconds = ttl_seconds
        self._clock = clock
        self._entries: dict[tuple[str | None, int], tuple[float, Page]] = {}

    def get_page(self, cursor: str | None, page_size: int | None = None) -> Page:
        """Serve the page from the cache while it is fresh; otherwise paginate and remember it."""
        raise NotImplementedError("TICKET-401")
