# orders-web

Next.js app that shows orders from orders-api.

- `API_URL` (server-side env) is the base URL of orders-api.
- `pnpm gen:api-types` regenerates `src/api-types.ts` from the API's
  `openapi.json`. Set `API_SPEC` to the spec path if the API repo is not at
  `../api`.
- `pnpm typecheck`, `pnpm lint`, `pnpm test`: checks that need no running API.
