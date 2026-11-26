import { loadHome, studentHomeDependency } from '$lib/api';
import type { LayoutLoad } from './$types';

export const load: LayoutLoad = ({ depends }) => {
	depends(studentHomeDependency);
	return { home: loadHome() };
};
