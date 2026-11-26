import type { PageLoad } from './$types';
import { loadChildHistory } from '$lib/parent-api';
import { readPracticePage } from '$lib/exercise-detail';

export const load: PageLoad = async ({ url, params }) => {
	const after = url.searchParams.get('after');
	return { history: await readPracticePage(loadChildHistory(params.id, after)), after, childId: params.id };
};
