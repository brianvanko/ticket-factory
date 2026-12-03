from pricing.store import active_skus


class FakeCursor:
    """Stands in for a database: it records the SQL and returns canned rows, so it cannot tell Postgres from anything else."""

    def __init__(self):
        self.sql = []

    def execute(self, sql, params=()):
        self.sql.append(sql)

    def fetchall(self):
        return [("a-1",), ("b-2",)]


class FakeConn:
    def __init__(self):
        self.cur = FakeCursor()

    def cursor(self):
        return self.cur


def test_active_skus_reads_the_active_rows():
    conn = FakeConn()
    assert active_skus(conn) == ["a-1", "b-2"]
    assert "WHERE active" in conn.cur.sql[0]
