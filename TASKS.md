# Tasks — Hayloft (formerly HarvestArchive)

<!-- Task list for Hayloft. Sections are statuses; one task per checkbox line.
     Inline tags:  !|!!|!!! = priority   #label   due:YYYY-MM-DD   ^id = stable task id (keep it). -->

## In Progress

- [ ] Create WebDevStudios/hayloft, push squashed "Initial release", flip public !!! #oss ^os-publish

## Next

- [ ] Repoint Railway deploy at WebDevStudios/hayloft after publish !! #ops ^os-railway

## Backlog

- [ ] Tests for auth and web routes #quality ^bl-tests
- [ ] Expenses list/detail pages in the web UI #feature ^bl-expenses-ui
- [ ] CSV export per list view #feature ^bl-csv
- [ ] Incremental sync mode docs/polish (`--mode=sync`) #feature ^bl-sync
- [ ] Reconcile records deleted in Harvest during sync #quality ^bl-deletions
- [ ] `--mode sync`: base `updated_since` on when the last successful fetch started; a failed fetch currently moves it forward #quality ^bl-sync-watermark
- [ ] Optional: rotate Harvest PAT + Railway DB password (never committed; cheap insurance) #ops ^bl-rotate

## Done

- [x] Migration export bundle: `npm run export` writes every table + receipt files into one zip (docs/export-format.md) !! #feature ^export-bundle
- [x] Rebrand to Hayloft: rename wds-* Tailwind tokens, login/footer/wordmark, env defaults !!! #oss ^os-rebrand
- [x] Docs for public release: README rewrite, LICENSE (MIT), CONTRIBUTING, issue templates !!! #oss ^os-docs
- [x] Demo seed script (`npm run seed-demo`) for screenshots + contributor onboarding !! #oss ^os-seed
- [x] Screenshots from demo-seeded instance into docs/ !! #oss ^os-shots
- [x] CI workflow: typecheck + CSS build + docker build !! #oss ^os-ci
