"""TICKET-404: settings from the environment."""

from shopcore.config.settings import Settings, load_settings


def test_defaults_when_nothing_is_set():
    assert load_settings({}) == Settings()


def test_values_are_parsed():
    settings = load_settings({
        "SHOP_DATABASE_URL": "postgres://db/shop",
        "SHOP_PAGE_SIZE": "35",
        "SHOP_CACHE_TTL": "12.5",
        "SHOP_DEBUG": "Yes",
        "SHOP_ALLOWED_ORIGINS": "https://a.example, https://b.example,, ",
    })
    assert settings == Settings("postgres://db/shop", 35, 12.5, True, ("https://a.example", "https://b.example"))


def test_debug_is_false_for_anything_else():
    assert [load_settings({"SHOP_DEBUG": value}).debug for value in ("1", "TRUE", "no", "0", "")] == [True, True, False, False, False]
