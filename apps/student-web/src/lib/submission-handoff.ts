import { getToken } from './session';
import type { ExerciseSetDetail } from './types';

// Only the navigation triggered by a successful submission may consume this value.
let pending: { token: string; detail: ExerciseSetDetail } | undefined;
export function handoffSubmission(token: string, detail: ExerciseSetDetail) {
	const entry = { token, detail };
	pending = entry;
	return () => {
		if (pending === entry) pending = undefined;
	};
}
export function takeSubmission(id: string, path: string) {
	const entry = pending;
	if (
		!entry ||
		entry.token !== getToken() ||
		entry.detail.set.id !== id ||
		!entry.detail.set.submittedAt ||
		path.replace(/\/$/, '') !== `/app/sets/${encodeURIComponent(id)}`
	)
		return undefined;
	pending = undefined;
	return entry.detail;
}
