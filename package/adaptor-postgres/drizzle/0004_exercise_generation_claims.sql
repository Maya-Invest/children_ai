CREATE TABLE "exercise_generation_claims" (
  "school_id" text NOT NULL,
  "student_id" text NOT NULL,
  "snapshot_id" text NOT NULL,
  "track" text NOT NULL,
  "lesson_id" text NOT NULL,
  "owner" text NOT NULL,
  "expires_at" timestamptz NOT NULL,
  PRIMARY KEY ("school_id", "student_id", "snapshot_id", "track", "lesson_id")
);
