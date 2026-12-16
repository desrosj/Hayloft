# Hayloft

**Keep your Harvest.** Hayloft is a self-hosted archive for your
[Harvest](https://www.getharvest.com) time-tracking history — every project,
client, person, time entry, invoice, and estimate, pulled into your own
Postgres database and served as a fast, searchable, read-only web app.

Leaving Harvest over pricing? Sunsetting an old account? Archive everything
first. Your team's decade of time data is worth keeping — and it should live
somewhere *you* control, in a format that will still open in twenty years.

![Dashboard](docs/dashboard.png)

## What it does

1. **Fetches** your entire Harvest account through the official API — 18+
   resource types including projects, tasks, clients, contacts, team members,
   time entries, invoices (with line items, payments, and messages),
   estimates, and expenses (with their receipt files, stored in Postgres).
   Rate-limit aware, resumable, idempotent.
2. **Serves** the archive as a password-protected web app: dashboard, browse
   pages with period filters, cross-linked detail views, and full-text search
   across projects, people, invoices, and time-entry notes.
3. **Stays portable** — it's just Postgres. `pg_dump` produces a single
   `.sql` file restorable anywhere, forever. No vendor, no lock-in, no
   subscription.

| Time entries | Full-text search |
|---|---|
| ![Time entries](docs/time.png) | ![Search](docs/search.png) |

## Stack

- Node.js 22 / TypeScript
- [Hono](https://hono.dev) + JSX server-side rendering (no client framework)
- Postgres 17 with tsvector full-text search
- Tailwind CSS
- bcrypt-hashed shared password + signed-cookie sessions

## Quickstart (local)

```bash
# 1. Start local Postgres
docker compose up -d

# 2. Install deps and configure
npm install
cp .env.example .env
# edit .env: add your Harvest credentials (DATABASE_URL is preset for the docker postgres)

# 3. Generate a password hash + session secret
npm run hash-password -- "your-shared-team-password"
# paste output into .env

# 4. Apply schema
npm run migrate

# 5. Smoke-test the fetcher
npm run fetch -- --resource users

# 6. Pull everything
npm run fetch

# 7. Start the dev server
npm run dev
# → http://localhost:3000
```

No Harvest account handy? `npm run seed-demo` loads a small fake dataset so
you can explore the UI.

## Migration export

Moving your data to another tool? `npm run export` writes the whole archive
(every table as JSON Lines, plus the expense receipt files) into one
versioned zip. The format is documented in
[docs/export-format.md](./docs/export-format.md).

```bash
npm run fetch                              # pull everything, including receipts
npm run export -- --out hayloft-export.zip
```

Before writing anything the export checks that the archive is complete, and
refuses (exit 1) when it is not:

- It prints the fetch status of every exported resource and refuses while any
  of them was never fully fetched, or its last fetch failed or was skipped
  (for example because Harvest answered 403/404/422). Invoice payments and
  messages and estimate messages are fetched per invoice or estimate, so they
  also need fetching again after their invoices or estimates were. It names
  the `npm run fetch -- --resource …` command to retry them (or just run
  `npm run fetch`); `--allow-incomplete-fetch` writes the bundle anyway, with
  a warning.
- Receipts are downloaded from Harvest into your database and vanish with the
  account, so it lists the expenses whose receipt is not downloaded yet, or
  changed in Harvest since. Run `npm run fetch -- --resource expense_receipts`
  and export again; `--allow-missing-receipts` writes the bundle anyway, with
  a warning.

These checks cannot see records deleted in Harvest after they were archived:
Hayloft keeps those. For the export you migrate from, run the final
`npm run fetch` into a fresh, empty database and export from that one (see
[docs/export-format.md](./docs/export-format.md#deleted-records)).

**Keep your Harvest account active until `npm run export` succeeds without
`--allow-incomplete-fetch` or `--allow-missing-receipts`**, and you have a
copy of the zip somewhere safe.

## Deploying

Hayloft runs anywhere Node and Postgres do. A complete walkthrough for
[Railway](https://railway.app) (managed Postgres, ~$5–10/mo) is in
[DEPLOY.md](./DEPLOY.md).

## Archiving for the very long term

```bash
pg_dump "$DATABASE_URL" --no-owner --no-acl | gzip > hayloft-$(date +%F).sql.gz
```

That file *is* your archive. Stick it in cold storage; restore it into any
Postgres with `psql` whenever you need it.

## Contributing

PRs welcome — see [CONTRIBUTING.md](./CONTRIBUTING.md).

## Credits

Built by [WebDevStudios](https://webdevstudios.com), released under the
[MIT license](./LICENSE).

Hayloft is an independent project and is not affiliated with or endorsed by
Harvest. It uses the official Harvest API with your own credentials.
