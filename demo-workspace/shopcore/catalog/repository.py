"""In-memory product repository behind the catalog API."""

from __future__ import annotations

from dataclasses import dataclass


@dataclass(frozen=True)
class Product:
    id: int
    name: str
    price_cents: int


_PRODUCTS = [Product(id=i, name=f"Product {i:03d}", price_cents=499 + 25 * i) for i in range(1, 58)]

# How many times the "database" was queried; the caching tests read this.
stats = {"queries": 0}


def list_products(after_id: int | None = None, limit: int = 20) -> list[Product]:
    """Up to `limit` products whose id is greater than `after_id`, in id order.

    This is the only query the database layer offers. It is fast because it seeks on the
    primary key instead of skipping rows, so it never needs an OFFSET.
    """
    stats["queries"] += 1
    start = 0 if after_id is None else after_id
    rows = [product for product in _PRODUCTS if product.id > start]
    return rows[: max(0, limit)]


def count_products() -> int:
    return len(_PRODUCTS)
