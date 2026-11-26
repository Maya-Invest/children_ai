<script lang="ts">
	import { invalidate } from '$app/navigation';
	import { setDependency } from '$lib/exercise-detail';
	import SetDraftHost from '$lib/SetDraftHost.svelte';
	import ConnectedGrade from '$lib/ConnectedGrade.svelte';
	import type { ExerciseSetDetail } from '$lib/types';

	let {
		data,
		children,
	}: { data: ExerciseSetDetail & { revalidateRelease?: boolean }; children: import('svelte').Snippet } = $props();
	$effect(() => {
		if (data.revalidateRelease) void invalidate(setDependency(data.set.id)).catch(() => {});
	});
</script>

<ConnectedGrade grade={data.grade} />
{#key data.set.id}
	<SetDraftHost>
		{@render children()}
	</SetDraftHost>
{/key}
