/**
 * Tables written to the export bundle, in this order. Each row is exported
 * as its raw Harvest API object (`raw_json`); child tables also carry their
 * parent's id under `parentKey`.
 *
 * Not exported: sync_state, fetch_runs, search_index (Hayloft bookkeeping),
 * user_teammates (derivable from users), expense_receipts (exported as files
 * under receipts/, not as rows).
 */
export type ExportTable = { table: string; parentKey?: "invoice_id" | "estimate_id" };

export const EXPORT_TABLES: ExportTable[] = [
  { table: "company" },
  { table: "users" },
  { table: "roles" },
  { table: "clients" },
  { table: "client_contacts" },
  { table: "projects" },
  { table: "tasks" },
  { table: "task_assignments" },
  { table: "user_assignments" },
  { table: "expense_categories" },
  { table: "expenses" },
  { table: "invoice_item_categories" },
  { table: "invoices" },
  { table: "invoice_line_items", parentKey: "invoice_id" },
  { table: "invoice_payments", parentKey: "invoice_id" },
  { table: "invoice_messages", parentKey: "invoice_id" },
  { table: "estimate_item_categories" },
  { table: "estimates" },
  { table: "estimate_line_items", parentKey: "estimate_id" },
  { table: "estimate_messages", parentKey: "estimate_id" },
  { table: "time_entries" },
];
