// Agent tools for Project Automation: list summaries, propose drafts/changes for a person to confirm, and carry out
// runs handed to the orchestrator or directly to a thread. main-only tools check the trusted conversation settings.

import {
	agentTool,
	arr,
	bool,
	type Context,
	forbidden,
	int,
	invalid,
	nul,
	obj,
	oneOf,
	opt,
	str,
	union,
} from "@earendil-works/pi-roam/v1";
import { conversationKey } from "@earendil-works/pi-roam/v1/harness";
import type { SubagentRow } from "@earendil-works/pi-roam/v1/sessions";
import { chord } from "@earendil-works/pi-roam/v1/worker";
import { answered, defineTool, getThingWith } from "@earendil-works/pi-roam/v1/worker/harness";
import {
	AutomationSummary,
	type ProjectId,
	ProjectKind,
	AutomationSchedule as ScheduleSchema,
	AutomationTarget as TargetSchema,
} from "../../contract.ts";

export type AutomationToolEnv = {
	readonly project: ProjectId;
	readonly orchestrates: (conversation: Parameters<typeof conversationKey>[0]) => boolean | undefined;
	readonly readSubagents: (context: Context) => Promise<readonly SubagentRow[]>;
};

export function automationTools(env: AutomationToolEnv) {
	const { project, orchestrates, readSubagents } = env;
	const mainOnly = (api: { readonly conversationId: Parameters<typeof conversationKey>[0] }) => {
		if (orchestrates(api.conversationId) !== true)
			throw forbidden("projects: only the orchestrator's main conversation may do that");
	};

	const list = defineTool({
		name: agentTool(ProjectKind.name, "automation-list"),
		description:
			"Lists this project's automation routines as summaries: schedule, target, status, next slot, run count and the last ten run summaries. No prompts, tickets or leases.",
		parameters: obj({}),
		structuredOutputSchema: obj({ routines: arr(AutomationSummary) }),
		replay: "safe",
		execute: async (_args, _api, context) => {
			const value = await chord(async (ctx) => {
				const ref = await getThingWith(ProjectKind, project, "automationRead", ctx);
				return ref.automations.value;
			}, context);
			return answered(value);
		},
	});

	const propose = defineTool({
		name: agentTool(ProjectKind.name, "automation-propose"),
		description:
			"Proposes an automation change for a person to confirm. `create` makes a disabled draft (never enabled by an agent); `edit`, `pause`, `run` and `delete` attach a pending proposal to an existing routine for an editor to confirm or dismiss.",
		scope: "main",
		parameters: obj({
			action: oneOf("create", "edit", "pause", "run", "delete"),
			id: opt(str({ min: 1, max: 64 })),
			title: opt(str({ min: 1, max: 100 })),
			prompt: opt(str({ min: 1, max: 4_000 })),
			schedule: opt(ScheduleSchema),
			target: opt(TargetSchema),
			maxRuns: opt(union([int({ min: 1 }), nul()])),
			catchUp: opt(oneOf("skip", "latest")),
		}),
		structuredOutputSchema: obj({ routine: AutomationSummary }),
		execute: async (args, api, context) => {
			mainOnly(api);
			const answer = await chord(async (ctx) => {
				const ref = await getThingWith(ProjectKind, project, "automationPropose", ctx);
				return ref.proposeAutomation(
					{
						action: args.action,
						...(args.id === undefined ? {} : { id: args.id }),
						...(args.title === undefined ? {} : { title: args.title }),
						...(args.prompt === undefined ? {} : { prompt: args.prompt }),
						...(args.schedule === undefined ? {} : { schedule: args.schedule }),
						...(args.target === undefined ? {} : { target: args.target }),
						...(args.maxRuns === undefined ? {} : { maxRuns: args.maxRuns }),
						...(args.catchUp === undefined ? {} : { catchUp: args.catchUp }),
					},
					ctx,
				);
			}, context);
			return answered({ routine: answer.routine });
		},
	});

	const dispatch = defineTool({
		name: agentTool(ProjectKind.name, "automation-dispatch"),
		description:
			"Validates an automation run handed to the orchestrator and returns its routing context, a preferred idle thread (reuse it) and a single-use delegation ticket. Pass the task with the run id and ticket to that thread, then end your turn.",
		scope: "main",
		parameters: obj({ runId: str({ min: 1, max: 200 }) }),
		structuredOutputSchema: obj({
			runId: str(),
			routineId: str(),
			revision: int(),
			title: str(),
			ticket: str(),
			preferred: union([obj({ name: str(), conversation: str() }), nul()]),
			task: str(),
			instructions: str(),
		}),
		execute: async ({ runId }, api, context) => {
			mainOnly(api);
			const key = conversationKey(api.conversationId);
			const answer = await chord(async (ctx) => {
				const ref = await getThingWith(ProjectKind, project, "automationWork", ctx);
				return ref.dispatchAutomation({ runId, conversation: key }, ctx);
			}, context);
			if (answer.kind !== "ready" || answer.ticket === undefined || answer.routineId === undefined)
				throw invalid("args", `projects: automations: ${answer.reason ?? "not dispatchable"}`);
			let preferred: { name: string; conversation: string } | null = null;
			if (answer.lastThread !== undefined) {
				const rows = await readSubagents(context);
				const row = rows.find((one) => one.conversation === answer.lastThread && one.run.kind === "idle");
				if (row !== undefined) preferred = { name: row.name, conversation: row.conversation };
			}
			const task = `Automation run ${runId} ("${answer.title ?? "routine"}"). Call tools.benv__projects__project__automation_begin({ runId: ${JSON.stringify(runId)}, ticket: ${JSON.stringify(answer.ticket)} }) to receive the approved prompt, carry it out, then call tools.benv__projects__project__automation_finish({ runId: ${JSON.stringify(runId)}, outcome: "completed" }) or "failed". Do not call automation_begin more than once.`;
			const instructions = preferred
				? `Reuse the idle thread ${JSON.stringify(preferred.name)} with pi__subagents__tools__send to it, passing this task as its message; then end your turn without waiting.`
				: "Spawn a persistent subagent (no wait, no once) with an explicit model following the project's model policy, passing this task as its task; then end your turn without waiting.";
			return answered({
				runId,
				routineId: answer.routineId,
				revision: answer.revision ?? 1,
				title: answer.title ?? "",
				ticket: answer.ticket,
				preferred,
				task,
				instructions,
			});
		},
	});

	const begin = defineTool({
		name: agentTool(ProjectKind.name, "automation-begin"),
		description:
			"Starts an assigned automation run: validates the delegation ticket (main route) or exact thread key (direct route), assigns this conversation as the run's worker, and returns the approved prompt.",
		parameters: obj({ runId: str({ min: 1, max: 200 }), ticket: opt(str({ min: 1, max: 100 })) }),
		structuredOutputSchema: obj({
			runId: str(),
			routineId: str(),
			revision: int(),
			title: str(),
			prompt: str(),
		}),
		execute: async ({ runId, ticket }, api, context) => {
			const key = conversationKey(api.conversationId);
			const answer = await chord(async (ctx) => {
				const ref = await getThingWith(ProjectKind, project, "automationWork", ctx);
				return ref.beginAutomation({ runId, conversation: key, ...(ticket === undefined ? {} : { ticket }) }, ctx);
			}, context);
			if (answer.kind !== "started" || answer.prompt === undefined || answer.routineId === undefined)
				throw invalid("args", `projects: automations: ${answer.reason ?? "not startable"}`);
			return answered({
				runId,
				routineId: answer.routineId,
				revision: answer.revision ?? 1,
				title: answer.title ?? "",
				prompt: answer.prompt,
			});
		},
	});

	const finish = defineTool({
		name: agentTool(ProjectKind.name, "automation-finish"),
		description: "Records the outcome of the automation run assigned to this conversation and ends its claim.",
		parameters: obj({
			runId: str({ min: 1, max: 200 }),
			outcome: oneOf("completed", "failed"),
			reasonCode: opt(str({ max: 100 })),
		}),
		structuredOutputSchema: obj({ finished: bool() }),
		execute: async ({ runId, outcome, reasonCode }, api, context) => {
			const key = conversationKey(api.conversationId);
			const answer = await chord(async (ctx) => {
				const ref = await getThingWith(ProjectKind, project, "automationWork", ctx);
				return ref.finishAutomation(
					{
						runId,
						conversation: key,
						outcome,
						...(reasonCode === undefined ? {} : { reasonCode }),
					},
					ctx,
				);
			}, context);
			if (answer.kind !== "finished")
				throw invalid("args", `projects: automations: ${answer.reason ?? "not finishable"}`);
			return answered({ finished: true });
		},
	});

	return [list, propose, dispatch, begin, finish] as const;
}
