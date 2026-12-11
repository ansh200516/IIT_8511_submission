"""Role checks for the admin API (TICKET-402)."""

from __future__ import annotations

from typing import Callable

ROLE_RANK = {"viewer": 0, "editor": 1, "admin": 2}


class Forbidden(Exception):
    """The caller is authenticated but lacks the role this action needs."""


def has_role(claims: dict, required: str) -> bool:
    """True when any role in `claims["roles"]` ranks at least as high as `required`."""
    raise NotImplementedError("TICKET-402")


def require_role(required: str) -> Callable:
    """Decorator for handlers whose first argument is the caller's claims: raise Forbidden unless has_role."""
    raise NotImplementedError("TICKET-402")
