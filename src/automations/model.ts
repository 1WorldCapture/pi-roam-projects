// Pure state transitions for Project Automation. No I/O: every function takes the stored value and returns the next
// one with its result, so server methods can apply each in one serialized `value.update` transaction.

import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import type {
	AutomationClaimAnswer,
	AutomationDetail,
	AutomationDetails,
	AutomationRoutine,
	AutomationRun,
	AutomationRunSummary,
	AutomationSummaries,
	AutomationSummary,
	Automations,
	AutomationTrigger,
} from "../../contract.ts";
import { AUTOMATION_HISTORY_KEPT, AUTOMATION_STARTS_KEPT } from "../../contract.ts";
import { GRACE_MS, HOURLY_MAX, HOURLY_WINDOW_MS, latestMissed, nextScheduled, SPACING_MS } from "./schedule.ts";

export type ClaimArgs = {
	readonly sessionId: string;
	readonly routineId: string;
	readonly expectedRevision: number;
	readonly expectedNextAt?: number;
	readonly trigger: AutomationTrigger;
	readonly now: number;
	readonly leaseId: string;
	readonly leaseUntil: number;
	readonly conversation?: ConversationKey;
	readonly runId?: string;
	readonly skipReason?: string;
};

export type RecordDeliveryArgs = {
	readonly routineId: string;
	readonly runId: string;
	readonly leaseId: string;
	readonly outcome: "queued" | "failed" | "unknown";
	readonly now: number;
	readonly reason?: string;
};

export type NextAttemptArgs = {
	readonly sessionId: string;
	readonly routineId: string;
	readonly runId: string;
	readonly now: number;
	readonly leaseId: string;
	readonly leaseUntil: number;
	readonly maxAttempts: number;
};

export type BeginArgs = {
	readonly sessionId: string;
	readonly runId: string;
	readonly conversation: ConversationKey;
	readonly ticket?: string;
	readonly now: number;
};

export type FinishArgs = {
	readonly sessionId: string;
	readonly runId: string;
	readonly conversation: ConversationKey;
	readonly outcome: "completed" | "failed";
	readonly reasonCode?: string;
	readonly now: number;
};

export type DispatchArgs = {
	readonly sessionId: string;
	readonly runId: string;
	readonly ticket: string;
	readonly now: number;
};

/** Drops undefined optional keys so a value matches the closed stored schema. */
function clean<T extends object>(value: T): T {
	const out: Record<string, unknown> = {};
	for (const [key, item] of Object.entries(value)) if (item !== undefined) out[key] = item;
	return out as T;
}

/** The stored history entry for `run`: no ticket or lease details. */
export function summarizeRun(run: AutomationRun): AutomationRunSummary {
	return clean({
		runId: run.runId,
		revision: run.revision,
		dueAt: run.dueAt,
		trigger: run.trigger,
		conversation: run.conversation,
		phase: run.phase,
		attempts: run.attempts,
		queuedAt: run.queuedAt,
		startedAt: run.startedAt,
		endedAt: run.endedAt,
		worker: run.worker,
		reasonCode: run.reasonCode,
	});
}

function skippedSummary(
	runId: string,
	revision: number,
	dueAt: number,
	trigger: AutomationTrigger,
	reasonCode: string,
	now: number,
	conversation?: ConversationKey,
): AutomationRunSummary {
	return clean({
		runId,
		revision,
		dueAt,
		trigger,
		conversation,
		phase: "skipped" as const,
		attempts: 0,
		endedAt: now,
		reasonCode,
	});
}

function withHistory(runtime: AutomationRoutine["runtime"], entry: AutomationRunSummary) {
	return {
		...runtime,
		history: [...runtime.history, entry].slice(-AUTOMATION_HISTORY_KEPT),
	};
}

function replaceRoutine(current: Automations, next: AutomationRoutine): Automations {
	return { ...current, routines: current.routines.map((one) => (one.id === next.id ? next : one)) };
}

export function pruneStarts(starts: Automations["starts"], now: number): Automations["starts"] {
	return starts.filter((start) => start.at > now - HOURLY_WINDOW_MS).slice(-AUTOMATION_STARTS_KEPT);
}

/** The derived status the panel shows: active run, enabled flag, cap, next slot and last outcome. */
export function deriveStatus(
	routine: AutomationRoutine,
	now: number,
):
	| "claimed"
	| "queued"
	| "running"
	| "unknown"
	| "paused"
	| "draft"
	| "exhausted"
	| "scheduled"
	| "due"
	| "done"
	| "failed"
	| "idle" {
	const active = routine.runtime.active;
	if (active !== undefined)
		return active.phase === "unknown" ? "unknown" : (active.phase as "claimed" | "queued" | "running");
	if (!routine.enabled) return routine.approvedBy === undefined ? "draft" : "paused";
	if (routine.approvedBy === undefined) return "draft";
	if (routine.maxRuns !== undefined && routine.runtime.runCount >= routine.maxRuns) return "exhausted";
	if (routine.runtime.nextAt === undefined) {
		const last = routine.runtime.history.at(-1);
		if (last?.phase === "completed") return "done";
		if (last?.phase === "failed") return "failed";
		return "idle";
	}
	return routine.runtime.nextAt <= now + GRACE_MS
		? routine.runtime.nextAt <= now
			? "due"
			: "scheduled"
		: "scheduled";
}

/** Runs left under the cap; `undefined` is unlimited. */
export function remainingRuns(routine: AutomationRoutine): number | undefined {
	return routine.maxRuns === undefined ? undefined : Math.max(0, routine.maxRuns - routine.runtime.runCount);
}

/** The safe reader summary of one routine. */
export function automationSummary(routine: AutomationRoutine, now: number): AutomationSummary {
	const active = routine.runtime.active;
	return {
		id: routine.id,
		revision: routine.revision,
		title: routine.title,
		enabled: routine.enabled,
		schedule: routine.schedule,
		target: routine.target,
		maxRuns: routine.maxRuns ?? null,
		catchUp: routine.catchUp,
		status: deriveStatus(routine, now),
		nextAt: routine.runtime.nextAt ?? null,
		runCount: routine.runtime.runCount,
		remaining: remainingRuns(routine) ?? null,
		lastThread: routine.runtime.lastThread ?? null,
		active: active === undefined ? null : summarizeRun(active),
		history: routine.runtime.history,
		proposal: routine.runtime.proposal?.action ?? null,
	};
}

export function automationSummaries(value: Automations, now: number): AutomationSummaries {
	return { routines: value.routines.map((routine) => automationSummary(routine, now)) };
}

/** The editor projection of one routine: definition and pending proposal, never tickets or leases. */
export function automationDetail(routine: AutomationRoutine, now: number): AutomationDetail {
	const _active = routine.runtime.active;
	return {
		...automationSummary(routine, now),
		prompt: routine.prompt,
		sessionId: routine.sessionId,
		parentId: routine.parentId,
		approvedBy: routine.approvedBy ?? null,
		proposal: routine.runtime.proposal ?? null,
	};
}

export function automationDetails(value: Automations, now: number): AutomationDetails {
	return { routines: value.routines.map((routine) => automationDetail(routine, now)) };
}

/** The next slot to store when a routine is created or resumed from `now`. */
export function firstSlot(schedule: AutomationRoutine["schedule"], now: number): number | undefined {
	return nextScheduled(schedule, now);
}

/**
 * Claims a scheduled slot or a manual action in one serialized update. Checks revision, slot, enabled state, caps and
 * the absence of an active run; reserves a start, increments the count, advances the cursor and persists the claim.
 * Skips overlap/limit/overdue slots as history entries without counting a run.
 */
export function claimAutomation(
	current: Automations,
	args: ClaimArgs,
): { readonly value: Automations; readonly answer: AutomationClaimAnswer } {
	const routine = current.routines.find((one) => one.id === args.routineId);
	if (routine === undefined) return { value: current, answer: { kind: "refused", reason: "missing" } };
	if (routine.sessionId !== args.sessionId)
		return { value: current, answer: { kind: "refused", reason: "wrong_session" } };
	if (routine.revision !== args.expectedRevision)
		return { value: current, answer: { kind: "refused", reason: "stale_revision" } };
	if (!routine.enabled) return { value: current, answer: { kind: "refused", reason: "disabled" } };

	const now = args.now;
	const starts = pruneStarts(current.starts, now);

	const otherActive = current.routines.some((one) => one.id !== routine.id && one.runtime.active !== undefined);

	if (args.trigger === "manual") {
		if (args.runId === undefined || args.conversation === undefined)
			return { value: current, answer: { kind: "refused", reason: "invalid" } };
		const duplicate =
			routine.runtime.active?.runId === args.runId ||
			routine.runtime.history.some((entry) => entry.runId === args.runId) ||
			starts.some((start) => start.runId === args.runId);
		if (duplicate) return { value: current, answer: { kind: "refused", reason: "duplicate" } };
		if (routine.runtime.active !== undefined)
			return { value: current, answer: { kind: "refused", reason: "active" } };
		if (otherActive) return { value: current, answer: { kind: "refused", reason: "active_project" } };
		if (routine.maxRuns !== undefined && routine.runtime.runCount >= routine.maxRuns)
			return { value: current, answer: { kind: "refused", reason: "exhausted" } };
		if (starts.length >= HOURLY_MAX) return { value: current, answer: { kind: "refused", reason: "limit" } };
		const run: AutomationRun = {
			runId: args.runId,
			revision: routine.revision,
			dueAt: now,
			trigger: "manual",
			conversation: args.conversation,
			phase: "claimed",
			attempts: 1,
			leaseId: args.leaseId,
			leaseUntil: args.leaseUntil,
		};
		const runCount = routine.runtime.runCount + 1;
		const exchanged =
			routine.runtime.nextAt !== undefined && routine.maxRuns !== undefined && runCount >= routine.maxRuns;
		const nextRuntime: AutomationRoutine["runtime"] = {
			...routine.runtime,
			...(exchanged ? { nextAt: undefined } : {}),
			runCount,
			active: run,
		};
		const nextRoutine = clean({ ...routine, runtime: clean(nextRuntime) }) as AutomationRoutine;
		const nextValue: Automations = {
			...current,
			routines: current.routines.map((one) => (one.id === nextRoutine.id ? nextRoutine : one)),
			starts: [...starts, { runId: run.runId, routineId: routine.id, at: now }].slice(-AUTOMATION_STARTS_KEPT),
		};
		return {
			value: nextValue,
			answer: { kind: "claimed", run, title: routine.title, target: routine.target },
		};
	}

	// Scheduled slot.
	const slot = routine.runtime.nextAt;
	if (slot === undefined) return { value: current, answer: { kind: "refused", reason: "no_slot" } };
	if (args.expectedNextAt !== undefined && slot !== args.expectedNextAt)
		return { value: current, answer: { kind: "refused", reason: "stale_slot" } };
	if (now < slot) return { value: current, answer: { kind: "refused", reason: "not_due" } };
	const autoId = (at: number) => `auto:${routine.id}:${routine.revision}:${at}`;

	let dueAt: number;
	let nextAt: number | undefined;
	let overdueReason: string | undefined;
	if (routine.schedule.kind === "once") {
		if (now - slot > GRACE_MS) {
			const entry = skippedSummary(autoId(slot), routine.revision, slot, "scheduled", "missed", now);
			const runtime = withHistory({ ...routine.runtime, nextAt: undefined, lastSlot: slot }, entry);
			return {
				value: replaceRoutine(current, clean({ ...routine, runtime: clean(runtime) }) as AutomationRoutine),
				answer: { kind: "skipped", reason: "missed", runId: entry.runId },
			};
		}
		dueAt = slot;
		nextAt = undefined;
	} else if (now - slot <= GRACE_MS) {
		dueAt = slot;
		nextAt = nextScheduled(routine.schedule, now, dueAt);
	} else if (routine.catchUp === "latest") {
		const latest = latestMissed(routine.schedule, slot, now);
		if (latest === undefined) {
			overdueReason = "overdue";
			nextAt = nextScheduled(routine.schedule, now, slot);
			dueAt = slot;
		} else {
			dueAt = latest;
			nextAt = nextScheduled(routine.schedule, now, dueAt);
		}
	} else {
		overdueReason = "overdue";
		nextAt = nextScheduled(routine.schedule, now, slot);
		dueAt = slot;
	}

	const runId = autoId(dueAt);

	// Overdue slots we choose not to run are skipped and the cursor moves on, never a backlog.
	if (overdueReason !== undefined) {
		const entry = skippedSummary(runId, routine.revision, slot, "scheduled", overdueReason, now);
		const runtime = withHistory({ ...routine.runtime, nextAt, lastSlot: slot }, entry);
		return {
			value: replaceRoutine(current, clean({ ...routine, runtime: clean(runtime) }) as AutomationRoutine),
			answer: { kind: "skipped", reason: overdueReason, runId: entry.runId },
		};
	}

	const skipWith = (reason: string): { readonly value: Automations; readonly answer: AutomationClaimAnswer } => {
		const entry = skippedSummary(runId, routine.revision, dueAt, "scheduled", reason, now);
		const runtime = withHistory({ ...routine.runtime, nextAt, lastSlot: dueAt }, entry);
		return {
			value: replaceRoutine(current, clean({ ...routine, runtime: clean(runtime) }) as AutomationRoutine),
			answer: { kind: "skipped", reason, runId: entry.runId },
		};
	};

	if (args.skipReason !== undefined) return skipWith(args.skipReason);
	if (routine.runtime.active !== undefined || otherActive) return skipWith("overlap");
	if (routine.maxRuns !== undefined && routine.runtime.runCount >= routine.maxRuns) return skipWith("exhausted");
	if (starts.length >= HOURLY_MAX) return skipWith("limit");
	if (args.conversation === undefined) return skipWith("invalid_target");
	if (routine.runtime.lastSlot === dueAt || routine.runtime.history.some((entry) => entry.runId === runId))
		return { value: current, answer: { kind: "refused", reason: "duplicate" } };

	const run: AutomationRun = {
		runId,
		revision: routine.revision,
		dueAt,
		trigger: "scheduled",
		conversation: args.conversation,
		phase: "claimed",
		attempts: 1,
		leaseId: args.leaseId,
		leaseUntil: args.leaseUntil,
	};
	const runCount = routine.runtime.runCount + 1;
	const exhausted = routine.maxRuns !== undefined && runCount >= routine.maxRuns;
	const nextRuntime: AutomationRoutine["runtime"] = {
		...routine.runtime,
		nextAt: exhausted ? undefined : nextAt,
		lastSlot: dueAt,
		runCount,
		active: run,
	};
	const nextRoutine = clean({ ...routine, runtime: clean(nextRuntime) }) as AutomationRoutine;
	const nextValue: Automations = {
		...current,
		routines: current.routines.map((one) => (one.id === nextRoutine.id ? nextRoutine : one)),
		starts: [...starts, { runId: run.runId, routineId: routine.id, at: now }].slice(-AUTOMATION_STARTS_KEPT),
	};
	return {
		value: nextValue,
		answer: { kind: "claimed", run, title: routine.title, target: routine.target },
	};
}

/** Records the outcome of one delivery attempt, fenced by the claim's lease. */
export function recordDelivery(
	current: Automations,
	args: RecordDeliveryArgs,
): { readonly value: Automations; readonly updated: boolean } {
	const routine = current.routines.find((one) => one.id === args.routineId);
	const active = routine?.runtime.active;
	if (routine === undefined || active === undefined || active.runId !== args.runId)
		return { value: current, updated: false };
	// An early worker acknowledgement (phase moved to running) is never regressed by a late delivery write.
	if (active.phase !== "claimed" || active.leaseId !== args.leaseId) return { value: current, updated: false };
	if (args.outcome === "queued") {
		const next = clean({
			...active,
			phase: "queued" as const,
			queuedAt: args.now,
			leaseId: undefined,
			leaseUntil: undefined,
		});
		const nextRoutine = {
			...routine,
			runtime: clean({ ...routine.runtime, active: next }),
		} as AutomationRoutine;
		return { value: replaceRoutine(current, nextRoutine), updated: true };
	}
	if (args.outcome === "failed") {
		const failed = clean({
			...active,
			phase: "failed" as const,
			endedAt: args.now,
			reasonCode: args.reason ?? "delivery_failed",
			leaseId: undefined,
			leaseUntil: undefined,
		});
		const runtime = withHistory(clean({ ...routine.runtime, active: undefined }), summarizeRun(failed));
		return {
			value: replaceRoutine(current, clean({ ...routine, runtime: clean(runtime) }) as AutomationRoutine),
			updated: true,
		};
	}
	const unknown = clean({
		...active,
		phase: "unknown" as const,
		reasonCode: args.reason ?? "delivery_unknown",
		leaseId: undefined,
		leaseUntil: undefined,
	});
	const nextRoutine = {
		...routine,
		runtime: clean({ ...routine.runtime, active: unknown }),
	} as AutomationRoutine;
	return { value: replaceRoutine(current, nextRoutine), updated: true };
}

/** After a lease expires, gives the same run another delivery attempt (same run ID and author), or marks it unknown. */
export function nextAttempt(
	current: Automations,
	args: NextAttemptArgs,
): {
	readonly value: Automations;
	readonly answer: { readonly kind: "renewed" | "none" | "unknown"; readonly run?: AutomationRun };
} {
	const routine = current.routines.find((one) => one.id === args.routineId);
	const active = routine?.runtime.active;
	if (
		routine === undefined ||
		routine.sessionId !== args.sessionId ||
		active === undefined ||
		active.runId !== args.runId ||
		active.phase !== "claimed"
	)
		return { value: current, answer: { kind: "none" } };
	if (active.leaseUntil === undefined || active.leaseUntil > args.now)
		return { value: current, answer: { kind: "none" } };
	if (active.attempts >= args.maxAttempts) {
		const unknown = clean({
			...active,
			phase: "unknown" as const,
			reasonCode: "delivery_exhausted",
			leaseId: undefined,
			leaseUntil: undefined,
		});
		const nextRoutine = { ...routine, runtime: clean({ ...routine.runtime, active: unknown }) } as AutomationRoutine;
		return { value: replaceRoutine(current, nextRoutine), answer: { kind: "unknown", run: unknown } };
	}
	const renewed = clean({
		...active,
		attempts: active.attempts + 1,
		leaseId: args.leaseId,
		leaseUntil: args.leaseUntil,
	});
	const nextRoutine = { ...routine, runtime: clean({ ...routine.runtime, active: renewed }) } as AutomationRoutine;
	return { value: replaceRoutine(current, nextRoutine), answer: { kind: "renewed", run: renewed } };
}

/** Marks a queued or running run unknown (timed out); holds the slot until an editor closes it. */
export function markUnknown(
	current: Automations,
	args: {
		readonly routineId: string;
		readonly runId: string;
		readonly phase: "queued" | "running";
		readonly reason: string;
	},
): { readonly value: Automations; readonly updated: boolean } {
	const routine = current.routines.find((one) => one.id === args.routineId);
	const active = routine?.runtime.active;
	if (routine === undefined || active === undefined || active.runId !== args.runId || active.phase !== args.phase)
		return { value: current, updated: false };
	const unknown = clean({
		...active,
		phase: "unknown" as const,
		reasonCode: args.reason,
		leaseId: undefined,
		leaseUntil: undefined,
	});
	const nextRoutine = { ...routine, runtime: clean({ ...routine.runtime, active: unknown }) } as AutomationRoutine;
	return { value: replaceRoutine(current, nextRoutine), updated: true };
}

/** Issues (or re-issues) the single-use delegation ticket for a queued main-route run. */
export function dispatchRun(
	current: Automations,
	args: DispatchArgs,
): {
	readonly value: Automations;
	readonly answer: {
		readonly kind: "ready" | "refused";
		readonly ticket?: string;
		readonly routine?: AutomationRoutine;
		readonly reason?: string;
	};
} {
	const routine = current.routines.find((one) => one.runtime.active?.runId === args.runId);
	const active = routine?.runtime.active;
	if (routine === undefined || active === undefined)
		return { value: current, answer: { kind: "refused", reason: "missing" } };
	if (routine.sessionId !== args.sessionId)
		return { value: current, answer: { kind: "refused", reason: "wrong_session" } };
	if (routine.target.kind !== "main") return { value: current, answer: { kind: "refused", reason: "not_main" } };
	if (!routine.enabled) return { value: current, answer: { kind: "refused", reason: "disabled" } };
	if (routine.revision !== active.revision)
		return { value: current, answer: { kind: "refused", reason: "stale_revision" } };
	if (active.phase !== "claimed" && active.phase !== "queued")
		return { value: current, answer: { kind: "refused", reason: "already_started" } };
	const ticket = active.ticket ?? args.ticket;
	const nextActive = clean({ ...active, ticket });
	const nextRoutine = { ...routine, runtime: clean({ ...routine.runtime, active: nextActive }) } as AutomationRoutine;
	return {
		value: replaceRoutine(current, nextRoutine),
		answer: { kind: "ready", ticket, routine: nextRoutine },
	};
}

/** Atomically assigns one thread to a run and returns the approved prompt. */
export function beginRun(
	current: Automations,
	args: BeginArgs,
): {
	readonly value: Automations;
	readonly answer: {
		readonly kind: "started" | "refused";
		readonly run?: AutomationRun;
		readonly routine?: AutomationRoutine;
		readonly reason?: string;
	};
} {
	const routine = current.routines.find((one) => one.runtime.active?.runId === args.runId);
	const active = routine?.runtime.active;
	if (routine === undefined || active === undefined)
		return { value: current, answer: { kind: "refused", reason: "missing" } };
	if (routine.sessionId !== args.sessionId)
		return { value: current, answer: { kind: "refused", reason: "wrong_session" } };
	if (active.phase !== "claimed" && active.phase !== "queued")
		return { value: current, answer: { kind: "refused", reason: "not_queued" } };
	if (routine.revision !== active.revision)
		return { value: current, answer: { kind: "refused", reason: "stale_revision" } };
	if (!routine.enabled) return { value: current, answer: { kind: "refused", reason: "disabled" } };
	if (routine.target.kind === "thread") {
		if (args.conversation !== routine.target.conversation)
			return { value: current, answer: { kind: "refused", reason: "wrong_thread" } };
	} else {
		if (active.ticket === undefined || args.ticket === undefined || args.ticket !== active.ticket)
			return { value: current, answer: { kind: "refused", reason: "bad_ticket" } };
	}
	const running = clean({
		...active,
		phase: "running" as const,
		startedAt: args.now,
		worker: args.conversation,
		ticket: undefined,
		leaseId: undefined,
		leaseUntil: undefined,
	});
	const nextRoutine = { ...routine, runtime: clean({ ...routine.runtime, active: running }) } as AutomationRoutine;
	return {
		value: replaceRoutine(current, nextRoutine),
		answer: { kind: "started", run: running, routine: nextRoutine },
	};
}

/** Records a run's outcome (restricted to its assigned conversation) and remembers the thread. */
export function finishRun(
	current: Automations,
	args: FinishArgs,
): {
	readonly value: Automations;
	readonly answer: { readonly kind: "finished" | "refused"; readonly reason?: string };
} {
	const routine = current.routines.find((one) => one.runtime.active?.runId === args.runId);
	const active = routine?.runtime.active;
	if (routine === undefined || active === undefined)
		return { value: current, answer: { kind: "refused", reason: "missing" } };
	if (routine.sessionId !== args.sessionId)
		return { value: current, answer: { kind: "refused", reason: "wrong_session" } };
	if (active.worker !== args.conversation)
		return { value: current, answer: { kind: "refused", reason: "not_claimant" } };
	if (active.phase !== "running" && active.phase !== "unknown")
		return { value: current, answer: { kind: "refused", reason: "not_running" } };
	const done = clean({
		...active,
		phase: args.outcome,
		endedAt: args.now,
		reasonCode: args.reasonCode,
		ticket: undefined,
		leaseId: undefined,
		leaseUntil: undefined,
	});
	const runtime = withHistory(
		clean({
			...routine.runtime,
			active: undefined,
			lastThread: active.worker,
		}),
		summarizeRun(done),
	);
	return {
		value: replaceRoutine(current, clean({ ...routine, runtime: clean(runtime) }) as AutomationRoutine),
		answer: { kind: "finished" },
	};
}

/** An editor verifies and closes an unknown run, releasing the project's slot. */
export function closeUnknownRun(
	current: Automations,
	args: {
		readonly routineId: string;
		readonly runId: string;
		readonly outcome: "completed" | "failed";
		readonly now: number;
	},
): { readonly value: Automations; readonly updated: boolean } {
	const routine = current.routines.find((one) => one.id === args.routineId);
	const active = routine?.runtime.active;
	if (routine === undefined || active === undefined || active.runId !== args.runId || active.phase !== "unknown")
		return { value: current, updated: false };
	const done = clean({
		...active,
		phase: args.outcome,
		endedAt: args.now,
		reasonCode: "closed",
		ticket: undefined,
		leaseId: undefined,
		leaseUntil: undefined,
	});
	const runtime = withHistory(
		clean({
			...routine.runtime,
			active: undefined,
			...(active.worker === undefined ? {} : { lastThread: active.worker }),
		}),
		summarizeRun(done),
	);
	return {
		value: replaceRoutine(current, clean({ ...routine, runtime: clean(runtime) }) as AutomationRoutine),
		updated: true,
	};
}

/** What a paused routine does to pending work: claims and queued runs are cancelled, running work goes on. */
export function cancelPending(routine: AutomationRoutine, now: number): AutomationRoutine {
	const active = routine.runtime.active;
	if (active === undefined || (active.phase !== "claimed" && active.phase !== "queued")) {
		const runtime = clean({ ...routine.runtime, nextAt: undefined });
		return clean({ ...routine, runtime }) as AutomationRoutine;
	}
	const cancelled = clean({
		...active,
		phase: "cancelled" as const,
		endedAt: now,
		reasonCode: "paused",
		ticket: undefined,
		leaseId: undefined,
		leaseUntil: undefined,
	});
	const runtime = withHistory(
		clean({ ...routine.runtime, active: undefined, nextAt: undefined }),
		summarizeRun(cancelled),
	);
	return clean({ ...routine, runtime: clean(runtime) }) as AutomationRoutine;
}

/** Verifies that a claim is still the active claimed run with the same lease and session just before sending. */
export function verifyClaim(
	current: Automations,
	args: { readonly sessionId: string; readonly routineId: string; readonly runId: string; readonly leaseId: string },
): { readonly ok: boolean; readonly reason?: string } {
	const routine = current.routines.find((one) => one.id === args.routineId);
	const active = routine?.runtime.active;
	if (routine === undefined || active === undefined) return { ok: false, reason: "missing" };
	if (routine.sessionId !== args.sessionId) return { ok: false, reason: "wrong_session" };
	if (!routine.enabled) return { ok: false, reason: "disabled" };
	if (active.runId !== args.runId) return { ok: false, reason: "stale_run" };
	if (routine.revision !== active.revision) return { ok: false, reason: "stale_revision" };
	if (active.phase !== "claimed") return { ok: false, reason: "not_claimed" };
	if (active.leaseId !== args.leaseId) return { ok: false, reason: "stale_lease" };
	return { ok: true };
}

/** The next scheduled cursor after a definition or target change, from `now`; undefined for a one-off already past. */
export function cursorFrom(
	schedule: AutomationRoutine["schedule"],
	now: number,
	lastSlot?: number,
): number | undefined {
	if (schedule.kind === "once") {
		if (lastSlot !== undefined && lastSlot >= schedule.at) return undefined;
		return schedule.at;
	}
	return nextScheduled(schedule, now);
}

/** Adds `minutes` units to a slot, keeping spacing when an editor only changes the time zone or expression. */
export function spacedAfter(
	schedule: AutomationRoutine["schedule"],
	previous: number | undefined,
	now: number,
): number | undefined {
	if (schedule.kind === "once") return schedule.at;
	return nextScheduled(schedule, now, previous !== undefined && previous + SPACING_MS > now ? previous : undefined);
}
