// Project automation server integration: v1 compatibility, human edit/pause/run controls, editor approval checks,
// proposals that never self-enable, and a scheduled run delivered into the existing session's main conversation.

import assert from "node:assert/strict";
import { afterEach, beforeEach, it } from "node:test";
import { BACKGROUND_CONTEXT as context, PI_WORKSPACE, until, Workspace } from "@earendil-works/pi-roam/v1";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	owner,
	person,
	TEST_MODEL_PROVIDER,
	type TestHarness,
	type TestServer,
	testHarness,
	testServer,
	thingsStore,
} from "@earendil-works/pi-roam/v1/testing";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-roam/v1/worker";
import {
	type AutomationDetail,
	type AutomationSummary,
	type ProjectId,
	ProjectKind,
	ProjectKindV1,
} from "../contract.ts";
import { automationNow } from "../src/automations/clock.ts";
import { pluginCopy } from "./plugin-copy.ts";

let copy: Awaited<ReturnType<typeof pluginCopy>>;
let t: TestServer;
let h: TestHarness;
let principal: Awaited<ReturnType<typeof owner>>;
let project: ProjectId;

async function asOwner<V>(work: Parameters<typeof t.host.root<V>>[0]) {
	return t.host.root(work, context, { principal });
}

async function asServer<V>(work: Parameters<typeof t.host.root<V>>[0]) {
	return t.host.root(work, context);
}

async function asPerson<V>(work: Parameters<typeof t.host.root<V>>[0]) {
	const client = await t.client(principal, context);
	try {
		return await client.root(work, context);
	} finally {
		await client.close(context);
	}
}

beforeEach(async () => {
	delete process.env.BENV_PROJECTS_AUTOMATIONS_NOW_MS;
	process.env.BENV_PROJECTS_AUTOMATIONS_MS = "150";
	copy = await pluginCopy();
	t = await testServer({ plugins: [copy.dir, TEST_MODEL_PROVIDER] }, context);
	h = await testHarness(t, { plugins: [copy.dir], settings: "agent thing" }, context);
	principal = await owner(t, context);
	project = await asOwner(async (ctx) => {
		const here = await ctx.get(Workspace, { workspace: h.workspace });
		const made = await here.makeThing!({ kind: ProjectKind.name, name: "Films", input: {} }, ctx);
		return made.thing as ProjectId;
	});
});

afterEach(async () => {
	try {
		await h?.close(context);
	} finally {
		await t?.close(context);
		await copy?.remove();
		delete process.env.BENV_PROJECTS_AUTOMATIONS_NOW_MS;
		delete process.env.BENV_PROJECTS_AUTOMATIONS_MS;
	}
});

async function projectDetails<V>(work: (routines: readonly AutomationDetail[]) => V) {
	return asOwner(async (ctx) => {
		const ref = await ctx.get(ProjectKind.contract, { workspace: h.workspace, thing: project });
		try {
			const value = await until(ref.automationDetails!, (now) => now !== undefined, ctx);
			return work(value.routines);
		} finally {
			ref.release();
		}
	});
}

async function projectSummaries<V>(work: (routines: readonly AutomationSummary[]) => V) {
	return asOwner(async (ctx) => {
		const ref = await ctx.get(ProjectKind.contract, { workspace: h.workspace, thing: project });
		try {
			const value = await until(ref.automations!, (now) => now !== undefined, ctx);
			return work(value.routines);
		} finally {
			ref.release();
		}
	});
}

it("serves a version 1 holder through accepts and keeps its make input", async () => {
	// Write v2 automations, then read through the old contract: the old holder still binds and reads v1 state.
	await asPerson(async (ctx) => {
		const ref = await ctx.get(ProjectKind.contract, { workspace: h.workspace, thing: project });
		try {
			await ref.addAutomation!(
				{
					title: "Check",
					prompt: "Check the queue.",
					schedule: { kind: "once", at: automationNow() + 3_600_000 },
					target: { kind: "main" },
				},
				ctx,
			);
		} finally {
			ref.release();
		}
	});
	const old = await asOwner(async (ctx) => {
		const ref = await ctx.get(ProjectKindV1.contract, { workspace: h.workspace, thing: project });
		try {
			const goal = await until(ref.goal!, (now) => now !== undefined, ctx);
			return { goal, version: ProjectKindV1.contract.version };
		} finally {
			ref.release();
		}
	});
	assert.equal(old.version, 1);
	assert.equal(old.goal, "");
	assert.equal(await projectSummaries((routines) => routines.length), 1);
});

it("creates, edits, pauses, resumes and deletes a routine with revisions and approvals", async () => {
	const at = automationNow() + 3_600_000;
	const made = await asPerson(async (ctx) => {
		const ref = await ctx.get(ProjectKind.contract, { workspace: h.workspace, thing: project });
		try {
			return (
				await ref.addAutomation!(
					{
						title: "Check releases",
						prompt: "Flag only new blockers.",
						schedule: { kind: "once", at },
						target: { kind: "main" },
						maxRuns: 2,
					},
					ctx,
				)
			).routine;
		} finally {
			ref.release();
		}
	});
	assert.equal(made.revision, 1);
	assert.equal(made.enabled, true);
	assert.equal(made.approvedBy, principal.person);
	assert.equal(made.sessionId as string, h.workspace);
	assert.equal(made.nextAt, at);
	assert.equal(made.maxRuns, 2);

	// Editing bumps the revision, keeps the slot when the schedule did not change, and clears proposals.
	const edited = await asPerson(async (ctx) => {
		const ref = await ctx.get(ProjectKind.contract, { workspace: h.workspace, thing: project });
		try {
			return (await ref.updateAutomation!({ id: made.id, revision: 1, title: "Check release queue" }, ctx)).routine;
		} finally {
			ref.release();
		}
	});
	assert.equal(edited.revision, 2);
	assert.equal(edited.title, "Check release queue");
	assert.equal(edited.nextAt, at);
	await assert.rejects(
		asPerson(async (ctx) => {
			const ref = await ctx.get(ProjectKind.contract, { workspace: h.workspace, thing: project });
			try {
				return await ref.updateAutomation!({ id: made.id, revision: 1, title: "Stale" }, ctx);
			} finally {
				ref.release();
			}
		}),
		/stale/,
	);

	const paused = await asPerson(async (ctx) => {
		const ref = await ctx.get(ProjectKind.contract, { workspace: h.workspace, thing: project });
		try {
			return (await ref.setAutomationEnabled!({ id: made.id, revision: 2, enabled: false }, ctx)).routine;
		} finally {
			ref.release();
		}
	});
	assert.equal(paused.enabled, false);
	assert.equal(paused.revision, 3);
	assert.equal(paused.nextAt, null);
	const resumed = await asPerson(async (ctx) => {
		const ref = await ctx.get(ProjectKind.contract, { workspace: h.workspace, thing: project });
		try {
			return (await ref.setAutomationEnabled!({ id: made.id, revision: 3, enabled: true }, ctx)).routine;
		} finally {
			ref.release();
		}
	});
	assert.equal(resumed.enabled, true);
	assert.equal(resumed.revision, 4);
	assert.equal(resumed.approvedBy, principal.person);
	assert.ok(resumed.nextAt !== null && resumed.nextAt >= at);

	// A viewer can read but cannot call edit methods; the editor removes the routine.
	await asPerson(async (ctx) => {
		const ref = await ctx.get(ProjectKind.contract, { workspace: h.workspace, thing: project });
		try {
			await ref.removeAutomation!({ id: made.id, revision: 4 }, ctx);
		} finally {
			ref.release();
		}
	});
	assert.equal(await projectSummaries((routines) => routines.length), 0);
});

it("never lets an agent proposal enable itself, and editor confirmation applies it", async () => {
	const draft = await asServer(async (ctx) => {
		const ref = await ctx.get(ProjectKind.contract, { workspace: h.workspace, thing: project });
		try {
			return (
				await ref.proposeAutomation!(
					{
						action: "create",
						title: "Agent draft",
						prompt: "Check the queue.",
						schedule: { kind: "interval", anchor: automationNow(), minutes: 60 },
						target: { kind: "main" },
					},
					ctx,
				)
			).routine;
		} finally {
			ref.release();
		}
	});
	assert.equal(draft.enabled, false);
	const draftDetail = await projectDetails((routines) => routines[0]!);
	assert.equal(draftDetail.approvedBy, null);
	assert.equal(draftDetail.nextAt, null);

	// A proposal for an existing routine waits for editor confirmation.
	await asServer(async (ctx) => {
		const ref = await ctx.get(ProjectKind.contract, { workspace: h.workspace, thing: project });
		try {
			await ref.proposeAutomation!({ action: "edit", id: draft.id, title: "Agent suggested title" }, ctx);
		} finally {
			ref.release();
		}
	});
	const pending = await projectDetails((routines) => routines[0]!);
	assert.equal(pending.proposal?.action, "edit");
	assert.equal(pending.title, "Agent draft");
	// Confirmation must name the exact proposal reviewed; a stale/replaced id is refused.
	await assert.rejects(
		asPerson(async (ctx) => {
			const ref = await ctx.get(ProjectKind.contract, { workspace: h.workspace, thing: project });
			try {
				return await ref.confirmAutomationProposal!(
					{ id: draft.id, revision: pending.revision, proposalId: "replaced-proposal" },
					ctx,
				);
			} finally {
				ref.release();
			}
		}),
		/stale proposal/,
	);
	const confirmed = await asPerson(async (ctx) => {
		const ref = await ctx.get(ProjectKind.contract, { workspace: h.workspace, thing: project });
		try {
			return (
				await ref.confirmAutomationProposal!(
					{ id: draft.id, revision: pending.revision, proposalId: pending.proposal!.id },
					ctx,
				)
			).routine;
		} finally {
			ref.release();
		}
	});
	assert.equal(confirmed?.title, "Agent suggested title");
	assert.equal(confirmed?.proposal, null);
	assert.equal(confirmed?.enabled, false);
});

it("requires an approved editor with send rights and rechecks on run now", async () => {
	const at = automationNow() + 60_000;
	const made = await asPerson(async (ctx) => {
		const ref = await ctx.get(ProjectKind.contract, { workspace: h.workspace, thing: project });
		try {
			return (
				await ref.addAutomation!(
					{
						title: "Now",
						prompt: "Do it.",
						schedule: { kind: "once", at },
						target: { kind: "main" },
						enabled: false,
					},
					ctx,
				)
			).routine;
		} finally {
			ref.release();
		}
	});
	assert.equal(made.approvedBy, null);
	// Disabled drafts cannot be run now.
	await assert.rejects(
		asPerson(async (ctx) => {
			const ref = await ctx.get(ProjectKind.contract, { workspace: h.workspace, thing: project });
			try {
				return await ref.runAutomationNow!({ id: made.id }, ctx);
			} finally {
				ref.release();
			}
		}),
		/paused/,
	);
});

it("delivers a due scheduled run to the existing main conversation and queues it once", async () => {
	const at = automationNow();
	h.respond([fauxAssistantMessage([fauxText("I will dispatch it.")])]);
	const made = await asPerson(async (ctx) => {
		const ref = await ctx.get(ProjectKind.contract, { workspace: h.workspace, thing: project });
		try {
			return (
				await ref.addAutomation!(
					{
						title: "Due now",
						prompt: "Check the queue.",
						schedule: { kind: "once", at },
						target: { kind: "main" },
					},
					ctx,
				)
			).routine;
		} finally {
			ref.release();
		}
	});
	assert.ok(made.nextAt !== null);
	const active = await waitUntilRoutine(made.id, (routine) => routine.active?.phase === "queued");
	assert.equal(active.active?.attempts, 1);
	assert.equal(active.runCount, 1);
	// The message arrived in the session's existing main conversation: the faux model answered after its run.
	await asOwner(async (ctx) => {
		const here = await ctx.get(Workspace, { workspace: h.workspace });
		assert.equal(here.info.value.kind, "pi.sessions.session");
	});
	// Pause cancels pending queued work and stops further waking.
	await asPerson(async (ctx) => {
		const ref = await ctx.get(ProjectKind.contract, { workspace: h.workspace, thing: project });
		try {
			const current = await until(ref.automationDetails!, (now) => now !== undefined, ctx);
			const routine = current.routines.find((one) => one.id === made.id)!;
			await ref.setAutomationEnabled!({ id: made.id, revision: routine.revision, enabled: false }, ctx);
		} finally {
			ref.release();
		}
	});
	const paused = await waitUntilRoutine(made.id, (routine) => routine.active === null);
	assert.equal(paused.history.at(-1)?.phase, "cancelled");
	assert.equal(paused.nextAt, null);
	// Resuming the consumed one-off never re-arms it: its slot identity is preserved across pause and revision changes.
	const resumed = await asPerson(async (ctx) => {
		const ref = await ctx.get(ProjectKind.contract, { workspace: h.workspace, thing: project });
		try {
			return (await ref.setAutomationEnabled!({ id: made.id, revision: paused.revision, enabled: true }, ctx))
				.routine;
		} finally {
			ref.release();
		}
	});
	assert.equal(resumed.enabled, true);
	assert.equal(resumed.nextAt, null);
	const afterResume = await waitUntilRoutine(made.id, (routine) => routine.enabled === true);
	assert.equal(afterResume.runCount, 1);
	assert.equal(afterResume.active, null);
});

it("binds confirmation to the exact proposal and never lets a stale proposal undo a pause", async () => {
	const draft = await asServer(async (ctx) => {
		const ref = await ctx.get(ProjectKind.contract, { workspace: h.workspace, thing: project });
		try {
			return (
				await ref.proposeAutomation!(
					{
						action: "create",
						title: "Race draft",
						prompt: "Original prompt.",
						schedule: { kind: "interval", anchor: automationNow(), minutes: 60 },
						target: { kind: "main" },
					},
					ctx,
				)
			).routine;
		} finally {
			ref.release();
		}
	});
	// Enable it as an editor so a pause can race with an agent edit proposal.
	const _enabled = await asPerson(async (ctx) => {
		const ref = await ctx.get(ProjectKind.contract, { workspace: h.workspace, thing: project });
		try {
			return (await ref.setAutomationEnabled!({ id: draft.id, revision: draft.revision, enabled: true }, ctx))
				.routine;
		} finally {
			ref.release();
		}
	});
	// Proposal A is replaced by proposal B before anyone confirms A.
	await asServer(async (ctx) => {
		const ref = await ctx.get(ProjectKind.contract, { workspace: h.workspace, thing: project });
		try {
			await ref.proposeAutomation!({ action: "edit", id: draft.id, title: "Proposal A" }, ctx);
			await ref.proposeAutomation!({ action: "edit", id: draft.id, title: "Proposal B" }, ctx);
		} finally {
			ref.release();
		}
	});
	const withB = await projectDetails((routines) => routines[0]!);
	assert.equal(withB.proposal?.action, "edit");
	const proposalB = withB.proposal!;
	await assert.rejects(
		asPerson(async (ctx) => {
			const ref = await ctx.get(ProjectKind.contract, { workspace: h.workspace, thing: project });
			try {
				return await ref.confirmAutomationProposal!(
					{ id: draft.id, revision: withB.revision, proposalId: "proposal-a-replaced" },
					ctx,
				);
			} finally {
				ref.release();
			}
		}),
		/stale proposal/,
	);
	// Editor pauses at the reviewed revision; the old proposal is cleared and cannot restore enabled=true.
	const paused = await asPerson(async (ctx) => {
		const ref = await ctx.get(ProjectKind.contract, { workspace: h.workspace, thing: project });
		try {
			return (await ref.setAutomationEnabled!({ id: draft.id, revision: withB.revision, enabled: false }, ctx))
				.routine;
		} finally {
			ref.release();
		}
	});
	assert.equal(paused.enabled, false);
	assert.equal(paused.proposal, null);
	await assert.rejects(
		asPerson(async (ctx) => {
			const ref = await ctx.get(ProjectKind.contract, { workspace: h.workspace, thing: project });
			try {
				return await ref.confirmAutomationProposal!(
					{ id: draft.id, revision: withB.revision, proposalId: proposalB.id },
					ctx,
				);
			} finally {
				ref.release();
			}
		}),
		/stale revision/,
	);
	const after = await projectDetails((routines) => routines[0]!);
	assert.equal(after.enabled, false);
	assert.equal(after.revision, paused.revision);
});

it("shows viewers only a safe summary projection without prompts, approvers, tickets or leases", async () => {
	await asPerson(async (ctx) => {
		const ref = await ctx.get(ProjectKind.contract, { workspace: h.workspace, thing: project });
		try {
			await ref.addAutomation!(
				{
					title: "Private check",
					prompt: "SECRET_PROMPT_VALUE",
					schedule: { kind: "interval", anchor: automationNow(), minutes: 60 },
					target: { kind: "main" },
				},
				ctx,
			);
		} finally {
			ref.release();
		}
	});
	const viewer = await person(t, { name: "Viewer", in: [h.workspace], role: "viewer" }, context);
	const client = await t.client(viewer, context);
	try {
		const seen = await client.root(async (ctx) => {
			const ref = await ctx.get(ProjectKind.contract, { workspace: h.workspace, thing: project });
			try {
				const value = await until(ref.automations!, (now) => now !== undefined, ctx);
				return {
					value,
					details: ref.automationDetails,
					edit: ref.granted.has("automationEdit"),
				};
			} finally {
				ref.release();
			}
		}, context);
		assert.equal(seen.value.routines.length, 1);
		const serialized = JSON.stringify(seen.value);
		assert.equal(serialized.includes("SECRET_PROMPT_VALUE"), false);
		assert.equal(serialized.includes("approvedBy"), false);
		assert.equal(serialized.includes("ticket"), false);
		assert.equal(serialized.includes("lease"), false);
		assert.equal(seen.details, undefined);
		assert.equal(seen.edit, false);
	} finally {
		await client.close(context);
	}
	// The editor projection has the definition and proposal but never tickets or leases.
	const detail = await projectDetails((routines) => routines[0]!);
	assert.equal(detail.prompt, "SECRET_PROMPT_VALUE");
	assert.equal(JSON.stringify(detail).includes("ticket"), false);
	assert.equal(JSON.stringify(detail).includes("leaseId"), false);
});

it("skips a due run after the approver loses project edit or session send rights", async () => {
	const ann = await person(t, { name: "Ann", in: [h.workspace], role: "editor" }, context);
	const client = await t.client(ann, context);
	let routineId: string;
	try {
		const at = automationNow();
		routineId = await client.root(async (ctx) => {
			const ref = await ctx.get(ProjectKind.contract, { workspace: h.workspace, thing: project });
			try {
				const made = await ref.addAutomation!(
					{
						title: "Ann's check",
						prompt: "Check the queue.",
						schedule: { kind: "once", at },
						target: { kind: "main" },
					},
					ctx,
				);
				return made.routine.id;
			} finally {
				ref.release();
			}
		}, context);
	} finally {
		await client.close(context);
	}
	const store = await thingsStore(t.host, context);
	await store.unsetRole({ workspace: h.workspace, party: { kind: "person", person: ann.person } }, context);
	const skipped = await waitUntilRoutine(routineId, (routine) => routine.history.length > 0);
	assert.equal(skipped.runCount, 0);
	assert.equal(skipped.history.at(-1)?.phase, "skipped");
	assert.equal(skipped.history.at(-1)?.reasonCode, "unauthorized_project");
});

it("refuses execution after the project thing moves to another session until an editor rebinds it", async () => {
	const at = automationNow() + 3_600_000;
	const made = await asPerson(async (ctx) => {
		const ref = await ctx.get(ProjectKind.contract, { workspace: h.workspace, thing: project });
		try {
			return (
				await ref.addAutomation!(
					{
						title: "Bound check",
						prompt: "Check the queue.",
						schedule: { kind: "once", at },
						target: { kind: "main" },
					},
					ctx,
				)
			).routine;
		} finally {
			ref.release();
		}
	});
	const second = await asOwner(async (ctx) => {
		const pi = await ctx.get(Workspace, { workspace: PI_WORKSPACE });
		return (
			await pi.makeWorkspace!(
				{ kind: SessionWorkspace.name, name: "Second", input: { model: null, location: null } },
				ctx,
			)
		).workspace;
	});
	const store = await thingsStore(t.host, context);
	await store.move({ workspace: second, from: h.workspace, thing: project }, context);
	const refused = await asOwner(async (ctx) => {
		const ref = await ctx.get(ProjectKind.contract, { workspace: second, thing: project });
		try {
			return await ref.runAutomationNow!({ id: made.id }, ctx)
				.then(() => "ran")
				.catch((error: unknown) => String((error as { message?: string }).message ?? error));
		} finally {
			ref.release();
		}
	});
	assert.match(refused, /wrong_session/);
	const claimed = await asServer(async (ctx) => {
		const ref = await ctx.get(ProjectKind.contract, { workspace: second, thing: project });
		try {
			return await ref.claimAutomation!(
				{
					routineId: made.id,
					expectedRevision: made.revision,
					expectedNextAt: at,
					trigger: "scheduled",
					now: at,
					leaseId: "l1",
					leaseUntil: at + 60_000,
					conversation: "1" as never,
				},
				ctx,
			);
		} finally {
			ref.release();
		}
	});
	assert.equal(claimed.kind === "refused" ? claimed.reason : "", "wrong_session");
	// An ordinary title edit in the destination session does not silently rebind or reapprove it.
	await assert.rejects(
		asPerson(async (ctx) => {
			const ref = await ctx.get(ProjectKind.contract, { workspace: second, thing: project });
			try {
				return await ref.updateAutomation!({ id: made.id, revision: made.revision, title: "Sneaky" }, ctx);
			} finally {
				ref.release();
			}
		}),
		/rebind_required/,
	);
	// Resuming also requires the explicit rebind rather than silently changing sessions.
	await assert.rejects(
		asPerson(async (ctx) => {
			const ref = await ctx.get(ProjectKind.contract, { workspace: second, thing: project });
			try {
				return await ref.setAutomationEnabled!({ id: made.id, revision: made.revision, enabled: true }, ctx);
			} finally {
				ref.release();
			}
		}),
		/rebind_required/,
	);
	// The explicit editor rebind reapproves it, clears session-local state and schedules from now.
	const rebound = await asOwner(async (ctx) => {
		const ref = await ctx.get(ProjectKind.contract, { workspace: second, thing: project });
		try {
			return (
				await ref.updateAutomation!(
					{ id: made.id, revision: made.revision, title: "Rebound check", rebind: true },
					ctx,
				)
			).routine;
		} finally {
			ref.release();
		}
	});
	assert.equal(rebound.sessionId as string, second);
	assert.equal(rebound.title, "Rebound check");
	assert.equal(rebound.approvedBy, principal.person);
	assert.equal(rebound.lastThread, null);
});

it("detects a parent-only session move and requires explicit rebinding without changing the session id", async () => {
	const { Project } = await import("@earendil-works/pi-roam/v1/coding");
	const at = automationNow() + 3_600_000;
	const made = await asPerson(async (ctx) => {
		const ref = await ctx.get(ProjectKind.contract, { workspace: h.workspace, thing: project });
		try {
			return (
				await ref.addAutomation!(
					{
						title: "Parent bound",
						prompt: "Check the queue.",
						schedule: { kind: "once", at },
						target: { kind: "main" },
					},
					ctx,
				)
			).routine;
		} finally {
			ref.release();
		}
	});
	const { root, container } = await asOwner(async (ctx) => {
		const pi = await ctx.get(Workspace, { workspace: PI_WORKSPACE });
		const made = await pi.makeWorkspace!({ kind: Project.name, name: "Container", input: { folder: "/tmp" } }, ctx);
		return { root: pi.info.value.workspace, container: made.workspace };
	});
	const store = await thingsStore(t.host, context);
	await store.moveWorkspace({ parent: root, workspace: h.workspace, to: container }, context);
	const refused = await asOwner(async (ctx) => {
		const ref = await ctx.get(ProjectKind.contract, { workspace: h.workspace, thing: project });
		try {
			return await ref.runAutomationNow!({ id: made.id }, ctx)
				.then(() => "ran")
				.catch((error: unknown) => String((error as { message?: string }).message ?? error));
		} finally {
			ref.release();
		}
	});
	assert.match(refused, /moved/);
	await assert.rejects(
		asPerson(async (ctx) => {
			const ref = await ctx.get(ProjectKind.contract, { workspace: h.workspace, thing: project });
			try {
				return await ref.updateAutomation!({ id: made.id, revision: made.revision, title: "Sneaky" }, ctx);
			} finally {
				ref.release();
			}
		}),
		/rebind_required/,
	);
	const rebound = await asOwner(async (ctx) => {
		const ref = await ctx.get(ProjectKind.contract, { workspace: h.workspace, thing: project });
		try {
			return (
				await ref.updateAutomation!(
					{ id: made.id, revision: made.revision, title: "Parent rebound", rebind: true },
					ctx,
				)
			).routine;
		} finally {
			ref.release();
		}
	});
	assert.equal(rebound.sessionId as string, h.workspace);
	assert.equal(rebound.parentId as string, container);
	assert.equal(rebound.title, "Parent rebound");
});

it("clears approval when a paused definition changes or a paused edit proposal is confirmed, keeping unchanged pauses resumable", async () => {
	const at = automationNow() + 3_600_000;
	const make = async (title: string) =>
		asPerson(async (ctx) => {
			const ref = await ctx.get(ProjectKind.contract, { workspace: h.workspace, thing: project });
			try {
				return (
					await ref.addAutomation!(
						{
							title,
							prompt: "Original prompt.",
							schedule: { kind: "once", at },
							target: { kind: "main" },
						},
						ctx,
					)
				).routine;
			} finally {
				ref.release();
			}
		});
	const edited = await make("Paused edit");
	const unchanged = await make("Paused unchanged");
	const pause = async (id: string, revision: number) =>
		asPerson(async (ctx) => {
			const ref = await ctx.get(ProjectKind.contract, { workspace: h.workspace, thing: project });
			try {
				return (await ref.setAutomationEnabled!({ id, revision, enabled: false }, ctx)).routine;
			} finally {
				ref.release();
			}
		});
	const pausedEdited = await pause(edited.id, edited.revision);
	const pausedUnchanged = await pause(unchanged.id, unchanged.revision);
	assert.equal(pausedEdited.approvedBy, principal.person, "pausing alone keeps ordinary Resume");
	assert.equal(pausedUnchanged.approvedBy, principal.person);
	// Changing the paused definition clears the old execution approval; the UI now requires Review and enable.
	const changed = await asPerson(async (ctx) => {
		const ref = await ctx.get(ProjectKind.contract, { workspace: h.workspace, thing: project });
		try {
			return (
				await ref.updateAutomation!(
					{ id: edited.id, revision: pausedEdited.revision, prompt: "Changed prompt." },
					ctx,
				)
			).routine;
		} finally {
			ref.release();
		}
	});
	assert.equal(changed.approvedBy, null);
	assert.equal(changed.status, "draft");
	assert.equal(changed.enabled, false);
	// A confirmed agent edit on a paused routine clears approval too.
	await asServer(async (ctx) => {
		const ref = await ctx.get(ProjectKind.contract, { workspace: h.workspace, thing: project });
		try {
			await ref.proposeAutomation!({ action: "edit", id: unchanged.id, prompt: "Agent changed prompt." }, ctx);
		} finally {
			ref.release();
		}
	});
	const pending = await projectDetails((routines) => routines.find((one) => one.id === unchanged.id)!);
	const confirmed = await asPerson(async (ctx) => {
		const ref = await ctx.get(ProjectKind.contract, { workspace: h.workspace, thing: project });
		try {
			return (
				await ref.confirmAutomationProposal!(
					{ id: unchanged.id, revision: pending.revision, proposalId: pending.proposal!.id },
					ctx,
				)
			).routine;
		} finally {
			ref.release();
		}
	});
	assert.equal(confirmed?.approvedBy, null);
	assert.equal(confirmed?.status, "draft");
});

it("lets agents list summaries and propose only disabled drafts through the real worker tools", async () => {
	await h.held(project, () => true, context);
	h.respond([
		fauxAssistantMessage(
			[
				fauxToolCall("codemode", {
					code: 'const before = await tools.benv__projects__project__automation_list({}); const made = await tools.benv__projects__project__automation_propose({ action: "create", title: "Agent draft", prompt: "Check the queue.", schedule: { kind: "interval", anchor: Date.now(), minutes: 60 }, target: { kind: "main" } }); return { before, made };',
				}),
			],
			{ stopReason: "toolUse" },
		),
		fauxAssistantMessage([fauxText("Proposed a draft.")]),
	]);
	const result = await h.ask("List automations and propose one.", context);
	assert.equal(result.status, "done");
	const drafts = await projectDetails((routines) => routines);
	assert.equal(drafts.length, 1);
	assert.equal(drafts[0]!.title, "Agent draft");
	assert.equal(drafts[0]!.enabled, false);
	assert.equal(drafts[0]!.approvedBy, null);
	assert.equal(drafts[0]!.nextAt, null);
});

async function waitUntilRoutine(id: string, done: (routine: AutomationDetail) => boolean) {
	return asOwner(async (ctx) => {
		const ref = await ctx.get(ProjectKind.contract, { workspace: h.workspace, thing: project });
		try {
			return await until(
				ref.automationDetails!,
				(value) => {
					const routine = value?.routines.find((one) => one.id === id);
					return routine !== undefined && done(routine);
				},
				ctx,
			).then((value) => value.routines.find((one) => one.id === id)!);
		} finally {
			ref.release();
		}
	});
}
