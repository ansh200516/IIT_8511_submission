"""TICKET-402: role checks on admin routes."""

import pytest

from shopcore.auth import rbac, routes


def test_roles_rank_upwards():
    assert rbac.has_role({"roles": ["admin"]}, "editor")
    assert rbac.has_role({"roles": ["viewer", "editor"]}, "editor")
    assert not rbac.has_role({"roles": ["viewer"]}, "editor")
    assert not rbac.has_role({}, "viewer")


def test_require_role_guards_the_handler():
    @rbac.require_role("editor")
    def rename(claims, name):
        return name.upper()

    assert rename({"roles": ["admin"]}, "lamp") == "LAMP"
    with pytest.raises(rbac.Forbidden):
        rename({"roles": ["viewer"]}, "lamp")


def test_only_admins_delete_products():
    assert routes.delete_product_handler({"roles": ["admin"]}, 7) == (204, {})
    status, body = routes.delete_product_handler({"roles": ["editor"]}, 7)
    assert status == 403 and "error" in body
