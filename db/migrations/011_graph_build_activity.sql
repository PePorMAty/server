CREATE TABLE app.graph_build_activity (
  graph_id text NOT NULL REFERENCES app.graphs(id) ON DELETE CASCADE,
  actor_id uuid NOT NULL REFERENCES app.users(id) ON DELETE CASCADE,
  task_id uuid NOT NULL,
  node_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('step', 'transformation')),
  stage text NOT NULL CHECK (stage IN ('sources', 'aggregate', 'building', 'review', 'applying', 'done', 'error')),
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (graph_id, actor_id, task_id)
);
