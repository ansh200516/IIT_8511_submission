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
    defaults = Settings()
    origins = env.get("SHOP_ALLOWED_ORIGINS")
    return Settings(
        database_url=env.get("SHOP_DATABASE_URL", defaults.database_url),
        page_size=int(env["SHOP_PAGE_SIZE"]) if "SHOP_PAGE_SIZE" in env else defaults.page_size,
        cache_ttl_seconds=float(env["SHOP_CACHE_TTL"]) if "SHOP_CACHE_TTL" in env else defaults.cache_ttl_seconds,
        debug=env.get("SHOP_DEBUG", "").strip().lower() in ("1", "true", "yes"),
        allowed_origins=tuple(part.strip() for part in origins.split(",") if part.strip()) if origins else defaults.allowed_origins,
    )
