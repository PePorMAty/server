ALTER TABLE app.graph_build_activity
  ADD COLUMN direction text CHECK (direction IN ('up', 'down')),
  ADD COLUMN related_node_ids text[] NOT NULL DEFAULT '{}';
