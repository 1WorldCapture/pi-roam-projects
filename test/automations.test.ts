// Automation scheduling and run state: cron/interval/one-off occurrences, DST wall times, catch-up, caps, claims,
// leases, tickets and completion fencing, all on a fake clock without a server.

import assert from "node:assert/strict";
import { it } from "node:test";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import type { AutomationRoutine, AutomationRun, AutomationSchedule, Automations } from "../contract.ts";
import { checkTarget } from "../src/automations/guards.ts";
import {
	automationDetails,
	automationSummaries,
	beginRun,
	cancelPending,
	claimAutomation,
	closeUnknownRun,
	cursorFrom,
	deriveStatus,
	dispatchRun,
	finishRun,
	markUnknown,
	nextAttempt,
	recordDelivery,
	remainingRuns,
	summarizeRun,
	verifyClaim,
} from "../src/automations/model.ts";
import {
	GRACE_MS,
	LEASE_MS,
	latestMissed,
	nextOccurrence,
	nextOccurrences,
	nextScheduled,
	PRESETS,
	parseCron,
	QUEUED_UNKNOWN_MS,
	SPACING_MS,
	validateSchedule,
} from "../src/automations/schedule.ts";

const conv = (n: number) => String(n) as ConversationKey;
const utc = (s: string) => Date.parse(s);

function routine(over: Partial<AutomationRoutine> & { schedule?: AutomationSchedule } = {}): AutomationRoutine {
	const schedule: AutomationSchedule = over.schedule ?? { kind: "interval", anchor: 0, minutes: 15 };
	return {
		id: "r1",
		revision: 1,
		title: "Check releases",
		prompt: "Check the release queue and report only new blockers.",
		enabled: true,
		sessionId: "s1" as AutomationRoutine["sessionId"],
		parentId: "p1" as AutomationRoutine["parentId"],
		approvedBy: "u1" as NonNullable<AutomationRoutine["approvedBy"]>,
		target: { kind: "main" },
		catchUp: "skip",
		schedule,
		runtime: { runCount: 0, history: [] },
		...over,
	};
}

function state(...routines: AutomationRoutine[]): Automations {
	return { routines, starts: [] };
}

const lease = (now: number) => ({ leaseId: `lease-${now}`, leaseUntil: now + LEASE_MS });

it("parses five-field cron expressions and rejects malformed ones", () => {
	const spec = parseCron("*/15 9-17 * JAN,MAR MON-FRI");
	assert.deepEqual(spec.minutes, [0, 15, 30, 45]);
	assert.deepEqual(spec.hours, [9, 10, 11, 12, 13, 14, 15, 16, 17]);
	assert.deepEqual(spec.months, [1, 3]);
	assert.deepEqual(spec.dow, [1, 2, 3, 4, 5]);
	assert.throws(() => parseCron("* * *"), /five fields/);
	assert.throws(() => parseCron("60 * * * *"), /out of/);
	assert.throws(() => validateSchedule({ kind: "cron", expression: "* * * * *", timeZone: "Not/AZone" }));
});

it("anchors intervals to their anchor, not to completion, and keeps a fifteen minute floor", () => {
	const schedule: AutomationSchedule = { kind: "interval", anchor: utc("2026-01-01T00:00:00Z"), minutes: 15 };
	assert.equal(nextOccurrence(schedule, utc("2026-01-01T00:00:00Z")), utc("2026-01-01T00:15:00Z"));
	assert.equal(nextOccurrence(schedule, utc("2026-01-01T00:16:00Z")), utc("2026-01-01T00:30:00Z"));
	assert.throws(() => validateSchedule({ kind: "interval", anchor: 0, minutes: 14 }));
	assert.equal(
		nextScheduled(schedule, utc("2026-01-01T00:15:00Z"), utc("2026-01-01T00:15:00Z")),
		utc("2026-01-01T00:30:00Z"),
	);
});

it("finds cron occurrences in an explicit zone and skips nonexistent spring-forward wall times", () => {
	// America/New_York springs forward at 02:00 on 2026-03-08, so 02:30 does not exist that day.
	const schedule: AutomationSchedule = { kind: "cron", expression: "30 2 * * *", timeZone: "America/New_York" };
	const next = nextOccurrence(schedule, utc("2026-03-07T12:00:00Z"));
	assert.equal(new Date(next!).toISOString(), "2026-03-09T06:30:00.000Z");
	assert.equal(nextOccurrences(schedule, utc("2026-03-07T12:00:00Z"), 3).length, 3);
});

it("fires once at the first occurrence of a repeated fall-back wall time", () => {
	// 01:30 occurs twice on 2026-11-01 in New York: 05:30 UTC (EDT) and 06:30 UTC (EST). Fire the first only.
	const schedule: AutomationSchedule = { kind: "cron", expression: "30 1 * * *", timeZone: "America/New_York" };
	const first = nextOccurrence(schedule, utc("2026-10-31T12:00:00Z"));
	assert.equal(new Date(first!).toISOString(), "2026-11-01T05:30:00.000Z");
	const second = nextOccurrence(schedule, first!);
	assert.equal(new Date(second!).toISOString(), "2026-11-02T06:30:00.000Z");
});

it("enforces fifteen-minute spacing for frequent cron expressions", () => {
	const schedule: AutomationSchedule = { kind: "cron", expression: "* * * * *", timeZone: "UTC" };
	const first = nextOccurrence(schedule, utc("2026-01-01T00:00:00Z"))!;
	const second = nextScheduled(schedule, first, first)!;
	assert.equal(second - first, SPACING_MS);
	const list = nextOccurrences(schedule, utc("2026-01-01T00:00:00Z"), 3);
	assert.deepEqual(
		list.map((at) => new Date(at).toISOString()),
		["2026-01-01T00:01:00.000Z", "2026-01-01T00:16:00.000Z", "2026-01-01T00:31:00.000Z"],
	);
});

it("coalesces missed slots to the latest within 24 hours", () => {
	const schedule: AutomationSchedule = { kind: "cron", expression: "0 * * * *", timeZone: "UTC" };
	const slot = utc("2026-01-01T00:00:00Z");
	const now = utc("2026-01-01T05:30:00Z");
	assert.equal(latestMissed(schedule, slot, now), utc("2026-01-01T05:00:00Z"));
	const old = latestMissed(schedule, utc("2026-01-01T00:00:00Z"), utc("2026-01-03T00:00:00Z"), 24 * 3600_000);
	assert.equal(old, utc("2026-01-03T00:00:00Z"));
});

it("claims a once slot within grace and marks an expired one-off missed", () => {
	const at = utc("2026-01-01T09:00:00Z");
	const once = routine({ schedule: { kind: "once", at }, runtime: { runCount: 0, history: [], nextAt: at } });
	const onTime = claimAutomation(state(once), {
		sessionId: "s1",
		routineId: "r1",
		expectedRevision: 1,
		expectedNextAt: at,
		trigger: "scheduled",
		now: at + 30_000,
		...lease(at),
		conversation: conv(1),
	});
	assert.equal(onTime.answer.kind, "claimed");
	if (onTime.answer.kind !== "claimed") return;
	assert.equal(onTime.answer.run.runId, `auto:r1:1:${at}`);
	const claimed = onTime.value.routines[0]!;
	assert.equal(claimed.runtime.runCount, 1);
	assert.equal(claimed.runtime.nextAt, undefined);
	assert.equal(claimed.runtime.active?.phase, "claimed");
	assert.equal(onTime.value.starts.length, 1);

	const late = claimAutomation(state(once), {
		sessionId: "s1",
		routineId: "r1",
		expectedRevision: 1,
		expectedNextAt: at,
		trigger: "scheduled",
		now: at + GRACE_MS + 1,
		...lease(at),
		conversation: conv(1),
	});
	assert.equal(late.answer.kind, "skipped");
	assert.equal(late.answer.kind === "skipped" ? late.answer.reason : "", "missed");
	assert.equal(late.value.routines[0]!.runtime.runCount, 0);
	assert.equal(late.value.routines[0]!.runtime.nextAt, undefined);
	assert.equal(late.value.routines[0]!.runtime.history.at(-1)?.phase, "skipped");
});

it("skips overdue intervals or coalesces to the latest, never building a backlog", () => {
	const schedule: AutomationSchedule = { kind: "interval", anchor: 0, minutes: 60 };
	const slot = utc("2026-01-01T00:00:00Z");
	const now = utc("2026-01-01T03:30:00Z");
	const skipRoutine = routine({ schedule, catchUp: "skip", runtime: { runCount: 0, history: [], nextAt: slot } });
	const skipped = claimAutomation(state(skipRoutine), {
		sessionId: "s1",
		routineId: "r1",
		expectedRevision: 1,
		expectedNextAt: slot,
		trigger: "scheduled",
		now,
		...lease(now),
		conversation: conv(1),
	});
	assert.equal(skipped.answer.kind, "skipped");
	assert.equal(skipped.answer.kind === "skipped" ? skipped.answer.reason : "", "overdue");
	assert.equal(skipped.value.routines[0]!.runtime.nextAt, utc("2026-01-01T04:00:00Z"));

	const latestRoutine = routine({ schedule, catchUp: "latest", runtime: { runCount: 0, history: [], nextAt: slot } });
	const latest = claimAutomation(state(latestRoutine), {
		sessionId: "s1",
		routineId: "r1",
		expectedRevision: 1,
		expectedNextAt: slot,
		trigger: "scheduled",
		now,
		...lease(now),
		conversation: conv(1),
	});
	assert.equal(latest.answer.kind, "claimed");
	if (latest.answer.kind === "claimed") assert.equal(latest.answer.run.dueAt, utc("2026-01-01T03:00:00Z"));
	assert.equal(latest.value.routines[0]!.runtime.nextAt, utc("2026-01-01T04:00:00Z"));
});

it("records skips for overlap and hourly limits without counting a run", () => {
	const schedule: AutomationSchedule = { kind: "interval", anchor: 0, minutes: 60 };
	const slot = utc("2026-01-01T01:00:00Z");
	const active: AutomationRun = {
		runId: "busy",
		revision: 1,
		dueAt: slot - 60_000,
		trigger: "scheduled",
		conversation: conv(1),
		phase: "running",
		attempts: 1,
	};
	const busy = routine({
		schedule,
		runtime: { runCount: 1, history: [], nextAt: slot, active },
	});
	const overlap = claimAutomation(state(busy), {
		sessionId: "s1",
		routineId: "r1",
		expectedRevision: 1,
		expectedNextAt: slot,
		trigger: "scheduled",
		now: slot,
		...lease(slot),
		conversation: conv(1),
	});
	assert.equal(overlap.answer.kind === "skipped" ? overlap.answer.reason : "", "overlap");
	assert.equal(overlap.value.routines[0]!.runtime.runCount, 1);
	assert.equal(overlap.value.routines[0]!.runtime.nextAt, slot + 60 * 60_000);

	const full: Automations = {
		routines: [routine({ schedule, runtime: { runCount: 12, history: [], nextAt: slot } })],
		starts: Array.from({ length: 12 }, (_, i) => ({
			runId: `old-${i}`,
			sessionId: "s1",
			routineId: "r1",
			at: slot - 1,
		})),
	};
	const limited = claimAutomation(full, {
		sessionId: "s1",
		routineId: "r1",
		expectedRevision: 1,
		expectedNextAt: slot,
		trigger: "scheduled",
		now: slot,
		...lease(slot),
		conversation: conv(1),
	});
	assert.equal(limited.answer.kind === "skipped" ? limited.answer.reason : "", "limit");
	assert.equal(limited.value.routines[0]!.runtime.runCount, 12);
	assert.equal(limited.value.routines[0]!.runtime.nextAt, slot + 60 * 60_000);
});

it("stops future claims at maxRuns but delivers the run that reached the cap", () => {
	const schedule: AutomationSchedule = { kind: "interval", anchor: 0, minutes: 60 };
	const slot = utc("2026-01-01T01:00:00Z");
	const capped = routine({
		schedule,
		maxRuns: 2,
		runtime: { runCount: 1, history: [], nextAt: slot },
	});
	const result = claimAutomation(state(capped), {
		sessionId: "s1",
		routineId: "r1",
		expectedRevision: 1,
		expectedNextAt: slot,
		trigger: "scheduled",
		now: slot,
		...lease(slot),
		conversation: conv(1),
	});
	assert.equal(result.answer.kind, "claimed");
	const after = result.value.routines[0]!;
	assert.equal(after.runtime.runCount, 2);
	assert.equal(after.runtime.nextAt, undefined);
	assert.equal(after.runtime.active?.phase, "claimed");
	assert.equal(remainingRuns(after), 0);
	assert.equal(deriveStatus(after, slot), "claimed");
	const manual = claimAutomation(result.value, {
		sessionId: "s1",
		routineId: "r1",
		expectedRevision: 1,
		trigger: "manual",
		now: slot + 10_000,
		runId: "manual-after-cap",
		...lease(slot + 10_000),
		conversation: conv(1),
	});
	assert.equal(manual.answer.kind === "refused" ? manual.answer.reason : "", "active");
});

it("serializes racing claims: one wins, the next is stale or duplicate", () => {
	const schedule: AutomationSchedule = { kind: "interval", anchor: 0, minutes: 60 };
	const slot = utc("2026-01-01T01:00:00Z");
	const start = state(routine({ schedule, runtime: { runCount: 0, history: [], nextAt: slot } }));
	const args = {
		sessionId: "s1",
		routineId: "r1",
		expectedRevision: 1,
		expectedNextAt: slot,
		trigger: "scheduled" as const,
		now: slot,
		...lease(slot),
		conversation: conv(1),
	};
	const first = claimAutomation(start, args);
	const second = claimAutomation(first.value, args);
	assert.equal(first.answer.kind, "claimed");
	assert.equal(second.answer.kind === "refused" ? second.answer.reason : "", "stale_slot");

	const manual = claimAutomation(start, {
		sessionId: "s1",
		routineId: "r1",
		expectedRevision: 1,
		trigger: "manual",
		now: slot,
		runId: "manual-1",
		...lease(slot),
		conversation: conv(1),
	});
	assert.equal(manual.answer.kind, "claimed");
	const again = claimAutomation(manual.value, {
		sessionId: "s1",
		routineId: "r1",
		expectedRevision: 1,
		trigger: "manual",
		now: slot + 1,
		runId: "manual-1",
		...lease(slot + 1),
		conversation: conv(1),
	});
	assert.equal(again.answer.kind, "refused");
});

it("allows only one active run per project across routines", () => {
	const slot = utc("2026-01-01T01:00:00Z");
	const busy: AutomationRun = {
		runId: "other-run",
		revision: 1,
		dueAt: slot - 1,
		trigger: "scheduled",
		conversation: conv(1),
		phase: "running",
		attempts: 1,
		worker: conv(2),
	};
	const first = routine({ id: "r1", runtime: { runCount: 1, history: [], active: busy } });
	const second = routine({ id: "r2", runtime: { runCount: 0, history: [], nextAt: slot } });
	const scheduled = claimAutomation(state(first, second), {
		sessionId: "s1",
		routineId: "r2",
		expectedRevision: 1,
		expectedNextAt: slot,
		trigger: "scheduled",
		now: slot,
		...lease(slot),
		conversation: conv(1),
	});
	assert.equal(scheduled.answer.kind === "skipped" ? scheduled.answer.reason : "", "overlap");
	assert.equal(scheduled.value.routines[1]!.runtime.runCount, 0);
	const manual = claimAutomation(state(first, second), {
		sessionId: "s1",
		routineId: "r2",
		expectedRevision: 1,
		trigger: "manual",
		now: slot,
		runId: "manual-2",
		...lease(slot),
		conversation: conv(1),
	});
	assert.equal(manual.answer.kind === "refused" ? manual.answer.reason : "", "active_project");
});

it("rejects stale revisions and paused routines", () => {
	const start = state(routine({ runtime: { runCount: 0, history: [], nextAt: 1000 } }));
	const stale = claimAutomation(start, {
		sessionId: "s1",
		routineId: "r1",
		expectedRevision: 2,
		trigger: "scheduled",
		now: 1000,
		...lease(1000),
		conversation: conv(1),
	});
	assert.equal(stale.answer.kind === "refused" ? stale.answer.reason : "", "stale_revision");
	const paused = state(routine({ enabled: false, runtime: { runCount: 0, history: [], nextAt: 1000 } }));
	const off = claimAutomation(paused, {
		sessionId: "s1",
		routineId: "r1",
		expectedRevision: 1,
		trigger: "scheduled",
		now: 1000,
		...lease(1000),
		conversation: conv(1),
	});
	assert.equal(off.answer.kind === "refused" ? off.answer.reason : "", "disabled");
});

it("retries ambiguous delivery up to three times, then marks unknown holding the slot", () => {
	const slot = utc("2026-01-01T01:00:00Z");
	const start = state(routine({ runtime: { runCount: 0, history: [], nextAt: slot } }));
	const claimed = claimAutomation(start, {
		sessionId: "s1",
		routineId: "r1",
		expectedRevision: 1,
		expectedNextAt: slot,
		trigger: "scheduled",
		now: slot,
		...lease(slot),
		conversation: conv(1),
	});
	assert.equal(claimed.answer.kind, "claimed");
	if (claimed.answer.kind !== "claimed") return;
	const runId = claimed.answer.run.runId;
	let current = claimed.value;
	let expiry = claimed.answer.run.leaseUntil!;
	for (let attempt = 2; attempt <= 4; attempt++) {
		// Before expiry nothing happens.
		const early = nextAttempt(current, {
			sessionId: "s1",
			routineId: "r1",
			runId,
			now: expiry - 1,
			leaseId: `next-${attempt}`,
			leaseUntil: expiry - 1 + LEASE_MS,
			maxAttempts: 4,
		});
		assert.equal(early.answer.kind, "none");
		const renewed = nextAttempt(current, {
			sessionId: "s1",
			routineId: "r1",
			runId,
			now: expiry,
			leaseId: `next-${attempt}`,
			leaseUntil: expiry + LEASE_MS,
			maxAttempts: 4,
		});
		assert.equal(renewed.answer.kind, "renewed");
		assert.equal(renewed.answer.run?.attempts, attempt);
		current = renewed.value;
		expiry = renewed.answer.run!.leaseUntil!;
	}
	const exhausted = nextAttempt(current, {
		sessionId: "s1",
		routineId: "r1",
		runId,
		now: expiry,
		leaseId: "last",
		leaseUntil: expiry + LEASE_MS,
		maxAttempts: 4,
	});
	assert.equal(exhausted.answer.kind, "unknown");
	assert.equal(exhausted.value.routines[0]!.runtime.active?.phase, "unknown");
	assert.equal(exhausted.value.routines[0]!.runtime.active?.reasonCode, "delivery_exhausted");
});

it("fences delivery writes by lease and never regresses an early worker acknowledgement", () => {
	const slot = utc("2026-01-01T01:00:00Z");
	const claimed = claimAutomation(state(routine({ runtime: { runCount: 0, history: [], nextAt: slot } })), {
		sessionId: "s1",
		routineId: "r1",
		expectedRevision: 1,
		expectedNextAt: slot,
		trigger: "scheduled",
		now: slot,
		...lease(slot),
		conversation: conv(1),
	});
	assert.equal(claimed.answer.kind, "claimed");
	if (claimed.answer.kind !== "claimed") return;
	const run = claimed.answer.run;
	const staleLease = recordDelivery(claimed.value, {
		routineId: "r1",
		runId: run.runId,
		leaseId: "other",
		outcome: "queued",
		now: slot + 1,
	});
	assert.equal(staleLease.updated, false);
	const queued = recordDelivery(claimed.value, {
		routineId: "r1",
		runId: run.runId,
		leaseId: run.leaseId!,
		outcome: "queued",
		now: slot + 2,
	});
	assert.equal(queued.updated, true);
	assert.equal(queued.value.routines[0]!.runtime.active?.phase, "queued");
	// The worker begins early (claimed -> running), then the late queued write is refused.
	const earlyBegin = beginRun(claimed.value, {
		sessionId: "s1",
		runId: run.runId,
		conversation: conv(2),
		ticket: undefined,
		now: slot + 1,
	});
	// Main-route needs a ticket; dispatch first.
	const dispatched = dispatchRun(claimed.value, { sessionId: "s1", runId: run.runId, ticket: "t1", now: slot + 1 });
	assert.equal(dispatched.answer.kind, "ready");
	assert.equal(earlyBegin.answer.kind, "refused");
	const began = beginRun(dispatched.value, {
		sessionId: "s1",
		runId: run.runId,
		conversation: conv(2),
		ticket: "t1",
		now: slot + 2,
	});
	assert.equal(began.answer.kind, "started");
	const lateQueued = recordDelivery(began.value, {
		routineId: "r1",
		runId: run.runId,
		leaseId: run.leaseId!,
		outcome: "queued",
		now: slot + 3,
	});
	assert.equal(lateQueued.updated, false);
	const finished = finishRun(began.value, {
		sessionId: "s1",
		runId: run.runId,
		conversation: conv(2),
		outcome: "completed",
		now: slot + 4,
	});
	assert.equal(finished.answer.kind, "finished");
	const done = finished.value.routines[0]!;
	assert.equal(done.runtime.active, undefined);
	assert.equal(done.runtime.lastThread, conv(2));
	assert.equal(done.runtime.history.at(-1)?.phase, "completed");
	const last = done.runtime.history.at(-1)!;
	assert.equal("ticket" in last, false, "tickets are stripped from history");
	assert.equal("leaseId" in last, false, "leases are stripped from history");
});

it("validates tickets, exact thread keys and map ownership at pickup", () => {
	const slot = utc("2026-01-01T01:00:00Z");
	const mainRoutine = routine({ runtime: { runCount: 0, history: [], nextAt: slot } });
	const current = state(mainRoutine);
	const claimed = claimAutomation(current, {
		sessionId: "s1",
		routineId: "r1",
		expectedRevision: 1,
		expectedNextAt: slot,
		trigger: "scheduled",
		now: slot,
		...lease(slot),
		conversation: conv(1),
	});
	assert.equal(claimed.answer.kind, "claimed");
	if (claimed.answer.kind !== "claimed") return;
	const runId = claimed.answer.run.runId;
	const noTicket = beginRun(claimed.value, { sessionId: "s1", runId, conversation: conv(2), now: slot });
	assert.equal(noTicket.answer.kind === "refused" ? noTicket.answer.reason : "", "bad_ticket");
	const dispatched = dispatchRun(claimed.value, { sessionId: "s1", runId, ticket: "t1", now: slot });
	const wrong = beginRun(dispatched.value, { sessionId: "s1", runId, conversation: conv(2), ticket: "t2", now: slot });
	assert.equal(wrong.answer.kind === "refused" ? wrong.answer.reason : "", "bad_ticket");
	const began = beginRun(dispatched.value, { sessionId: "s1", runId, conversation: conv(2), ticket: "t1", now: slot });
	assert.equal(began.answer.kind, "started");
	const again = beginRun(began.value, { sessionId: "s1", runId, conversation: conv(2), ticket: "t1", now: slot });
	assert.equal(again.answer.kind === "refused" ? again.answer.reason : "", "not_queued");
	const other = finishRun(began.value, {
		sessionId: "s1",
		runId,
		conversation: conv(3),
		outcome: "completed",
		now: slot,
	});
	assert.equal(other.answer.kind === "refused" ? other.answer.reason : "", "not_claimant");

	const threadRoutine = routine({
		target: { kind: "thread", conversation: conv(5) },
		runtime: { runCount: 0, history: [], nextAt: slot },
	});
	const threadClaim = claimAutomation(state(threadRoutine), {
		sessionId: "s1",
		routineId: "r1",
		expectedRevision: 1,
		expectedNextAt: slot,
		trigger: "scheduled",
		now: slot,
		...lease(slot),
		conversation: conv(5),
	});
	assert.equal(threadClaim.answer.kind, "claimed");
	if (threadClaim.answer.kind !== "claimed") return;
	const wrongThread = beginRun(threadClaim.value, {
		sessionId: "s1",
		runId: threadClaim.answer.run.runId,
		conversation: conv(9),
		now: slot,
	});
	assert.equal(wrongThread.answer.kind === "refused" ? wrongThread.answer.reason : "", "wrong_thread");
	const rightThread = beginRun(threadClaim.value, {
		sessionId: "s1",
		runId: threadClaim.answer.run.runId,
		conversation: conv(5),
		now: slot,
	});
	assert.equal(rightThread.answer.kind, "started");
});

it("pauses pending work while keeping running work, and accepts completion after pause", () => {
	const slot = utc("2026-01-01T01:00:00Z");
	const queuedRun: AutomationRun = {
		runId: "q1",
		revision: 1,
		dueAt: slot,
		trigger: "scheduled",
		conversation: conv(1),
		phase: "queued",
		attempts: 1,
		queuedAt: slot,
	};
	const runningRun: AutomationRun = {
		runId: "run1",
		revision: 1,
		dueAt: slot,
		trigger: "scheduled",
		conversation: conv(1),
		phase: "running",
		attempts: 1,
		worker: conv(2),
		startedAt: slot,
	};
	const pausedPending = cancelPending(
		routine({ runtime: { runCount: 1, history: [], nextAt: slot + 60_000, active: queuedRun } }),
		slot + 10,
	);
	assert.equal(pausedPending.runtime.active, undefined);
	assert.equal(pausedPending.runtime.nextAt, undefined);
	assert.equal(pausedPending.runtime.history.at(-1)?.phase, "cancelled");
	const pausedRunning = cancelPending(
		routine({ runtime: { runCount: 1, history: [], nextAt: slot + 60_000, active: runningRun } }),
		slot + 10,
	);
	assert.equal(pausedRunning.runtime.active?.phase, "running");
	const finished = finishRun(state({ ...pausedRunning, enabled: false, revision: 2 }), {
		sessionId: "s1",
		runId: "run1",
		conversation: conv(2),
		outcome: "completed",
		now: slot + 20,
	});
	assert.equal(finished.answer.kind, "finished");
	assert.equal(finished.value.routines[0]!.runtime.lastThread, conv(2));
});

it("marks stale queued and running runs unknown and lets an editor close them", () => {
	const slot = utc("2026-01-01T01:00:00Z");
	const queuedRun: AutomationRun = {
		runId: "q1",
		revision: 1,
		dueAt: slot,
		trigger: "manual",
		conversation: conv(1),
		phase: "queued",
		attempts: 1,
		queuedAt: slot,
	};
	const queued = state(routine({ runtime: { runCount: 1, history: [], active: queuedRun } }));
	assert.equal(
		markUnknown(queued, { routineId: "r1", runId: "q1", phase: "queued", reason: "queued_timeout" }).updated,
		true,
	);
	const unknown = markUnknown(queued, {
		routineId: "r1",
		runId: "q1",
		phase: "queued",
		reason: "queued_timeout",
	}).value;
	assert.equal(unknown.routines[0]!.runtime.active?.phase, "unknown");
	assert.equal(deriveStatus(unknown.routines[0]!, slot + QUEUED_UNKNOWN_MS + 1), "unknown");
	const closed = closeUnknownRun(unknown, { routineId: "r1", runId: "q1", outcome: "failed", now: slot + 20 });
	assert.equal(closed.updated, true);
	assert.equal(closed.value.routines[0]!.runtime.active, undefined);
	assert.equal(closed.value.routines[0]!.runtime.history.at(-1)?.reasonCode, "closed");
});

it("summarizes runs without tickets or leases", () => {
	const run: AutomationRun = {
		runId: "auto:r1:1:1000",
		revision: 1,
		dueAt: 1000,
		trigger: "scheduled",
		conversation: conv(1),
		phase: "running",
		attempts: 2,
		leaseId: "l1",
		leaseUntil: 5000,
		ticket: "secret",
		startedAt: 1200,
		worker: conv(2),
	};
	const summary = summarizeRun(run);
	assert.deepEqual(Object.keys(summary).sort(), [
		"attempts",
		"conversation",
		"dueAt",
		"phase",
		"revision",
		"runId",
		"startedAt",
		"trigger",
		"worker",
	]);
	assert.equal(JSON.stringify(summary).includes("secret"), false);
	assert.equal(deriveStatus(routine({ runtime: { runCount: 0, history: [], active: run } }), 1200), "running");
	assert.equal(deriveStatus(routine({ enabled: false }), 1200), "paused");
	assert.equal(
		deriveStatus(routine({ runtime: { runCount: 0, history: [{ ...summary, phase: "completed" }] } }), 1200),
		"done",
	);
});

it("refuses execution in a session other than the routine's stored session", () => {
	const slot = utc("2026-01-01T01:00:00Z");
	const once = routine({
		sessionId: "s2" as AutomationRoutine["sessionId"],
		runtime: { runCount: 0, history: [], nextAt: slot },
	});
	const claim = claimAutomation(state(once), {
		sessionId: "s1",
		routineId: "r1",
		expectedRevision: 1,
		expectedNextAt: slot,
		trigger: "scheduled",
		now: slot,
		...lease(slot),
		conversation: conv(1),
	});
	assert.equal(claim.answer.kind === "refused" ? claim.answer.reason : "", "wrong_session");
	const manual = claimAutomation(state(once), {
		sessionId: "s1",
		routineId: "r1",
		expectedRevision: 1,
		trigger: "manual",
		now: slot,
		runId: "manual-wrong-session",
		...lease(slot),
		conversation: conv(1),
	});
	assert.equal(manual.answer.kind === "refused" ? manual.answer.reason : "", "wrong_session");
});

it("keeps a consumed one-off slot across pause, resume and revision changes", () => {
	const at = utc("2026-01-01T09:00:00Z");
	const once = routine({ schedule: { kind: "once", at }, runtime: { runCount: 0, history: [], nextAt: at } });
	const claimed = claimAutomation(state(once), {
		sessionId: "s1",
		routineId: "r1",
		expectedRevision: 1,
		expectedNextAt: at,
		trigger: "scheduled",
		now: at,
		...lease(at),
		conversation: conv(1),
	});
	assert.equal(claimed.answer.kind, "claimed");
	const fired = claimed.value.routines[0]!;
	assert.equal(fired.runtime.lastSlot, at);
	assert.equal(cursorFrom(fired.schedule, at + 10_000, fired.runtime.lastSlot), undefined);
	const paused = cancelPending(fired, at + 10_000);
	const resumedCursor = cursorFrom(paused.schedule, at + 20_000, paused.runtime.lastSlot);
	assert.equal(resumedCursor, undefined, "a fired one-off never re-arms on resume");
	// Even if a caller supplies the old slot at a newer revision, the consumed slot identity blocks a second run.
	const forged = routine({
		revision: 2,
		schedule: { kind: "once", at },
		runtime: { runCount: 1, history: [], nextAt: at, lastSlot: at },
	});
	const again = claimAutomation(state(forged), {
		sessionId: "s1",
		routineId: "r1",
		expectedRevision: 2,
		expectedNextAt: at,
		trigger: "scheduled",
		now: at + 1,
		...lease(at),
		conversation: conv(1),
	});
	assert.equal(again.answer.kind === "refused" ? again.answer.reason : "", "duplicate");
	// A new one-off time after the consumed one is allowed.
	const changed = routine({
		revision: 2,
		schedule: { kind: "once", at: at + 3_600_000 },
		runtime: { runCount: 1, history: [], lastSlot: at },
	});
	assert.equal(cursorFrom(changed.schedule, at + 10_000, changed.runtime.lastSlot), at + 3_600_000);
});

it("verifies a claim's session, revision, phase and lease just before sending", () => {
	const slot = utc("2026-01-01T01:00:00Z");
	const claimed = claimAutomation(state(routine({ runtime: { runCount: 0, history: [], nextAt: slot } })), {
		sessionId: "s1",
		routineId: "r1",
		expectedRevision: 1,
		expectedNextAt: slot,
		trigger: "scheduled",
		now: slot,
		...lease(slot),
		conversation: conv(1),
	});
	assert.equal(claimed.answer.kind, "claimed");
	if (claimed.answer.kind !== "claimed") return;
	const run = claimed.answer.run;
	assert.deepEqual(
		verifyClaim(claimed.value, { sessionId: "s1", routineId: "r1", runId: run.runId, leaseId: run.leaseId! }),
		{ ok: true },
	);
	assert.equal(
		verifyClaim(claimed.value, { sessionId: "s2", routineId: "r1", runId: run.runId, leaseId: run.leaseId! }).reason,
		"wrong_session",
	);
	assert.equal(
		verifyClaim(claimed.value, { sessionId: "s1", routineId: "r1", runId: run.runId, leaseId: "other" }).reason,
		"stale_lease",
	);
	const paused = state({ ...claimed.value.routines[0]!, enabled: false });
	assert.equal(
		verifyClaim(paused, { sessionId: "s1", routineId: "r1", runId: run.runId, leaseId: run.leaseId! }).reason,
		"disabled",
	);
});

it("publishes a safe summary projection and a credential-free editor projection", () => {
	const slot = utc("2026-01-01T01:00:00Z");
	const active: AutomationRun = {
		runId: "auto:r1:1:1",
		revision: 1,
		dueAt: slot,
		trigger: "scheduled",
		conversation: conv(1),
		phase: "claimed",
		attempts: 1,
		leaseId: "SECRET_LEASE",
		leaseUntil: slot + 120_000,
		ticket: "SECRET_TICKET",
	};
	const proposal = { id: "p1", action: "edit" as const, at: slot, prompt: "PROPOSED_SECRET_PROMPT" };
	const value: Automations = {
		routines: [
			routine({
				prompt: "SECRET_PROMPT",
				runtime: { runCount: 1, history: [], nextAt: slot, active, proposal },
			}),
		],
		starts: [],
	};
	const summaries = JSON.stringify(automationSummaries(value, slot));
	assert.equal(summaries.includes("SECRET_PROMPT"), false);
	assert.equal(summaries.includes("PROPOSED_SECRET_PROMPT"), false);
	assert.equal(summaries.includes("SECRET_LEASE"), false);
	assert.equal(summaries.includes("SECRET_TICKET"), false);
	assert.equal(summaries.includes("approvedBy"), false);
	const details = JSON.stringify(automationDetails(value, slot));
	assert.equal(details.includes("SECRET_PROMPT"), true);
	assert.equal(details.includes("PROPOSED_SECRET_PROMPT"), true);
	assert.equal(details.includes("SECRET_LEASE"), false);
	assert.equal(details.includes("SECRET_TICKET"), false);
	assert.equal(details.includes("leaseId"), false);
});

it("checks machine eligibility for thread targets, including main-route preferred threads", () => {
	const base = {
		main: conv(1),
		location: { machine: "m1", folder: "/work" } as never,
		conversations: [],
		settings: [],
		archivedSubagents: [],
	};
	const row = (conversation: ConversationKey, machine: string, busy = false) => ({
		conversation,
		name: "Thread",
		model: null,
		location: { machine, folder: "/work" } as never,
		run: busy ? ({ kind: "busy", work: undefined } as const) : ({ kind: "idle" } as const),
		lastActivityAt: 0,
		forked: false,
	});
	const ticked = [{ machine: "m1" as never, name: "One", folder: "/work" as never, vms: false }];
	const onTicked = { ...base, subagents: [row(conv(2), "m1")] } as never;
	assert.deepEqual(checkTarget(onTicked, { kind: "thread", conversation: conv(2) }, ticked), {
		ok: true,
		conversation: conv(2),
		busy: false,
	});
	const onUnticked = {
		...base,
		settings: [{ conversation: conv(2), location: { machine: "m2", folder: "/work" } }],
		subagents: [row(conv(2), "m2")],
	} as never;
	assert.deepEqual(checkTarget(onUnticked, { kind: "thread", conversation: conv(2) }, ticked), {
		ok: false,
		reason: "machine_not_ticked",
	});
	// With no machine ticked explicitly, only the project's own machine is eligible.
	const own = { ...base, subagents: [row(conv(2), "m1")] } as never;
	assert.equal(checkTarget(own, { kind: "thread", conversation: conv(2) }, []).ok, true);
	const other = {
		...base,
		settings: [{ conversation: conv(2), location: { machine: "m2", folder: "/work" } }],
		subagents: [row(conv(2), "m2")],
	} as never;
	assert.deepEqual(checkTarget(other, { kind: "thread", conversation: conv(2) }, []), {
		ok: false,
		reason: "machine_not_owned",
	});
	const archived = { ...base, subagents: [], archivedSubagents: [row(conv(2), "m1")] } as never;
	assert.deepEqual(checkTarget(archived, { kind: "thread", conversation: conv(2) }, ticked), {
		ok: false,
		reason: "archived_target",
	});
});

it("uses current settings, not stale worker reports, for effective thread location", () => {
	const ticked = [{ machine: "m1" as never, name: "One", folder: "/work" as never, vms: false }];
	const row = (machine: string) => ({
		conversation: conv(2),
		name: "Thread",
		model: null,
		location: { machine, folder: "/work" } as never,
		run: { kind: "idle" } as const,
		lastActivityAt: 1 as never,
		forked: false,
	});
	const settings = (conversation: ConversationKey, location: unknown) => ({
		conversation,
		location: location as never,
	});
	// Report still says allowed m1, but current settings moved the thread to unticked m2.
	const staleAllowed = {
		main: conv(1),
		location: { machine: "m1", folder: "/work" },
		conversations: [],
		settings: [settings(conv(2), { machine: "m2", folder: "/work" })],
		subagents: [row("m1")],
		archivedSubagents: [],
	} as never;
	assert.deepEqual(checkTarget(staleAllowed, { kind: "thread", conversation: conv(2) }, ticked), {
		ok: false,
		reason: "machine_not_ticked",
	});
	// Missing thread settings inherit main's current setting.
	const inheritMain = {
		main: conv(1),
		location: { machine: "m1", folder: "/work" },
		conversations: [],
		settings: [settings(conv(1), { machine: "m2", folder: "/work" })],
		subagents: [row("m1")],
		archivedSubagents: [],
	} as never;
	assert.deepEqual(checkTarget(inheritMain, { kind: "thread", conversation: conv(2) }, ticked), {
		ok: false,
		reason: "machine_not_ticked",
	});
	// Explicit null means nowhere, even when main/session and the report name a ticked machine.
	const nowhere = {
		main: conv(1),
		location: { machine: "m1", folder: "/work" },
		conversations: [],
		settings: [settings(conv(2), null)],
		subagents: [row("m1")],
		archivedSubagents: [],
	} as never;
	assert.deepEqual(checkTarget(nowhere, { kind: "thread", conversation: conv(2) }, ticked), {
		ok: false,
		reason: "no_location",
	});
	// Missing everywhere falls back to the session location.
	const sessionOnly = {
		main: conv(1),
		location: { machine: "m1", folder: "/work" },
		conversations: [],
		settings: [],
		subagents: [row("m2")],
		archivedSubagents: [],
	} as never;
	assert.deepEqual(checkTarget(sessionOnly, { kind: "thread", conversation: conv(2) }, ticked), {
		ok: true,
		conversation: conv(2),
		busy: false,
	});
});

it("has useful cron presets", () => {
	assert.equal(parseCron(PRESETS.hourly).minutes.join(), "0");
	assert.equal(PRESETS.weekly, "0 9 * * 1");
});
