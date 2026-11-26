<script lang="ts">
	import ConnectedGrade from '$lib/ConnectedGrade.svelte';
	import type { ExerciseSetDetail } from '$lib/types';
	let { data, children }: { data: ExerciseSetDetail; children: import('svelte').Snippet } = $props();
</script>

<ConnectedGrade grade={data.grade} />
{@render children()}
