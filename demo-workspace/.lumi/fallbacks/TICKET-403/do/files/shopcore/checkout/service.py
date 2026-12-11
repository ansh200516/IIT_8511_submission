"""Checkout: place an order when there is stock.

TICKET-403 (P0) fix: the read-check-write on the stock count now runs under the store's lock,
so two concurrent checkouts can no longer both see the last unit as available.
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
    # Root cause: between get() and set() another checkout could read the same count.
    # Holding the lock makes the check and the decrement one atomic step.
    with store.lock:
        available = store.get(sku)
        if available < quantity:
            raise OutOfStock(sku)
        store.set(sku, available - quantity)
    return Order(next(_order_ids), sku, quantity)
