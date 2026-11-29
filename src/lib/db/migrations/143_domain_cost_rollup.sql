-- Migration 143: domain_cost_rollup
-- Hourly per-key, per-provider totals of spend that has been pruned from domain_cost_history.
-- The cost-history cleanup keeps only a few days of per-request rows (owner retention), but the
-- budgets (per-key daily/weekly/monthly windows and the gateway-wide __global__ monthly cash cap)
-- must keep counting the whole window. Before a row is pruned, its spend is added here in the same
-- transaction, and the budget readers sum both tables.
-- cost        = SUM(cost)                       (list basis)
-- cash_amount = SUM(COALESCE(cash_cost, cost))  (cash basis, same rule as live rows)
-- provider    = '' when the pruned rows had no provider (they still count in every total).
-- Additive and idempotent: a new table, no change to existing ones.
CREATE TABLE IF NOT EXISTS domain_cost_rollup (
  api_key_id TEXT NOT NULL,
  provider TEXT NOT NULL DEFAULT '',
  bucket_start INTEGER NOT NULL,
  cost REAL NOT NULL DEFAULT 0,
  cash_amount REAL NOT NULL DEFAULT 0,
  entries INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (api_key_id, provider, bucket_start)
);
CREATE INDEX IF NOT EXISTS idx_dcr_bucket ON domain_cost_rollup(bucket_start);
