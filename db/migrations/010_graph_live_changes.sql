ALTER TABLE app.graph_operations
  ALTER COLUMN node DROP NOT NULL,
  ADD COLUMN request jsonb,
  ADD COLUMN change jsonb,
  ADD CONSTRAINT graph_operations_one_result CHECK (
    (node IS NOT NULL AND change IS NULL AND request IS NULL) OR
    (node IS NULL AND change IS NOT NULL AND request IS NOT NULL)
  );
