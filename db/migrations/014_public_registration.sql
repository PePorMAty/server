-- Self-registration does not establish ownership of an email address.
-- Existing accounts retain invitation delivery through the internal inbox.
ALTER TABLE app.users ADD COLUMN invite_link_required boolean NOT NULL DEFAULT false;
