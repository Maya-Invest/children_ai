ALTER TABLE exercise_sets ADD COLUMN practice_facts jsonb;
--> statement-breakpoint
CREATE INDEX exercise_sets_missing_facts_idx ON exercise_sets (school_id, student_id, id) WHERE practice_facts IS NULL;
--> statement-breakpoint
CREATE INDEX exercise_sets_activity_idx ON exercise_sets (school_id, student_id, (practice_facts->>'activityAt'), id);
--> statement-breakpoint
CREATE FUNCTION invalidate_exercise_practice_facts() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.practice_facts IS NOT DISTINCT FROM OLD.practice_facts AND NEW.payload IS DISTINCT FROM OLD.payload THEN
    NEW.practice_facts := NULL;
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER exercise_sets_legacy_write BEFORE UPDATE OF payload ON exercise_sets
FOR EACH ROW EXECUTE FUNCTION invalidate_exercise_practice_facts();
