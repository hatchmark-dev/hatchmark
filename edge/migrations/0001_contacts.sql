CREATE TABLE contacts (
  id INTEGER PRIMARY KEY,
  created_at TEXT NOT NULL,
  name TEXT NOT NULL,
  email TEXT NOT NULL,
  company TEXT NOT NULL,
  team_size TEXT NOT NULL,
  note TEXT NOT NULL
);

CREATE TABLE contact_attempts (
  ip_key TEXT NOT NULL,
  at INTEGER NOT NULL
);

CREATE INDEX contact_attempts_ip_key_at ON contact_attempts (ip_key, at);
