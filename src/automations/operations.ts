// The automation methods on a project: human edits and approvals, agent proposals and execution, and the server-only
// state transitions the scheduler calls. I/O guards run before a serialized value.update; every revision, proposal,
// active-run and session-binding check that must hold is repeated inside that update against the current record.

import {
	type Caller,
	type Ctx,
	forbidden,
	idOf,
	invalid,
	type PersonId,
	type PiRoamPrincipal,
	type SessionId,
	type ThingId,
	type ThingListRow,
	ThingsList,
	type ThingValueAt,
	until,
	type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { AgentKind } from "@earendil-works/pi-roam/v1/sessions";
import {
	AUTOMATION_PROMPT_MAX,
	AUTOMATION_TITLE_MAX,
	type AutomationProposal,
	type AutomationRoutine,
	type AutomationRun,
	type AutomationSchedule,
	type Automations,
	type AutomationTarget,
	type Place,
	ROUTINES_MAX,
} from "../../contract.ts";
import { automationNow, newLeaseId, newRoutineId, newTicket } from "./clock.ts";
import { mainReference, sendReference, threadReference } from "./deliver.ts";
import {
	type AgentSnapshot,
	checkApprover,
	checkLiveProject,
	checkTarget,
	fail,
	isRegisteredThread,
	readAgent,
} from "./guards.ts";
import {
	automationDetail,
	automationSummary,
	beginRun,
	type ClaimArgs,
	cancelPending,
	claimAutomation,
	closeUnknownRun,
	cursorFrom,
	dispatchRun,
	finishRun,
	markUnknown,
	nextAttempt,
	recordDelivery,
	verifyClaim,
} from "./model.ts";
import { LEASE_MS, validateSchedule } from "./schedule.ts";

type Autos = ThingValueAt<Automations>;

export type AutomationContext = {
	readonly project: ThingId;
	readonly sessionId: SessionId;
	readonly autos: Autos;
	readonly caller: Caller;
	readonly places: () => readonly Place[];
};

const ws = (sessionId: SessionId) => sessionId as unknown as WorkspaceId;

function bad(reason: string): never {
	throw invalid("args", `projects: automations: ${reason}`);
}

function refuse(reason: string): never {
	throw forbidden(`projects: automations: ${reason}`);
}

function personOf(caller: Caller): PersonId | undefined {
	return caller.kind === "person" ? caller.person : undefined;
}

function clean<T extends object>(value: T): T {
	const out: Record<string, unknown> = {};
	for (const [key, item] of Object.entries(value)) if (item !== undefined) out[key] = item;
	return out as T;
}

function checkedSchedule(schedule: AutomationSchedule): AutomationSchedule {
	try {
		validateSchedule(schedule);
	} catch (error) {
		bad(error instanceof Error ? error.message : "invalid schedule");
	}
	return schedule;
}

function checkedMaxRuns(maxRuns: number | null | undefined): number | undefined {
	if (maxRuns === undefined || maxRuns === null) return undefined;
	if (!Number.isInteger(maxRuns) || maxRuns < 1) bad("maxRuns must be positive");
	return maxRuns;
}

async function snapshotOf(
	ctx: Ctx<PiRoamPrincipal>,
	sessionId: SessionId,
): Promise<
	{ readonly ok: true; readonly snapshot: AgentSnapshot; readonly agentThing: ThingId } | ReturnType<typeof fail>
> {
	const list = await ctx.get(ThingsList, { workspace: ws(sessionId), kind: AgentKind.name, from: "here" });
	let rows: readonly ThingListRow[];
	try {
		const value = await until(list.list, (now) => now !== undefined, ctx);
		rows = value.rows;
	} finally {
		list.release();
	}
	if (rows.length !== 1) return fail("missing_session_agent");
	const agentThing = idOf(AgentKind, rows[0]!);
	if (agentThing === undefined) return fail("missing_session_agent");
	const snapshot = await readAgent(ctx, sessionId, agentThing);
	return { ok: true, snapshot, agentThing };
}

function sameTarget(a: AutomationTarget, b: AutomationTarget): boolean {
	if (a.kind !== b.kind) return false;
	if (a.kind === "main") return true;
	return b.kind === "thread" && a.conversation === b.conversation;
}

function findRoutine(current: Automations, id: string): AutomationRoutine | undefined {
	return current.routines.find((one) => one.id === id);
}

function replaceWith(current: Automations, routine: AutomationRoutine): Automations {
	return { ...current, routines: current.routines.map((one) => (one.id === routine.id ? routine : one)) };
}

/** Checks for editor definition changes: the current session's live project and a valid target. */
async function definitionGuards(
	ctx: Ctx<PiRoamPrincipal>,
	project: ThingId,
	sessionId: SessionId,
	target: AutomationTarget | undefined,
	places: () => readonly Place[],
): Promise<
	{ readonly ok: true; readonly parentId: WorkspaceId; readonly snapshot: AgentSnapshot } | ReturnType<typeof fail>
> {
	const live = await checkLiveProject(ctx, sessionId, project);
	if (!live.ok) return live;
	const agent = await snapshotOf(ctx, sessionId);
	if (!agent.ok) return agent;
	if (target !== undefined) {
		const checked = checkTarget(agent.snapshot, target, places());
		if (!checked.ok) return checked;
	}
	return { ok: true, parentId: live.parentId, snapshot: agent.snapshot };
}

async function requireApprover(
	ctx: Ctx<PiRoamPrincipal>,
	project: ThingId,
	sessionId: SessionId,
	caller: Caller,
): Promise<PersonId> {
	const person = personOf(caller);
	if (person === undefined) refuse("unapproved");
	const check = await checkApprover(ctx, sessionId, project, person);
	if (!check.ok) refuse(check.reason);
	return person;
}

type ExecutionTarget =
	| { readonly ok: true; readonly conversation: ConversationKey; readonly snapshot: AgentSnapshot }
	| ReturnType<typeof fail>;

/** Rechecks the routine's exact session, live project, approver, and target right before use. */
async function executionTarget(
	ctx: Ctx<PiRoamPrincipal>,
	project: ThingId,
	sessionId: SessionId,
	routine: AutomationRoutine,
	places: readonly Place[],
	busyBlocks: boolean,
): Promise<ExecutionTarget> {
	if (routine.sessionId !== sessionId) return fail("wrong_session");
	const live = await checkLiveProject(ctx, sessionId, project, routine.parentId);
	if (!live.ok) return live;
	const approver = await checkApprover(ctx, sessionId, project, routine.approvedBy);
	if (!approver.ok) return approver;
	const snapshot = await readAgent(ctx, sessionId, approver.agentThing);
	const target = checkTarget(snapshot, routine.target, places);
	if (!target.ok) return target;
	if (busyBlocks && target.busy) return fail("busy");
	if (target.conversation === undefined) return fail("no_target");
	return { ok: true, conversation: target.conversation, snapshot };
}

export function automationMethods(env: AutomationContext) {
	const { project, sessionId, autos, caller, places } = env;
	const currentValue = () => autos.value.value;
	const detailOf = (routine: AutomationRoutine) => automationDetail(routine, automationNow());
	const summaryOf = (routine: AutomationRoutine) => automationSummary(routine, automationNow());

	const plain = <T>(value: T): T => (value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T));

	const update = async <T>(
		ctx: Ctx<PiRoamPrincipal>,
		fn: (current: Automations) => { readonly value: Automations; readonly result: T },
	): Promise<T> => {
		let result: T | undefined;
		await autos.update((current) => {
			const out = fn(current);
			result = plain(out.result);
			return out.value;
		}, ctx);
		return result as T;
	};

	const verifyClaimNow = async (ctx: Ctx<PiRoamPrincipal>, routineId: string, runId: string, leaseId: string) => {
		let answer: { readonly ok: boolean; readonly reason?: string } = { ok: false, reason: "not_verified" };
		await autos.update((current) => {
			answer = verifyClaim(current, { sessionId, routineId, runId, leaseId });
			return current;
		}, ctx);
		return answer;
	};

	const recordDeliveryNow = async (
		ctx: Ctx<PiRoamPrincipal>,
		args: {
			readonly routineId: string;
			readonly runId: string;
			readonly leaseId: string;
			readonly outcome: "queued" | "failed" | "unknown";
			readonly now: number;
			readonly reason?: string;
		},
	) => {
		let updated = false;
		await autos.update((current) => {
			const out = recordDelivery(current, args);
			updated = out.updated;
			return out.value;
		}, ctx);
		return updated;
	};

	const addAutomation = async (
		args: {
			readonly title: string;
			readonly prompt: string;
			readonly schedule: AutomationSchedule;
			readonly target: AutomationTarget;
			readonly maxRuns?: number | null;
			readonly catchUp?: "skip" | "latest";
			readonly enabled?: boolean;
		},
		ctx: Ctx<PiRoamPrincipal>,
	) => {
		const schedule = checkedSchedule(args.schedule);
		const maxRuns = checkedMaxRuns(args.maxRuns);
		const enabled = args.enabled ?? true;
		const guard = await definitionGuards(ctx, project, sessionId, args.target, places);
		if (!guard.ok) refuse(guard.reason);
		let approvedBy: PersonId | undefined;
		if (enabled) approvedBy = await requireApprover(ctx, project, sessionId, caller);
		const now = automationNow();
		const routine: AutomationRoutine = clean({
			id: newRoutineId(),
			revision: 1,
			title: args.title,
			prompt: args.prompt,
			enabled,
			sessionId,
			parentId: guard.parentId,
			approvedBy,
			target: args.target,
			maxRuns,
			catchUp: args.catchUp ?? "skip",
			schedule,
			runtime: {
				...(enabled ? { nextAt: cursorFrom(schedule, now) } : {}),
				runCount: 0,
				history: [],
			},
		}) as AutomationRoutine;
		const made = await update(ctx, (current) => {
			if (current.routines.length >= ROUTINES_MAX) bad("a project has at most 20 routines");
			return { value: { ...current, routines: [...current.routines, routine] }, result: routine };
		});
		return { routine: detailOf(made) };
	};

	const updateAutomation = async (
		args: {
			readonly id: string;
			readonly revision: number;
			readonly title?: string;
			readonly prompt?: string;
			readonly schedule?: AutomationSchedule;
			readonly target?: AutomationTarget;
			readonly maxRuns?: number | null;
			readonly catchUp?: "skip" | "latest";
			readonly rebind?: boolean;
		},
		ctx: Ctx<PiRoamPrincipal>,
	) => {
		const snapshot = currentValue();
		const before = findRoutine(snapshot, args.id);
		if (before === undefined) bad("missing routine");
		const live = await checkLiveProject(ctx, sessionId, project);
		if (!live.ok) refuse(live.reason);
		const movedBefore = before.sessionId !== sessionId || before.parentId !== live.parentId;
		if (movedBefore) {
			if (args.rebind !== true) bad("rebind_required");
			if (before.target.kind === "thread" && args.target === undefined) bad("reselect_target");
		}
		const schedule = args.schedule === undefined ? before.schedule : checkedSchedule(args.schedule);
		const guard = await definitionGuards(ctx, project, sessionId, args.target ?? before.target, places);
		if (!guard.ok) refuse(guard.reason);
		const approver = before.enabled ? await requireApprover(ctx, project, sessionId, caller) : undefined;
		const now = automationNow();
		const changed = await update(ctx, (current) => {
			const routine = findRoutine(current, args.id);
			if (routine === undefined) bad("missing routine");
			if (routine.revision !== args.revision) bad("stale revision");
			if (routine.runtime.active !== undefined) bad("active run");
			if (routine.enabled && approver === undefined) refuse("unapproved");
			const moved = routine.sessionId !== sessionId || routine.parentId !== guard.parentId;
			if (moved) {
				if (args.rebind !== true) bad("rebind_required");
				if (routine.target.kind === "thread" && args.target === undefined) bad("reselect_target");
			}
			const nextSchedule = args.schedule === undefined ? routine.schedule : schedule;
			const maxRuns = args.maxRuns === undefined ? routine.maxRuns : checkedMaxRuns(args.maxRuns);
			const scheduleChanged = args.schedule !== undefined;
			const wasExhausted = routine.maxRuns !== undefined && routine.runtime.runCount >= routine.maxRuns;
			const nextStarts = wasExhausted && (maxRuns === undefined || routine.runtime.runCount < maxRuns);
			let nextAt = routine.runtime.nextAt;
			if (!routine.enabled) nextAt = undefined;
			else if (scheduleChanged || nextStarts || moved)
				nextAt = cursorFrom(nextSchedule, now, routine.runtime.lastSlot);
			const nextRoutine: AutomationRoutine = clean({
				...routine,
				revision: routine.revision + 1,
				title: args.title ?? routine.title,
				prompt: args.prompt ?? routine.prompt,
				schedule: nextSchedule,
				target: args.target ?? routine.target,
				maxRuns,
				catchUp: args.catchUp ?? routine.catchUp,
				approvedBy: routine.enabled ? approver : undefined,
				sessionId,
				parentId: guard.parentId,
				runtime: clean({
					...routine.runtime,
					...(moved ? { lastThread: undefined } : {}),
					nextAt,
					proposal: undefined,
				}),
			}) as AutomationRoutine;
			return { value: replaceWith(current, nextRoutine), result: nextRoutine };
		});
		return { routine: detailOf(changed) };
	};

	const setAutomationEnabled = async (
		args: { readonly id: string; readonly revision: number; readonly enabled: boolean },
		ctx: Ctx<PiRoamPrincipal>,
	) => {
		const snapshot = currentValue();
		const before = findRoutine(snapshot, args.id);
		if (before === undefined) bad("missing routine");
		let guard: Awaited<ReturnType<typeof definitionGuards>> | undefined;
		let approver: PersonId | undefined;
		if (args.enabled) {
			guard = await definitionGuards(ctx, project, sessionId, before.target, places);
			if (!guard.ok) refuse(guard.reason);
			if (before.sessionId !== sessionId || before.parentId !== guard.parentId) bad("rebind_required");
			approver = await requireApprover(ctx, project, sessionId, caller);
		}
		const now = automationNow();
		const changed = await update(ctx, (current) => {
			const routine = findRoutine(current, args.id);
			if (routine === undefined) bad("missing routine");
			if (routine.revision !== args.revision) bad("stale revision");
			let nextRoutine: AutomationRoutine;
			if (args.enabled) {
				if (guard === undefined || !guard.ok) refuse(guard?.ok === false ? guard.reason : "unapproved");
				if (approver === undefined) refuse("unapproved");
				if (routine.sessionId !== sessionId || routine.parentId !== guard.parentId) bad("rebind_required");
				nextRoutine = clean({
					...routine,
					enabled: true,
					approvedBy: approver,
					revision: routine.revision + 1,
					runtime: clean({
						...routine.runtime,
						nextAt: cursorFrom(routine.schedule, now, routine.runtime.lastSlot),
						proposal: undefined,
					}),
				}) as AutomationRoutine;
			} else {
				const cancelled = cancelPending(routine, now);
				nextRoutine = clean({
					...cancelled,
					enabled: false,
					revision: routine.revision + 1,
					runtime: clean({ ...cancelled.runtime, nextAt: undefined, proposal: undefined }),
				}) as AutomationRoutine;
			}
			return { value: replaceWith(current, nextRoutine), result: nextRoutine };
		});
		return { routine: detailOf(changed) };
	};

	const removeAutomation = async (
		args: { readonly id: string; readonly revision: number },
		ctx: Ctx<PiRoamPrincipal>,
	) => {
		await autos.update((current) => {
			const routine = findRoutine(current, args.id);
			if (routine === undefined) bad("missing routine");
			if (routine.revision !== args.revision) bad("stale revision");
			if (routine.runtime.active !== undefined) bad("active run");
			return { ...current, routines: current.routines.filter((one) => one.id !== args.id) };
		}, ctx);
		return null;
	};

	const runNowInternal = async (
		id: string,
		actionId: string | undefined,
		ctx: Ctx<PiRoamPrincipal>,
		expectedProposal?: { readonly proposalId: string },
	) => {
		const snapshot = currentValue();
		const routine = findRoutine(snapshot, id);
		if (routine === undefined) bad("missing routine");
		if (routine.sessionId !== sessionId) refuse("wrong_session");
		if (!routine.enabled) bad("routine is paused");
		const live = await checkLiveProject(ctx, sessionId, project, routine.parentId);
		if (!live.ok) refuse(live.reason);
		const guard = await definitionGuards(ctx, project, sessionId, routine.target, places);
		if (!guard.ok) refuse(guard.reason);
		const target = checkTarget(guard.snapshot, routine.target, places());
		if (!target.ok) refuse(target.reason);
		if (target.busy) bad("target thread is busy");
		if (expectedProposal !== undefined) {
			const proposal = routine.runtime.proposal;
			if (proposal === undefined || proposal.id !== expectedProposal.proposalId || proposal.action !== "run")
				bad("stale proposal");
		}
		const person = await requireApprover(ctx, project, sessionId, caller);
		const runId = actionId ?? crypto.randomUUID();
		if (runId.length > 100) bad("actionId too long");
		const leaseId = newLeaseId();
		const now = automationNow();
		const leaseUntil = now + LEASE_MS;
		let answer: ReturnType<typeof claimAutomation>["answer"] | undefined;
		await autos.update((current) => {
			const existing = findRoutine(current, id);
			if (existing === undefined) bad("missing routine");
			if (existing.revision !== routine.revision) bad("stale revision");
			if (existing.sessionId !== sessionId) refuse("wrong_session");
			if (existing.parentId !== guard.parentId) refuse("moved");
			if (!sameTarget(existing.target, routine.target)) bad("stale revision");
			if (expectedProposal !== undefined) {
				const proposal = existing.runtime.proposal;
				if (proposal === undefined || proposal.id !== expectedProposal.proposalId || proposal.action !== "run")
					bad("stale proposal");
			}
			let prepared = existing;
			if (
				prepared.approvedBy !== person ||
				(expectedProposal !== undefined && prepared.runtime.proposal !== undefined)
			) {
				prepared = clean({
					...prepared,
					approvedBy: person,
					revision: prepared.revision + 1,
					runtime: clean({ ...prepared.runtime, proposal: undefined }),
				}) as AutomationRoutine;
			}
			const base = replaceWith(current, prepared);
			const args: ClaimArgs = {
				sessionId,
				routineId: id,
				expectedRevision: prepared.revision,
				trigger: "manual",
				now,
				leaseId,
				leaseUntil,
				conversation: target.conversation,
				runId,
			};
			const out = claimAutomation(base, args);
			answer = plain(out.answer);
			return out.answer.kind === "claimed" ? out.value : current;
		}, ctx);
		if (answer === undefined || answer.kind !== "claimed")
			bad(answer?.kind === "refused" ? answer.reason : "not claimed");
		const claimed = answer.run;
		const conversation = claimed.conversation!;
		// Final recheck before sending: session binding, approver, target and the exact persisted conversation.
		const claimedRoutine = findRoutine(currentValue(), id);
		const finalCheck =
			claimedRoutine === undefined
				? fail("missing")
				: await executionTarget(ctx, project, sessionId, claimedRoutine, places(), true);
		if (!finalCheck.ok || finalCheck.conversation !== conversation) {
			await recordDeliveryNow(ctx, {
				routineId: id,
				runId,
				leaseId,
				outcome: "failed",
				now: automationNow(),
				reason: !finalCheck.ok ? finalCheck.reason : "target_changed",
			});
			const failed = findRoutine(currentValue(), id);
			if (failed === undefined) bad("missing routine");
			return { runId, routine: detailOf(failed) };
		}
		const verified = await verifyClaimNow(ctx, id, runId, leaseId);
		if (!verified.ok) {
			await recordDeliveryNow(ctx, {
				routineId: id,
				runId,
				leaseId,
				outcome: "failed",
				now: automationNow(),
				reason: verified.reason ?? "claim_lost",
			});
			const failed = findRoutine(currentValue(), id);
			if (failed === undefined) bad("missing routine");
			return { runId, routine: detailOf(failed) };
		}
		const text =
			claimedRoutine!.target.kind === "main"
				? mainReference(runId, claimedRoutine!.title)
				: threadReference(runId, claimedRoutine!.title);
		const sent = await sendReference(ctx, sessionId, conversation, runId, text);
		if (sent.kind !== "ambiguous") {
			await recordDeliveryNow(ctx, {
				routineId: id,
				runId,
				leaseId,
				outcome: sent.kind === "sent" ? "queued" : "failed",
				now: automationNow(),
				reason: sent.kind === "sent" ? undefined : sent.reason,
			});
		}
		const updated = findRoutine(currentValue(), id);
		if (updated === undefined) bad("missing routine");
		return { runId, routine: detailOf(updated) };
	};

	const runAutomationNow = async (
		args: { readonly id: string; readonly actionId?: string },
		ctx: Ctx<PiRoamPrincipal>,
	) => runNowInternal(args.id, args.actionId, ctx);

	const closeAutomationRun = async (
		args: { readonly id: string; readonly runId: string; readonly outcome: "completed" | "failed" },
		ctx: Ctx<PiRoamPrincipal>,
	) => {
		const live = await checkLiveProject(ctx, sessionId, project);
		if (!live.ok) refuse(live.reason);
		const now = automationNow();
		const changed = await update(ctx, (current) => {
			const out = closeUnknownRun(current, { routineId: args.id, runId: args.runId, outcome: args.outcome, now });
			if (!out.updated) bad("no unknown run to close");
			const routine = findRoutine(out.value, args.id);
			if (routine === undefined) bad("missing routine");
			return { value: out.value, result: routine };
		});
		return { routine: detailOf(changed) };
	};

	const dismissAutomationProposal = async (
		args: { readonly id: string; readonly revision: number; readonly proposalId: string },
		ctx: Ctx<PiRoamPrincipal>,
	) => {
		const changed = await update(ctx, (current) => {
			const routine = findRoutine(current, args.id);
			if (routine === undefined) bad("missing routine");
			if (routine.revision !== args.revision) bad("stale revision");
			const proposal = routine.runtime.proposal;
			if (proposal === undefined || proposal.id !== args.proposalId) bad("stale proposal");
			const nextRoutine: AutomationRoutine = clean({
				...routine,
				runtime: clean({ ...routine.runtime, proposal: undefined }),
			}) as AutomationRoutine;
			return { value: replaceWith(current, nextRoutine), result: nextRoutine };
		});
		return { routine: detailOf(changed) };
	};

	const confirmAutomationProposal = async (
		args: { readonly id: string; readonly revision: number; readonly proposalId: string },
		ctx: Ctx<PiRoamPrincipal>,
	): Promise<{ readonly removed: boolean; readonly routine?: import("../../contract.ts").AutomationDetail }> => {
		const snapshot = currentValue();
		const before = findRoutine(snapshot, args.id);
		if (before === undefined) bad("missing routine");
		if (before.revision !== args.revision) bad("stale revision");
		const proposal = before.runtime.proposal;
		if (proposal === undefined || proposal.id !== args.proposalId) bad("stale proposal");
		const now = automationNow();
		if (proposal.action === "delete") {
			await autos.update((current) => {
				const routine = findRoutine(current, args.id);
				if (routine === undefined) bad("missing routine");
				if (routine.revision !== args.revision) bad("stale revision");
				const pending = routine.runtime.proposal;
				if (pending === undefined || pending.id !== args.proposalId || pending.action !== "delete")
					bad("stale proposal");
				if (routine.runtime.active !== undefined) bad("active run");
				return { ...current, routines: current.routines.filter((one) => one.id !== args.id) };
			}, ctx);
			return { removed: true };
		}
		if (proposal.action === "run") {
			const started = await runNowInternal(args.id, undefined, ctx, { proposalId: args.proposalId });
			return { removed: false, routine: started.routine };
		}
		if (proposal.action === "pause") {
			const changed = await update(ctx, (current) => {
				const routine = findRoutine(current, args.id);
				if (routine === undefined) bad("missing routine");
				if (routine.revision !== args.revision) bad("stale revision");
				const pending = routine.runtime.proposal;
				if (pending === undefined || pending.id !== args.proposalId || pending.action !== "pause")
					bad("stale proposal");
				const cancelled = cancelPending(routine, now);
				const nextRoutine = clean({
					...cancelled,
					enabled: false,
					revision: routine.revision + 1,
					runtime: clean({ ...cancelled.runtime, nextAt: undefined, proposal: undefined }),
				}) as AutomationRoutine;
				return { value: replaceWith(current, nextRoutine), result: nextRoutine };
			});
			return { removed: false, routine: detailOf(changed) };
		}
		// Proposal action "edit". A moved routine is never silently rebound by confirming an agent proposal.
		const live = await checkLiveProject(ctx, sessionId, project);
		if (!live.ok) refuse(live.reason);
		if (before.sessionId !== sessionId || before.parentId !== live.parentId) bad("rebind_required");
		const target = proposal.target ?? before.target;
		const guard = await definitionGuards(ctx, project, sessionId, target, places);
		if (!guard.ok) refuse(guard.reason);
		const approver = before.enabled ? await requireApprover(ctx, project, sessionId, caller) : undefined;
		const changed = await update(ctx, (current) => {
			const routine = findRoutine(current, args.id);
			if (routine === undefined) bad("missing routine");
			if (routine.revision !== args.revision) bad("stale revision");
			const pending = routine.runtime.proposal;
			if (pending === undefined || pending.id !== args.proposalId || pending.action !== "edit")
				bad("stale proposal");
			if (routine.runtime.active !== undefined) bad("active run");
			if (routine.sessionId !== sessionId || routine.parentId !== guard.parentId) bad("rebind_required");
			if (routine.enabled && approver === undefined) refuse("unapproved");
			const schedule = pending.schedule === undefined ? routine.schedule : checkedSchedule(pending.schedule);
			const nextTarget = pending.target ?? routine.target;
			const maxRuns = pending.maxRuns === undefined ? routine.maxRuns : checkedMaxRuns(pending.maxRuns);
			const scheduleChanged = pending.schedule !== undefined;
			const wasExhausted = routine.maxRuns !== undefined && routine.runtime.runCount >= routine.maxRuns;
			const nextStarts = wasExhausted && (maxRuns === undefined || routine.runtime.runCount < maxRuns);
			let nextAt = routine.runtime.nextAt;
			if (!routine.enabled) nextAt = undefined;
			else if (scheduleChanged || nextStarts) nextAt = cursorFrom(schedule, now, routine.runtime.lastSlot);
			const nextRoutine: AutomationRoutine = clean({
				...routine,
				revision: routine.revision + 1,
				title: pending.title ?? routine.title,
				prompt: pending.prompt ?? routine.prompt,
				schedule,
				target: nextTarget,
				maxRuns,
				catchUp: pending.catchUp ?? routine.catchUp,
				approvedBy: routine.enabled ? approver : undefined,
				runtime: clean({
					...routine.runtime,
					nextAt,
					proposal: undefined,
				}),
			}) as AutomationRoutine;
			return { value: replaceWith(current, nextRoutine), result: nextRoutine };
		});
		return { removed: false, routine: detailOf(changed) };
	};

	const proposeAutomation = async (
		args: {
			readonly action: "create" | "edit" | "pause" | "run" | "delete";
			readonly id?: string;
			readonly title?: string;
			readonly prompt?: string;
			readonly schedule?: AutomationSchedule;
			readonly target?: AutomationTarget;
			readonly maxRuns?: number | null;
			readonly catchUp?: "skip" | "latest";
		},
		ctx: Ctx<PiRoamPrincipal>,
	) => {
		if (caller.kind === "agent" && caller.session !== sessionId) refuse("wrong_session");
		const now = automationNow();
		if (args.action === "create") {
			if (
				args.title === undefined ||
				args.prompt === undefined ||
				args.schedule === undefined ||
				args.target === undefined
			)
				bad("a new draft needs title, prompt, schedule and target");
			const schedule = checkedSchedule(args.schedule);
			const maxRuns = checkedMaxRuns(args.maxRuns);
			const guard = await definitionGuards(ctx, project, sessionId, args.target, places);
			if (!guard.ok) refuse(guard.reason);
			const routine: AutomationRoutine = clean({
				id: newRoutineId(),
				revision: 1,
				title: args.title.slice(0, AUTOMATION_TITLE_MAX),
				prompt: args.prompt.slice(0, AUTOMATION_PROMPT_MAX),
				enabled: false,
				sessionId,
				parentId: guard.parentId,
				target: args.target,
				maxRuns,
				catchUp: args.catchUp ?? "skip",
				schedule,
				runtime: { runCount: 0, history: [] },
			}) as AutomationRoutine;
			const made = await update(ctx, (current) => {
				if (current.routines.length >= ROUTINES_MAX) bad("a project has at most 20 routines");
				return { value: { ...current, routines: [...current.routines, routine] }, result: routine };
			});
			return { routine: summaryOf(made) };
		}
		if (args.id === undefined) bad("a routine id is needed");
		const snapshot = currentValue();
		const routine = findRoutine(snapshot, args.id);
		if (routine === undefined) bad("missing routine");
		const live = await checkLiveProject(ctx, sessionId, project);
		if (!live.ok) refuse(live.reason);
		let proposal: AutomationProposal;
		if (args.action === "edit") {
			if (
				args.title === undefined &&
				args.prompt === undefined &&
				args.schedule === undefined &&
				args.target === undefined &&
				args.maxRuns === undefined &&
				args.catchUp === undefined
			)
				bad("an edit proposal needs a field to change");
			const schedule = args.schedule === undefined ? undefined : checkedSchedule(args.schedule);
			if (args.target !== undefined) {
				const guard = await definitionGuards(ctx, project, sessionId, args.target, places);
				if (!guard.ok) refuse(guard.reason);
			}
			proposal = clean({
				id: newTicket(),
				action: "edit" as const,
				at: now,
				...(args.title === undefined ? {} : { title: args.title.slice(0, AUTOMATION_TITLE_MAX) }),
				...(args.prompt === undefined ? {} : { prompt: args.prompt.slice(0, AUTOMATION_PROMPT_MAX) }),
				...(schedule === undefined ? {} : { schedule }),
				...(args.target === undefined ? {} : { target: args.target }),
				...(args.maxRuns === undefined ? {} : { maxRuns: checkedMaxRuns(args.maxRuns) ?? null }),
				...(args.catchUp === undefined ? {} : { catchUp: args.catchUp }),
			}) as AutomationProposal;
		} else {
			proposal = { id: newTicket(), action: args.action, at: now } as AutomationProposal;
		}
		const changed = await update(ctx, (current) => {
			const existing = findRoutine(current, args.id!);
			if (existing === undefined) bad("missing routine");
			const nextRoutine: AutomationRoutine = clean({
				...existing,
				runtime: clean({ ...existing.runtime, proposal }),
			}) as AutomationRoutine;
			return { value: replaceWith(current, nextRoutine), result: nextRoutine };
		});
		return { routine: summaryOf(changed) };
	};

	const dispatchAutomation = async (
		args: { readonly runId: string; readonly conversation: ConversationKey },
		ctx: Ctx<PiRoamPrincipal>,
	) => {
		if (caller.kind !== "agent" || caller.session !== sessionId) refuse("wrong_caller");
		const snapshot = currentValue();
		const routine = snapshot.routines.find((one) => one.runtime.active?.runId === args.runId);
		if (routine === undefined) return { kind: "refused" as const, reason: "missing" };
		if (routine.sessionId !== sessionId) return { kind: "refused" as const, reason: "wrong_session" };
		if (routine.target.kind !== "main") return { kind: "refused" as const, reason: "not_main" };
		const live = await checkLiveProject(ctx, sessionId, project, routine.parentId);
		if (!live.ok) return { kind: "refused" as const, reason: live.reason };
		const approver = await checkApprover(ctx, sessionId, project, routine.approvedBy);
		if (!approver.ok) return { kind: "refused" as const, reason: approver.reason };
		const agent = await readAgent(ctx, sessionId, approver.agentThing);
		if (agent.main === null || args.conversation !== agent.main)
			return { kind: "refused" as const, reason: "not_main_conversation" };
		// Preferred thread must be an eligible, idle registered thread on a ticked machine.
		let preferred: ConversationKey | undefined;
		if (routine.runtime.lastThread !== undefined) {
			const row = agent.subagents.find((one) => one.conversation === routine.runtime.lastThread);
			const checked = checkTarget(agent, { kind: "thread", conversation: routine.runtime.lastThread }, places());
			if (row !== undefined && row.run.kind === "idle" && checked.ok && checked.busy !== true)
				preferred = routine.runtime.lastThread;
		}
		const ticket = newTicket();
		let answer:
			| {
					readonly kind: "ready" | "refused";
					readonly ticket?: string;
					readonly routine?: AutomationRoutine;
					readonly reason?: string;
			  }
			| undefined;
		await autos.update((current) => {
			const out = dispatchRun(current, { sessionId, runId: args.runId, ticket, now: automationNow() });
			answer = plain(out.answer);
			return out.value;
		}, ctx);
		if (
			answer === undefined ||
			answer.kind !== "ready" ||
			answer.routine === undefined ||
			answer.ticket === undefined
		)
			return { kind: "refused" as const, reason: answer?.reason ?? "not_queued" };
		return {
			kind: "ready" as const,
			runId: args.runId,
			routineId: answer.routine.id,
			revision: answer.routine.revision,
			title: answer.routine.title,
			ticket: answer.ticket,
			lastThread: preferred,
		};
	};

	const beginAutomation = async (
		args: { readonly runId: string; readonly conversation: ConversationKey; readonly ticket?: string },
		ctx: Ctx<PiRoamPrincipal>,
	) => {
		if (caller.kind !== "agent" || caller.session !== sessionId)
			return { kind: "refused" as const, reason: "wrong_caller" };
		const snapshot = currentValue();
		const routine = snapshot.routines.find((one) => one.runtime.active?.runId === args.runId);
		if (routine === undefined) return { kind: "refused" as const, reason: "missing" };
		if (routine.sessionId !== sessionId) return { kind: "refused" as const, reason: "wrong_session" };
		const live = await checkLiveProject(ctx, sessionId, project, routine.parentId);
		if (!live.ok) return { kind: "refused" as const, reason: live.reason };
		const approver = await checkApprover(ctx, sessionId, project, routine.approvedBy);
		if (!approver.ok) return { kind: "refused" as const, reason: approver.reason };
		const agent = await readAgent(ctx, sessionId, approver.agentThing);
		if (routine.target.kind === "main") {
			if (!isRegisteredThread(agent, args.conversation)) return { kind: "refused" as const, reason: "not_a_thread" };
			const checked = checkTarget(agent, { kind: "thread", conversation: args.conversation }, places());
			if (!checked.ok) return { kind: "refused" as const, reason: checked.reason };
		} else {
			if (args.conversation !== routine.target.conversation)
				return { kind: "refused" as const, reason: "wrong_thread" };
			const target = checkTarget(agent, routine.target, places());
			if (!target.ok) return { kind: "refused" as const, reason: target.reason };
		}
		let answer:
			| {
					readonly kind: "started" | "refused";
					readonly run?: AutomationRun;
					readonly routine?: AutomationRoutine;
					readonly reason?: string;
			  }
			| undefined;
		await autos.update((current) => {
			const out = beginRun(current, {
				sessionId,
				runId: args.runId,
				conversation: args.conversation,
				ticket: args.ticket,
				now: automationNow(),
			});
			answer = plain(out.answer);
			return out.value;
		}, ctx);
		if (answer === undefined || answer.kind !== "started" || answer.routine === undefined)
			return { kind: "refused" as const, reason: answer?.reason ?? "not_started" };
		return {
			kind: "started" as const,
			runId: args.runId,
			routineId: answer.routine.id,
			revision: answer.routine.revision,
			title: answer.routine.title,
			prompt: answer.routine.prompt,
		};
	};

	const finishAutomation = async (
		args: {
			readonly runId: string;
			readonly conversation: ConversationKey;
			readonly outcome: "completed" | "failed";
			readonly reasonCode?: string;
		},
		ctx: Ctx<PiRoamPrincipal>,
	) => {
		if (caller.kind !== "agent" || caller.session !== sessionId)
			return { kind: "refused" as const, reason: "wrong_caller" };
		let answer: { readonly kind: "finished" | "refused"; readonly reason?: string } | undefined;
		await autos.update((current) => {
			const out = finishRun(current, {
				sessionId,
				runId: args.runId,
				conversation: args.conversation,
				outcome: args.outcome,
				reasonCode: args.reasonCode,
				now: automationNow(),
			});
			answer = plain(out.answer);
			return out.value;
		}, ctx);
		return answer ?? { kind: "refused" as const, reason: "not_finished" };
	};

	const serverOnly = () => {
		if (caller.kind !== "server") refuse("server_only");
	};

	return {
		addAutomation,
		updateAutomation,
		setAutomationEnabled,
		removeAutomation,
		runAutomationNow,
		closeAutomationRun,
		confirmAutomationProposal,
		dismissAutomationProposal,
		proposeAutomation,
		dispatchAutomation,
		beginAutomation,
		finishAutomation,
		claimAutomation: async (args: Omit<ClaimArgs, "sessionId">, ctx: Ctx<PiRoamPrincipal>) => {
			serverOnly();
			let answer: ReturnType<typeof claimAutomation>["answer"] | undefined;
			await autos.update((current) => {
				const out = claimAutomation(current, { ...args, sessionId });
				answer = out.answer;
				return out.value;
			}, ctx);
			return answer!;
		},
		recordAutomationDelivery: async (
			args: {
				readonly routineId: string;
				readonly runId: string;
				readonly leaseId: string;
				readonly outcome: "queued" | "failed" | "unknown";
				readonly now: number;
				readonly reason?: string;
			},
			ctx: Ctx<PiRoamPrincipal>,
		) => {
			serverOnly();
			return { updated: await recordDeliveryNow(ctx, args) };
		},
		nextAutomationAttempt: async (
			args: {
				readonly routineId: string;
				readonly runId: string;
				readonly now: number;
				readonly leaseId: string;
				readonly leaseUntil: number;
				readonly maxAttempts: number;
			},
			ctx: Ctx<PiRoamPrincipal>,
		) => {
			serverOnly();
			let answer: { readonly kind: "renewed" | "none" | "unknown"; readonly run?: AutomationRun } | undefined;
			await autos.update((current) => {
				const out = nextAttempt(current, { ...args, sessionId });
				answer = out.answer;
				return out.value;
			}, ctx);
			return answer!;
		},
		markAutomationUnknown: async (
			args: {
				readonly routineId: string;
				readonly runId: string;
				readonly phase: "queued" | "running";
				readonly now: number;
				readonly reason: string;
			},
			ctx: Ctx<PiRoamPrincipal>,
		) => {
			serverOnly();
			let updated = false;
			await autos.update((current) => {
				const out = markUnknown(current, args);
				updated = out.updated;
				return out.value;
			}, ctx);
			return { updated };
		},
		verifyAutomationClaim: async (
			args: { readonly routineId: string; readonly runId: string; readonly leaseId: string },
			ctx: Ctx<PiRoamPrincipal>,
		) => {
			serverOnly();
			return verifyClaimNow(ctx, args.routineId, args.runId, args.leaseId);
		},
		automationServerState: async (_args: object, _ctx: Ctx<PiRoamPrincipal>) => {
			serverOnly();
			return currentValue();
		},
	};
}
