-- Key/value facts about the graph build itself, written by scripts/buildDatabase.sh:
--   dump_date  YYYYMMDD of the Wikipedia dump the graph was built from
--   built_at   UTC ISO-8601 time the SQLite file was assembled
-- The server reports dump_date as /ok's graph_date (shown to players as the star-chart date),
-- and checks it against csr/csr_meta.json so link arrays from a different dump are never served.
CREATE TABLE IF NOT EXISTS meta
(
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
