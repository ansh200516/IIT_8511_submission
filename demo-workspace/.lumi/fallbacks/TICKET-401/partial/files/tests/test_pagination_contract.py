"""TICKET-401 contract: the invariants a correct cursor paginator keeps.

These tests describe the behaviour; the implementation in shopcore/catalog/pagination.py is yours.
"""

from shopcore.catalog import pagination as pg
from shopcore.catalog import repository as repo


def walk_all_pages(page_size):
    cursor, seen = None, []
    while True:
        page = pg.paginate_with_cursor(cursor, page_size)
        seen.extend(product.id for product in page.items)
        if page.next_cursor is None:
            return seen
        cursor = page.next_cursor


def test_walking_every_page_visits_each_product_exactly_once():
    # Invariant: no product is skipped or repeated, whatever the page size.
    for size in (1, 7, 20, 50):
        assert walk_all_pages(size) == list(range(1, repo.count_products() + 1))


def test_one_repository_query_per_page():
    # Invariant: knowing whether a next page exists must not cost a second query.
    repo.stats["queries"] = 0
    pg.paginate_with_cursor(None, 10)
    assert repo.stats["queries"] == 1
