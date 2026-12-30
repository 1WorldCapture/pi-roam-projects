// Sends a short automation run reference into the project's existing session. No worker is woken just to look at a
// clock: only a claimed run sends, through the sessions plugin's SessionControl, and `send` means queued, not done.

import { type Ctx, isChordError, type PiRoamPrincipal, type SessionId } from "@earendil-works/pi-roam/v1";
import { SessionControl } from "@earendil-works/pi-roam/v1/sessions";
import { projectsPlugin } from "../../plugin.ts";

export const AUTHOR = { kind: "plugin" as const, plugin: projectsPlugin.name, name: "Projects" };

export type SendOutcome =
	| { readonly kind: "sent" }
	| { readonly kind: "failed"; readonly reason: string }
	| { readonly kind: "ambiguous"; readonly reason: string };

const DEFINITE = new Set(["forbidden", "invalid", "gone", "not_found", "denied", "blocked", "notAllowed"]);

export function isDefiniteRefusal(error: unknown): boolean {
	return isChordError(error) && DEFINITE.has(String(error.code));
}

export function reasonOf(error: unknown): string {
	if (isChordError(error)) return `${String(error.code)}:${error.message}`.slice(0, 100);
	if (error instanceof Error) return error.message.slice(0, 100);
	return String(error).slice(0, 100);
}

/** The short main-route reference: enough to dispatch, never the approved prompt itself. */
export function mainReference(runId: string, title: string): string {
	return `Automation run ${runId} for ${JSON.stringify(title)} is due. Call tools.benv__projects__project__automation_dispatch({ runId: ${JSON.stringify(runId)} }) for the routing context and a delegation ticket, hand it to the chosen thread, then end your turn.`;
}

/** The short direct-thread reference. */
export function threadReference(runId: string, title: string): string {
	return `Automation run ${runId} for ${JSON.stringify(title)} is due for this thread. Call tools.benv__projects__project__automation_begin({ runId: ${JSON.stringify(runId)} }) to receive the approved prompt, carry it out, then call tools.benv__projects__project__automation_finish({ runId: ${JSON.stringify(runId)}, outcome: "completed" }).`;
}

/** Sends `text` to `conversation` with the stable request id `runId`. */
export async function sendReference(
	ctx: Ctx<PiRoamPrincipal>,
	session: SessionId,
	conversation: string,
	runId: string,
	text: string,
): Promise<SendOutcome> {
	let control: Awaited<ReturnType<typeof ctx.get<typeof SessionControl>>> | undefined;
	try {
		control = await ctx.get(SessionControl, { session });
		await control.send(
			{
				conversation: conversation as never,
				text,
				author: AUTHOR,
				requestId: runId,
				whenBusy: "followUp",
			},
			ctx,
		);
		return { kind: "sent" };
	} catch (error) {
		const reason = reasonOf(error);
		return isDefiniteRefusal(error) ? { kind: "failed", reason } : { kind: "ambiguous", reason };
	} finally {
		control?.release();
	}
}
