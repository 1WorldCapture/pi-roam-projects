// What each agent of a project was told of it, and how it hears what changed since.
//
// A provider keeps a conversation in its prompt cache only up to the first byte that differs from the request before.
// For most models Pi puts the whole system prompt first (pi-ai's `collapseSystemMessages`), so a section that changes
// makes the provider read everything after it again, in every conversation of the project. So the project's section stays,
// byte for byte, as an agent first got it, and a change is added at the end of its conversation, as a message with only
// what is new. That is also cheaper where Pi can send a changed section in place (Anthropic's newest models): it would
// send all of it again.
//
// The section is written anew where the conversation starts anew: at its first request, and after a compaction or a
// handoff, when the provider has to read it all again anyway. It then has everything, and the messages about changes that
// a compaction kept are taken out, as they are older than what now stands above them.
//
// An agent is told right before its next request, never woken for it: many changes while it rests make one message.

import { createHash } from "node:crypto";
import { type Context, reportError } from "@earendil-works/pi-roam/v1";
import { type InputAuthor, inputDraft } from "@earendil-works/pi-roam/v1/harness";
import {
	type ContextView,
	type ConversationId,
	defineDoc,
	type EntryId,
	SystemEntry,
} from "@earendil-works/pi-roam/v1/worker";
import { type OpenHarness, shownText } from "@earendil-works/pi-roam/v1/worker/harness";
import { ChangesEntry } from "../../contract.ts";
import { projectsPlugin } from "../../plugin.ts";
import { changesText } from "./changes.ts";
import type { ProjectContext, Role } from "./prompt.ts";

/** The section's key in the system prompt. */
export const PROJECT_SECTION = "project";

/** Who tells of what changed. */
export const PROJECTS: InputAuthor = { kind: "plugin", plugin: projectsPlugin.name, name: "Projects" };

/** What an agent was told; none before its first request. */
type Told = {
	/** The section it has, and what in it never changes with the project: another version of this plugin may say other. */
	section: string;
	fixed: string;
	/** How the project stood when it was last told. */
	project: ToldProject;
	/** The last message about changes since the section, which a branch from an earlier place doesn't have. */
	last?: number;
};

type ToldProject = {
	instructions: string;
	memory: string;
	places: { name: string; at: string; threads: number }[];
	own?: string;
	vm: boolean;
	pins: { id: string; words: string }[];
	files: { id: string; words: string }[];
};

const ToldDoc = defineDoc<{ told?: Told }>({
	kind: projectsPlugin.id("told"),
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "current",
	initial: () => ({}),
	checkpointWhen: () => true,
});

/** An agent's request: whose it is, and the sections it has. */
export type Asking = { readonly conversationId: ConversationId; readonly shown: Readonly<Record<string, string>> };

/** The project's section for a request; `write` writes it for a project as it stands. */
export async function toldSection(
	harness: OpenHarness | undefined,
	{ conversationId, shown }: Asking,
	role: Role,
	project: ProjectContext,
	write: (project: ProjectContext) => string,
	context: Context,
): Promise<string> {
	const has = shownText(shown, PROJECT_SECTION);
	try {
		const conversation = await harness?.durable.conversation(conversationId, context);
		if (harness === undefined || conversation === undefined) return has ?? write(project);
		const view = await conversation.context(context);
		const { told } = (await harness.durable.snapshot(ToldDoc, conversationId, context)) ?? {};
		const fixed = hash(write(NOTHING));
		if (has !== undefined && told !== undefined && told.fixed === fixed && holds(told, has, view)) {
			const text = changesText(role, contextOf(told.project), project);
			if (text !== undefined)
				await harness.durable.commit(async (tx) => {
					const { content } = inputDraft(PROJECTS, text, []);
					const { id } = await tx.appendEntry(ChangesEntry, conversationId, {
						data: {},
						model: [{ role: "user", content, timestamp: Date.now() }],
					});
					(await tx.doc(ToldDoc, conversationId)).told = { ...told, project: kept(project), last: id };
				}, context);
			return has;
		}
		const section = write(project);
		const old = changesIn(view);
		await harness.durable.commit(async (tx) => {
			if (old.length > 0)
				await tx.appendEntry(ChangesEntry, conversationId, {
					data: {},
					edits: old.map((target) => ({ target, action: "omit" })),
				});
			(await tx.doc(ToldDoc, conversationId)).told = { section: hash(section), fixed, project: kept(project) };
		}, context);
		return section;
	} catch (error) {
		context.abortSignal?.throwIfAborted();
		// It is told at its next request.
		reportError("projects: telling an agent what changed", error, context);
		return has ?? write(project);
	}
}

/** Whether the agent still has all it was told: the section `has`, and every message since. */
function holds(told: Told, has: string, view: ContextView): boolean {
	const { head, entries } = view;
	// Pi writes the whole prompt again at the first request after a compaction or a handoff.
	if (head !== undefined && !entries.some((entry) => entry.id > head.id && SystemEntry.is(entry))) return false;
	return told.section === hash(has) && changesIn(view).at(-1) === told.last;
}

/** The messages about changes the model still sees. */
function changesIn({ entries, contributions }: ContextView): EntryId[] {
	return entries.flatMap((entry, index) =>
		ChangesEntry.is(entry) && (contributions[index]?.length ?? 0) > 0 ? [entry.id] : [],
	);
}

const NOTHING: ProjectContext = {
	instructions: "",
	memory: "",
	places: [],
	own: undefined,
	vm: false,
	pins: [],
	files: [],
};

/** `project` as it is stored. */
function kept({ instructions, memory, places, own, vm, pins, files }: ProjectContext): ToldProject {
	return {
		instructions,
		memory,
		places: places.map((place) => ({ ...place })),
		...(own === undefined ? {} : { own }),
		vm,
		pins: pins.map((pin) => ({ ...pin })),
		files: files.map((file) => ({ ...file })),
	};
}

const contextOf = ({ own, ...project }: ToldProject): ProjectContext => ({ ...project, own });

function hash(text: string): string {
	return createHash("sha256").update(text).digest("base64url");
}
