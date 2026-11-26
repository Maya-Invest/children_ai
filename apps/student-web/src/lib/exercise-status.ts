import type { ExerciseHistoryRow } from './types';

export type ExerciseStatusAudience = 'guardian' | 'student';

type StatusSet = {
	submittedAt?: string;
	correctionReleasedAt?: string | null;
	answers?: { value: string }[];
};

export function exerciseStatusLabel(
	set: StatusSet | Pick<ExerciseHistoryRow, 'status'>,
	options: {
		audience: ExerciseStatusAudience;
		firstName: string;
		archived?: boolean;
	},
): string {
	if (options.archived) return 'Archivé';
	const status = 'status' in set ? set.status : set.submittedAt
		? (set.correctionReleasedAt ? 'released' : 'submitted')
		: (set.answers ?? []).some(answer => answer.value.trim().length > 0) ? 'started' : 'new';
	if (status === 'started') return 'En cours';
	if (status === 'new') {
		return options.audience === 'guardian'
			? `${options.firstName} n’a pas encore répondu`
			: 'Pas débuté';
	}
	if (status === 'submitted') {
		return options.audience === 'guardian' ? 'Corrigé à rendre disponible' : 'En attente du corrigé';
	}
	return 'Corrigé ouvert';
}

/** Bouton de la vue élève pour chaque état de série. */
export function studentExerciseButtonLabel(
	set: StatusSet | Pick<ExerciseHistoryRow, 'status'>,
	archived = false,
): 'Répondre' | 'Voir mes réponses' | 'Voir la correction' {
	if (archived || ('status' in set ? set.status === 'released' : set.correctionReleasedAt)) return 'Voir la correction';
	if ('status' in set ? set.status === 'submitted' : set.submittedAt) return 'Voir mes réponses';
	return 'Répondre';
}
