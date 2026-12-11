"""TICKET-403: two customers buying the last unit at the same moment."""

import threading

import pytest

from shopcore.checkout.inventory import InventoryStore
from shopcore.checkout.service import OutOfStock, place_order


class InterleavingStore(InventoryStore):
    """Makes concurrent checkouts read the stock before either writes, as happens under load.

    Each read waits briefly for a second reader. If the service serialises its read-check-write,
    the second checkout never reads while the first is waiting, the wait times out, and the two
    checkouts simply run one after the other.
    """

    def __init__(self, stock):
        super().__init__(stock)
        self.barrier = threading.Barrier(2, timeout=0.3)

    def get(self, sku):
        value = super().get(sku)
        try:
            self.barrier.wait()
        except threading.BrokenBarrierError:
            pass
        return value


def test_concurrent_checkouts_never_oversell_the_last_unit():
    store = InterleavingStore({"SKU-1": 1})
    results = []

    def buy():
        try:
            results.append(place_order(store, "SKU-1", 1))
        except OutOfStock:
            results.append("out of stock")

    threads = [threading.Thread(target=buy) for _ in range(2)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=5)

    orders = [result for result in results if result != "out of stock"]
    assert len(orders) == 1, f"sold the last unit {len(orders)} times"
    assert InventoryStore.get(store, "SKU-1") == 0


def test_a_single_checkout_still_works():
    store = InventoryStore({"SKU-2": 3})
    place_order(store, "SKU-2", 2)
    assert store.get("SKU-2") == 1
    with pytest.raises(OutOfStock):
        place_order(store, "SKU-2", 2)
