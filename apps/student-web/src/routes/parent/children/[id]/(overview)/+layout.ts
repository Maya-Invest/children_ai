import { loadParentChild, parentHomeDependency } from '$lib/parent-api';
import type { LayoutLoad } from './$types';

export const load: LayoutLoad = ({ params, depends }) => {
	depends(parentHomeDependency(params.id));
	return { home: loadParentChild(params.id) };
};
