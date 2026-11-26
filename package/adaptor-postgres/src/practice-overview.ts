import { and, asc, desc, eq, isNull, sql } from "drizzle-orm";
import { CORRECTION_BATCH_SIZE, RECENT_PRACTICE_LIMIT, STATS_PAGE_SIZE, countFields, exerciseFacts,
	type ExerciseSet, type LearnerContextQuery, type PracticeWindow, type TrackCounts } from "@edaya-spark/domain";
import type { SparkDb } from "./repositories.ts";
import { exerciseSets as sets } from "./schema.ts";

type Transaction = Parameters<Parameters<SparkDb["transaction"]>[0]>[0];
const scope = (learner: LearnerContextQuery) => and(eq(sets.schoolId, learner.schoolId), eq(sets.studentId, learner.studentId));
export function storedFacts(set: ExerciseSet) {
	return { ...exerciseFacts(set), revision: crypto.randomUUID() };
}

async function repairBatch(tx: Transaction, learner?: LearnerContextQuery) {
	const rows = await tx.select({ id: sets.id, payload: sets.payload }).from(sets)
		.where(and(isNull(sets.facts), learner && scope(learner))).orderBy(asc(sets.id)).limit(64).for("update");
	if (!rows.length) return 0;
	const updates = rows.map(row => ({ id: row.id, facts: storedFacts(row.payload) }));
	await tx.execute(sql`update exercise_sets s set practice_facts = batch.facts from
		jsonb_to_recordset(${JSON.stringify(updates)}::jsonb) as batch(id text, facts jsonb) where s.id=batch.id`);
	return rows.length;
}

/** Each batch commits independently so the migration can resume after interruption. */
export async function backfillPracticeFacts(db: SparkDb) {
	while (await db.transaction(tx => repairBatch(tx)) === 64) { /* continue from the partial index */ }
}

async function withLearnerFacts<T>(db: SparkDb, learner: LearnerContextQuery, work: (tx: Transaction) => Promise<T>): Promise<T> {
	for (let attempt = 0; ; attempt++) {
		try {
			return await db.transaction(async tx => {
				// Older API instances can still modify a set during a rolling deployment.
				while (await repairBatch(tx, learner) === 64) { /* repair the learner's remaining legacy rows */ }
				return work(tx);
			}, { isolationLevel: "repeatable read" });
		} catch (error) {
			const cause = error as { code?: string; cause?: { code?: string } };
			if ((cause.cause?.code ?? cause.code) !== "40001" || attempt >= 3) throw error;
		}
	}
}

export function readPracticeWindow(db: SparkDb, learner: LearnerContextQuery, window: PracticeWindow) {
	return withLearnerFacts(db, learner, async tx => {
		const track = sql<TrackCounts["track"]>`${sets.facts}->>'track'`;
		const activity = sql<string>`${sets.facts}->>'activityAt'`;
		const totals = await tx.select({ track, lastPracticeAt: sql<string>`max(${activity})`,
			counts: sql<TrackCounts["counts"]>`jsonb_build_object(${sql.join(countFields.map(key =>
				sql`${key}::text, sum((${sets.facts}->'counts'->>${key})::bigint)`), sql`, `)})`,
		}).from(sets).where(scope(learner)).groupBy(sql`${sets.facts}->>'track'`);
		const after = window.kind === "stats" ? window.after : null;
		const rows = await tx.select({ facts: sets.facts }).from(sets)
			.where(and(scope(learner), after ? sql`(${activity}, ${sets.id}) < (${after.at}, ${after.id})` : undefined))
			.orderBy(desc(window.kind === "stats" ? activity : sets.generatedAt), desc(sets.id))
			.limit(window.kind === "stats" ? STATS_PAGE_SIZE + 1 : RECENT_PRACTICE_LIMIT);
		const lesson = sql<string>`${sets.facts}->>'lessonId'`;
		const planned = window.kind === "home" && window.lessons.length
			? await tx.selectDistinctOn([track, lesson], { facts: sets.facts }).from(sets)
				.where(and(scope(learner), eq(sets.snapshotId, window.snapshotId),
					sql`(${track}, ${lesson}) in (${sql.join(window.lessons.map(item => sql`(${item.track}, ${item.lessonId})`), sql`, `)})`))
				.orderBy(track, lesson, desc(sets.generatedAt), desc(sets.id))
			: [];
		return { totals, rows: rows.map(r => r.facts!), planned: planned.map(r => r.facts!) };
	});
}

export function releaseEligibleBatch(db: SparkDb, learner: LearnerContextQuery, at: string) {
	return withLearnerFacts(db, learner, async tx => {
		const eligible = and(scope(learner), sql`(${sets.facts}->'counts'->>'eligible')::int = 1`);
		const rows = await tx.select({ payload: sets.payload }).from(sets).where(eligible)
			.orderBy(asc(sets.id)).limit(CORRECTION_BATCH_SIZE).for("update");
		if (rows.length) {
			const updates = rows.map(({ payload }) => ({ id: payload.id, facts: storedFacts({ ...payload, correctionReleasedAt: at }) }));
			await tx.execute(sql`update exercise_sets s set
				payload = jsonb_set(s.payload, '{correctionReleasedAt}', to_jsonb(${at}::text)), practice_facts = batch.facts
				from jsonb_to_recordset(${JSON.stringify(updates)}::jsonb) as batch(id text, facts jsonb) where s.id=batch.id`);
		}
		const [rest] = await tx.select({ count: sql<number>`count(*)::integer` }).from(sets).where(eligible);
		return { released: rows.length, remaining: rest?.count ?? 0 };
	});
}
