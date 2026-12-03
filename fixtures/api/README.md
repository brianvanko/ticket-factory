# orders-api

NestJS service that owns orders. The contract is `openapi.json`, generated
from the controllers with `pnpm openapi` and committed.

- `pnpm typecheck`, `pnpm lint`, `pnpm test`: checks that need no database.
- `pnpm migrate` then `pnpm start`: needs `DATABASE_URL`.

Money is always integer cents on the wire (`totalCents`, `unitPriceCents`).
