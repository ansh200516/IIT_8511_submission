"""Service settings read from environment variables (TICKET-404)."""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass


@dataclass(frozen=True)
class Settings:
    database_url: str = "sqlite:///shop.db"
    page_size: int = 20
    cache_ttl_seconds: float = 30.0
    debug: bool = False
    allowed_origins: tuple[str, ...] = ()


def load_settings(env: Mapping[str, str]) -> Settings:
    """Settings from SHOP_DATABASE_URL, SHOP_PAGE_SIZE, SHOP_CACHE_TTL, SHOP_DEBUG and SHOP_ALLOWED_ORIGINS.

    Missing variables keep the defaults. SHOP_DEBUG is true for "1", "true" or "yes" (any case).
    SHOP_ALLOWED_ORIGINS is a comma separated list; blanks are dropped.
    """
    raise NotImplementedError("TICKET-404")
