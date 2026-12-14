INSERT INTO app.workspaces (id, name, kind)
VALUES ('00000000-0000-0000-0000-000000000002', 'Совместный пилот', 'team');

CREATE TABLE app.users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text NOT NULL UNIQUE CHECK (email = lower(email)),
  name text NOT NULL,
  password_hash text NOT NULL,
  site_role text NOT NULL DEFAULT 'user' CHECK (site_role IN ('user', 'admin')),
  created_at timestamptz NOT NULL DEFAULT now(),
  disabled_at timestamptz
);

CREATE TABLE app.auth_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES app.users ON DELETE CASCADE,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz
);

CREATE TABLE app.auth_refresh_tokens (
  token_hash bytea PRIMARY KEY,
  session_id uuid NOT NULL REFERENCES app.auth_sessions ON DELETE CASCADE,
  used_at timestamptz
);

CREATE TABLE app.graph_access (
  graph_id text NOT NULL REFERENCES app.graphs ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES app.users ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('owner', 'editor', 'viewer')),
  PRIMARY KEY (graph_id, user_id)
);
CREATE INDEX graph_access_by_user ON app.graph_access (user_id, graph_id);

CREATE TABLE app.graph_invites (
  token_hash bytea PRIMARY KEY,
  graph_id text NOT NULL REFERENCES app.graphs ON DELETE CASCADE,
  email text NOT NULL,
  role text NOT NULL CHECK (role IN ('editor', 'viewer')),
  invited_by uuid NOT NULL REFERENCES app.users,
  expires_at timestamptz NOT NULL,
  accepted_at timestamptz
);
