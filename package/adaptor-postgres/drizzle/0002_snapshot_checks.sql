CREATE TABLE snapshot_checks (
  school_id TEXT NOT NULL,
  student_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  revision TEXT NOT NULL,
  checked_at TEXT NOT NULL,
  snapshot_id TEXT NOT NULL REFERENCES snapshots(id) DEFERRABLE INITIALLY DEFERRED,
  PRIMARY KEY (school_id, student_id, scope)
);
