import { error } from '@sveltejs/kit';

export function setDependency(id: string) {
	return `spark:set/${encodeURIComponent(id)}` as const;
}

export async function readPracticePage<T>(read: Promise<T>) {
	try {
		return await read;
	} catch (cause) {
		const status = (cause as { status?: number } | null)?.status;
		if (status === 400) error(400, 'Cette page est invalide.');
		if (status === 404) error(404, 'Série introuvable');
		if (status === 401 || status === 403) error(status, 'Accès à cette page refusé.');
		throw cause;
	}
}
