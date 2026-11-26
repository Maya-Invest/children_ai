<script lang="ts">
	import { setConnectedGrade } from '$lib/grade-scene.svelte';
	import type { GradeSceneInput } from '$lib/school-scenes';
	import type { HomePayload } from '$lib/types';

	let { home, grade }: { home?: Promise<Pick<HomePayload, 'student'>>; grade?: GradeSceneInput | null } = $props();

	$effect(() => {
		let current = true;
		if (home) {
			void home.then(value => {
				if (current) setConnectedGrade(value.student);
			}, () => {
				if (current) setConnectedGrade(null);
			});
		} else {
			setConnectedGrade(grade ?? null);
		}
		return () => {
			current = false;
			setConnectedGrade(null);
		};
	});
</script>
