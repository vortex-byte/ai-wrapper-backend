-- 0030 — admin-managed prompt skills
--
-- A skill is a named markdown block appended to the system prompt for one turn.
-- Bodies live in their own table instead of `system_settings` because settings hold
-- exactly one value per key, while skills are a collection the admin edits one by one.

CREATE TABLE skills (
  id uuid PRIMARY KEY,
  slug text NOT NULL,
  name text NOT NULL,
  description text NOT NULL DEFAULT '',
  body text NOT NULL,
  enabled boolean NOT NULL DEFAULT true,
  version integer NOT NULL DEFAULT 1,
  sort_order integer NOT NULL DEFAULT 0,
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX skills_slug_uq ON skills (slug);
CREATE INDEX skills_enabled_idx ON skills (enabled, sort_order);
