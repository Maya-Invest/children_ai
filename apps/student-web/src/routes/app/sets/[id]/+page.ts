import { redirect } from '@sveltejs/kit';
import { corrigeFromPath } from '$lib/corrige-path';
import type { PageLoad } from './$types';

export const load: PageLoad = async ({ parent, params, url }) => {
	const data = await parent();
	if (!data.set.submittedAt && !corrigeFromPath(url.pathname)) redirect(302, `/app/sets/${params.id}/question/1`);
};
