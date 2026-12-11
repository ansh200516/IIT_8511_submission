"""Checkout: place an order when there is stock.

TICKET-403 (P0): under concurrent checkouts this oversells the last unit of a product.
"""

from __future__ import annotations

import itertools
from dataclasses import dataclass

from shopcore.checkout.inventory import InventoryStore


class OutOfStock(Exception):
    pass


@dataclass(frozen=True)
class Order:
    id: int
    sku: str
    quantity: int


_order_ids = itertools.count(1)


def place_order(store: InventoryStore, sku: str, quantity: int) -> Order:
    available = store.get(sku)
    if available < quantity:
        raise OutOfStock(sku)
    store.set(sku, available - quantity)
    return Order(next(_order_ids), sku, quantity)
