<script lang="ts">
	import StatsView from '$lib/StatsView.svelte';
	import type { PageData } from './$types';
	let { data }: { data: PageData } = $props();
</script>

<StatsView stats={data.stats} backHref={data.backHref} after={data.after} audience="guardian" />
