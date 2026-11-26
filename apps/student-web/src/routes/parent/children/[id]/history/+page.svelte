<script lang="ts">
	import ExerciseHistory from '$lib/ExerciseHistory.svelte';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();
</script>

<ExerciseHistory history={data.history} after={data.after} basePath={`/parent/children/${encodeURIComponent(data.childId)}`} audience="guardian" />
