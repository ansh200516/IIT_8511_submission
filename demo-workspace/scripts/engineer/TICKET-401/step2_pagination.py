"""Cursor pagination and page caching for GET /products (TICKET-401)."""

from __future__ import annotations

import base64
import binascii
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
    if cursor is None:
        return None
    try:
        padded = cursor + "=" * (-len(cursor) % 4)
        data = json.loads(base64.urlsafe_b64decode(padded))
    except (binascii.Error, ValueError, UnicodeDecodeError) as error:
        raise InvalidCursor(cursor) from error
    if not isinstance(data, dict) or type(data.get("after")) is not int:
        raise InvalidCursor(cursor)
    return data["after"]


def _clamp_page_size(page_size: int | None) -> int:
    """DEFAULT_PAGE_SIZE when missing, never below 1 and never above MAX_PAGE_SIZE."""
    if page_size is None:
        return DEFAULT_PAGE_SIZE
    return max(1, min(page_size, MAX_PAGE_SIZE))


def paginate_with_cursor(cursor: str | None, page_size: int | None = None) -> Page:
    """One page of products after `cursor`, plus the cursor for the next page (None on the last page)."""
    size = _clamp_page_size(page_size)
    # one row more than the page: if it comes back, there is a next page
    rows = list_products(after_id=decode_cursor(cursor), limit=size + 1)
    items = rows[:size]
    next_cursor = encode_cursor(items[-1].id) if len(rows) > size else None
    return Page(items=items, next_cursor=next_cursor)


class PageCache:
    """Keeps pages for `ttl_seconds` so repeated requests skip the repository."""

    def __init__(self, ttl_seconds: float = 30.0, clock: Callable[[], float] = time.monotonic) -> None:
        self.ttl_seconds = ttl_seconds
        self._clock = clock
        self._entries: dict[tuple[str | None, int], tuple[float, Page]] = {}

    def get_page(self, cursor: str | None, page_size: int | None = None) -> Page:
        """Serve the page from the cache while it is fresh; otherwise paginate and remember it."""
        key = (cursor, _clamp_page_size(page_size))
        now = self._clock()
        entry = self._entries.get(key)
        # an entry older than the TTL is stale: fall through and fetch the page again
        if entry is not None and now - entry[0] < self.ttl_seconds:
            return entry[1]
        page = paginate_with_cursor(cursor, page_size)
        self._entries[key] = (now, page)
        return page
