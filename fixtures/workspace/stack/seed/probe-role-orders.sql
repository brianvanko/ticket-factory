-- Read-only role for the plane's probes. Tables are created later by the migrations, so privileges are default privileges.
CREATE ROLE probe_ro LOGIN PASSWORD 'probe-ro-test';
GRANT CONNECT ON DATABASE orders TO probe_ro;
GRANT USAGE ON SCHEMA public TO probe_ro;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT SELECT ON TABLES TO probe_ro;
ALTER ROLE probe_ro SET default_transaction_read_only = on;
