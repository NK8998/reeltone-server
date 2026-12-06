ALTER TABLE accounts ADD COLUMN role text NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'admin'));
ALTER TABLE accounts ADD COLUMN access_version integer NOT NULL DEFAULT 0;

CREATE TABLE account_client_access (
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  application text NOT NULL CHECK (application IN ('stream', 'studio', 'reviews')),
  allowed boolean NOT NULL,
  PRIMARY KEY (account_id, application)
);

INSERT INTO account_client_access (account_id, application, allowed)
SELECT account_id, 'studio', true FROM media.editors;

CREATE TABLE account_admin_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  actor_id uuid NOT NULL,
  account_id uuid NOT NULL,
  previous jsonb NOT NULL,
  changes jsonb NOT NULL,
  occurred_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX account_admin_events_account ON account_admin_events(account_id, id DESC);
