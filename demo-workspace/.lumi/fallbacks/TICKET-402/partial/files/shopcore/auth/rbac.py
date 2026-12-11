"""Role checks for the admin API (TICKET-402)."""

from __future__ import annotations

import functools
from typing import Callable

ROLE_RANK = {"viewer": 0, "editor": 1, "admin": 2}


class Forbidden(Exception):
    """The caller is authenticated but lacks the role this action needs."""


def has_role(claims: dict, required: str) -> bool:
    """True when any role in `claims["roles"]` ranks at least as high as `required`."""
    needed = ROLE_RANK[required]
    return any(ROLE_RANK.get(role, -1) >= needed for role in claims.get("roles", []))


def require_role(required: str) -> Callable:
    """Decorator for handlers whose first argument is the caller's claims: raise Forbidden unless has_role."""
    def decorate(handler: Callable) -> Callable:
        @functools.wraps(handler)
        def guarded(claims: dict, *args, **kwargs):
            if not has_role(claims, required):
                raise Forbidden(f"requires the {required} role")
            return handler(claims, *args, **kwargs)
        return guarded
    return decorate
