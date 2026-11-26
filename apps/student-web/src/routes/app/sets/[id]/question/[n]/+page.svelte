<script lang="ts">
	import { page } from '$app/state';
	import SetQuestion from '$lib/SetQuestion.svelte';
	import type { ExerciseSetDetail } from '$lib/types';

	let { data }: { data: ExerciseSetDetail } = $props();
	let questionNumber = $derived(page.state.questionNumber ?? Number(page.params.n));
</script>

<SetQuestion set={data.set} grade={data.grade} {questionNumber} />
