// The server-side automation scheduler: a cancellable loop that scans projects immediately and every 30 seconds while
// Pi runs even with no page open. It walks projects in id order, isolates each project's errors, bounds concurrent
// sends to four, never wakes workers just to look at clocks, and stops an in-flight pass when effects close.

import {
	type Ctx,
	contribute,
	type FacetHost,
	idOf,
	PI_WORKSPACE,
	type PiRoamPrincipal,
	reportError,
	SelectionList,
	sessionOf,
	sleep,
	until,
	type WithTicks,
	Workspace,
	type WorkspaceId,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { effectsOpen } from "@earendil-works/pi-roam/v1/server";
import { AutomationProjects, type AutomationRoutine, type Place, ProjectKind } from "../../contract.ts";
import { projectsPlugin } from "../../plugin.ts";
import { automationNow, newLeaseId } from "./clock.ts";
import { mainReference, sendReference, threadReference } from "./deliver.ts";
import { checkApprover, checkLiveProject, checkTarget, type Fail, readAgent } from "./guards.ts";
import {
	GRACE_MS,
	LEASE_MS,
	latestMissed,
	MAX_DELIVERY_ATTEMPTS,
	QUEUED_UNKNOWN_MS,
	RUNNING_UNKNOWN_MS,
} from "./schedule.ts";

/** How often projects are scanned; `BENV_PROJECTS_AUTOMATIONS_MS` shortens it for tests. */
const everyMs = () => Number(process.env.BENV_PROJECTS_AUTOMATIONS_MS) || 30_000;

/** Serves the scheduler on `host`, gated by `effectsOpen`. */
export function serveAutomations(host: FacetHost<PiRoamPrincipal>): void {
	contribute(host, projectsPlugin.id("automation-scheduler"), (self) => {
		const open = effectsOpen(self, ProjectKind.name);
		let allowed = open.value;
		let cancelCurrent: ((reason?: unknown) => void) | undefined;
		self.on(open, ({ value }) => {
			allowed = value;
			if (!value) cancelCurrent?.(new Error("projects: automation effects closed"));
		});
		self.onLive(async (ctx) => {
			for (;;) {
				if (!allowed) {
					await until(open, (value) => value === true, ctx);
					allowed = true;
				}
				if (allowed) {
					const controller = new AbortController();
					const cancel = (reason?: unknown) => controller.abort(reason);
					cancelCurrent = cancel;
					const child = cancellable(ctx, controller);
					try {
						await pass(child);
					} catch (error) {
						if (ctx.abortSignal?.aborted) throw error;
						if (!child.abortSignal?.aborted) reportError("projects: the automations scan failed", error, ctx);
					} finally {
						if (cancelCurrent === cancel) cancelCurrent = undefined;
					}
				}
				await sleep(everyMs(), ctx);
			}
		});
		return {};
	});
}

/** A ctx whose abort signal also follows `controller`, delegating every other member to `ctx`. */
function cancellable(ctx: Ctx<PiRoamPrincipal>, controller: AbortController): Ctx<PiRoamPrincipal> {
	const signal =
		ctx.abortSignal === undefined ? controller.signal : AbortSignal.any([ctx.abortSignal, controller.signal]);
	return new Proxy(ctx, {
		get(target, property) {
			if (property === "abortSignal") return signal;
			const value = Reflect.get(target, property, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

/** One scan over all projects, at most four at once. */
async function pass(ctx: Ctx<PiRoamPrincipal>): Promise<void> {
	if (ctx.abortSignal?.aborted) return;
	const pi = await ctx.get(Workspace, { workspace: PI_WORKSPACE });
	const workspace = pi.info.value.workspace;
	pi.release();
	const list = await ctx.get(SelectionList, {
		screen: projectsPlugin.id("automation-scheduler"),
		selection: AutomationProjects.name,
		workspace,
	});
	const followed = await list.list.watch(ctx);
	followed.start(async () => {});
	try {
		const seen = new Set<string>();
		for (;;) {
			if (ctx.abortSignal?.aborted) return;
			const value = followed.value;
			const fresh = value.rows.filter((row) => !seen.has(String(row.row)));
			if (fresh.length > 0) {
				for (const row of fresh) seen.add(String(row.row));
				await pool(fresh, 4, async (row) => {
					if (ctx.abortSignal?.aborted) return;
					try {
						const project = idOf(ProjectKind, { thing: row.row as never, kind: row.kind } as never);
						if (project === undefined) return;
						await projectRow(ctx, sessionOf(row.parent), row.parent, project);
					} catch (error) {
						if (!ctx.abortSignal?.aborted)
							reportError(`projects: automations of ${String(row.row)} failed`, error, ctx);
					}
				});
				continue;
			}
			if (!value.moreAfter) return;
			const before = followed.value;
			await list.more(ctx);
			if (followed.value === before) await until(list.list, (now) => now !== before, ctx);
		}
	} finally {
		await followed.stop();
		list.release();
	}
}

async function pool<T>(items: readonly T[], limit: number, work: (item: T) => Promise<void>): Promise<void> {
	let next = 0;
	const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
		for (;;) {
			const index = next++;
			if (index >= items.length) return;
			await work(items[index]!);
		}
	});
	await Promise.all(runners);
}

type TargetResolved =
	| {
			readonly ok: true;
			readonly conversation: string;
			readonly snapshot: Awaited<ReturnType<typeof readAgent>>;
	  }
	| Fail;

/** Rechecks the routine's exact session, live project, approver's rights and the target right before a send. */
async function resolveTarget(
	ctx: Ctx<PiRoamPrincipal>,
	sessionId: import("@earendil-works/pi-roam/v1").SessionId,
	project: NonNullable<ReturnType<typeof idOf<typeof ProjectKind>>>,
	routine: AutomationRoutine,
	places: readonly Place[],
	busyBlocks: boolean,
): Promise<TargetResolved> {
	if (routine.sessionId !== sessionId) return { ok: false, reason: "wrong_session" };
	const live = await checkLiveProject(ctx, sessionId, project, routine.parentId);
	if (!live.ok) return live;
	const approver = await checkApprover(ctx, sessionId, project, routine.approvedBy);
	if (!approver.ok) return approver;
	const snapshot = await readAgent(ctx, sessionId, approver.agentThing);
	const target = checkTarget(snapshot, routine.target, places);
	if (!target.ok) return target;
	if (busyBlocks && target.busy) return { ok: false, reason: "busy" };
	if (target.conversation === undefined) return { ok: false, reason: "no_target" };
	return { ok: true, conversation: target.conversation, snapshot };
}

/** Processes one project's recovery and due slots. */
async function projectRow(
	ctx: Ctx<PiRoamPrincipal>,
	sessionId: import("@earendil-works/pi-roam/v1").SessionId,
	session: WorkspaceId,
	project: NonNullable<ReturnType<typeof idOf<typeof ProjectKind>>>,
): Promise<void> {
	if (ctx.abortSignal?.aborted) return;
	const live = await checkLiveProject(ctx, sessionId, project);
	if (!live.ok) return;
	const ref = await ctx.get(ProjectKind.contract, { workspace: session, thing: project });
	try {
		const server = withTicks(ref, "automationServer");
		const read = withTicks(ref, "read");
		if (server === undefined || read === undefined) return;
		const value = await server.automationServerState({}, ctx);
		const freshPlaces = (): readonly Place[] => read.places.value ?? [];
		const now = automationNow();

		// First recover active runs: expired delivery leases retry with the same request id; queued/running timeouts
		// become unknown and hold the project's slot until an editor closes them. A project moved to another session
		// never retries or executes the old binding.
		for (const routine of value.routines) {
			const active = routine.runtime.active;
			if (active === undefined) continue;
			if (routine.sessionId !== sessionId) {
				if (active.phase === "claimed" && active.leaseId !== undefined) {
					await server.recordAutomationDelivery(
						{
							routineId: routine.id,
							runId: active.runId,
							leaseId: active.leaseId,
							outcome: "failed",
							now,
							reason: "wrong_session",
						},
						ctx,
					);
				} else if (active.phase === "queued" || active.phase === "running") {
					await server.markAutomationUnknown(
						{
							routineId: routine.id,
							runId: active.runId,
							phase: active.phase,
							now,
							reason: "wrong_session",
						},
						ctx,
					);
				}
				continue;
			}
			if (active.phase === "claimed") {
				if (active.leaseUntil === undefined || active.leaseUntil > now) continue;
				const leaseId = newLeaseId();
				const leaseUntil = now + LEASE_MS;
				const attempt = await server.nextAutomationAttempt(
					{
						routineId: routine.id,
						runId: active.runId,
						now,
						leaseId,
						leaseUntil,
						maxAttempts: MAX_DELIVERY_ATTEMPTS,
					},
					ctx,
				);
				if (attempt.kind !== "renewed" || attempt.run === undefined) continue;
				const run = attempt.run;
				if (ctx.abortSignal?.aborted) return;
				const resolved = await resolveTarget(ctx, sessionId, project, routine, freshPlaces(), true);
				if (!resolved.ok) {
					await server.recordAutomationDelivery(
						{
							routineId: routine.id,
							runId: run.runId,
							leaseId,
							outcome: "failed",
							now,
							reason: resolved.reason,
						},
						ctx,
					);
					continue;
				}
				// A retry goes to the conversation persisted at claim time, with the same request id; a changed target
				// fails instead of silently redirecting the run.
				if (run.conversation !== undefined && resolved.conversation !== run.conversation) {
					await server.recordAutomationDelivery(
						{
							routineId: routine.id,
							runId: run.runId,
							leaseId,
							outcome: "failed",
							now,
							reason: "target_changed",
						},
						ctx,
					);
					continue;
				}
				const verified = await server.verifyAutomationClaim(
					{ routineId: routine.id, runId: run.runId, leaseId },
					ctx,
				);
				if (!verified.ok) {
					await server.recordAutomationDelivery(
						{
							routineId: routine.id,
							runId: run.runId,
							leaseId,
							outcome: "failed",
							now,
							reason: verified.reason ?? "claim_lost",
						},
						ctx,
					);
					continue;
				}
				await deliver(
					ctx,
					sessionId,
					server,
					routine,
					run.runId,
					run.conversation ?? resolved.conversation,
					leaseId,
				);
				continue;
			}
			if (active.phase === "queued" && active.queuedAt !== undefined && now - active.queuedAt > QUEUED_UNKNOWN_MS) {
				await server.markAutomationUnknown(
					{ routineId: routine.id, runId: active.runId, phase: "queued", now, reason: "queued_timeout" },
					ctx,
				);
				continue;
			}
			if (
				active.phase === "running" &&
				active.startedAt !== undefined &&
				now - active.startedAt > RUNNING_UNKNOWN_MS
			) {
				await server.markAutomationUnknown(
					{ routineId: routine.id, runId: active.runId, phase: "running", now, reason: "running_timeout" },
					ctx,
				);
			}
		}

		// Then due scheduled slots, least recently served first.
		const lastServed = new Map<string, number>();
		for (const start of value.starts) {
			const previous = lastServed.get(start.routineId) ?? 0;
			if (start.at > previous) lastServed.set(start.routineId, start.at);
		}
		const due = value.routines
			.filter(
				(routine) =>
					routine.sessionId === sessionId &&
					routine.enabled &&
					routine.runtime.nextAt !== undefined &&
					routine.runtime.nextAt <= now,
			)
			.sort((a, b) => (lastServed.get(a.id) ?? 0) - (lastServed.get(b.id) ?? 0) || a.id.localeCompare(b.id));
		for (const routine of due) {
			if (ctx.abortSignal?.aborted) return;
			const slot = routine.runtime.nextAt!;
			// Decide whether this slot will actually fire, so target guards run only then.
			let willFire = true;
			if (routine.schedule.kind === "once") {
				if (now - slot > GRACE_MS) willFire = false;
			} else if (now - slot > GRACE_MS) {
				if (routine.catchUp === "latest") {
					if (latestMissed(routine.schedule, slot, now) === undefined) willFire = false;
				} else willFire = false;
			}
			let skipReason: string | undefined;
			let conversation: string | undefined;
			if (willFire) {
				const resolved = await resolveTarget(ctx, sessionId, project, routine, freshPlaces(), true);
				if (!resolved.ok) skipReason = resolved.reason;
				else conversation = resolved.conversation;
			}
			const leaseId = newLeaseId();
			const leaseUntil = now + LEASE_MS;
			if (ctx.abortSignal?.aborted) return;
			const answer = await server.claimAutomation(
				{
					routineId: routine.id,
					expectedRevision: routine.revision,
					expectedNextAt: slot,
					trigger: "scheduled",
					now,
					leaseId,
					leaseUntil,
					...(conversation === undefined ? {} : { conversation: conversation as never }),
					...(skipReason === undefined ? {} : { skipReason }),
				},
				ctx,
			);
			if (answer.kind !== "claimed") continue;
			const run = answer.run;
			if (run.conversation === undefined) {
				await server.recordAutomationDelivery(
					{ routineId: routine.id, runId: run.runId, leaseId, outcome: "failed", now, reason: "no_target" },
					ctx,
				);
				continue;
			}
			if (ctx.abortSignal?.aborted) return;
			// Final recheck at send: a revocation, archive, move, machine change or busy target between claim and send
			// fails the run; the newly resolved conversation must still be the persisted one.
			const checked = await resolveTarget(ctx, sessionId, project, routine, freshPlaces(), true);
			if (!checked.ok || checked.conversation !== run.conversation) {
				await server.recordAutomationDelivery(
					{
						routineId: routine.id,
						runId: run.runId,
						leaseId,
						outcome: "failed",
						now,
						reason: !checked.ok ? checked.reason : "target_changed",
					},
					ctx,
				);
				continue;
			}
			const verified = await server.verifyAutomationClaim({ routineId: routine.id, runId: run.runId, leaseId }, ctx);
			if (!verified.ok) {
				await server.recordAutomationDelivery(
					{
						routineId: routine.id,
						runId: run.runId,
						leaseId,
						outcome: "failed",
						now,
						reason: verified.reason ?? "claim_lost",
					},
					ctx,
				);
				continue;
			}
			await deliver(ctx, sessionId, server, routine, run.runId, run.conversation, leaseId);
		}
	} finally {
		ref.release();
	}
}

type ServerRef = WithTicks<typeof ProjectKind.contract, ["automationServer"]>;

async function deliver(
	ctx: Ctx<PiRoamPrincipal>,
	sessionId: import("@earendil-works/pi-roam/v1").SessionId,
	server: ServerRef,
	routine: AutomationRoutine,
	runId: string,
	conversation: string,
	leaseId: string,
): Promise<void> {
	if (ctx.abortSignal?.aborted) return;
	const text =
		routine.target.kind === "main" ? mainReference(runId, routine.title) : threadReference(runId, routine.title);
	const sent = await sendReference(ctx, sessionId, conversation, runId, text);
	if (sent.kind === "ambiguous") return; // keep the lease; the next pass retries after expiry
	const outcome = sent.kind === "sent" ? ("queued" as const) : ("failed" as const);
	await server.recordAutomationDelivery(
		{
			routineId: routine.id,
			runId,
			leaseId,
			outcome,
			now: automationNow(),
			...(sent.kind === "failed" ? { reason: sent.reason } : {}),
		},
		ctx,
	);
}
