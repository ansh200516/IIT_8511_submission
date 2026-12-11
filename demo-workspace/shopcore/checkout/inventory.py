"""Stock counts per SKU."""

from __future__ import annotations

import threading


class InventoryStore:
    def __init__(self, stock: dict[str, int]) -> None:
        self._stock = dict(stock)
        # Guards read-check-write sequences on the stock counts.
        self.lock = threading.Lock()

    def get(self, sku: str) -> int:
        return self._stock.get(sku, 0)

    def set(self, sku: str, quantity: int) -> None:
        self._stock[sku] = quantity
