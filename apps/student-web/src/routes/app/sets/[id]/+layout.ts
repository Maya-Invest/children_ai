import { takeSubmission } from '$lib/submission-handoff';
import { loadSet } from '$lib/api';
import { readPracticePage, setDependency } from '$lib/exercise-detail';
import type { LayoutLoad } from './$types';

export const load: LayoutLoad = async ({ params, depends, url, untrack }) => {
	depends(setDependency(params.id));
	const detail = takeSubmission(
		params.id,
		untrack(() => url.pathname),
	);
	if (detail) return { ...detail, revalidateRelease: !detail.set.correctionReleasedAt };
	return { ...(await readPracticePage(loadSet(params.id))), revalidateRelease: false };
};
