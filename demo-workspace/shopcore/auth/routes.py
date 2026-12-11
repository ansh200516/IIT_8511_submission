"""Admin API handlers (TICKET-402 wires token refresh and role checks into them)."""

from __future__ import annotations

from shopcore.auth import jwt_tokens, rbac


def refresh_handler(store: jwt_tokens.RefreshStore, body: dict, key: bytes, *, now: float) -> tuple[int, dict]:
    """POST /auth/refresh with {"refresh_token": ...}.

    Returns (200, {"access_token", "refresh_token"}), or (401, {"error": message}) for any TokenError.
    """
    raise NotImplementedError("TICKET-402")


def delete_product_handler(claims: dict, product_id: int) -> tuple[int, dict]:
    """DELETE /admin/products/<id>: admins only. Returns (204, {}) or (403, {"error": ...})."""
    raise NotImplementedError("TICKET-402")


__all__ = ["refresh_handler", "delete_product_handler", "rbac"]
