import { sql } from "drizzle-orm";
import { exerciseFacts } from "@edaya-spark/domain";
import { backfillPracticeFacts } from "./practice-overview.ts";
import { describe, expect, test } from "bun:test";
import type { ExerciseSet, LearnerAcademicSnapshot, PracticeSessionPlan, SessionActor, StudentAccessCode } from "@edaya-spark/domain";
import { demoSchoolCredentials } from "@edaya-spark/adaptors";
import { openSparkDatabase } from "./open.ts";
import { PostgresSessionStore } from "./repositories.ts";
import { PostgresSchoolIntegrationVault } from "./vault.ts";

const snapshot = (id: string, createdAt: string): LearnerAcademicSnapshot => ({
	id,
	schoolId: "school",
	studentId: "student-1",
	fingerprint: id,
	packVersion: "pack",
	createdAt,
	context: {
		student: {
			edayaStudentId: "student-1",
			firstName: "Léa",
			lastName: "Mercier",
			gradeLevel: { id: "demo-6eme", name: "Sixième", label: "6ème", order: 1, cycle: "Collège" },
			classLabel: "6ème 1",
		},
		academicYearId: "2025-ci",
		periodId: "T1",
		marks: [],
		classProgress: [],
		timetable: [],
		observations: [],
	},
});

const set = (id: string, snapshotId: string): ExerciseSet => ({
	id,
	snapshotId,
	schoolId: "school",
	studentId: "student-1",
	lessonId: "lesson",
	generatedAt: "2026-09-07T10:01:00.000Z",
	generator: "stub",
	promptVersion: "v1",
	questions: [],
});

describe("postgres repositories", () => {
	test("summaries repair old writers and page by activity with scoped correction batches", async () => {
		const db = await openSparkDatabase("pglite");
		const learner = { schoolId: "school", studentId: "student-1" };
		const submitted = (id: string): ExerciseSet => ({
			...set(id, "snapshot"), submittedAt: "2026-09-08T12:00:00Z", questions: [
				{ id: "q", kind: "mcq", expectedAnswer: "École", prompt: "Choisir" },
				{ id: "text", kind: "written", expectedAnswer: "Paris", prompt: "Ville" },
			], answers: [{questionId: "q", value: "ecole"}, {questionId: "text", value: "Paris centre"}],
			score: { correct: 2, total: 2 },
		});
		try {
			const legacy = submitted("legacy");
			await db.db.execute(sql`insert into exercise_sets (id,snapshot_id,school_id,student_id,generated_at,payload)
				values (${legacy.id}, 'snapshot', 'school', 'student-1', ${legacy.generatedAt}, ${JSON.stringify(legacy)}::jsonb)`);
			await backfillPracticeFacts(db.db);
			await backfillPracticeFacts(db.db);
			await db.db.execute(sql`update exercise_sets set payload=jsonb_set(payload,'{correctionReleasedAt}',to_jsonb('now'::text)) where id='legacy'`);
			const repaired = await db.sets.practiceWindow(learner, {kind:"stats",after:null});
			expect(repaired.rows[0]).toMatchObject(exerciseFacts({...legacy,correctionReleasedAt:"now"}));
			expect(repaired.totals[0]?.counts).toMatchObject({mcqCorrect:1,writtenCorrect:1,scored:1,eligible:0});

			for (let n = 0; n < 32; n++) await db.sets.save(submitted('s' + n));
			await db.sets.save({...submitted("other"), schoolId:"other-school"});
			await db.sets.save({...submitted("sibling"), studentId:"other-student"});
			await db.sets.save({...submitted("invalid"), answers:[{questionId:"q",value:" -- "}]});
			const stats = await db.sets.practiceWindow(learner, {kind:"stats",after:null});
			expect(stats.rows).toHaveLength(26);
			expect(stats.totals[0]?.counts).toMatchObject({series:34,eligible:32,scored:1});
			const last = stats.rows[24]!;
			const older = await db.sets.practiceWindow(learner, {kind:"stats",after:{at:last.activityAt,id:last.id}});
			expect(new Set([...stats.rows.slice(0,25),...older.rows].map(row=>row.id)).size).toBe(34);
			expect(await db.sets.releaseEligible(learner, "release-time")).toEqual({released:25,remaining:7});
			expect(await db.sets.releaseEligible(learner, "retry-time")).toEqual({released:7,remaining:0});
			expect(await db.sets.releaseEligible(learner, "retry-time")).toEqual({released:0,remaining:0});
			for (const id of ["other","sibling","invalid"]) expect((await db.sets.getById(id))?.correctionReleasedAt).toBeFalsy();
			const home = await db.sets.practiceWindow(learner, {kind:"home",snapshotId:"snapshot",lessons:[{track:"revision",lessonId:"lesson"}]});
			expect(home.rows).toHaveLength(10);
			expect(home.planned).toHaveLength(1);
			expect(home.totals[0]?.counts).toMatchObject({eligible:0,scored:33,mcqCorrect:33,writtenCorrect:33});
		} finally { await db.close(); }
	});

	test("pages compact learner history across tied dates and later inserts", async () => {
		const db = await openSparkDatabase("pglite");
		try {
			const learner = { schoolId: "school", studentId: "student-1" };
			for (const id of ["a", "b", "c", "d"]) {
				await db.sets.save({ ...set(id, "snapshot"), answers: [{questionId:"q", value:id === "b" ? "!" : "\u202f"}],
					...(id === "c" || id === "d" ? {submittedAt:"2026-11-18"} : {}),
					...(id === "d" ? {correctionReleasedAt:"2026-11-19"} : {}) });
			}
			await db.sets.save({ ...set("other-school", "snapshot"), schoolId:"other" });
			await db.sets.save({ ...set("other-pupil", "snapshot"), studentId:"other" });
			const first = await db.sets.historyPage(learner, null, 2);
			expect(first.map(row => [row.id,row.status])).toEqual([["d","released"],["c","submitted"]]);
			await db.sets.save({ ...set("newer", "snapshot"), generatedAt:"2026-11-20" });
			const next = await db.sets.historyPage(learner, first[1]!, 2);
			expect(next.map(row => [row.id,row.status])).toEqual([["b","started"],["a","new"]]);
			expect(Object.keys(next[0]!).sort()).toEqual(["generatedAt","id","status"]);
			expect(await db.sets.historyPage(learner, next[1]!, 2)).toEqual([]);
		} finally {
			await db.close();
		}
	}, 20000);
	test("stores snapshots, sets, settings, codes, sessions, and the vault", async () => {
		const db = await openSparkDatabase("pglite");
		await db.snapshots.save(snapshot("snap-old", "2026-09-01T00:00:00.000Z"));
		await db.snapshots.save(snapshot("snap-new", "2026-09-07T00:00:00.000Z"));
		expect((await db.snapshots.getCurrent({ schoolId: "school", studentId: "student-1" }))?.id).toBe("snap-new");

		const oldCheck = { revision: "r1", checkedAt: "2026-09-07T10:00:00Z", snapshot: snapshot("snap-check", "2026-09-07T10:00:00Z") };
		const nextCheck = { revision: "r2", checkedAt: "2026-09-07T10:06:00Z", snapshot: oldCheck.snapshot };
		expect(await db.snapshots.publishCheck("live", null, oldCheck)).toEqual(oldCheck);
		expect(await db.snapshots.getCurrentGrade(oldCheck.snapshot, "live")).toEqual({
			classLabel: "6ème 1", gradeLevel: { label: "6ème", cycle: "Collège" },
		});
		expect(await db.snapshots.getCurrentGrade(oldCheck.snapshot, "fixture")).toBeNull();
		expect(await db.snapshots.getCurrentGrade({ schoolId: "other", studentId: "student-1" }, "live")).toBeNull();
		expect(await db.snapshots.publishCheck("live", oldCheck, nextCheck)).toEqual(nextCheck);
		const stale = { ...oldCheck, revision: "stale", snapshot: snapshot("late-result", oldCheck.checkedAt) };
		expect(await db.snapshots.publishCheck("live", oldCheck, stale)).toEqual(nextCheck);
		expect(await db.snapshots.getCheck(oldCheck.snapshot, "live")).toEqual(nextCheck);
		expect(await db.snapshots.getCheck(oldCheck.snapshot, "fixture")).toBeNull();

		const exercise = set("set-1", "snap-new");
		await db.sets.save(exercise);
		exercise.submittedAt = "2026-09-07T11:00:00.000Z";
		await db.sets.save(exercise);
		expect((await db.sets.getById("set-1"))?.submittedAt).toBe("2026-09-07T11:00:00.000Z");
		expect(await db.sets.getById("set-1", { schoolId:"other", studentId:"student-1" })).toBeNull();
		expect(await db.sets.getById("set-1", { schoolId:"school", studentId:"other" })).toBeNull();
		expect(await db.sets.findBySnapshotId("snap-new")).toMatchObject({ id: "set-1" });
		await db.sets.save({
			...set("set-2", "snap-new"),
			track: "homework",
			generatedAt: "2026-09-07T12:00:00.000Z",
		});
		expect((await db.sets.findBySnapshotTrack("snap-new", "revision"))?.id).toBe("set-1");
		expect((await db.sets.findBySnapshotTrack("snap-new", "homework"))?.id).toBe("set-2");
		const learnerForSet = { schoolId: "school", studentId: "student-1" };
		const forLesson = (lessonId: string) => db.sets.findForGeneration(learnerForSet, "snap-new", "revision", lessonId, [lessonId, "reserved"]);
		await db.sets.save({ ...set("eligible", "snap-new"), lessonId:"removed", answers:[{questionId:"q", value:"\u202f\t"}] });
		await db.sets.save({ ...set("started", "snap-new"), lessonId:"removed", generatedAt:"2026-11-18", answers:[{questionId:"q",value:" ! "}] });
		await db.sets.save({ ...set("reserved", "snap-new"), lessonId:"reserved", generatedAt:"2026-11-18" });
		await db.sets.save({ ...set("other-school", "snap-new"), schoolId:"other", lessonId:"new", generatedAt:"2026-11-19" });
		await db.sets.save({ ...set("other-pupil", "snap-new"), studentId:"other", lessonId:"new", generatedAt:"2026-11-19" });
		await db.sets.save({ ...set("other-snapshot", "snap-old"), lessonId:"new", generatedAt:"2026-11-19" });
		expect((await forLesson("new"))?.id).toBe("eligible");
		expect((await forLesson("lesson"))?.id).toBe("set-1");
		await db.sets.save({ ...set("eligible", "snap-new"), lessonId:"removed", submittedAt:"2026-11-18" });
		expect(await forLesson("new")).toBeNull();

		await db.practiceSettings.save({
			schoolId: "school",
			studentId: "student-1",
			autoReleaseCorrection: true,
		});
		expect(
			(await db.practiceSettings.get({ schoolId: "school", studentId: "student-1" }))?.autoReleaseCorrection,
		).toBe(true);

		const plan: PracticeSessionPlan = {
			summary: "Fin de journée",
			totalMinutes: 120,
			tracks: [],
		};
		const learner = { schoolId: "school", studentId: "student-1" };
		await db.plans.save(learner, "2026-10-13", plan);
		expect((await db.plans.get(learner, "2026-10-13"))?.summary).toBe("Fin de journée");
		expect(await db.plans.get(learner, "2026-10-14")).toBeNull();

		const code: StudentAccessCode = {
			id: "code-1",
			schoolId: "school",
			studentId: "student-1",
			guardianSubjectId: "guardian-1",
			codeHash: "hash-1",
			displayHint: "D125",
			createdAt: "2026-09-07T10:00:00.000Z",
			revokedAt: null,
		};
		await db.codes.save(code);
		expect((await db.codes.getActiveByStudentId("student-1"))?.id).toBe("code-1");
		await db.codes.save({ ...code, revokedAt: "2026-09-08T00:00:00.000Z" });
		expect(await db.codes.getActiveByStudentId("student-1")).toBeNull();

		const actor: SessionActor = {
			role: "student",
			studentId: "student-1",
			schoolId: "school",
			guardianSubjectId: "guardian-1",
			codeId: "code-1",
			displayName: "Léa",
			childFirstName: "Léa",
		};
		let now = new Date("2026-09-07T10:00:00.000Z");
		const sessions = new PostgresSessionStore(db.db, { now: () => now });
		await sessions.set("token-1", actor);
		expect((await sessions.get("token-1"))?.role).toBe("student");
		now = new Date("2026-09-15T10:00:00.000Z");
		expect(await sessions.get("token-1")).toBeNull();

		const vault = new PostgresSchoolIntegrationVault(db.db, "test-master-key");
		await vault.put(
			demoSchoolCredentials({
				schoolId: "school",
				edayaApiBaseUrl: "http://localhost:9999",
				apiKey: "s2s_live_local_school_edaya_spark01",
			}),
		);
		const stored = await vault.getActive("school");
		expect(stored?.apiKey).toBe("s2s_live_local_school_edaya_spark01");
		expect(stored?.integration.status).toBe("active");

		await db.close();
	}, 20000);
});

test("generation claims fence expired providers, concurrent legacy replacement and different learners", async () => {
	const db = await openSparkDatabase("pglite");
	try {
		const claim = {
			schoolId: "school",
			studentId: "one",
			snapshotId: "snap",
			track: "revision" as const,
			lessonId: "math",
			owner: "old",
		};
		const set: ExerciseSet = {
			id: "math-set",
			schoolId: claim.schoolId,
			studentId: claim.studentId,
			snapshotId: claim.snapshotId,
			track: claim.track,
			lessonId: claim.lessonId,
			generatedAt: "2026-10-01T00:00:00.000Z",
			generator: "stub",
			promptVersion: "test",
			questions: [],
		};
		expect(await db.sets.claimGeneration(claim)).toBe(true);
		const replacement = { ...claim, owner: "new" };
		expect(await db.sets.claimGeneration(replacement)).toBe(false);
		const other = { ...claim, lessonId: "reading", owner: "other" };
		const learner = { ...claim, studentId: "two", owner: "second-learner" };
		expect(await db.sets.claimGeneration(other)).toBe(true);
		expect(await db.sets.claimGeneration(learner)).toBe(true);
		await db.db.execute(
			sql`update exercise_generation_claims set expires_at=clock_timestamp()-interval '1 second' where owner='old'`,
		);
		expect(await db.sets.claimGeneration(replacement)).toBe(true);
		expect(await db.sets.commitGeneration(claim, set, null)).toBeNull();
		await db.sets.releaseGeneration(claim);
		const legacy = { ...set, id: "legacy", lessonId: "retired" };
		await db.sets.save(legacy);
		expect((await db.sets.commitGeneration(replacement, set, legacy))?.id).toBe("legacy");
		const second = { ...set, lessonId: "reading", id: "reading-set" };
		expect((await db.sets.commitGeneration(other, second, legacy))?.id).toBe(second.id);
		expect((await db.sets.getById("legacy"))?.lessonId).toBe("math");
		expect(
			(await db.sets.commitGeneration(learner, { ...set, studentId: "two", id: "two-math" }, null))?.studentId,
		).toBe("two");
		expect(await db.sets.commitGeneration(claim, set, null)).toBeNull();
	} finally {
		await db.close();
	}
});
