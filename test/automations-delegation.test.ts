// Delegation at the server boundary: a registered thread is checked for machine eligibility at pickup, a direct-thread
// run begins and completes as the session's worker, and the orchestrator's preferred thread is chosen only when it is
// an eligible idle registered thread.

import assert from "node:assert/strict";
import { afterEach, beforeEach, it } from "node:test";
import { BACKGROUND_CONTEXT as context, PI_WORKSPACE, ThingsList, until, Workspace } from "@earendil-works/pi-roam/v1";
import { Machines } from "@earendil-works/pi-roam/v1/environments";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { AgentKind, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	owner,
	TEST_MODEL_PROVIDER,
	type TestHarness,
	type TestServer,
	testHarness,
	testServer,
	thingsStore,
} from "@earendil-works/pi-roam/v1/testing";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-roam/v1/worker";
import { type AutomationDetail, type ProjectId, ProjectKind } from "../contract.ts";
import { automationNow } from "../src/automations/clock.ts";
import { pluginCopy } from "./plugin-copy.ts";

let copy: Awaited<ReturnType<typeof pluginCopy>>;
let t: TestServer;
let h: TestHarness;
let principal: Awaited<ReturnType<typeof owner>>;
let project: ProjectId;
let machine: string;

async function asOwner<V>(work: Parameters<typeof t.host.root<V>>[0]) {
	return t.host.root(work, context, { principal });
}

async function asServer<V>(work: Parameters<typeof t.host.root<V>>[0]) {
	return t.host.root(work, context);
}

async function asWorker<V>(work: Parameters<typeof h.host.root<V>>[0]) {
	return h.host.root(work, context);
}

async function agentThing(ctx: Parameters<Parameters<typeof t.host.root>[0]>[0]) {
	const things = await ctx.get(ThingsList, { workspace: h.workspace, kind: AgentKind.name, from: "here" });
	try {
		const value = await until(things.list, (now) => now !== undefined, ctx);
		return value.rows[0]!.thing;
	} finally {
		things.release();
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
	machine = await asOwner(async (ctx) => {
		const machines = await ctx.get(Machines, { workspace: h.workspace });
		try {
			const rows = await until(machines.machines, (value) => value.rows.length > 0, ctx);
			const chosen = rows.rows.find((row) => row.agentsWork) ?? rows.rows[0]!;
			const ref = await ctx.get(ProjectKind.contract, { workspace: h.workspace, thing: project });
			try {
				await ref.setPlace!(
					{
						machine: chosen.machine,
						place: {
							machine: chosen.machine,
							name: chosen.name.slice(0, 200),
							folder: "/tmp" as never,
							vms: false,
						},
					},
					ctx,
				);
			} finally {
				ref.release();
			}
			return chosen.machine as string;
		} finally {
			machines.release();
		}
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

async function routineDetail(id: string): Promise<AutomationDetail> {
	return asOwner(async (ctx) => {
		const ref = await ctx.get(ProjectKind.contract, { workspace: h.workspace, thing: project });
		try {
			return await until(
				ref.automationDetails!,
				(value) => value?.routines.some((one) => one.id === id) === true,
				ctx,
			).then((value) => value.routines.find((one) => one.id === id)!);
		} finally {
			ref.release();
		}
	});
}

it("picks up and completes a direct-thread run as the session worker, then offers that thread as preferred", async () => {
	const conversation = "19" as ConversationKey;
	await asServer(async (ctx) => {
		const ref = await ctx.get(AgentKind.contract, { workspace: h.workspace, thing: await agentThing(ctx) });
		try {
			await ref.addAgent!(
				{
					conversation,
					name: "Runner",
					location: { machine: machine as never, folder: "/tmp" as never },
				},
				ctx,
			);
		} finally {
			ref.release();
		}
	});
	const at = automationNow() + 3_600_000;
	const made = await asOwner(async (ctx) => {
		const ref = await ctx.get(ProjectKind.contract, { workspace: h.workspace, thing: project });
		try {
			return (
				await ref.addAutomation!(
					{
						title: "Direct check",
						prompt: "Check the queue.",
						schedule: { kind: "once", at },
						target: { kind: "thread", conversation },
					},
					ctx,
				)
			).routine;
		} finally {
			ref.release();
		}
	});
	const runId = `auto:${made.id}:1:${at}`;
	const claimed = await asServer(async (ctx) => {
		const ref = await ctx.get(ProjectKind.contract, { workspace: h.workspace, thing: project });
		try {
			return await ref.claimAutomation!(
				{
					routineId: made.id,
					expectedRevision: 1,
					expectedNextAt: at,
					trigger: "scheduled",
					now: at,
					leaseId: "lease-direct",
					leaseUntil: at + 60_000,
					conversation,
				},
				ctx,
			);
		} finally {
			ref.release();
		}
	});
	assert.equal(claimed.kind, "claimed");
	const picked = await asWorker(async (ctx) => {
		const ref = await ctx.get(ProjectKind.contract, { workspace: h.workspace, thing: project });
		try {
			const begun = await ref.beginAutomation!({ runId, conversation }, ctx);
			const finished = await ref.finishAutomation!({ runId, conversation, outcome: "completed" }, ctx);
			return { begun, finished };
		} finally {
			ref.release();
		}
	});
	assert.equal(picked.begun.kind, "started");
	assert.equal(picked.begun.prompt, "Check the queue.");
	assert.equal(picked.finished.kind, "finished");
	const done = await routineDetail(made.id);
	assert.equal(done.history.at(-1)?.phase, "completed");
	assert.equal(done.history.at(-1)?.worker, conversation);
	assert.equal(done.lastThread, conversation);
	assert.equal(done.runCount, 1);

	// Retarget to the orchestrator and run now through the main-route dispatch: the completed idle thread is preferred
	// because it is registered, idle and on a ticked machine.
	const mainAt = automationNow() + 7_200_000;
	const updated = await asOwner(async (ctx) => {
		const ref = await ctx.get(ProjectKind.contract, { workspace: h.workspace, thing: project });
		try {
			return (
				await ref.updateAutomation!(
					{
						id: made.id,
						revision: done.revision,
						target: { kind: "main" },
						schedule: { kind: "once", at: mainAt },
					},
					ctx,
				)
			).routine;
		} finally {
			ref.release();
		}
	});
	const mainRunId = `auto:${made.id}:${updated.revision}:${mainAt}`;
	const mainClaim = await asServer(async (ctx) => {
		const ref = await ctx.get(ProjectKind.contract, { workspace: h.workspace, thing: project });
		try {
			return await ref.claimAutomation!(
				{
					routineId: made.id,
					expectedRevision: updated.revision,
					expectedNextAt: mainAt,
					trigger: "scheduled",
					now: mainAt,
					leaseId: "lease-main",
					leaseUntil: mainAt + 60_000,
					conversation: "1" as ConversationKey,
				},
				ctx,
			);
		} finally {
			ref.release();
		}
	});
	assert.equal(mainClaim.kind, "claimed");
	const dispatched = await asWorker(async (ctx) => {
		const ref = await ctx.get(ProjectKind.contract, { workspace: h.workspace, thing: project });
		try {
			return await ref.dispatchAutomation!({ runId: mainRunId, conversation: "1" as ConversationKey }, ctx);
		} finally {
			ref.release();
		}
	});
	assert.equal(dispatched.kind, "ready");
	assert.equal(dispatched.lastThread, conversation);
	// A main-route pickup is checked for machine eligibility too: a thread key that is not registered is refused.
	const bogus = await asWorker(async (ctx) => {
		const ref = await ctx.get(ProjectKind.contract, { workspace: h.workspace, thing: project });
		try {
			return await ref.beginAutomation!(
				{ runId: mainRunId, conversation: "999" as ConversationKey, ticket: dispatched.ticket! },
				ctx,
			);
		} finally {
			ref.release();
		}
	});
	assert.equal(bogus.kind, "refused");
	assert.equal(bogus.reason, "not_a_thread");
});

it("requires explicit rebinding after a move, clears lastThread, reselects direct targets and rejects active claims", async () => {
	const conversation = "19" as ConversationKey;
	await asServer(async (ctx) => {
		const ref = await ctx.get(AgentKind.contract, { workspace: h.workspace, thing: await agentThing(ctx) });
		try {
			await ref.addAgent!(
				{ conversation, name: "Runner", location: { machine: machine as never, folder: "/tmp" as never } },
				ctx,
			);
		} finally {
			ref.release();
		}
	});
	const at = automationNow() + 3_600_000;
	const direct = await asOwner(async (ctx) => {
		const ref = await ctx.get(ProjectKind.contract, { workspace: h.workspace, thing: project });
		try {
			return (
				await ref.addAutomation!(
					{
						title: "Direct bound",
						prompt: "Check the queue.",
						schedule: { kind: "once", at },
						target: { kind: "thread", conversation },
					},
					ctx,
				)
			).routine;
		} finally {
			ref.release();
		}
	});
	const runId = `auto:${direct.id}:1:${at}`;
	const claimed = await asServer(async (ctx) => {
		const ref = await ctx.get(ProjectKind.contract, { workspace: h.workspace, thing: project });
		try {
			return await ref.claimAutomation!(
				{
					routineId: direct.id,
					expectedRevision: 1,
					expectedNextAt: at,
					trigger: "scheduled",
					now: at,
					leaseId: "lease-direct",
					leaseUntil: at + 60_000,
					conversation,
				},
				ctx,
			);
		} finally {
			ref.release();
		}
	});
	assert.equal(claimed.kind, "claimed");
	const completed = await asWorker(async (ctx) => {
		const ref = await ctx.get(ProjectKind.contract, { workspace: h.workspace, thing: project });
		try {
			const begun = await ref.beginAutomation!({ runId, conversation }, ctx);
			assert.equal(begun.kind, "started");
			return await ref.finishAutomation!({ runId, conversation, outcome: "completed" }, ctx);
		} finally {
			ref.release();
		}
	});
	assert.equal(completed.kind, "finished");
	assert.equal((await routineDetail(direct.id)).lastThread, conversation);
	// A second routine holds an active claim across the move; rebinding must refuse to carry it.
	const activeAt = automationNow() + 7_200_000;
	const activeRoutine = await asOwner(async (ctx) => {
		const ref = await ctx.get(ProjectKind.contract, { workspace: h.workspace, thing: project });
		try {
			return (
				await ref.addAutomation!(
					{
						title: "Active bound",
						prompt: "Check the queue.",
						schedule: { kind: "once", at: activeAt },
						target: { kind: "main" },
					},
					ctx,
				)
			).routine;
		} finally {
			ref.release();
		}
	});
	const activeClaim = await asServer(async (ctx) => {
		const ref = await ctx.get(ProjectKind.contract, { workspace: h.workspace, thing: project });
		try {
			return await ref.claimAutomation!(
				{
					routineId: activeRoutine.id,
					expectedRevision: 1,
					expectedNextAt: activeAt,
					trigger: "scheduled",
					now: activeAt,
					leaseId: "lease-active",
					leaseUntil: activeAt + 60_000,
					conversation: "1" as ConversationKey,
				},
				ctx,
			);
		} finally {
			ref.release();
		}
	});
	assert.equal(activeClaim.kind, "claimed");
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
	const detailIn = async (id: string) =>
		asOwner(async (ctx) => {
			const ref = await ctx.get(ProjectKind.contract, { workspace: second, thing: project });
			try {
				return await until(
					ref.automationDetails!,
					(value) => value?.routines.some((one) => one.id === id) === true,
					ctx,
				).then((value) => value.routines.find((one) => one.id === id)!);
			} finally {
				ref.release();
			}
		});
	const before = await detailIn(direct.id);
	// Title-only edit does not rebind or reuse the old session-local thread.
	await assert.rejects(
		asOwner(async (ctx) => {
			const ref = await ctx.get(ProjectKind.contract, { workspace: second, thing: project });
			try {
				return await ref.updateAutomation!({ id: direct.id, revision: before.revision, title: "Sneaky" }, ctx);
			} finally {
				ref.release();
			}
		}),
		/rebind_required/,
	);
	// A direct target must be reselected in the destination session.
	await assert.rejects(
		asOwner(async (ctx) => {
			const ref = await ctx.get(ProjectKind.contract, { workspace: second, thing: project });
			try {
				return await ref.updateAutomation!(
					{ id: direct.id, revision: before.revision, title: "Rebind", rebind: true },
					ctx,
				);
			} finally {
				ref.release();
			}
		}),
		/reselect_target/,
	);
	const rebound = await asOwner(async (ctx) => {
		const ref = await ctx.get(ProjectKind.contract, { workspace: second, thing: project });
		try {
			return (
				await ref.updateAutomation!(
					{
						id: direct.id,
						revision: before.revision,
						title: "Rebound direct",
						target: { kind: "main" },
						rebind: true,
					},
					ctx,
				)
			).routine;
		} finally {
			ref.release();
		}
	});
	assert.equal(rebound.sessionId as string, second);
	assert.equal(rebound.lastThread, null, "session-local lastThread is cleared on rebinding");
	assert.equal(rebound.target.kind, "main");
	const activeBefore = await detailIn(activeRoutine.id);
	await assert.rejects(
		asOwner(async (ctx) => {
			const ref = await ctx.get(ProjectKind.contract, { workspace: second, thing: project });
			try {
				return await ref.updateAutomation!(
					{ id: activeRoutine.id, revision: activeBefore.revision, title: "Rebind active", rebind: true },
					ctx,
				);
			} finally {
				ref.release();
			}
		}),
		/active run/,
	);
});

it("runs the harmless two-run fixture: two scheduled slots in the same session, one reused thread, then silence after pause", async () => {
	const base = automationNow();
	process.env.BENV_PROJECTS_AUTOMATIONS_MS = "150";
	const conversation = "19" as ConversationKey;
	await asServer(async (ctx) => {
		const ref = await ctx.get(AgentKind.contract, { workspace: h.workspace, thing: await agentThing(ctx) });
		try {
			await ref.addAgent!(
				{ conversation, name: "Runner", location: { machine: machine as never, folder: "/tmp" as never } },
				ctx,
			);
		} finally {
			ref.release();
		}
	});
	const sessionsBefore = await asOwner(async (ctx) => {
		const store = await thingsStore(t.host, context);
		return (await store.children(PI_WORKSPACE, ctx)).length;
	});
	const made = await asOwner(async (ctx) => {
		const ref = await ctx.get(ProjectKind.contract, { workspace: h.workspace, thing: project });
		try {
			return (
				await ref.addAutomation!(
					{
						title: "Two-run fixture",
						prompt: "Record one harmless effect.",
						schedule: { kind: "interval", anchor: base, minutes: 15 },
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
	h.respond([
		fauxAssistantMessage([fauxText("Noted one.")]),
		fauxAssistantMessage([fauxText("Noted two.")]),
		fauxAssistantMessage([fauxText("Noted extra.")]),
	]);
	const complete = async (dueAt: number, revision: number) => {
		process.env.BENV_PROJECTS_AUTOMATIONS_NOW_MS = String(dueAt);
		const runId = `auto:${made.id}:${revision}:${dueAt}`;
		const active = await asOwner(async (ctx) => {
			const ref = await ctx.get(ProjectKind.contract, { workspace: h.workspace, thing: project });
			try {
				return await until(
					ref.automationDetails!,
					(value) => value?.routines[0]?.active?.phase === "queued" && value.routines[0].active.runId === runId,
					ctx,
				).then((value) => value.routines[0]!);
			} finally {
				ref.release();
			}
		});
		const dispatched = await asWorker(async (ctx) => {
			const ref = await ctx.get(ProjectKind.contract, { workspace: h.workspace, thing: project });
			try {
				return await ref.dispatchAutomation!({ runId, conversation: "1" as ConversationKey }, ctx);
			} finally {
				ref.release();
			}
		});
		assert.equal(dispatched.kind, "ready");
		const completed = await asWorker(async (ctx) => {
			const ref = await ctx.get(ProjectKind.contract, { workspace: h.workspace, thing: project });
			try {
				const begun = await ref.beginAutomation!({ runId, conversation, ticket: dispatched.ticket! }, ctx);
				assert.equal(begun.kind, "started");
				return await ref.finishAutomation!({ runId, conversation, outcome: "completed" }, ctx);
			} finally {
				ref.release();
			}
		});
		assert.equal(completed.kind, "finished");
		return { active, dispatched };
	};
	const first = await complete(base + 15 * 60_000, 1);
	assert.equal(first.active.runCount, 1);
	const afterFirst = await routineDetail(made.id);
	assert.equal(afterFirst.lastThread, conversation);
	const second = await complete(base + 30 * 60_000, 1);
	assert.equal(second.active.runCount, 2);
	assert.equal(second.dispatched.lastThread, conversation, "the first thread is reused for the second run");
	const afterSecond = await routineDetail(made.id);
	assert.equal(afterSecond.runCount, 2);
	assert.equal(afterSecond.history.filter((entry) => entry.phase === "completed").length, 2);
	assert.equal(afterSecond.nextAt, null, "the cap stops future slots");
	// Pause after the two runs; advancing the clock further wakes nothing and starts no session.
	const paused = await asOwner(async (ctx) => {
		const ref = await ctx.get(ProjectKind.contract, { workspace: h.workspace, thing: project });
		try {
			return (await ref.setAutomationEnabled!({ id: made.id, revision: afterSecond.revision, enabled: false }, ctx))
				.routine;
		} finally {
			ref.release();
		}
	});
	assert.equal(paused.enabled, false);
	assert.equal(paused.nextAt, null);
	process.env.BENV_PROJECTS_AUTOMATIONS_NOW_MS = String(base + 90 * 60_000);
	await new Promise((resolve) => setTimeout(resolve, 500));
	const final = await routineDetail(made.id);
	assert.equal(final.runCount, 2);
	assert.equal(final.active, null);
	assert.equal(final.history.length, afterSecond.history.length);
	const sessionsAfter = await asOwner(async (ctx) => {
		const store = await thingsStore(t.host, context);
		return (await store.children(PI_WORKSPACE, ctx)).length;
	});
	assert.equal(sessionsAfter, sessionsBefore, "automations never create a new session");
});
