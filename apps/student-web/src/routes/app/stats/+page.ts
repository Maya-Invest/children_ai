import type { PageLoad } from './$types';
import { loadPracticeStats } from '$lib/api';
import { readPracticePage } from '$lib/exercise-detail';

export const load: PageLoad = async ({ url }) => {
	const after = url.searchParams.get('after');
	return { stats: await readPracticePage(loadPracticeStats(after)), after, backHref: '/app' };
};
