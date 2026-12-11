"""TICKET-405: shipping quotes are cached for 60 seconds per destination and weight."""

from shopcore.shipping import rates


class FakeClock:
    def __init__(self):
        self.now = 1000.0

    def __call__(self):
        return self.now


def make_quotes():
    carrier = rates.CarrierClient()
    clock = FakeClock()
    return rates.ShippingQuotes(carrier, ttl_seconds=60, clock=clock), carrier, clock


def test_repeat_quote_inside_the_ttl_does_not_call_the_carrier_again():
    quotes, carrier, _ = make_quotes()
    first = quotes.get_quote("DE", 500)
    again = quotes.get_quote("DE", 500)
    assert again == first
    assert carrier.calls == 1


def test_quote_is_fetched_again_after_the_ttl():
    quotes, carrier, clock = make_quotes()
    quotes.get_quote("DE", 500)
    clock.now += 59
    quotes.get_quote("DE", 500)
    assert carrier.calls == 1
    clock.now += 2
    quotes.get_quote("DE", 500)
    assert carrier.calls == 2


def test_different_parcels_are_cached_separately():
    quotes, carrier, _ = make_quotes()
    parcels = [("DE", 500), ("FR", 500), ("DE", 1200)]
    prices = [quotes.get_quote(destination, weight).price_cents for destination, weight in parcels]
    assert len(set(prices)) == 3
    assert carrier.calls == 3
    assert [quotes.get_quote(destination, weight).price_cents for destination, weight in parcels] == prices
    assert carrier.calls == 3


def test_a_carrier_price_change_shows_up_once_the_ttl_has_passed():
    quotes, carrier, clock = make_quotes()
    before = quotes.get_quote("IN", 800).price_cents
    carrier.surcharge_cents = 300
    clock.now += 30
    assert quotes.get_quote("IN", 800).price_cents == before
    clock.now += 31
    assert quotes.get_quote("IN", 800).price_cents == before + 300
