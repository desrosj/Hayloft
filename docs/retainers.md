# Retainers

Hayloft does not fetch retainers as a resource. What it does keep:

- `invoices.retainer_id` - the retainer an invoice was issued against, if any.
- `invoices.raw_json` - the full invoice JSON as Harvest returned it, including
  any retainer-related fields Harvest sends.

## Running the report

```sh
npm run retainer-report
```

For every retainer referenced by an invoice it prints the invoices (number,
amount, issue date, state), their total, and the distinct key paths in
`raw_json` whose name contains `retainer`. That last list shows what Harvest
actually sends about retainers, so you can tell whether more detail (deposits,
balances) is available than the bare id.

## Owner checklist

- [ ] (a) Check Harvest's API docs for a retainers endpoint
      (https://help.getharvest.com/api-v2).
- [ ] (b) If one exists, fetching it becomes a follow-up task in Tender's plans.
- [ ] (c) Otherwise, note each retainer's deposits from the Harvest UI so they
      can be entered in Tender's manual import step.
