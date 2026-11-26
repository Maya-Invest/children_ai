import { readPracticeWindow, releaseEligibleBatch, storedFacts } from "./practice-overview.ts";
import { and, desc, eq, gt, isNull, notInArray, or, sql } from "drizzle-orm";
import type { PgliteDatabase } from "drizzle-orm/pglite";
import {
	exerciseTrack, GENERATION_LEASE_MS, type ExerciseGenerationClaim,
	learnerQueryForIssuedCode,
	type ExerciseSet,
	type ExerciseHistoryPosition,
	type ExerciseHistoryStatus,
	type PracticeWindow,
	type ExerciseSetRepository,
	type LearnerAcademicSnapshot,
	type LearnerContextQuery,
	type LearnerDisplayGrade,
	type PracticePlanRepository,
	type PracticeSessionPlan,
	type PracticeSettings,
	type PracticeSettingsRepository,
	type PracticeTrackKind,
	type SessionActor,
	type SessionStore,
	type SnapshotCheck,
	type SnapshotRepository,
	type StudentAccessCode,
	type StudentAccessCodeRepository,
} from "@edaya-spark/domain";
import * as schema from "./schema.ts";

export const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export type SparkDb = PgliteDatabase<typeof schema>;

export type SparkClock = {
	now(): Date;
};

const systemClock: SparkClock = { now: () => new Date() };

function readJson<T>(value: unknown): T {
	if (typeof value === "string") return JSON.parse(value) as T;
	return value as T;
}

export class PostgresSnapshotRepository implements SnapshotRepository {
	constructor(private readonly db: SparkDb) {}

	async getCheck(query: LearnerContextQuery, scope: string): Promise<SnapshotCheck | null> {
		const head = schema.snapshotChecks;
		const [row] = await this.db.select({
			revision: head.revision, checkedAt: head.checkedAt, snapshot: schema.snapshots.payload,
		}).from(head).innerJoin(schema.snapshots, eq(head.snapshotId, schema.snapshots.id))
			.where(and(eq(head.schoolId, query.schoolId), eq(head.studentId, query.studentId), eq(head.scope, scope)));
		return row ? { ...row, snapshot: readJson<LearnerAcademicSnapshot>(row.snapshot) } : null;
	}

	async publishCheck(scope: string, previous: SnapshotCheck | null, next: SnapshotCheck): Promise<SnapshotCheck> {
		const { snapshot, revision, checkedAt } = next;
		const { schoolId, studentId } = snapshot;
		const head = schema.snapshotChecks;
		const won = await this.db.transaction(async tx => {
			const values = { schoolId, studentId, scope, revision, checkedAt, snapshotId: snapshot.id };
			const changed = previous
				? await tx.update(head).set({ revision, checkedAt, snapshotId: snapshot.id }).where(and(
					eq(head.schoolId, schoolId), eq(head.studentId, studentId), eq(head.scope, scope),
					eq(head.revision, previous.revision),
				)).returning({ revision: head.revision })
				: await tx.insert(head).values(values).onConflictDoNothing().returning({ revision: head.revision });
			if (!changed.length) return false;
			if (snapshot.id !== previous?.snapshot.id) {
				await tx.insert(schema.snapshots).values({
					id: snapshot.id, schoolId, studentId, createdAt: snapshot.createdAt, payload: snapshot,
				}).onConflictDoNothing();
			}
			return true;
		});
		if (won) return next;
		const winner = await this.getCheck(snapshot, scope);
		if (!winner) throw new Error("Snapshot check disappeared during publication");
		return winner;
	}

	async getCurrent(query: LearnerContextQuery): Promise<LearnerAcademicSnapshot | null> {
		const rows = await this.db
			.select()
			.from(schema.snapshots)
			.where(
				and(
					eq(schema.snapshots.schoolId, query.schoolId),
					eq(schema.snapshots.studentId, query.studentId),
				),
			)
			.orderBy(desc(schema.snapshots.createdAt), desc(schema.snapshots.id))
			.limit(1);
		const row = rows[0];
		return row ? readJson<LearnerAcademicSnapshot>(row.payload) : null;
	}

	async getCurrentGrade(query: LearnerContextQuery, scope: string): Promise<LearnerDisplayGrade | null> {
		const snapshots = schema.snapshots;
		const checks = schema.snapshotChecks;
		const [row] = await this.db.select({
			label: sql<string | null>`${snapshots.payload} #>> '{context,student,gradeLevel,label}'`,
			cycle: sql<string | null>`${snapshots.payload} #>> '{context,student,gradeLevel,cycle}'`,
			classLabel: sql<string | null>`${snapshots.payload} #>> '{context,student,classLabel}'`,
		}).from(checks).innerJoin(snapshots, and(eq(snapshots.id, checks.snapshotId),
			eq(snapshots.schoolId, checks.schoolId), eq(snapshots.studentId, checks.studentId)))
			.where(and(eq(checks.schoolId, query.schoolId), eq(checks.studentId, query.studentId), eq(checks.scope, scope)));
		if (!row) return null;
		return { classLabel: row.classLabel, gradeLevel: row.label ? { label: row.label, cycle: row.cycle ?? undefined } : null };
	}

	async save(snapshot: LearnerAcademicSnapshot): Promise<void> {
		await this.db
			.insert(schema.snapshots)
			.values({
				id: snapshot.id,
				schoolId: snapshot.schoolId,
				studentId: snapshot.studentId,
				createdAt: snapshot.createdAt,
				payload: snapshot,
			})
			.onConflictDoUpdate({
				target: schema.snapshots.id,
				set: {
					schoolId: snapshot.schoolId,
					studentId: snapshot.studentId,
					createdAt: snapshot.createdAt,
					payload: snapshot,
				},
			});
	}
}

function ownedClaim(claim: ExerciseGenerationClaim) {
	const row = schema.generationClaims;
	return and(
		eq(row.schoolId, claim.schoolId),
		eq(row.studentId, claim.studentId),
		eq(row.snapshotId, claim.snapshotId),
		eq(row.track, claim.track),
		eq(row.lessonId, claim.lessonId),
		eq(row.owner, claim.owner),
	);
}

function setValues(set: ExerciseSet) {
	return {
		id: set.id,
		snapshotId: set.snapshotId,
		schoolId: set.schoolId,
		studentId: set.studentId,
		generatedAt: set.generatedAt,
		payload: set,
		facts: storedFacts(set),
	};
}

export class PostgresExerciseSetRepository implements ExerciseSetRepository {
	constructor(private readonly db: SparkDb) {}

	async claimGeneration(claim: ExerciseGenerationClaim) {
		const row = schema.generationClaims;
		const expiresAt = sql`clock_timestamp() + ${GENERATION_LEASE_MS} * interval '1 millisecond'`;
		const claimed = await this.db
			.insert(row)
			.values({ ...claim, expiresAt })
			.onConflictDoUpdate({
				target: [row.schoolId, row.studentId, row.snapshotId, row.track, row.lessonId],
				set: { owner: claim.owner, expiresAt },
				setWhere: sql`${row.expiresAt} <= clock_timestamp()`,
			})
			.returning({ owner: row.owner });
		return claimed.length === 1;
	}

	async releaseGeneration(claim: ExerciseGenerationClaim) {
		await this.db.delete(schema.generationClaims).where(ownedClaim(claim));
	}

	async commitGeneration(claim: ExerciseGenerationClaim, generated: ExerciseSet, previous: ExerciseSet | null) {
		const claims = schema.generationClaims,
			sets = schema.exerciseSets;
		return this.db.transaction(async (tx) => {
			const held = await tx
				.delete(claims)
				.where(and(ownedClaim(claim), sql`${claims.expiresAt} > clock_timestamp()`))
				.returning({ owner: claims.owner });
			if (!held.length) return null;
			if (previous) {
				const replacement = { ...generated, id: previous.id };
				const sameRecord = and(
					eq(sets.id, previous.id),
					eq(sets.schoolId, claim.schoolId),
					eq(sets.studentId, claim.studentId),
				);
				const updated = await tx
					.update(sets)
					.set(setValues(replacement))
					.where(and(sameRecord, sql`${sets.payload} = ${JSON.stringify(previous)}::jsonb`))
					.returning({ id: sets.id });
				if (updated.length) return replacement;
				const [current] = await tx.select({ payload: sets.payload }).from(sets).where(sameRecord);
				if (
					current?.payload.lessonId === claim.lessonId &&
					exerciseTrack(current.payload) === claim.track &&
					current.payload.snapshotId === claim.snapshotId
				)
					return current.payload;
			}
			await tx.insert(sets).values(setValues(generated));
			return generated;
		});
	}

	practiceWindow(query: LearnerContextQuery, window: PracticeWindow) {
		return readPracticeWindow(this.db, query, window);
	}
	releaseEligible(query: LearnerContextQuery, at: string) {
		return releaseEligibleBatch(this.db, query, at);
	}

	async historyPage(query: LearnerContextQuery, after: ExerciseHistoryPosition | null, limit: number) {
		const sets = schema.exerciseSets;
		return this.db.select({
			id: sets.id,
			generatedAt: sets.generatedAt,
			status: sql<ExerciseHistoryStatus>`case
				when nullif(${sets.payload}->>'submittedAt','') is not null then
					case when nullif(${sets.payload}->>'correctionReleasedAt','') is not null then 'released' else 'submitted' end
				when ${this.hasAnswers()} then 'started' else 'new' end`,
		}).from(sets)
			.where(and(eq(sets.schoolId, query.schoolId), eq(sets.studentId, query.studentId),
				after ? sql`(${sets.generatedAt}, ${sets.id}) < (${after.generatedAt}, ${after.id})` : undefined))
			.orderBy(desc(sets.generatedAt), desc(sets.id)).limit(limit);
	}

	private hasAnswers() {
		// These are the characters removed by String.trim() in hasStarted.
		const whitespace = "\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff";
		return sql`exists (
			select 1 from jsonb_array_elements(nullif(${schema.exerciseSets.payload}->'answers', 'null'::jsonb)) as answer
			where btrim(answer->>'value', ${whitespace}) <> ''
		)`;
	}

	async findForGeneration(
		query: LearnerContextQuery,
		snapshotId: string,
		track: PracticeTrackKind,
		lessonId: string,
		plannedLessonIds: readonly string[],
	) {
		const sets = schema.exerciseSets;
		const lesson = sql<string>`${sets.payload}->>'lessonId'`;
		const sameLesson = eq(lesson, lessonId);
		const sameTrack = track === "homework"
			? sql`${sets.payload}->>'track' = 'homework'`
			: sql`${sets.payload}->>'track' is distinct from 'homework'`;
		const reusable = and(
			notInArray(lesson, [...plannedLessonIds]),
			sql`nullif(${sets.payload}->>'submittedAt', '') is null`,
			sql`not ${this.hasAnswers()}`,
		);
		const [row] = await this.db
			.select({ payload: sets.payload })
			.from(sets)
			.where(and(
				eq(sets.schoolId, query.schoolId),
				eq(sets.studentId, query.studentId),
				eq(sets.snapshotId, snapshotId),
				sameTrack,
				or(sameLesson, reusable),
			))
			.orderBy(desc(sameLesson), desc(sets.generatedAt), desc(sets.id))
			.limit(1);
		return row ? readJson<ExerciseSet>(row.payload) : null;
	}

	async findBySnapshotId(snapshotId: string): Promise<ExerciseSet | null> {
		const rows = await this.db
			.select({ payload: schema.exerciseSets.payload })
			.from(schema.exerciseSets)
			.where(eq(schema.exerciseSets.snapshotId, snapshotId))
			.orderBy(desc(schema.exerciseSets.generatedAt))
			.limit(1);
		const row = rows[0];
		return row ? readJson<ExerciseSet>(row.payload) : null;
	}

	async findBySnapshotTrack(
		snapshotId: string,
		track: PracticeTrackKind,
	): Promise<ExerciseSet | null> {
		const rows = await this.db
			.select({ payload: schema.exerciseSets.payload })
			.from(schema.exerciseSets)
			.where(eq(schema.exerciseSets.snapshotId, snapshotId))
			.orderBy(desc(schema.exerciseSets.generatedAt));
		for (const row of rows) {
			const set = readJson<ExerciseSet>(row.payload);
			if (exerciseTrack(set) === track) return set;
		}
		return null;
	}

	async listByStudentId(query: LearnerContextQuery): Promise<ExerciseSet[]> {
		const rows = await this.db
			.select({ payload: schema.exerciseSets.payload })
			.from(schema.exerciseSets)
			.where(
				and(
					eq(schema.exerciseSets.schoolId, query.schoolId),
					eq(schema.exerciseSets.studentId, query.studentId),
				),
			)
			.orderBy(desc(schema.exerciseSets.generatedAt));
		return rows.map((row) => readJson<ExerciseSet>(row.payload));
	}

	async getById(id: string, learner?: LearnerContextQuery): Promise<ExerciseSet | null> {
		const rows = await this.db
			.select({ payload: schema.exerciseSets.payload })
			.from(schema.exerciseSets)
			.where(and(eq(schema.exerciseSets.id, id),
				learner && eq(schema.exerciseSets.schoolId, learner.schoolId),
				learner && eq(schema.exerciseSets.studentId, learner.studentId)))
			.limit(1);
		const row = rows[0];
		return row ? readJson<ExerciseSet>(row.payload) : null;
	}

	async save(set: ExerciseSet): Promise<void> {
		const values = setValues(set);
		await this.db.insert(schema.exerciseSets).values(values).onConflictDoUpdate({
			target:schema.exerciseSets.id, set:values,
		});
	}
}

export class PostgresPracticeSettingsRepository implements PracticeSettingsRepository {
	constructor(private readonly db: SparkDb) {}

	async get(query: LearnerContextQuery): Promise<PracticeSettings | null> {
		const rows = await this.db
			.select()
			.from(schema.practiceSettings)
			.where(
				and(
					eq(schema.practiceSettings.schoolId, query.schoolId),
					eq(schema.practiceSettings.studentId, query.studentId),
				),
			)
			.limit(1);
		const row = rows[0];
		return row ? readJson<PracticeSettings>(row.payload) : null;
	}

	async save(settings: PracticeSettings): Promise<void> {
		await this.db
			.insert(schema.practiceSettings)
			.values({
				schoolId: settings.schoolId,
				studentId: settings.studentId,
				payload: settings,
			})
			.onConflictDoUpdate({
				target: [schema.practiceSettings.schoolId, schema.practiceSettings.studentId],
				set: { payload: settings },
			});
	}
}

export class PostgresPracticePlanRepository implements PracticePlanRepository {
	constructor(private readonly db: SparkDb) {}

	async get(query: LearnerContextQuery, planningDate: string): Promise<PracticeSessionPlan | null> {
		const rows = await this.db
			.select()
			.from(schema.practicePlans)
			.where(
				and(
					eq(schema.practicePlans.schoolId, query.schoolId),
					eq(schema.practicePlans.studentId, query.studentId),
					eq(schema.practicePlans.planningDate, planningDate),
				),
			)
			.limit(1);
		const row = rows[0];
		return row ? readJson<PracticeSessionPlan>(row.payload) : null;
	}

	async save(
		query: LearnerContextQuery,
		planningDate: string,
		plan: PracticeSessionPlan,
	): Promise<void> {
		await this.db
			.insert(schema.practicePlans)
			.values({
				schoolId: query.schoolId,
				studentId: query.studentId,
				planningDate,
				payload: plan,
			})
			.onConflictDoUpdate({
				target: [
					schema.practicePlans.schoolId,
					schema.practicePlans.studentId,
					schema.practicePlans.planningDate,
				],
				set: { payload: plan },
			});
	}
}

export class PostgresStudentAccessCodeRepository implements StudentAccessCodeRepository {
	constructor(private readonly db: SparkDb) {}

	async getById(id: string): Promise<StudentAccessCode | null> {
		const rows = await this.db
			.select()
			.from(schema.accessCodes)
			.where(eq(schema.accessCodes.id, id))
			.limit(1);
		const row = rows[0];
		return row ? readJson<StudentAccessCode>(row.payload) : null;
	}

	async getByHash(codeHash: string): Promise<StudentAccessCode | null> {
		const rows = await this.db
			.select()
			.from(schema.accessCodes)
			.where(eq(schema.accessCodes.codeHash, codeHash))
			.limit(1);
		const row = rows[0];
		return row ? readJson<StudentAccessCode>(row.payload) : null;
	}

	async getActiveByStudentId(studentId: string): Promise<StudentAccessCode | null> {
		const rows = await this.db
			.select()
			.from(schema.accessCodes)
			.where(
				and(eq(schema.accessCodes.studentId, studentId), isNull(schema.accessCodes.revokedAt)),
			)
			.limit(1);
		const row = rows[0];
		return row ? readJson<StudentAccessCode>(row.payload) : null;
	}

	async listByStudentId(studentId: string): Promise<StudentAccessCode[]> {
		const rows = await this.db
			.select()
			.from(schema.accessCodes)
			.where(eq(schema.accessCodes.studentId, studentId));
		return rows.map((row) => readJson<StudentAccessCode>(row.payload));
	}

	async listActiveLearners(): Promise<LearnerContextQuery[]> {
		const rows = await this.db
			.select()
			.from(schema.accessCodes)
			.where(isNull(schema.accessCodes.revokedAt));
		return rows.map((row) => learnerQueryForIssuedCode(readJson<StudentAccessCode>(row.payload)));
	}

	async save(code: StudentAccessCode): Promise<void> {
		await this.db
			.insert(schema.accessCodes)
			.values({
				id: code.id,
				schoolId: code.schoolId,
				studentId: code.studentId,
				codeHash: code.codeHash,
				revokedAt: code.revokedAt,
				payload: code,
			})
			.onConflictDoUpdate({
				target: schema.accessCodes.id,
				set: {
					schoolId: code.schoolId,
					studentId: code.studentId,
					codeHash: code.codeHash,
					revokedAt: code.revokedAt,
					payload: code,
				},
			});
	}
}

export class PostgresSessionStore implements SessionStore {
	constructor(
		private readonly db: SparkDb,
		private readonly clock: SparkClock = systemClock,
		private readonly ttlMs = SESSION_TTL_MS,
	) {}

	async get(token: string): Promise<SessionActor | null> {
		const now = this.clock.now().toISOString();
		const rows = await this.db
			.select()
			.from(schema.sessions)
			.where(and(eq(schema.sessions.token, token), gt(schema.sessions.expiresAt, now)))
			.limit(1);
		const row = rows[0];
		if (!row) {
			await this.db.delete(schema.sessions).where(eq(schema.sessions.token, token));
			return null;
		}
		return readJson<SessionActor>(row.actor);
	}

	async set(token: string, actor: SessionActor): Promise<void> {
		const expiresAt = new Date(this.clock.now().getTime() + this.ttlMs).toISOString();
		const studentId = actor.role === "student" ? actor.studentId : null;
		await this.db
			.insert(schema.sessions)
			.values({ token, studentId, actor, expiresAt })
			.onConflictDoUpdate({
				target: schema.sessions.token,
				set: { studentId, actor, expiresAt },
			});
	}

	async deleteByStudentId(studentId: string): Promise<void> {
		await this.db.delete(schema.sessions).where(eq(schema.sessions.studentId, studentId));
	}
}
