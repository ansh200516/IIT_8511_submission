"""Admin API handlers (TICKET-402 wires token refresh and role checks into them)."""

from __future__ import annotations

from shopcore.auth import jwt_tokens, rbac


def refresh_handler(store: jwt_tokens.RefreshStore, body: dict, key: bytes, *, now: float) -> tuple[int, dict]:
    """POST /auth/refresh with {"refresh_token": ...}.

    Returns (200, {"access_token", "refresh_token"}), or (401, {"error": message}) for any TokenError.
    """
    try:
        access, refresh = jwt_tokens.rotate_refresh_token(store, str(body.get("refresh_token", "")), key, now=now)
    except jwt_tokens.TokenError as error:
        return 401, {"error": str(error)}
    return 200, {"access_token": access, "refresh_token": refresh}


@rbac.require_role("admin")
def _delete_product(claims: dict, product_id: int) -> tuple[int, dict]:
    return 204, {}


def delete_product_handler(claims: dict, product_id: int) -> tuple[int, dict]:
    """DELETE /admin/products/<id>: admins only. Returns (204, {}) or (403, {"error": ...})."""
    try:
        return _delete_product(claims, product_id)
    except rbac.Forbidden as error:
        return 403, {"error": str(error)}


__all__ = ["refresh_handler", "delete_product_handler", "rbac"]
