ALTER TABLE app.graphs ADD COLUMN live_sync boolean NOT NULL DEFAULT false;

-- Preserve the selection made by older deployments for pilot copies.
UPDATE app.graphs
SET live_sync = true
WHERE workspace_id = '00000000-0000-0000-0000-000000000002'
  AND id ~* '^pilot-[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}[.]json$';
