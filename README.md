# ai-code-server

The source of Tarrasmart AI Code's control plane, a Cloudflare Worker with D1 and Durable Objects, and its database
schema, published so anyone can check that the servers hold no work content: no project files, terminal output,
prompts, provider keys or tokens (the WhatsApp model).

| Path | Holds |
|---|---|
| `server/src/` | The Worker: accounts, devices and the device list, signalling and relay rooms, shares, purchases and the entitlement statement, wake, milestones, health |
| `server/migrations/` | The D1 schema as forward-only migrations |
| `server/test/` | Vitest suites against a local D1, including the no-content tests |
| `tools/schema/` | The schema check: every table, column and Durable Object storage key must match an approved allow-list, and no column name may carry a content word |

Run the checks (Node 22 and Python 3; no Cloudflare account needed, everything runs locally):

```
cd server
npm ci
npm test
```

`npm test` type-checks, runs `python3 ../tools/schema/check.py` and the Vitest suites (one per environment of
`wrangler.toml`, plus a dry-run build of each deploy bundle).

Run it locally with `npm run dev` (the local top level of `wrangler.toml`, no deploy). To deploy your own copy:

1. `wrangler.toml` holds no account ID, database ID or route: wrangler takes the account from `CLOUDFLARE_ACCOUNT_ID`
   or `wrangler login`, and finds or creates each D1 database by its `database_name`. Change the Worker and database
   names if you like, and set `FIREBASE_APP_ID` of each environment to your own Firebase Android app's ID (the test
   environment carries a placeholder) and `WEB_ORIGIN` to your own pages.
2. Set the secrets that `server/src/env.ts` lists as optional strings with `npx wrangler secret put <NAME> --env
   staging` (or `prod`); locally they go in `server/.dev.vars`, which is never committed.
3. `npx wrangler d1 migrations apply DB --env staging --remote`, then `npx wrangler deploy --env staging`.

## Licence

Source available under the Functional Source License 1.1 with the Apache 2.0 future licence (`FSL-1.1-ALv2`), full
text in `LICENSE`. Copyright 2026 PT Tarrasmart Teknologi Indonesia. In plain words:

- You may read, check, change and use the server code yourself, for your own work, for teaching, for research, and in
  services you provide to someone who uses it under the same terms.
- For two years from each release you may not offer it, or a product built on it, as a competing commercial product
  or service.
- Two years after each release, that release is also available under the Apache License 2.0.
- The names "Tarrasmart" and "Tarrasmart AI Code", the Tarra character and the logos are not licensed by these files.

The `LICENSE` text governs; this summary does not change it.

## How this repository is kept

This is a read-only mirror of folders of the private AI Code repository, exported from its `main` branch by a script
that copies only the listed folders and refuses secrets, private paths and large files. Each mirror commit is one
release, named by its date. Pull requests and issues are read; an accepted change is applied in the source repository
and arrives here with the next mirror commit. Contributions are accepted under this repository's licence and must be
your own work or yours to license.

Security problems: write to `code@tarrasmart.com` with the subject "[security]" (disclosure policy at
`https://code.tarrasmart.com/security`). The other public parts of AI Code and their licences: `https://code.tarrasmart.com/open-source`.
