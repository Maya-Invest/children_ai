import type { PageLoad } from './$types';
import { loadChildPracticeStats } from '$lib/parent-api';
import { readPracticePage } from '$lib/exercise-detail';

export const load: PageLoad = async ({ url, params }) => {
	const after = url.searchParams.get('after');
	return { stats: await readPracticePage(loadChildPracticeStats(params.id, after)), after, backHref: `/parent/children/${params.id}` };
};
