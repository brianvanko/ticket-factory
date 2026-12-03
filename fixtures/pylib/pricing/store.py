"""Prices kept in a database. Written for Postgres, where a boolean is a boolean."""


def ensure_table(conn) -> None:
    cur = conn.cursor()
    cur.execute("CREATE TABLE IF NOT EXISTS prices (sku text PRIMARY KEY, cents integer NOT NULL, active boolean NOT NULL)")
    conn.commit()


def save_price(conn, sku: str, cents: int, active: bool = True) -> None:
    cur = conn.cursor()
    cur.execute("INSERT INTO prices (sku, cents, active) VALUES (%s, %s, %s)", (sku, cents, active))
    conn.commit()


def active_skus(conn) -> list:
    cur = conn.cursor()
    cur.execute("SELECT sku FROM prices WHERE active = TRUE ORDER BY sku")
    return [row[0] for row in cur.fetchall()]
