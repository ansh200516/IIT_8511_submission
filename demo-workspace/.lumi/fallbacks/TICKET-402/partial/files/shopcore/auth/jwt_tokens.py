"""Access and refresh tokens for the admin API (TICKET-402).

Tokens are HS256 JWTs: base64url(header).base64url(payload).base64url(signature).
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import secrets

ISSUER = "shopcore"
ACCESS_AUDIENCE = "shopcore-admin"
REFRESH_AUDIENCE = "shopcore-refresh"
ACCESS_TTL_SECONDS = 15 * 60
REFRESH_TTL_SECONDS = 7 * 24 * 3600


class TokenError(Exception):
    """Base class for token failures; the message is safe to return to the client."""


class InvalidSignature(TokenError):
    pass


class TokenExpired(TokenError):
    pass


class WrongAudience(TokenError):
    pass


class RefreshReuseDetected(TokenError):
    """A refresh token was presented twice, so its whole family has been revoked."""


def _b64(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).decode().rstrip("=")


def _unb64(text: str) -> bytes:
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


def sign_token(claims: dict, key: bytes) -> str:
    """Encode `claims` as an HS256 JWT."""
    header = _b64(json.dumps({"alg": "HS256", "typ": "JWT"}, separators=(",", ":")).encode())
    payload = _b64(json.dumps(claims, separators=(",", ":"), sort_keys=True).encode())
    signature = hmac.new(key, f"{header}.{payload}".encode(), hashlib.sha256).digest()
    return f"{header}.{payload}.{_b64(signature)}"


def _is_expired(claims: dict, now: float, leeway: float = 30.0) -> bool:
    """True once `now` is past the `exp` claim plus a little leeway for clock skew."""
    exp = claims.get("exp")
    return not isinstance(exp, (int, float)) or now > exp + leeway


def _audience_matches(claims: dict, expected: str) -> bool:
    """The `aud` claim may be a single string or a list of strings."""
    aud = claims.get("aud")
    if isinstance(aud, str):
        return aud == expected
    return isinstance(aud, list) and expected in aud


def verify_jwt_claims(token: str, key: bytes, *, now: float, audience: str = ACCESS_AUDIENCE) -> dict:
    """The token's claims if, and only if, it is authentic and currently valid for `audience`.

    Check the signature (in constant time) before trusting anything in the payload, then the
    expiry, then the audience. Raise InvalidSignature, TokenExpired or WrongAudience.
    """
    try:
        header, payload, signature = token.split(".")
        expected = hmac.new(key, f"{header}.{payload}".encode(), hashlib.sha256).digest()
        if not hmac.compare_digest(expected, _unb64(signature)):
            raise InvalidSignature("signature does not match")
        claims = json.loads(_unb64(payload))
    except (ValueError, TypeError) as error:
        raise InvalidSignature("malformed token") from error
    if _is_expired(claims, now):
        raise TokenExpired("token expired")
    if not _audience_matches(claims, audience):
        raise WrongAudience("token is not for this service")
    return claims


class RefreshStore:
    """Server-side record of issued refresh tokens, grouped into families (one family per login)."""

    def __init__(self) -> None:
        self.active: dict[str, str] = {}
        self.revoked_families: set[str] = set()


def issue_access_token(subject: str, roles: list[str], key: bytes, *, now: float) -> str:
    return sign_token({"sub": subject, "roles": roles, "aud": ACCESS_AUDIENCE, "iss": ISSUER, "exp": now + ACCESS_TTL_SECONDS}, key)


def issue_refresh_token(store: RefreshStore, subject: str, key: bytes, *, now: float, family: str | None = None) -> str:
    jti = secrets.token_hex(8)
    family = family or secrets.token_hex(8)
    store.active[jti] = family
    claims = {"sub": subject, "jti": jti, "fam": family, "aud": REFRESH_AUDIENCE, "iss": ISSUER, "exp": now + REFRESH_TTL_SECONDS}
    return sign_token(claims, key)


def rotate_refresh_token(store: RefreshStore, refresh_token: str, key: bytes, *, now: float, roles: list[str] | None = None) -> tuple[str, str]:
    """Exchange a refresh token for (new_access_token, new_refresh_token).

    Each refresh token works exactly once. A token presented again means it leaked:
    revoke its whole family and raise RefreshReuseDetected. Tokens from a revoked family
    are rejected the same way.
    """
    claims = verify_jwt_claims(refresh_token, key, now=now, audience=REFRESH_AUDIENCE)
    family = claims["fam"]
    if family in store.revoked_families:
        raise RefreshReuseDetected("refresh token family was revoked")
    if store.active.pop(claims["jti"], None) is None:
        store.revoked_families.add(family)
        raise RefreshReuseDetected("refresh token was already used")
    access = issue_access_token(claims["sub"], roles or [], key, now=now)
    return access, issue_refresh_token(store, claims["sub"], key, now=now, family=family)
