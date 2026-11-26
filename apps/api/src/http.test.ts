import { describe, expect, test } from "bun:test";
import { EdayaSparkApp } from "@edaya-spark/app";
import {
	createDemoEdayaContext,
	createSchoolEdayaStack,
	CryptoIdGenerator,
	FIXTURE_LEA_READING,
	FIXTURE_TIMETABLE,
	EmptyGuardianChildrenPort,
	FixtureGuardianChildrenPort,
	InMemoryExerciseSetRepository,
	InMemoryPracticePlanRepository,
	InMemoryPracticeSettingsRepository,
	InMemorySnapshotRepository,
	InMemoryStudentAccessCodeRepository,
	StubPracticeFocus,
	MemorySessionStore,
	StubExerciseGenerator,
} from "@edaya-spark/adaptors";
import { verifyIdentityToken } from "./identity.ts";
import { createTestIdentityKeys, signTestIdentityToken } from "./identity-testing.ts";
import type { GuardianChildrenPort } from "@edaya-spark/domain";
import { createHttpApp, type HttpOptions } from "./http.ts";

const issuer = "http://localhost:9999";
const audience = "http://localhost:9999";

async function createRuntime(
	children: GuardianChildrenPort = new EmptyGuardianChildrenPort(),
	httpOptions: Partial<HttpOptions> = {},
) {
	const ids = new CryptoIdGenerator();
	const demo = createDemoEdayaContext({ palier: "in-memory" });
	const sessions = new MemorySessionStore();
	const app = new EdayaSparkApp({
		edaya: demo.edaya,
		focus: new StubPracticeFocus(),
		generator: new StubExerciseGenerator(ids),
		snapshots: new InMemorySnapshotRepository(),
		sets: new InMemoryExerciseSetRepository(),
		plans: new InMemoryPracticePlanRepository(),
		practiceSettings: new InMemoryPracticeSettingsRepository(),
		codes: new InMemoryStudentAccessCodeRepository(),
		children,
		studentSessions: sessions,
		clock: { nowIso: () => "2026-10-05T18:00:00.000Z" },
		ids,
		syncDebounceMs: 0,
	});
	const keys = await createTestIdentityKeys();
	const http = createHttpApp(app, {
		sessions,
		identity: {
			verifyAccessToken: (token) =>
				verifyIdentityToken(token, { issuer, audience, jwks: keys.jwks }),
		},
		generatorName: "stub",
		palier: httpOptions.palier ?? demo.palier,
		contextMode: httpOptions.contextMode ?? "http",
	});
	return { http, keys };
}

async function parentHeaders(
	keys: Awaited<ReturnType<typeof createTestIdentityKeys>>,
	email = "m.kone@mail.ci",
	sub = "subject-parent",
) {
	const token = await signTestIdentityToken(keys, {
		sub,
		email,
		iss: issuer,
		aud: audience,
	});
	return { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
}

describe("Hono API", () => {
	test("health reports Hono and the stub generator without keys", async () => {
		const { http } = await createRuntime();
		const response = await http.request("http://localhost/health");
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			ok: true,
			framework: "hono",
			generator: "stub",
			palier: "in-memory",
			schoolTenancy: "per-school",
			contextMode: "http",
		});
	});

	test("parent JWT lists live children and never injects Léa", async () => {
		let lookups = 0;
		const live: GuardianChildrenPort = {
			async listChildren() {
				lookups++;
				return {
					schoolId: "school-uuid",
					displayName: "Awa Diallo",
					children: lookups > 1 ? [] : [{
						studentId: "stu-live-1",
						schoolId: "school-uuid",
						firstName: "Kofi",
						lastName: "Mensah",
					}],
				};
			},
		};
		const { http, keys } = await createRuntime(live);
		const headers = await parentHeaders(keys, "awa@mail.ci", "sub-live");
		const children = await http.request("http://localhost/parent/children", { headers });
		expect(children.status).toBe(200);
		const listing = (await children.json()) as {
			children: Array<{ studentId: string }>;
		};
		expect(listing.children.map((child) => child.studentId)).toEqual(["stu-live-1"]);
		expect(listing.children.some((child) => child.studentId === "ci-s1")).toBe(false);
		expect(lookups).toBe(1);
		const revoked = await http.request("http://localhost/parent/children/stu-live-1/overview", { headers });
		expect(revoked.status).toBe(403);
		expect(lookups).toBe(2);
	});

	test("parent JWT with a fixture children port can still issue a student code", async () => {
		const { http, keys } = await createRuntime(new FixtureGuardianChildrenPort());
		const headers = await parentHeaders(keys);

		const children = await http.request("http://localhost/parent/children", { headers });
		expect(children.status).toBe(200);
		const listing = (await children.json()) as {
			children: Array<{ studentId: string; accessCode: null | { hint: string } }>;
		};
		expect(listing.children[0]?.studentId).toBe("ci-s1");
		expect(listing.children[0]?.accessCode).toBeNull();

		const childHome = await http.request("http://localhost/parent/children/ci-s1", { headers });
		expect(childHome.status).toBe(200);
		const childBody = await childHome.json() as {
			lessonTitle: string;
			timetable: unknown[];
			child?: { studentId: string };
		};
		expect(childBody.lessonTitle).toBe(FIXTURE_LEA_READING);
		expect(childBody.child?.studentId).toBe("ci-s1");
		expect(childBody.timetable).toHaveLength(FIXTURE_TIMETABLE.length);
		expect(childBody.timetable[0]).toMatchObject({
			id: FIXTURE_TIMETABLE[0]?.id,
			dayOfWeek: "monday",
			title: FIXTURE_TIMETABLE[0]?.title,
		});

		const issued = await http.request("http://localhost/parent/children/ci-s1/access-codes", {
			method: "POST",
			headers,
		});
		expect(issued.status).toBe(201);
		const body = (await issued.json()) as { code: string; hint: string };
		expect(body.code).toMatch(/^[A-Z0-9]{4}(-[A-Z0-9]{4}){3}$/);

		const studentAuth = await http.request("http://localhost/auth/student-code", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ code: body.code }),
		});
		expect(studentAuth.status).toBe(200);
		const { token, actor } = (await studentAuth.json()) as {
			token: string;
			actor: { schoolId: string; studentId: string; role: string };
		};
		expect(actor.role).toBe("student");
		expect(actor.schoolId).toBe("sch-edaya-ci-cocody");
		expect(actor.studentId).toBe("ci-s1");

		const home = await http.request("http://localhost/home", {
			headers: { Authorization: `Bearer ${token}` },
		});
		expect(home.status).toBe(200);
		const homeBody = (await home.json()) as {
			lessonTitle: string;
			programmeLine?: string;
			subjects?: string[];
			marks: Array<{ subject: string; title: string }>;
			timetable: unknown[];
			attendance?: { presentRate: number };
			student?: { gradeLevel?: { label: string; cycle?: string }; classLabel?: string };
		};
		expect(homeBody.lessonTitle).toBe(FIXTURE_LEA_READING);
		expect(homeBody.student?.gradeLevel).toMatchObject({ label: "6ème", cycle: "Collège" });
		expect(homeBody.student?.classLabel).toBe("6ème 1");
		expect(homeBody.programmeLine).toContain("6ème 1");
		expect(homeBody.programmeLine).toContain("Toutes les matières");
		expect(homeBody.subjects).toEqual(
			expect.arrayContaining(["Mathématiques", "Français", "Physique-Chimie", "Sciences de la Vie et de la Terre", "Anglais"]),
		);
		expect(homeBody.marks.map((mark) => mark.subject)).toEqual(
			expect.arrayContaining(["Mathématiques", "Français", "Sciences de la Vie et de la Terre"]),
		);
		expect(homeBody.attendance?.presentRate).toBe(0.92);
		expect(homeBody.timetable).toHaveLength(FIXTURE_TIMETABLE.length);
		expect(homeBody.timetable[0]).toMatchObject({
			id: FIXTURE_TIMETABLE[0]?.id,
			dayOfWeek: "monday",
			title: FIXTURE_TIMETABLE[0]?.title,
		});
	});

	test("student can generate once then receives ALREADY_GENERATED", async () => {
		const { http, keys } = await createRuntime(new FixtureGuardianChildrenPort());
		const headers = await parentHeaders(keys);
		const issued = await http.request("http://localhost/parent/children/ci-s1/access-codes", {
			method: "POST",
			headers,
		});
		const { code } = (await issued.json()) as { code: string };
		const auth = await http.request("http://localhost/auth/student-code", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ code }),
		});
		const { token } = (await auth.json()) as { token: string };
		const studentHeaders = { Authorization: `Bearer ${token}` };

		const first = await http.request("http://localhost/exercise-sets/generate", {
			method: "POST",
			headers: studentHeaders,
		});
		expect(first.status).toBe(201);

		const second = await http.request("http://localhost/exercise-sets/generate", {
			method: "POST",
			headers: studentHeaders,
		});
		expect(second.status).toBe(409);
		const { set } = await first.json() as { set: { id: string; lessonId: string } };
		expect(await second.json()).toMatchObject({error: "ALREADY_GENERATED", existingSetId: set.id});

		const batch = (items: unknown, headers: HeadersInit = studentHeaders) =>
			http.request("http://localhost/exercise-sets/generate-batch", {
				method: "POST",
				headers,
				body: JSON.stringify({ items }),
			});
		const lesson = {track: "revision", lessonId: set.lessonId};
		const replay = await batch([lesson, lesson]);
		expect(replay.status).toBe(200);
		expect(replay.headers.get("cache-control")).toBe("private, no-store");
		expect(await replay.json()).toEqual({items: [{...lesson, status: "existing", setId: set.id}]});
		expect(await (await batch([])).json()).toEqual({items: []});
		expect((await batch(Array(25).fill(lesson))).status).toBe(400);
		expect((await batch([{...lesson, track: "other"}])).status).toBe(400);
		expect((await batch([lesson], headers)).status).toBe(403);
	});

	test("parent JWT is rejected on student routes and student tokens on parent routes", async () => {
		const { http, keys } = await createRuntime();
		const headers = await parentHeaders(keys);
		const home = await http.request("http://localhost/home", { headers });
		expect(home.status).toBe(403);

		const parent = await http.request("http://localhost/parent/children", {
			headers: { Authorization: "Bearer 00000000-0000-0000-0000-000000000000" },
		});
		expect(parent.status).toBe(401);
	});

	test("http-style empty guardian listing is not filled with demo children", async () => {
		const { http, keys } = await createRuntime(new EmptyGuardianChildrenPort());
		const headers = await parentHeaders(keys, "nobody@mail.ci");
		const children = await http.request("http://localhost/parent/children", { headers });
		expect(children.status).toBe(200);
		const body = (await children.json()) as {
			children: unknown[];
			emptyMessage?: string;
		};
		expect(body.children).toEqual([]);
		expect(body.emptyMessage).toContain("Aucun enfant");
	});

	test("demo parent lists Léa then student enters only with a generated code", async () => {
		const { http, keys } = await createRuntime();
		const demo = await http.request("http://localhost/auth/demo", { method: "POST" });
		expect(demo.status).toBe(200);
		const body = (await demo.json()) as {
			token: string;
			actor: { role: string; sessionKind?: string; studentId?: string };
			guardian?: { token: string; actor: { role: string; sessionKind?: string } };
		};
		expect(body.actor.role).toBe("guardian");
		expect(body.actor.sessionKind).toBe("demo");
		expect(body.actor.studentId).toBeUndefined();
		expect(body.guardian?.actor.role).toBe("guardian");
		const guardianToken = body.guardian?.token ?? body.token;
		const parentHeadersDemo = { Authorization: `Bearer ${guardianToken}` };

		const skipped = await http.request("http://localhost/home", {
			headers: parentHeadersDemo,
		});
		expect(skipped.status).toBe(401);

		const parentDemo = await http.request("http://localhost/parent/children", {
			headers: parentHeadersDemo,
		});
		expect(parentDemo.status).toBe(200);
		const demoListing = (await parentDemo.json()) as {
			children: Array<{ studentId: string }>;
			displayName: string;
		};
		expect(demoListing.displayName).toBe("Sophie Mercier");
		expect(demoListing.children.map((child) => child.studentId)).toEqual(["ci-s1", "ci-s31", "ci-s32", "ci-s33"]);

		const issued = await http.request("http://localhost/parent/children/ci-s1/access-codes", {
			method: "POST",
			headers: { ...parentHeadersDemo, "Content-Type": "application/json" },
		});
		expect(issued.status).toBe(201);
		const { code } = (await issued.json()) as { code: string };

		const studentAuth = await http.request("http://localhost/auth/student-code", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ code }),
		});
		expect(studentAuth.status).toBe(200);
		const { token, actor } = (await studentAuth.json()) as {
			token: string;
			actor: { role: string; studentId: string; sessionKind?: string };
		};
		expect(actor.role).toBe("student");
		expect(actor.studentId).toBe("ci-s1");
		expect(actor.sessionKind).toBe("code");

		const home = await http.request("http://localhost/home", {
			headers: { Authorization: `Bearer ${token}` },
		});
		expect(home.status).toBe(200);
		const homeBody = (await home.json()) as {
			lessonTitle: string;
			programmeLine?: string;
			subjects?: string[];
			timetable: unknown[];
		};
		expect(homeBody.lessonTitle).toBe(FIXTURE_LEA_READING);
		expect(homeBody.programmeLine).toContain("Toutes les matières");
		expect(homeBody.subjects).toEqual(
			expect.arrayContaining(["Mathématiques", "Français"]),
		);
		expect(homeBody.timetable).toHaveLength(FIXTURE_TIMETABLE.length);

		const headers = await parentHeaders(keys);
		const children = await http.request("http://localhost/parent/children", { headers });
		expect(children.status).toBe(200);
		const listing = (await children.json()) as { children: unknown[] };
		expect(listing.children).toEqual([]);
	});

	test("demo-issued student code still loads /home when live EDAYA returns 401", async () => {
		const stack = createSchoolEdayaStack({
			palier: "local",
			contextMode: "http",
			seedDemoSchool: true,
			deriveLocalS2sKey: false,
			edayaApiBaseUrl: "http://localhost:9999",
			apiKey: "s2s_live_dev_edaya_ci_cocody_edaya_spark_key01",
			fetchImpl: async () => new Response("unauthorized", { status: 401 }),
		});
		const ids = new CryptoIdGenerator();
		const sessions = new MemorySessionStore();
		const app = new EdayaSparkApp({
			edaya: stack.edaya,
			focus: new StubPracticeFocus(),
			generator: new StubExerciseGenerator(ids),
			snapshots: new InMemorySnapshotRepository(),
			sets: new InMemoryExerciseSetRepository(),
			plans: new InMemoryPracticePlanRepository(),
			practiceSettings: new InMemoryPracticeSettingsRepository(),
			codes: new InMemoryStudentAccessCodeRepository(),
			children: stack.children,
			studentSessions: sessions,
			clock: { nowIso: () => "2026-10-05T18:00:00.000Z" },
			ids,
			syncDebounceMs: 0,
		});
		const keys = await createTestIdentityKeys();
		const http = createHttpApp(app, {
			sessions,
			identity: {
				verifyAccessToken: (token) =>
					verifyIdentityToken(token, { issuer, audience, jwks: keys.jwks }),
			},
			generatorName: "stub",
			palier: "local",
			contextMode: "http",
		});

		const demo = await http.request("http://localhost/auth/demo", { method: "POST" });
		expect(demo.status).toBe(200);
		const { token: guardianToken } = (await demo.json()) as { token: string };
		const issued = await http.request("http://localhost/parent/children/ci-s1/access-codes", {
			method: "POST",
			headers: {
				Authorization: `Bearer ${guardianToken}`,
				"Content-Type": "application/json",
			},
		});
		expect(issued.status).toBe(201);
		const { code } = (await issued.json()) as { code: string };

		const studentAuth = await http.request("http://localhost/auth/student-code", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ code }),
		});
		expect(studentAuth.status).toBe(200);
		const { token, actor } = (await studentAuth.json()) as {
			token: string;
			actor: { sessionKind?: string };
		};
		expect(actor.sessionKind).toBe("code");

		const home = await http.request("http://localhost/home", {
			headers: { Authorization: `Bearer ${token}` },
		});
		expect(home.status).toBe(200);
		const homeBody = (await home.json()) as { lessonTitle: string };
		expect(homeBody.lessonTitle).toBe(FIXTURE_LEA_READING);
	});

	test("demo login is blocked on palier prod", async () => {
		const { http } = await createRuntime(new EmptyGuardianChildrenPort(), { palier: "prod" });
		const demo = await http.request("http://localhost/auth/demo", { method: "POST" });
		expect(demo.status).toBe(403);
		expect(await demo.json()).toMatchObject({ error: "DEMO_DISABLED" });
	});

	test("student sees the score without the corrigé until the parent releases it", async () => {
		const family = new FixtureGuardianChildrenPort();
		let linked = true;
		const { http, keys } = await createRuntime({
			async listChildren(query) {
				const listing = await family.listChildren(query);
				return linked ? listing : { ...listing, children: listing.children.filter(child => child.studentId !== "ci-s1") };
			},
		});
		const headers = await parentHeaders(keys);
		const issued = await http.request("http://localhost/parent/children/ci-s1/access-codes", {
			method: "POST",
			headers,
		});
		const { code } = (await issued.json()) as { code: string };
		const auth = await http.request("http://localhost/auth/student-code", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ code }),
		});
		const { token } = (await auth.json()) as { token: string };
		const studentHeaders = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };

		const generated = await http.request("http://localhost/exercise-sets/generate", {
			method: "POST",
			headers: studentHeaders,
		});
		expect(generated.status).toBe(201);
		const { set } = (await generated.json()) as {
			set: {
				id: string;
				questions: Array<{ id: string; expectedAnswer?: string; kind: string }>;
			};
		};
		expect(set.questions.some((question) => question.kind === "mcq")).toBe(true);
		expect(set.questions.every((question) => question.expectedAnswer === undefined)).toBe(true);

		const parentHome = await http.request("http://localhost/parent/children/ci-s1", { headers });
		const parentBody = (await parentHome.json()) as {
			currentSet: { questions: Array<{ id: string; expectedAnswer?: string }> };
			autoReleaseCorrection: boolean;
		};
		expect(parentBody.autoReleaseCorrection).toBe(false);
		expect(parentBody.currentSet.questions.every((question) => Boolean(question.expectedAnswer))).toBe(true);
		const parentDetail = (childId: string) => http.request(`http://localhost/parent/children/${childId}/exercise-sets/${set.id}`, { headers });
		const parentResult = await parentDetail("ci-s1");
		expect(parentResult.status).toBe(200);
		expect(parentResult.headers.get("cache-control")).toContain("no-store");
		expect(await parentResult.json()).toMatchObject({
			set: { id: set.id, questions: parentBody.currentSet.questions },
			grade: { gradeLevel: { label: "6ème" } },
		});
		expect((await parentDetail("ci-s31")).status).toBe(404);
		expect((await parentDetail("unlinked")).status).toBe(403);
		const parentHistory = () => http.request("http://localhost/parent/children/ci-s1/exercise-history", { headers });
		const history = await parentHistory();
		expect(history.status).toBe(200);
		expect(history.headers.get("cache-control")).toContain("no-store");
		expect(await history.json()).toMatchObject({ items: [{ id:set.id, status:"new" }], next:null });

		const submitted = await http.request(`http://localhost/exercise-sets/${set.id}/submit`, {
			method: "POST",
			headers: studentHeaders,
			body: JSON.stringify({
				answers: parentBody.currentSet.questions.map((question) => ({
					questionId: question.id,
					value: question.expectedAnswer ?? "",
				})),
			}),
		});
		expect(submitted.status).toBe(200);
		const submittedBody = (await submitted.json()) as {
			set: {
				score?: { correct: number; total: number };
				questions: Array<{ expectedAnswer?: string; correct?: boolean }>;
				correctionReleasedAt?: string | null;
			};
		};
		expect(submittedBody.set.score).toBeUndefined();
		expect(submittedBody.set.questions.every((question) => question.expectedAnswer === undefined)).toBe(true);
		expect(submittedBody.set.questions.every((question) => question.correct === undefined)).toBe(true);
		expect(submittedBody.set.correctionReleasedAt).toBeNull();
		const studentDetail = await http.request(`http://localhost/exercise-sets/${set.id}`, { headers: studentHeaders });
		expect(studentDetail.headers.get("cache-control")).toContain("no-store");
		expect((await studentDetail.json() as {set:unknown}).set).toEqual(submittedBody.set);

		const overview = await http.request("http://localhost/home/overview", { headers: studentHeaders });
		expect(overview.status).toBe(200);
		expect(overview.headers.get("cache-control")).toContain("no-store");
		const compact = await overview.json() as { history: {id: string; status: string}[]; practice: {scoredTotal: number} };
		expect(compact.history[0]).toMatchObject({id:set.id,status:"submitted",hasCorrection:false,canRelease:false});
		expect(compact.history[0]).not.toHaveProperty("questions");
		expect(compact.practice.scoredTotal).toBe(0);
		const stats = await http.request("http://localhost/practice-stats", { headers: studentHeaders });
		expect(stats.status).toBe(200);
		expect(await stats.json()).toMatchObject({scoredSeries:0,breakdown:{series:[{id:set.id,scored:false,total:0}]}});
		const childRead = (path: string, method = "GET") => http.request("http://localhost/parent/children/ci-s1/" + path, {headers, method});
		expect(await (await childRead("overview")).json()).toMatchObject({releasableCount:1});
		expect((await http.request("http://localhost/practice-stats?after=bad",{headers:studentHeaders})).status).toBe(400);

		const release = await http.request("http://localhost/parent/children/ci-s1/correction/release", {
			method: "POST",
			headers,
			body: JSON.stringify({}),
		});
		expect(release.status).toBe(200);

		const after = await http.request(`http://localhost/exercise-sets/${set.id}`, {
			headers: studentHeaders,
		});
		expect(await (await childRead("practice-stats")).json()).toMatchObject({scoredSeries:1});
		expect(await (await childRead("correction/release-batch","POST")).json()).toEqual({released:0,remaining:0});

		linked = false;
		expect((await childRead("overview")).status).toBe(403);
		expect((await childRead("practice-stats")).status).toBe(403);
		expect((await childRead("correction/release-batch", "POST")).status).toBe(403);
		expect((await parentDetail("ci-s1")).status).toBe(403);
		expect((await parentHistory()).status).toBe(403);
		const afterBody = (await after.json()) as {
			set: {
				score?: { correct: number; total: number };
				questions: Array<{ expectedAnswer?: string; correct?: boolean }>;
			};
		};
		expect(afterBody.set.score?.correct).toBe(set.questions.length);
		expect(afterBody.set.questions[0]?.expectedAnswer).toBe(
			parentBody.currentSet.questions[0]?.expectedAnswer,
		);
		expect(afterBody.set.questions.every((question) => question.correct === true)).toBe(true);
	});

	test("student can save progress without submitting", async () => {
		const { http, keys } = await createRuntime(new FixtureGuardianChildrenPort());
		const headers = await parentHeaders(keys);
		const issued = await http.request("http://localhost/parent/children/ci-s1/access-codes", {
			method: "POST",
			headers,
		});
		const { code } = (await issued.json()) as { code: string };
		const auth = await http.request("http://localhost/auth/student-code", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ code }),
		});
		const { token } = (await auth.json()) as { token: string };
		const studentHeaders = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };

		const generated = await http.request("http://localhost/exercise-sets/generate", {
			method: "POST",
			headers: studentHeaders,
		});
		const { set } = (await generated.json()) as {
			set: { id: string; questions: Array<{ id: string }> };
		};
		const firstId = set.questions[0]?.id ?? "";

		const progress = await http.request(`http://localhost/exercise-sets/${set.id}/progress`, {
			method: "POST",
			headers: studentHeaders,
			body: JSON.stringify({
				answers: [{ questionId: firstId, value: "brouillon" }],
			}),
		});
		expect(progress.status).toBe(200);
		const progressBody = (await progress.json()) as {
			set: {
				submittedAt?: string;
				score?: { correct: number };
				answers?: Array<{ questionId: string; value: string }>;
				questions: Array<{ expectedAnswer?: string; correct?: boolean }>;
			};
		};
		expect(progressBody.set.submittedAt).toBeUndefined();
		expect(progressBody.set.score).toBeUndefined();
		expect(progressBody.set.answers?.find((answer) => answer.questionId === firstId)?.value).toBe(
			"brouillon",
		);
		expect(progressBody.set.questions.every((question) => question.expectedAnswer === undefined)).toBe(
			true,
		);
		expect(progressBody.set.questions.every((question) => question.correct === undefined)).toBe(true);

		const emptySubmission = await http.request(
			`http://localhost/exercise-sets/${set.id}/submit`,
			{
				method: "POST",
				headers: studentHeaders,
				body: JSON.stringify({ answers: [] }),
			},
		);
		expect(emptySubmission.status).toBe(400);
		expect(await emptySubmission.json()).toMatchObject({ error: "EMPTY_SUBMISSION" });
	});
});
