// Server-side checks for automations: a live session workspace with exactly one local project, its original parent,
// the approver's Project edit and session send rights, and eligible targets. These do the I/O outside the serialized
// value transactions; the claim/run transitions re-check the stored facts atomically.

import {
	type Ctx,
	callerKeyOf,
	idOf,
	type KindName,
	type PersonId,
	PI_WORKSPACE,
	type PiRoamPrincipal,
	type SessionId,
	type ThingId,
	ThingsList,
	until,
	Workspace,
	type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import type { ConversationKey, Location } from "@earendil-works/pi-roam/v1/harness";
import { SessionAccess, Things } from "@earendil-works/pi-roam/v1/server";
import {
	AgentKind,
	type ConversationInfo,
	type ConversationSetting,
	SessionWorkspace,
	type SubagentRow,
} from "@earendil-works/pi-roam/v1/sessions";
import { type AutomationTarget, type Place, ProjectKind } from "../../contract.ts";

export type Fail = { readonly ok: false; readonly reason: string };
export type ProjectLive = { readonly ok: true; readonly parentId: WorkspaceId };

export function fail(reason: string): Fail {
	return { ok: false, reason };
}

/** Whether `session` is a live session workspace with exactly one local project, `project`, still under `expectedParent`. */
export async function checkLiveProject(
	ctx: Ctx<PiRoamPrincipal>,
	session: SessionId,
	project: ThingId,
	expectedParent?: WorkspaceId,
): Promise<ProjectLive | Fail> {
	const workspace = session as unknown as WorkspaceId;
	let info: Awaited<ReturnType<typeof infoOf>>;
	try {
		info = await infoOf(ctx, workspace);
	} catch {
		return fail("missing_session");
	}
	if (info === undefined || !info.present || info.kind !== SessionWorkspace.name) return fail("not_session");
	const parentId = (info.parent ?? PI_WORKSPACE) as WorkspaceId;
	if (expectedParent !== undefined && parentId !== expectedParent) return fail("moved");

	const things = await ctx.get(Things, {});
	let archived: readonly { workspace: WorkspaceId; archived: boolean }[];
	try {
		const workspaces: WorkspaceId[] = [workspace];
		if (parentId !== "" && parentId !== workspace) workspaces.push(parentId);
		archived = await things.archivedOf({ workspaces }, ctx);
	} finally {
		things.release();
	}
	const sessionArchived = archived.find((row) => row.workspace === workspace)?.archived === true;
	if (sessionArchived) return fail("archived");
	if (archived.some((row) => row.archived)) return fail("parent_archived");

	const list = await ctx.get(ThingsList, { workspace, kind: ProjectKind.name, from: "here" });
	let rows: readonly { readonly thing: ThingId; readonly kind: KindName }[];
	try {
		const value = await until(list.list, (now) => now !== undefined, ctx);
		rows = value.rows;
	} finally {
		list.release();
	}
	if (rows.length === 0) return fail("missing_project");
	if (rows.length > 1) return fail("ambiguous_project");
	const only = idOf(ProjectKind, rows[0]!);
	if (only !== project) return fail("missing_project");
	return { ok: true, parentId };
}

async function infoOf(ctx: Ctx<PiRoamPrincipal>, session: WorkspaceId) {
	const ref = await ctx.get(Workspace, { workspace: session });
	try {
		return ref.info.value;
	} finally {
		ref.release();
	}
}

/** Checks the approver still has Project edit and session send rights; answers the session's agent thing id. */
export async function checkApprover(
	ctx: Ctx<PiRoamPrincipal>,
	session: SessionId,
	project: ThingId,
	approvedBy: PersonId | undefined,
): Promise<{ readonly ok: true; readonly agentThing: ThingId } | Fail> {
	if (approvedBy === undefined) return fail("unapproved");
	const key = callerKeyOf({ kind: "person", person: approvedBy });
	const workspace = session as unknown as WorkspaceId;
	const things = await ctx.get(Things, {});
	let answer: Awaited<ReturnType<typeof things.answerOf>>;
	try {
		answer = await things.answerOf({ workspace, thing: project, callerKey: key }, ctx);
	} finally {
		things.release();
	}
	if (answer === null || answer.kind !== ProjectKind.name || !answer.ticks.includes("edit"))
		return fail("unauthorized_project");

	const access = await ctx.get(SessionAccess, { session, callerKey: key });
	let given: { readonly agentThing: string; readonly ticks: readonly string[] } | null;
	try {
		given = await until(access.answer, (value) => value !== undefined, ctx);
	} finally {
		access.release();
	}
	if (given === null || given === undefined || !given.ticks.includes("send")) return fail("unauthorized_session");
	return { ok: true, agentThing: given.agentThing as ThingId };
}

export type AgentSnapshot = {
	readonly main: ConversationKey | null;
	readonly location: Location | null;
	readonly conversations: readonly ConversationInfo[];
	readonly settings: readonly ConversationSetting[];
	readonly subagents: readonly SubagentRow[];
	readonly archivedSubagents: readonly SubagentRow[];
};

/** The session's agent thing as reported/stored, read without waking anyone. */
export async function readAgent(
	ctx: Ctx<PiRoamPrincipal>,
	session: SessionId,
	agentThing: ThingId,
): Promise<AgentSnapshot> {
	const ref = await ctx.get(AgentKind.contract, {
		workspace: session as unknown as WorkspaceId,
		thing: agentThing,
	});
	try {
		const [main, location, conversations, settings, subagents, archivedSubagents] = await Promise.all([
			until(ref.main, (value) => value !== undefined, ctx),
			until(ref.location, (value) => value !== undefined, ctx),
			until(ref.conversations, (value) => value !== undefined, ctx),
			until(ref.settings, (value) => value !== undefined, ctx),
			until(ref.subagents, (value) => value !== undefined, ctx),
			until(ref.archivedSubagents, (value) => value !== undefined, ctx),
		]);
		return {
			main,
			location,
			conversations: rowsOf(conversations),
			settings: rowsOf(settings),
			subagents: rowsOf(subagents),
			archivedSubagents: rowsOf(archivedSubagents),
		};
	} finally {
		ref.release();
	}
}

function rowsOf<T>(value: unknown): readonly T[] {
	if (Array.isArray(value)) return value as T[];
	if (value !== null && typeof value === "object" && Array.isArray((value as { rows?: unknown }).rows))
		return (value as { rows: T[] }).rows;
	return [];
}

/**
 * The effective location of conversation `conversation` from current settings, using Pi's precedence:
 * thread -> main -> session. Missing settings inherit; an explicit `null` means nowhere (no fallback).
 * Worker reports in `conversations` are deliberately not used: they can be stale after a settings change.
 */
export function effectiveLocation(snapshot: AgentSnapshot, conversation: ConversationKey): Location | null {
	const own = snapshot.settings.find((one) => one.conversation === conversation);
	if (own?.location !== undefined) return own.location;
	if (snapshot.main !== null && conversation !== snapshot.main) {
		const main = snapshot.settings.find((one) => one.conversation === snapshot.main);
		if (main?.location !== undefined) return main.location;
	}
	return snapshot.location;
}

/** The machine the project itself works on: its main conversation's effective location, else the session's. */
export function projectMachineOf(snapshot: AgentSnapshot): string | undefined {
	if (snapshot.main === null) return snapshot.location?.machine;
	return effectiveLocation(snapshot, snapshot.main)?.machine;
}

/** Where the project's orchestrator works, from current settings. */
export function mainLocationOf(snapshot: AgentSnapshot): Location | null {
	if (snapshot.main === null) return snapshot.location;
	return effectiveLocation(snapshot, snapshot.main);
}

export type TargetCheck =
	| { readonly ok: true; readonly conversation: ConversationKey | undefined; readonly busy: boolean }
	| Fail;

/** Whether `target` is still eligible: main with a named main conversation, or a registered non-archived thread in a ticked machine. */
export function checkTarget(snapshot: AgentSnapshot, target: AutomationTarget, places: readonly Place[]): TargetCheck {
	if (target.kind === "main") {
		if (snapshot.main === null) return fail("no_main");
		return { ok: true, conversation: snapshot.main, busy: false };
	}
	const conversation = target.conversation;
	if (snapshot.archivedSubagents.some((row) => row.conversation === conversation)) return fail("archived_target");
	const row = snapshot.subagents.find((one) => one.conversation === conversation);
	if (row === undefined) return fail("missing_target");
	const machine = effectiveLocation(snapshot, conversation)?.machine;
	if (machine === undefined) return fail("no_location");
	if (places.length > 0) {
		if (!places.some((place) => place.machine === machine)) return fail("machine_not_ticked");
	} else {
		const own = projectMachineOf(snapshot);
		if (own === undefined || own !== machine) return fail("machine_not_owned");
	}
	return { ok: true, conversation, busy: row.run.kind === "busy" };
}

/** Whether `conversation` is a registered, non-archived subagent (not main) of the session. */
export function isRegisteredThread(snapshot: AgentSnapshot, conversation: ConversationKey): boolean {
	if (conversation === snapshot.main) return false;
	if (snapshot.archivedSubagents.some((row) => row.conversation === conversation)) return false;
	return snapshot.subagents.some((row) => row.conversation === conversation);
}
