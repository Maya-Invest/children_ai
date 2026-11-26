import { presentExerciseSet } from "./present-set.ts";
import { normalizeAnswer } from "./score-set.ts";
import { exerciseTrack, hasStarted, historyStatus, type ExerciseSet, type PracticeTrackKind } from "./types.ts";

export const countFields = [
	"series", "submitted", "pending", "eligible", "workedStudent", "workedGuardian", "openQuestions",
	"scored", "correct", "total", "mcqCorrect", "mcqTotal", "writtenCorrect", "writtenTotal",
] as const;
export type PracticeCounts = Record<typeof countFields[number], number>;
export type TrackCounts = { track: PracticeTrackKind; counts: PracticeCounts; lastPracticeAt: string | null };

export function emptyCounts(): PracticeCounts {
	return { series: 0, submitted: 0, pending: 0, eligible: 0, workedStudent: 0, workedGuardian: 0,
		openQuestions: 0, scored: 0, correct: 0, total: 0, mcqCorrect: 0, mcqTotal: 0, writtenCorrect: 0, writtenTotal: 0 };
}

/** A private projection. Only the audience-specific display fields cross the API boundary. */
export function exerciseFacts(set: ExerciseSet) {
	const guardian = presentExerciseSet(set, "guardian");
	const status = historyStatus(set);
	const submitted = Boolean(set.submittedAt);
	const released = Boolean(submitted && set.correctionReleasedAt);
	const score = released ? guardian.score : undefined;
	const hasCorrection = set.questions.length > 0 && set.questions.every(q => Boolean(q.expectedAnswer?.trim()));
	const eligible = status === "submitted" && set.questions.length > 0
		&& set.questions.every(q => Boolean(normalizeAnswer(q.expectedAnswer ?? "")))
		&& Boolean(set.answers?.some(a => normalizeAnswer(a.value)));
	const counts = emptyCounts();
	counts.series = 1;
	counts.submitted = Number(submitted);
	counts.pending = Number(status === "submitted");
	counts.eligible = Number(eligible);
	counts.workedStudent = submitted ? score?.total ?? set.questions.length : 0;
	counts.workedGuardian = submitted ? guardian.score?.total ?? set.questions.length : 0;
	counts.openQuestions = submitted ? 0 : set.questions.length;
	if (score) {
		counts.scored = 1;
		counts.correct = score.correct;
		counts.total = score.total;
		for (const question of guardian.questions) {
			if (question.kind === "mcq") {
				counts.mcqTotal++;
				if (question.correct) counts.mcqCorrect++;
			} else {
				counts.writtenTotal++;
				if (question.correct) counts.writtenCorrect++;
			}
		}
	}
	return { id: set.id, lessonId: set.lessonId, generatedAt: set.generatedAt, activityAt: set.submittedAt || set.generatedAt,
		track: exerciseTrack(set), status, questionCount: set.questions.length, plannedMinutes: set.plannedMinutes ?? null,
		hasCorrection, started: hasStarted(set), upgradable: !submitted && set.questions.every(q => !q.expectedAnswer), counts };
}
export type ExerciseFacts = ReturnType<typeof exerciseFacts>;
export type PracticeWindow = { kind: "stats"; after: { at: string; id: string } | null }
	| { kind: "home"; snapshotId: string; lessons: { track: PracticeTrackKind; lessonId: string }[] };
export type PracticeRead = { totals: TrackCounts[]; rows: ExerciseFacts[]; planned: ExerciseFacts[] };
export const RECENT_PRACTICE_LIMIT = 10;
export const STATS_PAGE_SIZE = 25;
export const CORRECTION_BATCH_SIZE = 25;

export function practiceTotals(totals: TrackCounts[], audience: "student" | "guardian") {
	const counts = emptyCounts();
	const byTrack = { revision: fraction(0, 0), homework: fraction(0, 0) };
	let lastPracticeAt: string | null = null;
	for (const entry of totals) {
		for (const key of countFields) counts[key] += entry.counts[key];
		byTrack[entry.track] = fraction(entry.counts.correct, entry.counts.total);
		if (entry.lastPracticeAt && (!lastPracticeAt || entry.lastPracticeAt > lastPracticeAt)) lastPracticeAt = entry.lastPracticeAt;
	}
	const overall = fraction(counts.correct, counts.total);
	return {
		practice: { seriesCount: counts.series, submittedCount: counts.submitted, openCount: counts.series - counts.submitted,
			pendingCorrectionCount: counts.pending, questionsWorked: audience === "guardian" ? counts.workedGuardian : counts.workedStudent,
			questionsOpen: counts.openQuestions, scoredCorrect: counts.correct, scoredTotal: counts.total, successPercent: overall.percent, lastPracticeAt },
		eligibleCount: counts.eligible, scoredSeries: counts.scored,
		breakdown: { hasScored: counts.total > 0, overall, byTrack, byKind: {
			mcq: fraction(counts.mcqCorrect, counts.mcqTotal), written: fraction(counts.writtenCorrect, counts.writtenTotal),
		} },
	};
}

export function fraction(correct: number, total: number) {
	return { correct, total, percent: total > 0 ? Math.round(correct / total * 100) : null };
}
