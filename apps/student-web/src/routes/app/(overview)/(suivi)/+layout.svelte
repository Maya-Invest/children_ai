<script lang="ts">
	import { goto, invalidate } from '$app/navigation';
	import FollowHome from '$lib/FollowHome.svelte';
	import HomeGate from '$lib/HomeGate.svelte';
	import HomeView from '$lib/HomeView.svelte';
	import { generateBatch, generateSet, studentHomeDependency } from '$lib/api';
	import { getToken } from '$lib/session';
	import type { HomePayload, PracticeTrackKind } from '$lib/types';
	import { onDestroy } from 'svelte';

	let { data, children: route }: {
		data: { home: Promise<HomePayload> };
		children: import('svelte').Snippet;
	} = $props();
	let active = true;
	onDestroy(() => {
		active = false;
	});

	async function generate(track: PracticeTrackKind, lessonId: string) {
		const session = getToken();
		let setId: string;
		try {
			setId = (await generateSet(track, lessonId)).set.id;
		} catch (error) {
			const replay = error as { code?: string; existingSetId?: string };
			if (replay.code !== 'ALREADY_GENERATED' || !replay.existingSetId) throw error;
			setId = replay.existingSetId;
		}
		if (active && session && getToken() === session) await goto(`/app/sets/${setId}/question/1`);
	}

	async function generateAll(home: HomePayload) {
		const session = getToken();
		const items = home.session.tracks.flatMap((track) =>
			(track.items ?? [])
				.filter((item) => item.canGenerate)
				.map((item) => ({ track: track.kind, lessonId: item.lessonId })),
		);
		if (!active || !session || !items.length) return;
		const current = () => active && getToken() === session;
		let outcomes;
		try {
			outcomes = (await generateBatch(items)).items;
		} catch (error) {
			if (current()) await invalidate(studentHomeDependency).catch(() => {});
			throw error;
		}
		if (!current()) return;
		await invalidate(studentHomeDependency);
		if (!current()) return;
		const unfinished = outcomes.find((row) => row.status === 'pending' || row.status === 'failed');
		if (unfinished) throw new Error(unfinished.message ?? 'Certaines séries doivent être préparées à nouveau.');
	}
</script>

<HomeGate home={data.home}>
	{#snippet children(home)}
		<HomeView {home} onGenerate={generate} onGenerateAll={() => generateAll(home)} />
		<FollowHome {home}>
			{@render route()}
		</FollowHome>
	{/snippet}
</HomeGate>
