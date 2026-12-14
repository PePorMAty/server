CREATE TABLE app.graph_operations (
  graph_id text NOT NULL REFERENCES app.graphs ON DELETE CASCADE,
  operation_id uuid NOT NULL,
  version bigint NOT NULL,
  actor_id uuid NOT NULL,
  node jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (graph_id, version),
  UNIQUE (graph_id, operation_id)
);
