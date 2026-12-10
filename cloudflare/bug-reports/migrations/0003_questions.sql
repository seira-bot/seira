ALTER TABLE issues ADD COLUMN comments_read_at INTEGER;

CREATE TABLE questions (
  comment_id INTEGER PRIMARY KEY,
  issue_number INTEGER NOT NULL,
  text TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX questions_issue_created ON questions (issue_number, created_at);

CREATE TABLE answers (
  answer_id TEXT PRIMARY KEY,
  install_hash TEXT NOT NULL,
  report_id TEXT NOT NULL,
  question_id INTEGER NOT NULL,
  comment_id INTEGER,
  created_at INTEGER NOT NULL,
  owner TEXT
);

CREATE INDEX answers_install_created ON answers (install_hash, created_at);
