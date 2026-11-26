<script lang="ts">
	import { exerciseStatusLabel } from '$lib/exercise-status';
	import ConnectedGrade from '$lib/ConnectedGrade.svelte';
	import type { ExerciseHistoryPage } from '$lib/types';

	let { history, after, basePath, audience }: {
		history: ExerciseHistoryPage;
		after: string | null;
		basePath: string;
		audience: 'student' | 'guardian';
	} = $props();
</script>

<ConnectedGrade grade={history.grade} />

<p class="mb-4">
	<a class="text-sm font-bold text-forest" href={basePath}>← Retour</a>
</p>

<section class="rounded-[2rem] bg-paper p-6 shadow-card sm:p-10">
	<h1 class="text-3xl font-extrabold">Historique</h1>
	<p class="mt-2 text-ink/70">Consulte l’historique des évaluations passées.</p>

	{#if history.items.length === 0}
		<p class="mt-6 text-ink/60">Aucune évaluation passée pour le moment.</p>
	{:else}
		<ul class="mt-6 space-y-3">
			{#each history.items as set (set.id)}
				<li>
					<a
						class="flex items-center justify-between rounded-2xl bg-cream px-4 py-4 font-bold hover:bg-white"
						href={`${basePath}/sets/${encodeURIComponent(set.id)}`}
					>
						<span>Série du {new Date(set.generatedAt).toLocaleString('fr-CI')}</span>
						<span class="text-forest">
							{exerciseStatusLabel(set, {
								audience,
								firstName: history.firstName ?? '',
							})}
						</span>
					</a>
				</li>
			{/each}
		</ul>
	{/if}
	{#if after || history.next}
		<nav class="mt-6 flex items-center gap-5 text-sm font-bold text-forest" aria-label="Pages de l’historique">
			{#if after}<a href={basePath + '/history'}>Séries les plus récentes</a>{/if}
			{#if history.next}<a href={basePath + '/history?' + new URLSearchParams({ after: history.next })}>Séries suivantes →</a>{/if}
		</nav>
	{/if}
</section>
