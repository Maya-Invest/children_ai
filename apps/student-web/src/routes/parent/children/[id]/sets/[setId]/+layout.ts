import { readPracticePage } from '$lib/exercise-detail';
import { loadChildSet } from '$lib/parent-api';
import type { LayoutLoad } from './$types';

export const load: LayoutLoad = ({ params }) => {
	return readPracticePage(loadChildSet(params.id, params.setId));
};
