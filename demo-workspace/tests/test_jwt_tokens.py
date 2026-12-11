"""TICKET-402: token verification and refresh-token rotation."""

import pytest

from shopcore.auth import jwt_tokens as jt
from shopcore.auth import routes

KEY = b"test-signing-key"
NOW = 1_700_000_000.0


def access_token(**overrides):
    claims = {"sub": "u1", "roles": ["admin"], "aud": jt.ACCESS_AUDIENCE, "iss": jt.ISSUER, "exp": NOW + 600}
    claims.update(overrides)
    return jt.sign_token(claims, KEY)


def test_valid_token_returns_its_claims():
    claims = jt.verify_jwt_claims(access_token(), KEY, now=NOW)
    assert claims["sub"] == "u1"


def test_tampered_payload_fails_the_signature_check():
    header, payload, signature = access_token().split(".")
    forged = jt.sign_token({"sub": "attacker", "aud": jt.ACCESS_AUDIENCE, "exp": NOW + 600}, b"other-key")
    with pytest.raises(jt.InvalidSignature):
        jt.verify_jwt_claims(f"{header}.{forged.split('.')[1]}.{signature}", KEY, now=NOW)


def test_expired_token_is_rejected_after_the_leeway():
    token = access_token(exp=NOW - 60)
    with pytest.raises(jt.TokenExpired):
        jt.verify_jwt_claims(token, KEY, now=NOW)
    assert jt.verify_jwt_claims(access_token(exp=NOW - 10), KEY, now=NOW)["sub"] == "u1"


def test_audience_may_be_a_list():
    assert jt.verify_jwt_claims(access_token(aud=["other", jt.ACCESS_AUDIENCE]), KEY, now=NOW)
    with pytest.raises(jt.WrongAudience):
        jt.verify_jwt_claims(access_token(aud="someone-else"), KEY, now=NOW)


def test_rotation_issues_a_fresh_pair():
    store = jt.RefreshStore()
    refresh = jt.issue_refresh_token(store, "u1", KEY, now=NOW)
    access, new_refresh = jt.rotate_refresh_token(store, refresh, KEY, now=NOW, roles=["editor"])
    assert jt.verify_jwt_claims(access, KEY, now=NOW)["roles"] == ["editor"]
    assert new_refresh != refresh


def test_reusing_a_refresh_token_revokes_the_whole_family():
    store = jt.RefreshStore()
    refresh = jt.issue_refresh_token(store, "u1", KEY, now=NOW)
    _, newer = jt.rotate_refresh_token(store, refresh, KEY, now=NOW)
    with pytest.raises(jt.RefreshReuseDetected):
        jt.rotate_refresh_token(store, refresh, KEY, now=NOW)
    with pytest.raises(jt.RefreshReuseDetected):
        jt.rotate_refresh_token(store, newer, KEY, now=NOW)


def test_refresh_endpoint_maps_token_errors_to_401():
    store = jt.RefreshStore()
    status, body = routes.refresh_handler(store, {"refresh_token": "garbage.token.value"}, KEY, now=NOW)
    assert status == 401 and "error" in body
    refresh = jt.issue_refresh_token(store, "u1", KEY, now=NOW)
    status, body = routes.refresh_handler(store, {"refresh_token": refresh}, KEY, now=NOW)
    assert status == 200 and set(body) == {"access_token", "refresh_token"}
