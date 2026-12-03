"""Needs a real Postgres: skipped unless PG_INTEGRATION_TEST=1 and DB_DSN are set (the factory sets both for its P1 check)."""
import os

import pytest

psycopg2 = pytest.importorskip("psycopg2")

DSN = os.environ.get("DB_DSN", "")
pytestmark = pytest.mark.skipif(not (os.environ.get("PG_INTEGRATION_TEST") == "1" and DSN), reason="Postgres not configured")

from pricing.store import active_skus, ensure_table, save_price  # noqa: E402


def test_only_active_prices_are_listed():
    conn = psycopg2.connect(DSN)
    try:
        ensure_table(conn)
        save_price(conn, "a-1", 1000, True)
        save_price(conn, "b-2", 2000, False)
        assert active_skus(conn) == ["a-1"]
    finally:
        conn.close()
