ALTER TABLE app.graph_build_activity
  ADD COLUMN draft jsonb,
  ADD COLUMN draft_revision integer NOT NULL DEFAULT 0;
-- WebSocket polling needs only the current result kind, never the draft body.
ALTER TABLE app.graph_build_activity ADD COLUMN draft_kind text GENERATED ALWAYS AS (
  CASE WHEN draft->>'step' IS NOT NULL THEN 'preview' WHEN draft->>'text' <> '' THEN 'summary'
       WHEN draft IS NOT NULL THEN 'sources' END
) STORED;
CREATE UNIQUE INDEX graph_step_draft_task ON app.graph_build_activity(graph_id, task_id)
  WHERE draft_revision > 0;
