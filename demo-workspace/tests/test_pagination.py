"""TICKET-401: cursor pagination and page caching."""

import base64
import json

import pytest

from shopcore.catalog import pagination as pg
from shopcore.catalog import repository as repo


def ids(page):
    return [product.id for product in page.items]


def test_first_page_uses_the_default_size():
    page = pg.paginate_with_cursor(None)
    assert ids(page) == list(range(1, 21))
    assert page.next_cursor is not None


def test_next_page_continues_after_the_cursor():
    first = pg.paginate_with_cursor(None, 10)
    second = pg.paginate_with_cursor(first.next_cursor, 10)
    assert ids(second) == list(range(11, 21))


def test_last_page_has_no_next_cursor():
    page = pg.paginate_with_cursor(pg.encode_cursor(50), 20)
    assert ids(page) == list(range(51, 58))
    assert page.next_cursor is None


def test_page_ending_exactly_on_the_last_product_has_no_next_cursor():
    page = pg.paginate_with_cursor(pg.encode_cursor(37), 20)
    assert ids(page) == list(range(38, 58))
    assert page.next_cursor is None


def test_page_size_is_clamped():
    assert [pg._clamp_page_size(size) for size in (None, 0, -3, 7, 500)] == [20, 1, 1, 7, 50]


def test_cursor_round_trip():
    assert pg.decode_cursor(pg.encode_cursor(42)) == 42
    assert pg.decode_cursor(None) is None


@pytest.mark.parametrize("cursor", [
    "not-a-cursor",
    base64.urlsafe_b64encode(json.dumps({"page": 3}).encode()).decode(),
    base64.urlsafe_b64encode(json.dumps({"after": "7"}).encode()).decode(),
])
def test_tampered_cursors_are_rejected(cursor):
    with pytest.raises(pg.InvalidCursor):
        pg.decode_cursor(cursor)


class FakeClock:
    def __init__(self):
        self.now = 1000.0

    def __call__(self):
        return self.now


def test_cache_serves_repeat_requests_until_the_ttl_expires():
    clock = FakeClock()
    cache = pg.PageCache(ttl_seconds=30, clock=clock)
    repo.stats["queries"] = 0
    first = cache.get_page(None, 10)
    again = cache.get_page(None, 10)
    assert ids(again) == ids(first)
    assert repo.stats["queries"] == 1
    clock.now += 31
    cache.get_page(None, 10)
    assert repo.stats["queries"] == 2
