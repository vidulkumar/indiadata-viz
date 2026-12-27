# Agent setup and verification

- This repository requires **Node.js 22+** (matching `.nvmrc` and `package.json` `engines.node`). The local database tooling uses `node:sqlite`, which is not available in older Node releases.
- `node` and `npm` should be available directly on `PATH`.
- Use standard `npm` commands:
  - `npm install` — install dependencies
  - `npm run dev` — seed local SQLite DB and start the dev server
  - `npm run build` — run TypeScript checks and build the production bundle
  - `npm run verify` — canonical verification (local DB & zero-mock checks + production build)
  - `npm run test:functional` — run the Playwright functional test suite (`scripts/functional-tests.mjs`)
- Report checks as run only after receiving and confirming their actual output.
