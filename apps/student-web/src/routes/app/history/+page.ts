import type { PageLoad } from './$types';
import { loadExerciseHistory } from '$lib/api';
import { readPracticePage } from '$lib/exercise-detail';

export const load: PageLoad = async ({ url }) => {
	const after = url.searchParams.get('after');
	return { history: await readPracticePage(loadExerciseHistory(after)), after };
};
