CREATE TABLE app.graph_invite_notifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES app.users ON DELETE CASCADE,
  invite_hash bytea NOT NULL UNIQUE REFERENCES app.graph_invites ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX graph_invite_notifications_recent
  ON app.graph_invite_notifications (user_id, created_at DESC, id DESC);

-- Уже выданные действующие приглашения появятся у зарегистрированных адресатов.
WITH existing AS (
  SELECT u.id AS user_id, i.token_hash, i.expires_at - interval '3 days' AS issued,
         row_number() OVER (PARTITION BY u.id ORDER BY i.expires_at DESC, i.token_hash) AS position
  FROM app.graph_invites i JOIN app.users u ON u.email = i.email AND u.disabled_at IS NULL
  JOIN app.graphs g ON g.id = i.graph_id AND g.deleted_at IS NULL
  WHERE i.accepted_at IS NULL AND i.expires_at > now()
)
INSERT INTO app.graph_invite_notifications (user_id, invite_hash, created_at)
SELECT user_id, token_hash, issued FROM existing WHERE position <= 100;
