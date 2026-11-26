import type { Reroute } from '@sveltejs/kit';

// A hard link to a correction opens the authorized detail. The Home overlay
// still handles in-page clicks and browser Back through shallow navigation.
export const reroute: Reroute = ({ url }) => url.pathname.replace(
	/^(\/app|\/parent\/children\/[^/]+)\/corriges\/([^/]+(?:\/filtre\/[^/]+)?\/?)$/,
	'$1/sets/$2',
);
