import {
	AlreadyGeneratedError,
	GenerationInProgressError,
	AlreadySubmittedError,
	ChildNotLinkedError,
	CorrectionUnavailableError,
	DomainError,
	EmptySubmissionError,
	ExerciseSetNotFoundError,
	GuardianCannotGenerateError,
	SetNotSubmittedError,
	StudentOnlyActionError,
	UnknownAccessCodeError,
	DAILY_PRACTICE_MAX_MINUTES,
	DAILY_PRACTICE_MIN_MINUTES,
	displaySubjectLabel,
	displayGrade,
	exerciseTrack,
	formatStudentAccessCode,
	generateStudentAccessCode,
	hashStudentAccessCode,
	hasStarted,
	isCompleteStudentAccessCode,
	normalizeAnswer,
	NothingToPracticeError,
	PRACTICE_PLAN_VERSION,
	plannedQuestionCount,
	planningDateKey,
	presentExerciseSet,
	scoreExerciseSet,
	snapshotFingerprint,
	withSessionSummary,
	studentAccessCodeHint,
	type ExerciseFacts,
	practiceTotals, fraction, STATS_PAGE_SIZE,
	type Clock,
	type EdayaContextPort,
	type ExerciseAudience,
	type ExerciseGeneratorPort,
	type ExerciseSet,
	type ExerciseSetRepository,
	type GuardianActor,
	type GuardianChild,
	type GuardianChildrenPort,
	type GuardianChildrenListing,
	type GuardianPrincipal,
	type IdGenerator,
	type IssuedStudentAccessCode,
	type LearnerAcademicSnapshot,
	type LearnerContextQuery,
	type PracticeFocus,
	type PracticeFocusPort,
	type PracticeIntent,
	type PracticeSessionPlan,
	type PracticeSettings,
	type PracticeTrackKind,
	type PracticeTrackItem,
	type PracticeTrackPlan,
	type PracticePlanRepository,
	type PracticeSettingsRepository,
	type SessionActor,
	type SnapshotCheck,
	type SnapshotRepository,
	type StudentAccessCode,
	type StudentAccessCodeRepository,
	type StudentActor,
	type StudentAnswer,
	type StudentSessionPort,
	demoFamilyListing,
	demoGuardianActor,
	demoStudentActor,
	isDemoGuardian,
	isDemoIssuedAccess,
	isPracticeIntent,
	learnerQueryForIssuedCode,
} from "@edaya-spark/domain";
import { HISTORY_PAGE_SIZE, historyCursor, historyPosition } from "./exercise-history.ts";

export type AppPorts = {
	edaya: EdayaContextPort;
	focus: PracticeFocusPort;
	generator: ExerciseGeneratorPort;
	snapshots: SnapshotRepository;
	sets: ExerciseSetRepository;
	plans: PracticePlanRepository;
	practiceSettings: PracticeSettingsRepository;
	children: GuardianChildrenPort;
	codes: StudentAccessCodeRepository;
	studentSessions: StudentSessionPort;
	clock: Clock;
	ids: IdGenerator;
	syncDebounceMs?: number;
};

const DEFAULT_SYNC_DEBOUNCE_MS = 5 * 60 * 1000;

export type GuardianChildView = GuardianChild & {
	accessCode: { hint: string } | null;
};

export class EdayaSparkApp {
	private readonly guardianRequests = new WeakMap<GuardianActor, GuardianChildrenListing>();
	private readonly pulls = new Map<string, Promise<LearnerAcademicSnapshot>>();

	constructor(private readonly ports: AppPorts) {}

	async resolveGuardian(principal: GuardianPrincipal): Promise<GuardianActor> {
		return this.withGuardianRequest(principal, async guardian => guardian);
	}

	/** Use one fresh relationship lookup for the lifetime of this authenticated HTTP request. */
	async withGuardianRequest<T>(principal: GuardianPrincipal, handle: (guardian: GuardianActor) => Promise<T>): Promise<T> {
		const listing = await this.ports.children.listChildren({
			subjectId: principal.subjectId,
			email: principal.email,
		});
		const guardian: GuardianActor = {
			role: "guardian",
			subjectId: principal.subjectId,
			schoolId: listing.schoolId,
			displayName:
				principal.displayName
				|| listing.displayName
				|| principal.email
				|| "Parent",
		};
		this.guardianRequests.set(guardian, listing);
		try {
			return await handle(guardian);
		} finally {
			this.guardianRequests.delete(guardian);
		}
	}

	async listChildren(guardian: GuardianActor): Promise<{
		schoolId: string;
		displayName: string;
		children: GuardianChildView[];
	}> {
		const listing = await this.guardianListing(guardian);
		const children: GuardianChildView[] = [];
		for (const child of listing.children) {
			const active = await this.ports.codes.getActiveByStudentId(child.studentId);
			children.push({
				...child,
				accessCode: active ? { hint: active.displayHint } : null,
			});
		}
		return {
			schoolId: listing.schoolId,
			displayName: listing.displayName || guardian.displayName,
			children,
		};
	}

	async issueAccessCode(
		guardian: GuardianActor,
		studentId: string,
	): Promise<IssuedStudentAccessCode> {
		const child = await this.requireLinkedChild(guardian, studentId);
		const now = this.ports.clock.nowIso();
		const previous = await this.ports.codes.getActiveByStudentId(studentId);
		if (previous) {
			await this.ports.codes.save({ ...previous, revokedAt: now });
			await this.ports.studentSessions.deleteByStudentId(studentId);
		}

		const code = generateStudentAccessCode();
		const record: StudentAccessCode = {
			id: this.ports.ids.next(),
			schoolId: child.schoolId,
			studentId: child.studentId,
			guardianSubjectId: guardian.subjectId,
			codeHash: await hashStudentAccessCode(code),
			displayHint: studentAccessCodeHint(code),
			createdAt: now,
			revokedAt: null,
		};
		await this.ports.codes.save(record);
		return {
			code: formatStudentAccessCode(code),
			hint: record.displayHint,
			studentId: child.studentId,
		};
	}

	async revokeAccessCode(guardian: GuardianActor, studentId: string): Promise<void> {
		await this.requireLinkedChild(guardian, studentId);
		const active = await this.ports.codes.getActiveByStudentId(studentId);
		if (!active) return;
		await this.ports.codes.save({
			...active,
			revokedAt: this.ports.clock.nowIso(),
		});
		await this.ports.studentSessions.deleteByStudentId(studentId);
	}

	async signInStudent(code: string): Promise<StudentActor> {
		if (!isCompleteStudentAccessCode(code)) throw new UnknownAccessCodeError();
		const record = await this.ports.codes.getByHash(await hashStudentAccessCode(code));
		if (!record || record.revokedAt) throw new UnknownAccessCodeError();

		const listing = isDemoIssuedAccess(record.guardianSubjectId)
			? demoFamilyListing(demoGuardianActor())
			: await this.ports.children.listChildren({
				subjectId: record.guardianSubjectId,
			});
		const child =
			listing.children.find((item) => item.studentId === record.studentId)
			?? {
				studentId: record.studentId,
				schoolId: record.schoolId,
				firstName: "Élève",
				lastName: "",
			};

		return {
			role: "student",
			studentId: record.studentId,
			schoolId: record.schoolId,
			guardianSubjectId: record.guardianSubjectId,
			codeId: record.id,
			displayName: `${child.firstName} ${child.lastName}`.trim() || "Élève",
			childFirstName: child.firstName || "Élève",
			sessionKind: "code",
		};
	}

	async signInDemo(): Promise<StudentActor> {
		return demoStudentActor();
	}

	async signInDemoGuardian(): Promise<GuardianActor> {
		return demoGuardianActor();
	}

	async syncSnapshot(
		query: LearnerContextQuery,
		options: { force?: boolean } = {},
	): Promise<LearnerAcademicSnapshot> {
		const scope = await this.snapshotScope(query);
		const previous = await this.ports.snapshots.getCheck(query, scope);
		if (!options.force && previous && this.isWithinDebounce(previous.checkedAt)) return previous.snapshot;
		const key = JSON.stringify([query.schoolId, query.studentId, scope]);
		const pending = this.pulls.get(key);
		if (pending) return pending;
		const pull = this.refreshSnapshot(query, scope, previous);
		this.pulls.set(key, pull);
		try {
			return await pull;
		} finally {
			this.pulls.delete(key);
		}
	}

	private async snapshotScope(query: LearnerContextQuery): Promise<string> {
		// Live checks created before complete entity pagination may describe a partial snapshot.
		return JSON.stringify([query.contextSource === "fixture" ? "fixture" : "live-v2", await this.ports.edaya.cacheScope?.(query), this.ports.focus.packVersion()]);
	}

	private async refreshSnapshot(query: LearnerContextQuery, scope: string, previous: SnapshotCheck | null) {
		const context = await this.ports.edaya.pullLearnerContext(query);
		const packVersion = this.ports.focus.packVersion();
		const fingerprint = snapshotFingerprint(context, packVersion);
		const current = previous?.snapshot ?? await this.ports.snapshots.getCurrent(query);
		const checkedAt = this.ports.clock.nowIso();
		const snapshot = current?.fingerprint === fingerprint ? current : {
			id: this.ports.ids.next(), schoolId: query.schoolId, studentId: query.studentId,
			fingerprint, packVersion, createdAt: checkedAt, context,
		};
		// A rotation or revocation during the fetch invalidates its cache scope.
		if (scope !== await this.snapshotScope(query)) throw new Error("Learner context changed during refresh");
		const committed = await this.ports.snapshots.publishCheck(scope, previous, {
			revision: this.ports.ids.next(), checkedAt, snapshot,
		});
		return committed.snapshot;
	}

	async getHome(
		query: LearnerContextQuery,
		audience: ExerciseAudience = "student",
	): Promise<{
		snapshot: LearnerAcademicSnapshot;
		focus: PracticeFocus | null;
		lessonTitle: string;
		currentSet: ExerciseSet | null;
		history: ExerciseSet[];
		autoReleaseCorrection: boolean;
		focusIntent: PracticeIntent | null;
		planningDate: string;
		exerciseUpgradeAvailable: boolean;
		session: HomeSession;
	}> {
		const now = this.now();
		const snapshot = await this.syncSnapshot(query);
		const plan = await this.resolveDailyPlan(query, snapshot, now);
		const settings = await this.ports.practiceSettings.get(query);
		const history = await this.ports.sets.listByStudentId(query);
		const primary = primaryTrack(plan);
		const tracks = await Promise.all(
			plan.tracks.map((track) => this.presentTrack(snapshot.id, track, audience, history)),
		);
		const revisionSet = tracks.find((track) => track.kind === "revision")?.currentSet ?? null;
		return {
			snapshot,
			focus: primary?.focus ?? null,
			lessonTitle: primary?.lesson.title ?? "",
			currentSet: revisionSet,
			history: history.map((set) => presentExerciseSet(set, audience)),
			autoReleaseCorrection: settings?.autoReleaseCorrection ?? false,
			focusIntent: primary?.focus.intent ?? null,
			planningDate: planningDateKey(now),
			exerciseUpgradeAvailable: isUpgradableSet(revisionSet),
			session: {
				summary: plan.summary,
				totalMinutes: plan.totalMinutes,
				tracks,
			},
		};
	}

	async getHomeOverview(query: LearnerContextQuery, audience: ExerciseAudience = "student") {
		const now = this.now();
		const snapshot = await this.syncSnapshot(query);
		const [plan, settings] = await Promise.all([this.resolveDailyPlan(query, snapshot, now), this.ports.practiceSettings.get(query)]);
		const lessons = plan.tracks.flatMap(track => trackItems(track).map(item => ({ track: track.kind, lessonId: item.lesson.id })));
		const data = await this.ports.sets.practiceWindow(query, { kind: "home", snapshotId: snapshot.id, lessons });
		const tracks = plan.tracks.map(track => presentPlanTrack(track, lessonId => {
			const fact = data.planned.find(f => f.track === track.kind && f.lessonId === lessonId);
			return { currentSet: fact ? homeExercise(fact, audience) : null, canGenerate: track.available && (!fact || fact.upgradable) };
		}));
		const primary = primaryTrack(plan);
		const totals = practiceTotals(data.totals, audience);
		return { snapshot, focus: primary?.focus ?? null, lessonTitle: primary?.lesson.title ?? "",
			focusIntent: primary?.focus.intent ?? null, planningDate: planningDateKey(now),
			currentSet: tracks.find(t => t.kind === "revision")?.currentSet ?? null,
			session: { summary: plan.summary, totalMinutes: plan.totalMinutes, tracks },
			history: data.rows.map(row => homeExercise(row, audience)), practice: totals.practice,
			...(audience === "guardian" ? { releasableCount: totals.eligibleCount } : {}),
			autoReleaseCorrection: settings?.autoReleaseCorrection ?? false };
	}

	async getChildHomeOverview(guardian: GuardianActor, studentId: string) {
		const child = await this.requireLinkedChild(guardian, studentId);
		const [home, code] = await Promise.all([
			this.getHomeOverview(childQuery(guardian, child), "guardian"), this.ports.codes.getActiveByStudentId(child.studentId),
		]);
		return { home, child: { ...child, accessCode: code?.schoolId === child.schoolId ? { hint: code.displayHint } : null } };
	}

	async getPracticeStats(query: LearnerContextQuery, audience: ExerciseAudience, after?: string) {
		const position = historyPosition(query, after, "stats");
		const window = { kind: "stats" as const, after: position && { at: position.generatedAt, id: position.id } };
		const [snapshot, data] = await Promise.all([this.syncSnapshot(query), this.ports.sets.practiceWindow(query, window)]);
		const plan = await this.resolveDailyPlan(query, snapshot, this.now());
		const labels = new Map(plan.tracks.flatMap(track => trackItems(track).map(item => [item.lesson.id, item.lesson] as const)));
		const totals = practiceTotals(data.totals, audience);
		const rows = data.rows.slice(0, STATS_PAGE_SIZE);
		const last = rows.at(-1);
		return { firstName: snapshot.context.student.firstName, grade: displayGrade(snapshot.context.student),
			practice: totals.practice, scoredSeries: totals.scoredSeries, breakdown: { ...totals.breakdown, series: rows.map(row => {
				const lesson = labels.get(row.lessonId);
				return { id: row.id, track: row.track, status: row.status, at: row.activityAt, lessonTitle: lesson?.title ?? null,
					subjectLabel: lesson ? displaySubjectLabel(lesson.subject) || lesson.subject : null,
					scored: Boolean(row.counts.scored), ...fraction(row.counts.correct, row.counts.total) };
			}) }, next: last && data.rows.length > rows.length ? historyCursor(query, { id: last.id, generatedAt: last.activityAt }, "stats") : null };
	}

	async getChildPracticeStats(guardian: GuardianActor, studentId: string, after?: string) {
		const child = await this.requireLinkedChild(guardian, studentId);
		return this.getPracticeStats(childQuery(guardian, child), "guardian", after);
	}

	async releaseChildBatch(guardian: GuardianActor, studentId: string) {
		const child = await this.requireLinkedChild(guardian, studentId);
		return this.ports.sets.releaseEligible(childQuery(guardian, child), this.ports.clock.nowIso());
	}

	async generate(
		actor: SessionActor,
		track: PracticeTrackKind = "revision",
		lessonId?: string,
	): Promise<ExerciseSet> {
		if (actor.role !== "student") throw new GuardianCannotGenerateError();
		const query = learnerRef(actor);
		const snapshot = await this.syncSnapshot(query);
		const plan = await this.resolveDailyPlan(query, snapshot, this.now());
		return this.generatePlanned(query, snapshot, plan, track, lessonId);
	}

	async generateBatch(actor: SessionActor, requests: readonly { track: PracticeTrackKind; lessonId: string }[]) {
		if (actor.role !== "student") throw new GuardianCannotGenerateError();
		if (requests.length > 24) throw new DomainError("INVALID_BATCH", "La sélection contient trop de leçons.");
		const items: {
			track: PracticeTrackKind;
			lessonId: string;
			status: "created" | "existing" | "pending" | "failed";
			setId?: string;
			message?: string;
		}[] = [];
		if (!requests.length) return { items };
		const query = learnerRef(actor);
		const snapshot = await this.syncSnapshot(query);
		const plan = await this.resolveDailyPlan(query, snapshot, this.now());
		const unique = new Map(requests.map((row) => [JSON.stringify([row.track, row.lessonId]), row]));
		for (const row of unique.values()) {
			try {
				const set = await this.generatePlanned(query, snapshot, plan, row.track, row.lessonId);
				items.push({ ...row, status: "created", setId: set.id });
			} catch (error) {
				if (error instanceof AlreadyGeneratedError)
					items.push({ ...row, status: "existing", setId: error.existingSetId });
				else if (error instanceof GenerationInProgressError)
					items.push({ ...row, status: "pending", message: error.message });
				else if (error instanceof DomainError) items.push({ ...row, status: "failed", message: error.message });
				else
					items.push({
						...row,
						status: "failed",
						message: "Impossible de préparer cette série. Réessaie dans un instant.",
					});
			}
		}
		return { items };
	}

	private async generatePlanned(
		query: LearnerContextQuery,
		snapshot: LearnerAcademicSnapshot,
		plan: PracticeSessionPlan,
		track: PracticeTrackKind,
		lessonId?: string,
	) {
		const chosen = plan.tracks.find((item) => item.kind === track);
		const item = trackItem(chosen, lessonId);
		if (!chosen?.available || !item) {
			if (plan.tracks.every((entry) => !entry.available)) throw new NothingToPracticeError();
			throw new DomainError("TRACK_UNAVAILABLE", "Cette piste n'a pas de série à préparer.");
		}
		const plannedIds = trackItems(chosen).map((entry) => entry.lesson.id);
		const claim = {
			schoolId: query.schoolId,
			studentId: query.studentId,
			snapshotId: snapshot.id,
			track,
			lessonId: item.lesson.id,
			owner: crypto.randomUUID(),
		};
		const sets = this.ports.sets;
		if (!(await sets.claimGeneration(claim))) throw new GenerationInProgressError();
		try {
			const existing = await sets.findForGeneration(query, snapshot.id, track, item.lesson.id, plannedIds);
			if (existing && blocksRegeneration(existing, item.lesson.id)) throw new AlreadyGeneratedError(existing.id);
			const generated = await this.ports.generator.generate({
				snapshot,
				lesson: item.lesson,
				focus: item.focus,
				plannedMinutes: item.minutes,
			});
			const set = await sets.commitGeneration(
				claim,
				{ ...generated, track, plannedMinutes: item.minutes },
				existing,
			);
			if (!set) throw new GenerationInProgressError();
			return presentExerciseSet(set, "student");
		} catch (error) {
			await sets.releaseGeneration(claim);
			throw error;
		}
	}

	async listSets(
		query: LearnerContextQuery,
		audience: ExerciseAudience = "student",
	): Promise<ExerciseSet[]> {
		const sets = await this.ports.sets.listByStudentId(query);
		return sets.map((set) => presentExerciseSet(set, audience));
	}

	async getSet(
		query: LearnerContextQuery,
		setId: string,
		audience: ExerciseAudience = "student",
	): Promise<ExerciseSet | null> {
		const set = await this.requireOwnedSet(query, setId);
		return set ? presentExerciseSet(set, audience) : null;
	}

	async getSetDetail(query: LearnerContextQuery, setId: string, audience: ExerciseAudience = "student", child?: GuardianChild) {
		const scope = await this.snapshotScope(query);
		const set = await this.getSet(query, setId, audience);
		if (!set) return null;
		const grade = await this.readDisplayGrade(query, scope, child);
		return { set, grade };
	}

	async getChildSetDetail(guardian: GuardianActor, studentId: string, setId: string) {
		const child = await this.requireLinkedChild(guardian, studentId);
		return this.getSetDetail(childQuery(guardian, child), setId, "guardian", child);
	}

	async getHistoryPage(query: LearnerContextQuery, after?: string, child?: GuardianChild) {
		const scope = await this.snapshotScope(query);
		const position = historyPosition(query, after);
		const [rows, grade] = await Promise.all([
			this.ports.sets.historyPage(query, position, HISTORY_PAGE_SIZE + 1),
			this.readDisplayGrade(query, scope, child),
		]);
		const items = rows.slice(0, HISTORY_PAGE_SIZE);
		const next = rows.length > HISTORY_PAGE_SIZE ? historyCursor(query, items[HISTORY_PAGE_SIZE - 1]!) : null;
		return { items, next, grade };
	}

	async getChildHistoryPage(guardian: GuardianActor, studentId: string, after?: string) {
		const child = await this.requireLinkedChild(guardian, studentId);
		const page = await this.getHistoryPage(childQuery(guardian, child), after, child);
		return { ...page, firstName: child.firstName };
	}

	private async readDisplayGrade(query: LearnerContextQuery, scope: string, child?: GuardianChild) {
		if (child?.classLabel || child?.gradeLevel) return displayGrade(child);
		const grade = await this.ports.snapshots.getCurrentGrade(query, scope);
		if (grade) return grade;
		// An older installation or a rotated integration may have no snapshot in this scope yet.
		const snapshot = await this.syncSnapshot(query);
		return displayGrade(snapshot.context.student);
	}

	async submitSet(
		actor: SessionActor,
		setId: string,
		answers: StudentAnswer[],
	): Promise<ExerciseSet> {
		if (actor.role !== "student") throw new StudentOnlyActionError();
		const query = learnerRef(actor);
		const set = await this.requireOwnedSet(query, setId);
		if (!set) throw new ExerciseSetNotFoundError();
		if (set.submittedAt) throw new AlreadySubmittedError();

		const submittedAnswers = set.questions.map((question) => ({
			questionId: question.id,
			value: answers.find((answer) => answer.questionId === question.id)?.value ?? "",
		}));
		if (!submittedAnswers.some((answer) => Boolean(normalizeAnswer(answer.value)))) {
			throw new EmptySubmissionError();
		}
		if (
			!set.questions.every((question) =>
				Boolean(normalizeAnswer(question.expectedAnswer ?? ""))
			)
		) {
			throw new CorrectionUnavailableError();
		}

		const now = this.ports.clock.nowIso();
		const settings = await this.ports.practiceSettings.get(query);
		const submitted: ExerciseSet = {
			...set,
			answers: submittedAnswers,
			submittedAt: now,
			score: scoreExerciseSet(set, submittedAnswers),
			correctionReleasedAt: settings?.autoReleaseCorrection
				? now
				: set.correctionReleasedAt ?? null,
		};
		await this.ports.sets.save(submitted);
		return presentExerciseSet(submitted, "student");
	}

	async saveSetProgress(
		actor: SessionActor,
		setId: string,
		answers: StudentAnswer[],
	): Promise<ExerciseSet> {
		if (actor.role !== "student") throw new StudentOnlyActionError();
		const query = learnerRef(actor);
		const set = await this.requireOwnedSet(query, setId);
		if (!set) throw new ExerciseSetNotFoundError();
		if (set.submittedAt) throw new AlreadySubmittedError();

		const incoming = new Map(answers.map((answer) => [answer.questionId, answer.value]));
		const existing = new Map((set.answers ?? []).map((answer) => [answer.questionId, answer.value]));
		const saved: ExerciseSet = {
			...set,
			answers: set.questions.map((question) => ({
				questionId: question.id,
				value: incoming.has(question.id)
					? (incoming.get(question.id) ?? "")
					: (existing.get(question.id) ?? ""),
			})),
		};
		await this.ports.sets.save(saved);
		return presentExerciseSet(saved, "student");
	}

	async releaseCorrection(
		guardian: GuardianActor,
		studentId: string,
		setId?: string,
	): Promise<ExerciseSet> {
		const child = await this.requireLinkedChild(guardian, studentId);
		const query = { schoolId: child.schoolId, studentId: child.studentId };
		const set = setId
			? await this.requireOwnedSet(query, setId)
			: await this.currentSetFor(query);
		if (!set) throw new ExerciseSetNotFoundError();
		if (!set.submittedAt) throw new SetNotSubmittedError();
		if (!(set.answers ?? []).some((answer) => Boolean(normalizeAnswer(answer.value)))) {
			throw new EmptySubmissionError();
		}
		if (
			!set.questions.every((question) =>
				Boolean(normalizeAnswer(question.expectedAnswer ?? ""))
			)
		) {
			throw new CorrectionUnavailableError();
		}
		if (set.correctionReleasedAt) {
			return presentExerciseSet(set, "guardian");
		}
		const released: ExerciseSet = {
			...set,
			correctionReleasedAt: this.ports.clock.nowIso(),
		};
		await this.ports.sets.save(released);
		return presentExerciseSet(released, "guardian");
	}

	async updatePracticeSettings(
		guardian: GuardianActor,
		studentId: string,
		patch: {
			autoReleaseCorrection?: boolean;
			focusIntent?: PracticeIntent;
		},
	): Promise<PracticeSettings> {
		if (patch.focusIntent !== undefined && !isPracticeIntent(patch.focusIntent)) {
			throw new DomainError("INVALID_PRACTICE_INTENT", "Ce choix de focus n'est pas reconnu.");
		}
		const child = await this.requireLinkedChild(guardian, studentId);
		const query = { schoolId: child.schoolId, studentId: child.studentId };
		const current = await this.ports.practiceSettings.get(query);
		const autoReleaseCorrection = patch.autoReleaseCorrection ?? current?.autoReleaseCorrection ?? false;
		const settings: PracticeSettings = {
			schoolId: child.schoolId,
			studentId: child.studentId,
			autoReleaseCorrection,
			focusIntent: patch.focusIntent ?? current?.focusIntent,
		};
		await this.ports.practiceSettings.save(settings);
		if (patch.autoReleaseCorrection === true) {
			const current = await this.currentSetFor(query);
			const hasAnswer = (current?.answers ?? []).some((answer) =>
				Boolean(normalizeAnswer(answer.value))
			);
			const hasCorrection = Boolean(
				current?.questions.every((question) =>
					Boolean(normalizeAnswer(question.expectedAnswer ?? ""))
				),
			);
			if (
				current?.submittedAt
				&& hasAnswer
				&& hasCorrection
				&& !current.correctionReleasedAt
			) {
				await this.ports.sets.save({
					...current,
					correctionReleasedAt: this.ports.clock.nowIso(),
				});
			}
		}
		return settings;
	}

	async syncLinkedSnapshots(): Promise<{ studentId: string; snapshotId: string }[]> {
		const learners = await this.ports.codes.listActiveLearners();
		const results: { studentId: string; snapshotId: string }[] = [];
		for (const learner of learners) {
			const snapshot = await this.syncSnapshot(learner, { force: true });
			results.push({ studentId: learner.studentId, snapshotId: snapshot.id });
		}
		return results;
	}

	private async resolveDailyPlan(
		query: LearnerContextQuery,
		snapshot: LearnerAcademicSnapshot,
		now: Date,
	): Promise<PracticeSessionPlan> {
		const planningDate = planningDateKey(now);
		const stored = await this.ports.plans.get(query, planningDate);
		const promptVersion = this.ports.focus.promptVersion();
		const samePrompt = promptVersion === "" || stored?.promptVersion === promptVersion;
		if (stored?.planVersion === PRACTICE_PLAN_VERSION && samePrompt) return withSessionSummary(stored);
		const plan = await this.ports.focus.plan({
			snapshot,
			now,
			sessionMinutes: {
				min: DAILY_PRACTICE_MIN_MINUTES,
				max: DAILY_PRACTICE_MAX_MINUTES,
			},
		});
		await this.ports.plans.save(query, planningDate, plan);
		return plan;
	}

	private now(): Date {
		const now = new Date(this.ports.clock.nowIso());
		return Number.isNaN(now.getTime()) ? new Date() : now;
	}

	private async presentTrack(
		snapshotId: string,
		track: PracticeTrackPlan,
		audience: ExerciseAudience,
		sets: ExerciseSet[],
	): Promise<HomeTrack> {
		return presentPlanTrack(track, (lessonId) => {
			const stored = sets.find(set => set.snapshotId === snapshotId && exerciseTrack(set) === track.kind && set.lessonId === lessonId) ?? null;
			const current = shownSet(stored, lessonId);
			return { canGenerate: track.available && (stored === null || !blocksRegeneration(stored, lessonId)),
				currentSet: current ? presentExerciseSet(current, audience) : null };
		});
	}

	private async requireOwnedSet(
		query: LearnerContextQuery,
		setId: string,
	): Promise<ExerciseSet | null> {
		const set = await this.ports.sets.getById(setId, query);
		if (
			!set
			|| set.studentId !== query.studentId
			|| set.schoolId !== query.schoolId
		) {
			return null;
		}
		return set;
	}

	private async currentSetFor(query: LearnerContextQuery): Promise<ExerciseSet | null> {
		const snapshot = await this.syncSnapshot(query);
		return this.ports.sets.findBySnapshotId(snapshot.id);
	}

	private async guardianListing(guardian: GuardianActor) {
		if (isDemoGuardian(guardian)) return demoFamilyListing(guardian);
		return this.guardianRequests.get(guardian) ?? this.ports.children.listChildren({ subjectId: guardian.subjectId });
	}

	private async requireLinkedChild(
		guardian: GuardianActor,
		studentId: string,
	): Promise<GuardianChild> {
		const listing = await this.guardianListing(guardian);
		const child = listing.children.find((item) => item.studentId === studentId);
		if (!child) throw new ChildNotLinkedError();
		return child;
	}

	private isWithinDebounce(createdAt: string): boolean {
		const debounceMs = this.ports.syncDebounceMs ?? DEFAULT_SYNC_DEBOUNCE_MS;
		if (debounceMs <= 0) return false;
		const created = Date.parse(createdAt);
		const now = Date.parse(this.ports.clock.nowIso());
		if (Number.isNaN(created) || Number.isNaN(now)) return false;
		return now >= created && now - created < debounceMs;
	}
}

export type HomeTrackItem = {
	lessonId: string;
	lessonTitle: string;
	subjectLabel: string | null;
	minutes: number;
	assessmentLabel: string | null;
	questionTarget: number;
	canGenerate: boolean;
	currentSet: ExerciseSet | null;
};

export type HomeTrack = {
	kind: PracticeTrackKind;
	minutes: number;
	available: boolean;
	lessonTitle: string | null;
	subjectLabel: string | null;
	assessmentLabel: string | null;
	currentSet: ExerciseSet | null;
	questionTarget: number;
	canGenerate: boolean;
	items: HomeTrackItem[];
};

export type HomeSession = {
	summary: string;
	totalMinutes: number;
	tracks: HomeTrack[];
};

function trackItems(track: PracticeTrackPlan): PracticeTrackItem[] {
	if (track.items.length > 0) return track.items;
	if (!track.focus || !track.lesson) return [];
	return [{
		minutes: track.minutes,
		focus: track.focus,
		lesson: track.lesson,
		assessmentLabel: track.assessmentLabel,
	}];
}

function trackItem(
	track: PracticeTrackPlan | undefined,
	lessonId: string | undefined,
): PracticeTrackItem | undefined {
	const items = track ? trackItems(track) : [];
	if (!lessonId) return items[0];
	return items.find((item) => item.lesson.id === lessonId);
}

function primaryTrack(plan: PracticeSessionPlan): (PracticeTrackPlan & {
	focus: PracticeFocus;
	lesson: NonNullable<PracticeTrackPlan["lesson"]>;
}) | null {
	const chosen = plan.tracks.find((track) => track.available && track.focus && track.lesson);
	if (!chosen?.focus || !chosen.lesson) return null;
	return { ...chosen, focus: chosen.focus, lesson: chosen.lesson };
}

export function learnerRef(actor: StudentActor): LearnerContextQuery {
	return learnerQueryForIssuedCode(actor);
}

function childQuery(guardian: GuardianActor, child: GuardianChild): LearnerContextQuery {
	return {
		schoolId: child.schoolId,
		studentId: child.studentId,
		...(isDemoGuardian(guardian) ? { contextSource: "fixture" as const } : {}),
	};
}

function isUpgradableSet(set: ExerciseSet | null): boolean {
	return Boolean(
		set
		&& !set.submittedAt
		&& set.questions.every((question) => !question.expectedAnswer),
	);
}

function blocksRegeneration(existing: ExerciseSet, lessonId: string): boolean {
	if (isUpgradableSet(existing)) return false;
	if (!existing.submittedAt && existing.lessonId !== lessonId && !hasStarted(existing)) return false;
	return true;
}

function shownSet(stored: ExerciseSet | null, lessonId: string): ExerciseSet | null {
	if (!stored || !lessonId) return stored;
	if (stored.submittedAt || stored.lessonId === lessonId || hasStarted(stored)) return stored;
	return null;
}


function presentPlanTrack<T>(track: PracticeTrackPlan, forLesson: (lessonId: string) => { currentSet: T | null; canGenerate: boolean }) {
		const items = trackItems(track).map(item => {
			return {
				lessonId: item.lesson.id,
				lessonTitle: item.lesson.title,
				subjectLabel: displaySubjectLabel(item.lesson.subject) || item.lesson.subject,
				minutes: item.minutes,
				assessmentLabel: item.assessmentLabel,
				questionTarget: plannedQuestionCount(item.focus.proposals),
				...forLesson(item.lesson.id),
			};
		});
		const first = items[0];
		return {
			kind: track.kind,
			minutes: track.minutes,
			available: track.available,
			lessonTitle: first?.lessonTitle ?? null,
			subjectLabel: first?.subjectLabel ?? null,
			assessmentLabel: track.assessmentLabel ?? first?.assessmentLabel ?? null,
			currentSet: first?.currentSet ?? null,
			questionTarget: first?.questionTarget ?? 0,
			canGenerate: items.some((item) => item.canGenerate),
			items,
		};
}

function homeExercise(fact: ExerciseFacts, audience: ExerciseAudience) {
	return { id: fact.id, lessonId: fact.lessonId, track: fact.track, generatedAt: fact.generatedAt,
		status: fact.status, questionCount: fact.questionCount, plannedMinutes: fact.plannedMinutes,
		hasCorrection: fact.hasCorrection && (audience === "guardian" || fact.status === "released"),
		canRelease: audience === "guardian" && Boolean(fact.counts.eligible) };
}
