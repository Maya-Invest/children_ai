<script lang="ts">
	import { invalidate } from '$app/navigation';
	import { page } from '$app/state';
	import FollowHome from '$lib/FollowHome.svelte';
	import HomeGate from '$lib/HomeGate.svelte';
	import HomeView from '$lib/HomeView.svelte';
	import { loadChildSet, parentHomeDependency, releaseChildBatch, releaseChildCorrection, updateChildPracticeSettings } from '$lib/parent-api';
	import type { GuardianChildView, HomePayload } from '$lib/types';

	let { data, children: route }: {
		data: { home: Promise<HomePayload & { child: GuardianChildView }> };
		children: import('svelte').Snippet;
	} = $props();
	let releaseError = $state<{ studentId: string; message: string } | null>(null);

	async function toggleAutoRelease(home: HomePayload & { child: GuardianChildView }, checked: boolean) {
		await updateChildPracticeSettings(home.child.studentId, { autoReleaseCorrection: checked });
		await invalidate(parentHomeDependency(home.child.studentId));
	}

	async function releaseSets(studentId: string, setId?: string) {
		releaseError = null;
		try {
			if (setId) {
				await releaseChildCorrection(studentId, setId);
			} else {
				let batch;
				do { batch = await releaseChildBatch(studentId); } while (batch.remaining > 0 && batch.released > 0);
			}
		} catch (caught) {
			releaseError = { studentId, message: caught instanceof Error ? caught.message : 'Impossible d’ouvrir le corrigé.' };
		} finally {
			await invalidate(parentHomeDependency(studentId));
		}
	}
</script>

<p class="mb-4">
	<a class="text-sm font-bold text-forest" href="/parent">← Mes enfants</a>
</p>

{#if releaseError && releaseError.studentId === page.params.id}
	<p class="mb-4 font-bold text-clay" role="alert">{releaseError.message}</p>
{/if}

<HomeGate
	home={data.home}
	title="Préparation de la séance"
	detail="Le programme du jour est en cours de lecture."
>
	{#snippet children(home)}
		<HomeView
			{home}
			historyHref={`/parent/children/${home.child.studentId}/history`}
			resultsLink={`/parent/children/${home.child.studentId}/stats`}
			setHref={(setId) => `/parent/children/${home.child.studentId}/corriges/${setId}`}
			readSet={(id) => loadChildSet(home.child.studentId, id)}
			onReleaseCorrection={(setId) => releaseSets(home.child.studentId, setId)}
			onReleaseAll={() => releaseSets(home.child.studentId)}
			onToggleAutoRelease={(checked) => toggleAutoRelease(home, checked)}
		/>
		<FollowHome {home}>
			{@render route()}
		</FollowHome>
	{/snippet}
</HomeGate>
