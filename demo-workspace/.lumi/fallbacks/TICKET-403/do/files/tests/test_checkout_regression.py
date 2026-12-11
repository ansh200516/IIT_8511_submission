"""TICKET-403 regression: many concurrent checkouts against a small stock never oversell."""

import threading

from shopcore.checkout.inventory import InventoryStore
from shopcore.checkout.service import OutOfStock, place_order


def test_twenty_concurrent_buyers_for_five_units_get_exactly_five_orders():
    store = InventoryStore({"SKU-9": 5})
    orders, refusals = [], []
    start = threading.Barrier(20)

    def buy():
        start.wait()
        try:
            orders.append(place_order(store, "SKU-9", 1))
        except OutOfStock:
            refusals.append(1)

    threads = [threading.Thread(target=buy) for _ in range(20)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=5)

    assert len(orders) == 5 and len(refusals) == 15
    assert store.get("SKU-9") == 0
