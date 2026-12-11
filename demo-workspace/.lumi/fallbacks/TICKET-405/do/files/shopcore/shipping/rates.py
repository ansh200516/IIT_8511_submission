"""Shipping quotes shown on the product and cart pages (TICKET-405)."""

from __future__ import annotations

import time
from dataclasses import dataclass
from typing import Callable

# How long a quote may be reused before the carrier has to be asked again.
QUOTE_TTL_SECONDS = 60.0

_BASE_CENTS = {"IN": 4900, "DE": 8900, "FR": 9400, "US": 12900}
_OTHER_CENTS = 14900


@dataclass(frozen=True)
class Quote:
    destination: str
    weight_grams: int
    price_cents: int


class CarrierClient:
    """Stand-in for the carrier's rate API: correct, but slow and rate-limited under sale load."""

    def __init__(self) -> None:
        # How many times the carrier was asked; the caching tests read this.
        self.calls = 0
        # The carrier can change its prices at any time (fuel surcharge, in cents).
        self.surcharge_cents = 0

    def fetch_rate(self, destination: str, weight_grams: int) -> int:
        """Price in cents for one parcel. Every call is a network round trip."""
        self.calls += 1
        base = _BASE_CENTS.get(destination, _OTHER_CENTS)
        return base + 12 * (max(0, weight_grams) // 100) + self.surcharge_cents


class ShippingQuotes:
    """Quotes for a parcel, identified by its destination country and weight."""

    def __init__(self, carrier: CarrierClient, ttl_seconds: float = QUOTE_TTL_SECONDS, clock: Callable[[], float] = time.monotonic) -> None:
        self._carrier = carrier
        self.ttl_seconds = ttl_seconds
        self._clock = clock
        # (destination, weight) -> (when it was fetched, the quote)
        self._entries: dict[tuple[str, int], tuple[float, Quote]] = {}

    def get_quote(self, destination: str, weight_grams: int) -> Quote:
        """The carrier's price for this parcel, reused for `ttl_seconds` before the carrier is asked again."""
        key = (destination, weight_grams)
        now = self._clock()
        cached = self._entries.get(key)
        # Fresh enough: skip the carrier. Older than the TTL: fall through and fetch a new price.
        if cached is not None and now - cached[0] < self.ttl_seconds:
            return cached[1]
        price_cents = self._carrier.fetch_rate(destination, weight_grams)
        quote = Quote(destination=destination, weight_grams=weight_grams, price_cents=price_cents)
        self._entries[key] = (now, quote)
        return quote
