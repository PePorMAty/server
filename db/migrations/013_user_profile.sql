ALTER TABLE app.users ADD COLUMN organization text NOT NULL DEFAULT '' CHECK (length(organization) <= 160);
ALTER TABLE app.users ADD COLUMN last_login_at timestamptz;
