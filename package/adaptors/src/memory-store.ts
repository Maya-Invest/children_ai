import {
	exerciseTrack, CORRECTION_BATCH_SIZE, RECENT_PRACTICE_LIMIT, STATS_PAGE_SIZE, countFields, emptyCounts, exerciseFacts,
	type PracticeWindow, type TrackCounts,
	displayGrade,
	hasStarted,
	historyStatus,
	type ExerciseHistoryPosition,
	learnerQueryForIssuedCode,
	type ExerciseSet,
	type ExerciseSetRepository, type ExerciseGenerationClaim, GENERATION_LEASE_MS,
	type LearnerAcademicSnapshot,
	type LearnerContextQuery,
	type PracticePlanRepository,
	type PracticeSessionPlan,
	type PracticeSettings,
	type PracticeSettingsRepository,
	type PracticeTrackKind,
	type SnapshotCheck,
	type SnapshotRepository,
	type StudentAccessCode,
	type StudentAccessCodeRepository,
} from "@edaya-spark/domain";

export class InMemorySnapshotRepository implements SnapshotRepository {
	private readonly items: LearnerAcademicSnapshot[] = [];

	private readonly checks = new Map<string, SnapshotCheck>();

	async getCheck(query: LearnerContextQuery, scope: string) {
		return this.checks.get(JSON.stringify([query.schoolId, query.studentId, scope])) ?? null;
	}

	async publishCheck(scope: string, previous: SnapshotCheck | null, next: SnapshotCheck) {
		const { schoolId, studentId } = next.snapshot;
		const key = JSON.stringify([schoolId, studentId, scope]);
		const current = this.checks.get(key);
		if (current && current.revision !== previous?.revision) return current;
		this.checks.set(key, next);
		if (!this.items.some(item => item.id === next.snapshot.id)) this.items.push(next.snapshot);
		return next;
	}

	async getCurrent(query: LearnerContextQuery): Promise<LearnerAcademicSnapshot | null> {
		return (
			this.items
				.filter(
					(item) =>
						item.studentId === query.studentId
						&& item.schoolId === query.schoolId,
				)
				.at(-1) ?? null
		);
	}

	async save(snapshot: LearnerAcademicSnapshot): Promise<void> {
		this.items.push(snapshot);
	}

	async getCurrentGrade(query: LearnerContextQuery, scope: string) {
		const check = await this.getCheck(query, scope);
		return check ? displayGrade(check.snapshot.context.student) : null;
	}
}

export class InMemoryExerciseSetRepository implements ExerciseSetRepository {
	private readonly claims = new Map<string, { owner: string; until: number }>();
	private claimKey(claim: ExerciseGenerationClaim) {
		return JSON.stringify([claim.schoolId, claim.studentId, claim.snapshotId, claim.track, claim.lessonId]);
	}
	async claimGeneration(claim: ExerciseGenerationClaim) {
		const key = this.claimKey(claim),
			current = this.claims.get(key);
		if (current && current.until > Date.now()) return false;
		this.claims.set(key, { owner: claim.owner, until: Date.now() + GENERATION_LEASE_MS });
		return true;
	}
	async releaseGeneration(claim: ExerciseGenerationClaim) {
		const key = this.claimKey(claim);
		if (this.claims.get(key)?.owner === claim.owner) this.claims.delete(key);
	}
	async commitGeneration(claim: ExerciseGenerationClaim, generated: ExerciseSet, previous: ExerciseSet | null) {
		const key = this.claimKey(claim),
			held = this.claims.get(key);
		if (!held || held.owner !== claim.owner || held.until <= Date.now()) return null;
		this.claims.delete(key);
		if (previous) {
			const i = this.items.findIndex(
				(row) => row.id === previous.id && row.schoolId === claim.schoolId && row.studentId === claim.studentId,
			);
			const current = this.items[i];
			if (current && JSON.stringify(current) === JSON.stringify(previous)) {
				const replacement = { ...generated, id: previous.id };
				this.items[i] = replacement;
				return replacement;
			}
			if (
				current?.lessonId === claim.lessonId &&
				exerciseTrack(current) === claim.track &&
				current.snapshotId === claim.snapshotId
			)
				return current;
		}
		this.items.push(generated);
		return generated;
	}

	private readonly items: ExerciseSet[] = [];

	async practiceWindow(query: LearnerContextQuery, window: PracticeWindow) {
		const sets = this.items.filter(item => item.schoolId === query.schoolId && item.studentId === query.studentId);
		const facts = sets.map(exerciseFacts);
		const totals = new Map<PracticeTrackKind, TrackCounts>();
		for (const item of facts) {
			const entry = totals.get(item.track) ?? { track: item.track, counts: emptyCounts(), lastPracticeAt: null };
			for (const key of countFields) entry.counts[key] += item.counts[key];
			if (!entry.lastPracticeAt || item.activityAt > entry.lastPracticeAt) entry.lastPracticeAt = item.activityAt;
			totals.set(item.track, entry);
		}
		const newest = (a: string, b: string) => a === b ? 0 : a > b ? -1 : 1;
		const ordered = facts.sort((a, b) => newest(window.kind === "stats" ? a.activityAt : a.generatedAt,
			window.kind === "stats" ? b.activityAt : b.generatedAt) || newest(a.id, b.id));
		if (window.kind === "stats") {
			const after = window.after;
			const rows = after ? ordered.filter(r => r.activityAt < after.at || (r.activityAt === after.at && r.id < after.id)) : ordered;
			return { totals: [...totals.values()], rows: rows.slice(0, STATS_PAGE_SIZE + 1), planned: [] };
		}
		const currentIds = new Set(sets.filter(set => set.snapshotId === window.snapshotId).map(set => set.id));
		const planned = window.lessons.flatMap(lesson => {
			const found = ordered.find(fact => currentIds.has(fact.id) && fact.track === lesson.track && fact.lessonId === lesson.lessonId);
			return found ? [found] : [];
		});
		return { totals: [...totals.values()], rows: ordered.slice(0, RECENT_PRACTICE_LIMIT), planned };
	}

	async releaseEligible(query: LearnerContextQuery, at: string) {
		const ready = this.items.filter(s => s.schoolId === query.schoolId && s.studentId === query.studentId && exerciseFacts(s).counts.eligible);
		ready.sort((a,b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
		const batch = ready.slice(0, CORRECTION_BATCH_SIZE);
		for (const set of batch) set.correctionReleasedAt = at;
		return { released: batch.length, remaining: ready.length - batch.length };
	}

	async historyPage(query: LearnerContextQuery, after: ExerciseHistoryPosition | null, limit: number) {
		function order(a: ExerciseHistoryPosition, b: ExerciseHistoryPosition) {
			const left = a.generatedAt === b.generatedAt ? a.id : a.generatedAt;
			const right = a.generatedAt === b.generatedAt ? b.id : b.generatedAt;
			return left === right ? 0 : left < right ? 1 : -1;
		}
		return this.items.filter(set => set.schoolId === query.schoolId && set.studentId === query.studentId
			&& (!after || order(set, after) > 0))
			.sort(order)
			.slice(0, limit)
			.map(set => ({ id: set.id, generatedAt: set.generatedAt, status: historyStatus(set) }));
	}

	async findForGeneration(
		query: LearnerContextQuery,
		snapshotId: string,
		track: PracticeTrackKind,
		lessonId: string,
		plannedLessonIds: readonly string[],
	) {
		const candidates = this.items.filter((set) =>
			set.schoolId === query.schoolId && set.studentId === query.studentId
			&& set.snapshotId === snapshotId && exerciseTrack(set) === track
		);
		const existing = candidates.find((set) => set.lessonId === lessonId)
			?? candidates.find((set) => !plannedLessonIds.includes(set.lessonId) && !set.submittedAt && !hasStarted(set));
		return existing ? structuredClone(existing) : null;
	}

	async findBySnapshotId(snapshotId: string): Promise<ExerciseSet | null> {
		return this.items.find((item) => item.snapshotId === snapshotId) ?? null;
	}

	async findBySnapshotTrack(
		snapshotId: string,
		track: PracticeTrackKind,
	): Promise<ExerciseSet | null> {
		return latestSet(
			this.items.filter(
				(item) => item.snapshotId === snapshotId && exerciseTrack(item) === track,
			),
		);
	}

	async listByStudentId(query: LearnerContextQuery): Promise<ExerciseSet[]> {
		return this.items.filter(
			(item) =>
				item.studentId === query.studentId && item.schoolId === query.schoolId,
		);
	}

	async getById(id: string, learner?: LearnerContextQuery): Promise<ExerciseSet | null> {
		return this.items.find((item) => item.id === id
			&& (!learner || (item.schoolId === learner.schoolId && item.studentId === learner.studentId))) ?? null;
	}

	async save(set: ExerciseSet): Promise<void> {
		const index = this.items.findIndex((item) => item.id === set.id);
		if (index >= 0) {
			this.items[index] = set;
			return;
		}
		this.items.push(set);
	}
}

export class InMemoryPracticeSettingsRepository implements PracticeSettingsRepository {
	private readonly items = new Map<string, PracticeSettings>();

	async get(query: LearnerContextQuery): Promise<PracticeSettings | null> {
		return this.items.get(practiceKey(query)) ?? null;
	}

	async save(settings: PracticeSettings): Promise<void> {
		this.items.set(practiceKey(settings), settings);
	}
}

function latestSet(sets: ExerciseSet[]): ExerciseSet | null {
	return [...sets].sort((left, right) => right.generatedAt.localeCompare(left.generatedAt))[0] ?? null;
}

function practiceKey(query: { schoolId: string; studentId: string }): string {
	return `${query.schoolId}:${query.studentId}`;
}

export class InMemoryPracticePlanRepository implements PracticePlanRepository {
	private readonly items = new Map<string, PracticeSessionPlan>();

	async get(query: LearnerContextQuery, planningDate: string): Promise<PracticeSessionPlan | null> {
		return this.items.get(planKey(query, planningDate)) ?? null;
	}

	async save(
		query: LearnerContextQuery,
		planningDate: string,
		plan: PracticeSessionPlan,
	): Promise<void> {
		this.items.set(planKey(query, planningDate), plan);
	}
}

function planKey(query: { schoolId: string; studentId: string }, planningDate: string): string {
	return `${query.schoolId}:${query.studentId}:${planningDate}`;
}

export class InMemoryStudentAccessCodeRepository implements StudentAccessCodeRepository {
	private readonly items: StudentAccessCode[] = [];

	async getById(id: string): Promise<StudentAccessCode | null> {
		return this.items.find((item) => item.id === id) ?? null;
	}

	async getByHash(codeHash: string): Promise<StudentAccessCode | null> {
		return this.items.find((item) => item.codeHash === codeHash) ?? null;
	}

	async getActiveByStudentId(studentId: string): Promise<StudentAccessCode | null> {
		return (
			this.items.find((item) => item.studentId === studentId && item.revokedAt === null) ?? null
		);
	}

	async listByStudentId(studentId: string): Promise<StudentAccessCode[]> {
		return this.items.filter((item) => item.studentId === studentId);
	}

	async listActiveLearners(): Promise<LearnerContextQuery[]> {
		return this.items
			.filter((item) => item.revokedAt === null)
			.map((item) => learnerQueryForIssuedCode(item));
	}

	async save(code: StudentAccessCode): Promise<void> {
		const index = this.items.findIndex((item) => item.id === code.id);
		if (index >= 0) {
			this.items[index] = code;
			return;
		}
		this.items.push(code);
	}
}
