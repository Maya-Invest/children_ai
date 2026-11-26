import { DomainError, type ExerciseHistoryPosition, type LearnerContextQuery } from "@edaya-spark/domain";

export const HISTORY_PAGE_SIZE = 25;

export function historyCursor(learner: LearnerContextQuery, row: ExerciseHistoryPosition, purpose?: "stats") {
	const value = JSON.stringify([learner.schoolId, learner.studentId, row.generatedAt, row.id, ...(purpose ? [purpose] : [])]);
	return btoa(encodeURIComponent(value)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export function historyPosition(learner: LearnerContextQuery, after?: string, purpose?: "stats"): ExerciseHistoryPosition | null {
	if (after === undefined) return null;
	if (after.length <= 4096 && /^[\w-]+$/.test(after)) {
		try {
			const value = JSON.parse(decodeURIComponent(atob(after.replaceAll("-", "+").replaceAll("_", "/"))));
			if (Array.isArray(value) && value.length === (purpose ? 5 : 4) && value[4] === purpose && value[0] === learner.schoolId && value[1] === learner.studentId
				&& typeof value[2] === "string" && value[2] && typeof value[3] === "string" && value[3]) {
				return { generatedAt: value[2], id: value[3] };
			}
		} catch {
			// Invalid encoding and an invalid position have the same public response.
		}
	}
	throw new DomainError("INVALID_HISTORY_CURSOR", "Cette page de l’historique est invalide.");
}
