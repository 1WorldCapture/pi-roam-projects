// The project kind (`benv.projects.project`): one lives in a session and makes that session a project's orchestrator.
// It holds the instructions a person writes (`goal`, their name in 0.1.0), a one-line note per thread, the files added
// to the project from anywhere on a machine, and what is pinned. Threads are the session's subagents, so nothing
// about them but the note is kept here: running, failed and resolved (archived) are the sessions plugin's.
// Data only: every facet imports it.

import {
	admin,
	arr,
	bool,
	type EpochMs,
	editor,
	type IdOf,
	int,
	lit,
	map,
	marked,
	method,
	nul,
	obj,
	oneOf,
	opt,
	PersonId,
	participant,
	SessionId,
	type Static,
	str,
	ThingId,
	union,
	viewer,
	WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { MachineId } from "@earendil-works/pi-roam/v1/environments";
import { FilePath } from "@earendil-works/pi-roam/v1/files";
import { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { messages } from "./messages.ts";
import { projectsPlugin } from "./plugin.ts";

export { messages } from "./messages.ts";

/** The longest note: one line in the panel. */
export const NOTE_MAX = 160;

/** The longest goal. It is in every request of the orchestrator and its threads. */
export const GOAL_MAX = 4_000;

/** Each thread's note by its conversation, and when it was written. */
export const Notes = map(obj({ line: str({ max: NOTE_MAX }), at: int<EpochMs>({ min: 0 }) }));

/** Each thread's note (see `Notes`). */
export type Notes = Static<typeof Notes>;

/** The longest step of a thread's work and the most steps: a few words each, a card's worth. */
export const STEP_MAX = 80;
export const STEPS_MAX = 10;

/** What a thread says it will do, in order, and how many of those it has done: the first `done` of them. */
export const Steps = arr(str({ min: 1, max: STEP_MAX }), { min: 1, max: STEPS_MAX });
export const Plan = obj({ steps: Steps, done: int({ min: 0, max: STEPS_MAX }) });
export type Plan = Static<typeof Plan>;

/** Each thread's plan by its conversation; none until it gave one. */
export const Plans = map(Plan);
export type Plans = Static<typeof Plans>;

/** A pull request on GitHub, by its address: nothing after its number. */
export const PULL_PATTERN = "https://github\\.com/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+/pull/[0-9]+";
export const PullUrl = str({ max: 300, pattern: `^${PULL_PATTERN}$` });

/** How many files and pull requests are kept per thread, the newest. */
export const OUTPUTS_KEPT = 12;
export const PULLS_KEPT = 60;

/**
 * What a thread says of its work once it rests: `ready` for a person to look at, or `waiting` for something that is
 * neither a person's answer nor its own work (another thread, a build).
 */
export const ThreadStatus = oneOf("ready", "waiting");

/** What a thread made, and how it says its work stands. */
export const Output = obj({
	status: opt(ThreadStatus),
	files: arr(obj({ machine: MachineId, path: FilePath })),
	pulls: arr(PullUrl),
});

/** Each thread's outputs by its conversation. */
export const Outputs = map(Output);
export type Outputs = Static<typeof Outputs>;

/** A pull request as GitHub last said it. */
export const PullState = obj({
	state: oneOf("open", "draft", "merged", "closed", "unknown"),
	checks: oneOf("none", "running", "passed", "failed"),
	title: str({ max: 300 }),
});
export type PullState = Static<typeof PullState>;

/** Each pull request's state by its address, and when it was asked. */
export const Pulls = map(obj({ is: PullState, at: int<EpochMs>({ min: 0 }) }));
export type Pulls = Static<typeof Pulls>;

/** A machine threads may run on: where they start on it, and whether builds and tests go to a Boxery VM there. */
export const Place = obj({ machine: MachineId, name: str({ max: 200 }), folder: FilePath, vms: bool() });
export type Place = Static<typeof Place>;

/** How many custom views a project keeps: each is a tab of the panel. */
export const VIEWS_KEPT = 12;

/** A custom view's id: also its piece of the panel's address. */
export const ViewId = str({ max: 8, pattern: "^[0-9a-f]{8}$" });

/** The artifact a custom view shows. Read, `name` is the artifact's own, and empty for a reader who can't see it. */
export const ViewArtifact = obj({ thing: ThingId, name: str({ max: 200 }) });
export type ViewArtifact = Static<typeof ViewArtifact>;

/** A custom view: a tab of the panel showing one artifact (none: still empty), under a person's name for it or its own. */
export const View = obj({ id: ViewId, name: opt(str({ max: 200 })), artifact: opt(ViewArtifact) });
export type View = Static<typeof View>;

/** The longest shared memory: all of it is in every request of the project's agents. */
export const MEMORY_MAX = 12_000;

/** What the thread that opened a pull request was last told of it: the commit of each, the time of the newest word. */
export const Watched = obj({
	conversation: ConversationKey,
	failed: str(),
	conflict: str(),
	said: str(),
	/** How often failed checks and conflicts woke the thread; how often words did is the server's own value. */
	wakes: int({ min: 0 }),
});
export type Watched = Static<typeof Watched>;

/** The pull requests threads opened, by address. */
export const Watch = map(Watched);
export type Watch = Static<typeof Watch>;

/** One piece of news for a thread; `mark` says which, so it is told once: a commit, or a time. */
export const News = obj({
	url: PullUrl,
	conversation: ConversationKey,
	kind: oneOf("failed", "conflict", "said"),
	mark: str(),
	by: str({ max: 200 }),
	wake: opt(int({ min: 1 })),
});
export type News = Static<typeof News>;

/** How many files a project keeps, the newest, and how many one call adds. */
export const FILES_KEPT = 200;
export const FILES_AT_ONCE = 50;

/** How many pins a project keeps, the newest: each is in every request of its agents. */
export const PINS_KEPT = 30;

/** A file or a folder added to the project: where it is. What it is, its size and its time are read from the machine. */
export const ProjectFile = obj({ machine: MachineId, path: FilePath });

/** A file or a folder added to the project (see `ProjectFile`). */
export type ProjectFile = Static<typeof ProjectFile>;

/** What is pinned: a file or folder, or a thing of the session, whose `name` reads as a `ViewArtifact`'s. */
export const Pin = union([
	obj({ kind: lit("file"), file: ProjectFile }),
	obj({ kind: lit("thing"), thing: ThingId, name: str({ max: 200 }) }),
]);

/** What is pinned (see `Pin`). */
export type Pin = Static<typeof Pin>;

// Automations: routines that belong to one project and run only in its existing session. Times are UTC epoch milliseconds;
// schedules are anchored or calendar-like, never completion-relative. Routines keep ten run summaries and never a
// transcript; tickets and lease details are stripped from history.

export const ROUTINES_MAX = 20;
export const AUTOMATION_TITLE_MAX = 100;
export const AUTOMATION_PROMPT_MAX = 4_000;
export const AUTOMATION_MINUTES_MIN = 15;
export const AUTOMATION_HISTORY_KEPT = 10;
export const AUTOMATION_STARTS_KEPT = 200;

/** One routine's id: a UUIDv7 minted once when the routine is created. */
export const AutomationId = str({ min: 1, max: 64 });

/** Where an automation run goes: the orchestrator (main), or one registered thread by its conversation key. */
export const AutomationTarget = union([
	obj({ kind: lit("main") }),
	obj({ kind: lit("thread"), conversation: ConversationKey }),
]);
export type AutomationTarget = Static<typeof AutomationTarget>;

/** When a routine runs. */
export const AutomationSchedule = union([
	obj({ kind: lit("once"), at: int({ min: 0 }) }),
	obj({
		kind: lit("interval"),
		anchor: int({ min: 0 }),
		minutes: int({ min: AUTOMATION_MINUTES_MIN, max: 525_600 }),
	}),
	obj({ kind: lit("cron"), expression: str({ min: 1, max: 200 }), timeZone: str({ min: 1, max: 100 }) }),
]);
export type AutomationSchedule = Static<typeof AutomationSchedule>;

/** What happens to slots missed during downtime: skip them, or coalesce to the latest within 24 hours. */
export const AutomationCatchUp = oneOf("skip", "latest");
export type AutomationCatchUp = Static<typeof AutomationCatchUp>;

/** A run's phase. `unknown` holds the project's slot until an editor verifies and closes it. */
export const AutomationPhase = oneOf(
	"claimed",
	"queued",
	"running",
	"completed",
	"failed",
	"skipped",
	"cancelled",
	"unknown",
);
export type AutomationPhase = Static<typeof AutomationPhase>;

/** Why a run was due. */
export const AutomationTrigger = oneOf("scheduled", "manual");
export type AutomationTrigger = Static<typeof AutomationTrigger>;

/** The summary of a run kept in a routine's history: no ticket, no lease, no transcript. */
export const AutomationRunSummary = obj({
	runId: str({ min: 1, max: 200 }),
	revision: int({ min: 1 }),
	dueAt: int({ min: 0 }),
	trigger: AutomationTrigger,
	conversation: opt(ConversationKey),
	phase: AutomationPhase,
	attempts: int({ min: 0 }),
	queuedAt: opt(int({ min: 0 })),
	startedAt: opt(int({ min: 0 })),
	endedAt: opt(int({ min: 0 })),
	worker: opt(ConversationKey),
	reasonCode: opt(str({ max: 100 })),
});
export type AutomationRunSummary = Static<typeof AutomationRunSummary>;

/** A run being claimed, delivered, picked up or running (the full record, with lease and single-use ticket). */
export const AutomationRun = obj({
	runId: str({ min: 1, max: 200 }),
	revision: int({ min: 1 }),
	dueAt: int({ min: 0 }),
	trigger: AutomationTrigger,
	conversation: opt(ConversationKey),
	phase: AutomationPhase,
	attempts: int({ min: 0 }),
	leaseId: opt(str({ max: 100 })),
	leaseUntil: opt(int({ min: 0 })),
	queuedAt: opt(int({ min: 0 })),
	ticket: opt(str({ max: 100 })),
	startedAt: opt(int({ min: 0 })),
	endedAt: opt(int({ min: 0 })),
	worker: opt(ConversationKey),
	reasonCode: opt(str({ max: 100 })),
});
export type AutomationRun = Static<typeof AutomationRun>;

/** An agent's proposal for an editor to confirm: a draft is a routine, the rest wait on the routine. */
export const AutomationProposal = union([
	obj({
		id: str({ min: 1, max: 64 }),
		action: lit("edit"),
		at: int({ min: 0 }),
		title: opt(str({ min: 1, max: AUTOMATION_TITLE_MAX })),
		prompt: opt(str({ min: 1, max: AUTOMATION_PROMPT_MAX })),
		schedule: opt(AutomationSchedule),
		target: opt(AutomationTarget),
		maxRuns: opt(union([int({ min: 1 }), nul()])),
		catchUp: opt(AutomationCatchUp),
	}),
	obj({ id: str({ min: 1, max: 64 }), action: lit("pause"), at: int({ min: 0 }) }),
	obj({ id: str({ min: 1, max: 64 }), action: lit("run"), at: int({ min: 0 }) }),
	obj({ id: str({ min: 1, max: 64 }), action: lit("delete"), at: int({ min: 0 }) }),
]);
export type AutomationProposal = Static<typeof AutomationProposal>;

/** A routine's runtime state, derived status comes from these fields. */
export const AutomationRuntime = obj({
	nextAt: opt(int({ min: 0 })),
	/** The last scheduled slot processed (claimed or skipped), so a consumed one-off never re-arms after edits. */
	lastSlot: opt(int({ min: 0 })),
	runCount: int({ min: 0 }),
	lastThread: opt(ConversationKey),
	active: opt(AutomationRun),
	history: arr(AutomationRunSummary, { max: AUTOMATION_HISTORY_KEPT }),
	proposal: opt(AutomationProposal),
});
export type AutomationRuntime = Static<typeof AutomationRuntime>;

/** One project-owned automation routine. */
export const AutomationRoutine = obj({
	id: AutomationId,
	revision: int({ min: 1 }),
	title: str({ min: 1, max: AUTOMATION_TITLE_MAX }),
	prompt: str({ min: 1, max: AUTOMATION_PROMPT_MAX }),
	enabled: bool(),
	sessionId: SessionId,
	parentId: WorkspaceId,
	approvedBy: opt(PersonId),
	target: AutomationTarget,
	maxRuns: opt(int({ min: 1 })),
	catchUp: AutomationCatchUp,
	schedule: AutomationSchedule,
	runtime: AutomationRuntime,
});
export type AutomationRoutine = Static<typeof AutomationRoutine>;

/** One admitted start in the project's rolling hour. */
export const AutomationStart = obj({
	runId: str({ min: 1, max: 200 }),
	routineId: AutomationId,
	at: int({ min: 0 }),
});
export type AutomationStart = Static<typeof AutomationStart>;

/** The automations value kept per project: at most twenty routines and the last hour's admitted starts. */
export const Automations = obj({
	routines: arr(AutomationRoutine, { max: ROUTINES_MAX }),
	starts: arr(AutomationStart, { max: AUTOMATION_STARTS_KEPT }),
});
export type Automations = Static<typeof Automations>;

/** A routine as readers see it: no prompt, approver, session/parent ids, tickets or leases. */
export const AutomationSummary = obj({
	id: AutomationId,
	revision: int({ min: 1 }),
	title: str({ min: 1, max: AUTOMATION_TITLE_MAX }),
	enabled: bool(),
	schedule: AutomationSchedule,
	target: AutomationTarget,
	maxRuns: union([int({ min: 1 }), nul()]),
	catchUp: AutomationCatchUp,
	status: str({ max: 40 }),
	nextAt: union([int({ min: 0 }), nul()]),
	runCount: int({ min: 0 }),
	remaining: union([int({ min: 0 }), nul()]),
	lastThread: union([ConversationKey, nul()]),
	active: union([AutomationRunSummary, nul()]),
	history: arr(AutomationRunSummary, { max: AUTOMATION_HISTORY_KEPT }),
	proposal: union([str({ max: 20 }), nul()]),
});
export type AutomationSummary = Static<typeof AutomationSummary>;

/** The safe summary projection served to readers (viewers and agents). */
export const AutomationSummaries = obj({ routines: arr(AutomationSummary, { max: ROUTINES_MAX }) });
export type AutomationSummaries = Static<typeof AutomationSummaries>;

/** A routine as an editor sees it for confirmation: includes the definition and full pending proposal, never credentials. */
export const AutomationDetail = obj({
	id: AutomationId,
	revision: int({ min: 1 }),
	title: str({ min: 1, max: AUTOMATION_TITLE_MAX }),
	prompt: str({ min: 1, max: AUTOMATION_PROMPT_MAX }),
	enabled: bool(),
	sessionId: SessionId,
	parentId: WorkspaceId,
	approvedBy: union([PersonId, nul()]),
	schedule: AutomationSchedule,
	target: AutomationTarget,
	maxRuns: union([int({ min: 1 }), nul()]),
	catchUp: AutomationCatchUp,
	status: str({ max: 40 }),
	nextAt: union([int({ min: 0 }), nul()]),
	runCount: int({ min: 0 }),
	remaining: union([int({ min: 0 }), nul()]),
	lastThread: union([ConversationKey, nul()]),
	active: union([AutomationRunSummary, nul()]),
	history: arr(AutomationRunSummary, { max: AUTOMATION_HISTORY_KEPT }),
	proposal: union([AutomationProposal, nul()]),
});
export type AutomationDetail = Static<typeof AutomationDetail>;

/** The editor projection: definitions and pending proposals for confirmation, with no tickets or leases. */
export const AutomationDetails = obj({ routines: arr(AutomationDetail, { max: ROUTINES_MAX }) });
export type AutomationDetails = Static<typeof AutomationDetails>;

/** The automation methods' results. */
export const AutomationDispatchAnswer = obj({
	kind: oneOf("ready", "refused"),
	runId: opt(str()),
	routineId: opt(str()),
	revision: opt(int({ min: 1 })),
	title: opt(str()),
	ticket: opt(str()),
	lastThread: opt(ConversationKey),
	reason: opt(str()),
});
export type AutomationDispatchAnswer = Static<typeof AutomationDispatchAnswer>;

export const AutomationBeginAnswer = obj({
	kind: oneOf("started", "refused"),
	runId: opt(str()),
	routineId: opt(str()),
	revision: opt(int({ min: 1 })),
	title: opt(str()),
	prompt: opt(str()),
	reason: opt(str()),
});
export type AutomationBeginAnswer = Static<typeof AutomationBeginAnswer>;

export const AutomationFinishAnswer = obj({ kind: oneOf("finished", "refused"), reason: opt(str()) });
export type AutomationFinishAnswer = Static<typeof AutomationFinishAnswer>;

export const AutomationClaimAnswer = union([
	obj({
		kind: lit("claimed"),
		run: AutomationRun,
		title: str(),
		target: AutomationTarget,
	}),
	obj({ kind: lit("skipped"), reason: str(), runId: opt(str()) }),
	obj({ kind: lit("refused"), reason: str() }),
]);
export type AutomationClaimAnswer = Static<typeof AutomationClaimAnswer>;

export const AutomationAttemptAnswer = obj({
	kind: oneOf("renewed", "none", "unknown"),
	run: opt(AutomationRun),
});
export type AutomationAttemptAnswer = Static<typeof AutomationAttemptAnswer>;

/** A project: its instructions, its threads' notes, its added files and its pins. */
export const ProjectKindV1 = projectsPlugin.thing("project", {
	version: 1,
	make: { atLeast: editor },
	state: {
		goal: str({ max: GOAL_MAX }),
		notes: Notes,
		plans: Plans,
		files: arr(ProjectFile),
		pins: arr(Pin),
		outputs: Outputs,
		pulls: Pulls,
		memory: str({ max: MEMORY_MAX }),
		reacts: bool(),
		places: arr(Place),
		views: arr(View),
	},
	methods: {
		setGoal: method(obj({ goal: str({ max: GOAL_MAX }) })),
		/** Sets one thread's note and status (none given: none); the others stay. */
		setNote: method(
			obj({ conversation: ConversationKey, line: str({ min: 1, max: NOTE_MAX }), status: opt(ThreadStatus) }),
		),
		/** Sets one thread's steps, how many are done, or both; new steps start with none done. */
		setPlan: method(
			obj({
				conversation: ConversationKey,
				steps: opt(Steps),
				done: opt(int({ min: 0, max: STEPS_MAX })),
			}),
		),
		/** Adds files or folders, as what thread `conversation` made when given; one there already moves to the end. */
		addFiles: method(obj({ files: arr(ProjectFile, { max: FILES_AT_ONCE }), conversation: opt(ConversationKey) })),
		/** Adds pull requests a thread works on; of those it `opened` it hears (`Watch`). */
		addPulls: method(
			obj({ conversation: ConversationKey, pulls: arr(PullUrl, { max: PULLS_KEPT }), opened: opt(bool()) }),
		),
		/** Adds a line to the shared memory. */
		remember: method(obj({ line: str({ min: 1, max: 1_000 }) })),
		/** Replaces the one place `old` occurs in the shared memory. */
		editMemory: method(obj({ old: str({ min: 1 }), new: str() })),
		/** Writes the memory a person edited from `was`; lines added meanwhile stay, any other change refuses it. */
		setMemory: method(obj({ memory: str({ max: MEMORY_MAX }), was: str({ max: MEMORY_MAX }) })),
		/** Lets threads run on a machine, changes how, or (none given) no longer lets them. */
		setPlace: method(obj({ machine: MachineId, place: opt(Place) })),
		/** Whether threads hear of their pull requests. */
		setReacts: method(obj({ reacts: bool() })),
		/** What is new on GitHub for the threads that opened pull requests, and that a thread was told of it. */
		pullNews: method(obj({}), arr(News)),
		newsTold: method(obj({ news: News })),
		/** Asks GitHub again for the pull requests not asked for in the last minute; merged ones stay as they are. */
		refreshPulls: method(obj({})),
		/** Takes a file off the project (and off its pins); the file itself stays. */
		removeFile: method(obj({ file: ProjectFile })),
		/** Pins something, or takes its pin off. */
		setPin: method(obj({ pin: Pin, pinned: bool() })),
		/** Adds an empty custom view, the last tab. */
		addView: method(obj({}), obj({ view: ViewId })),
		/** Changes what is given of a custom view: its name (empty: its artifact's again), the artifact it shows. */
		setView: method(obj({ view: ViewId, name: opt(str({ max: 200 })), artifact: opt(ViewArtifact) })),
		/** Removes a custom view; its artifact stays. */
		removeView: method(obj({ view: ViewId })),
		/** Shows an artifact in the first empty custom view, else in a new one; one shown already stays where it is. */
		showArtifact: method(obj({ artifact: ViewArtifact })),
	},
	ticks: {
		read: {
			label: messages.message("tickRead"),
			gives: [
				"goal",
				"notes",
				"plans",
				"files",
				"pins",
				"outputs",
				"pulls",
				"refreshPulls",
				"memory",
				"reacts",
				"places",
				"views",
			],
			atLeast: viewer,
		},
		write: {
			label: messages.message("tickNote"),
			for: "agents",
			gives: [
				"read",
				"setNote",
				"setPlan",
				"addFiles",
				"addPulls",
				"remember",
				"editMemory",
				"pullNews",
				"newsTold",
				"showArtifact",
			],
			atLeast: participant,
		},
		edit: {
			label: messages.message("tickEdit"),
			for: "people",
			gives: [
				"read",
				"setGoal",
				"addFiles",
				"removeFile",
				"setPin",
				"setMemory",
				"setReacts",
				"setPlace",
				"addView",
				"setView",
				"removeView",
			],
			atLeast: editor,
		},
	},
});

/** The v2 project kind: the v1 kind plus the automations value, their methods and their ticks. */
export const ProjectKind = ProjectKindV1.evolve(
	(e) =>
		e
			.addMembers({
				state: {
					automations: AutomationSummaries,
					automationDetails: AutomationDetails,
				},
				methods: {
					addAutomation: method(
						obj({
							title: str({ min: 1, max: AUTOMATION_TITLE_MAX }),
							prompt: str({ min: 1, max: AUTOMATION_PROMPT_MAX }),
							schedule: AutomationSchedule,
							target: AutomationTarget,
							maxRuns: opt(union([int({ min: 1 }), nul()])),
							catchUp: opt(AutomationCatchUp),
							enabled: opt(bool()),
						}),
						obj({ routine: AutomationDetail }),
					),
					updateAutomation: method(
						obj({
							id: AutomationId,
							revision: int({ min: 1 }),
							title: opt(str({ min: 1, max: AUTOMATION_TITLE_MAX })),
							prompt: opt(str({ min: 1, max: AUTOMATION_PROMPT_MAX })),
							schedule: opt(AutomationSchedule),
							target: opt(AutomationTarget),
							maxRuns: opt(union([int({ min: 1 }), nul()])),
							catchUp: opt(AutomationCatchUp),
							rebind: opt(bool()),
						}),
						obj({ routine: AutomationDetail }),
					),
					setAutomationEnabled: method(
						obj({ id: AutomationId, revision: int({ min: 1 }), enabled: bool() }),
						obj({ routine: AutomationDetail }),
					),
					removeAutomation: method(obj({ id: AutomationId, revision: int({ min: 1 }) }), nul()),
					runAutomationNow: method(
						obj({ id: AutomationId, actionId: opt(str({ min: 1, max: 100 })) }),
						obj({ runId: str(), routine: AutomationDetail }),
					),
					closeAutomationRun: method(
						obj({
							id: AutomationId,
							runId: str({ min: 1, max: 200 }),
							outcome: oneOf("completed", "failed"),
						}),
						obj({ routine: AutomationDetail }),
					),
					confirmAutomationProposal: method(
						obj({ id: AutomationId, revision: int({ min: 1 }), proposalId: str({ min: 1, max: 64 }) }),
						obj({ removed: bool(), routine: opt(AutomationDetail) }),
					),
					dismissAutomationProposal: method(
						obj({ id: AutomationId, revision: int({ min: 1 }), proposalId: str({ min: 1, max: 64 }) }),
						obj({ routine: AutomationDetail }),
					),
					proposeAutomation: method(
						obj({
							action: oneOf("create", "edit", "pause", "run", "delete"),
							id: opt(AutomationId),
							title: opt(str({ min: 1, max: AUTOMATION_TITLE_MAX })),
							prompt: opt(str({ min: 1, max: AUTOMATION_PROMPT_MAX })),
							schedule: opt(AutomationSchedule),
							target: opt(AutomationTarget),
							maxRuns: opt(union([int({ min: 1 }), nul()])),
							catchUp: opt(AutomationCatchUp),
						}),
						obj({ routine: AutomationSummary }),
					),
					dispatchAutomation: method(
						obj({ runId: str({ min: 1, max: 200 }), conversation: ConversationKey }),
						AutomationDispatchAnswer,
					),
					beginAutomation: method(
						obj({
							runId: str({ min: 1, max: 200 }),
							conversation: ConversationKey,
							ticket: opt(str({ min: 1, max: 100 })),
						}),
						AutomationBeginAnswer,
					),
					finishAutomation: method(
						obj({
							runId: str({ min: 1, max: 200 }),
							conversation: ConversationKey,
							outcome: oneOf("completed", "failed"),
							reasonCode: opt(str({ max: 100 })),
						}),
						AutomationFinishAnswer,
					),
					claimAutomation: method(
						obj({
							routineId: AutomationId,
							expectedRevision: int({ min: 1 }),
							expectedNextAt: opt(int({ min: 0 })),
							trigger: AutomationTrigger,
							now: int({ min: 0 }),
							leaseId: str({ min: 1, max: 100 }),
							leaseUntil: int({ min: 0 }),
							conversation: opt(ConversationKey),
							runId: opt(str({ min: 1, max: 200 })),
							skipReason: opt(str({ max: 100 })),
						}),
						AutomationClaimAnswer,
					),
					recordAutomationDelivery: method(
						obj({
							routineId: AutomationId,
							runId: str({ min: 1, max: 200 }),
							leaseId: str({ min: 1, max: 100 }),
							outcome: oneOf("queued", "failed", "unknown"),
							now: int({ min: 0 }),
							reason: opt(str({ max: 100 })),
						}),
						obj({ updated: bool() }),
					),
					nextAutomationAttempt: method(
						obj({
							routineId: AutomationId,
							runId: str({ min: 1, max: 200 }),
							now: int({ min: 0 }),
							leaseId: str({ min: 1, max: 100 }),
							leaseUntil: int({ min: 0 }),
							maxAttempts: int({ min: 1, max: 10 }),
						}),
						AutomationAttemptAnswer,
					),
					markAutomationUnknown: method(
						obj({
							routineId: AutomationId,
							runId: str({ min: 1, max: 200 }),
							phase: oneOf("queued", "running"),
							now: int({ min: 0 }),
							reason: str({ max: 100 }),
						}),
						obj({ updated: bool() }),
					),
					verifyAutomationClaim: method(
						obj({
							routineId: AutomationId,
							runId: str({ min: 1, max: 200 }),
							leaseId: str({ min: 1, max: 100 }),
						}),
						obj({ ok: bool(), reason: opt(str({ max: 100 })) }),
					),
					automationServerState: method(obj({}), Automations),
				},
			})
			.addTick("automationRead", {
				label: messages.message("tickAutomationRead"),
				gives: ["automations"],
			})
			.addTick("automationEdit", {
				label: messages.message("tickAutomationEdit"),
				gives: [
					"automationRead",
					"automationDetails",
					"addAutomation",
					"updateAutomation",
					"setAutomationEnabled",
					"removeAutomation",
					"runAutomationNow",
					"closeAutomationRun",
					"confirmAutomationProposal",
					"dismissAutomationProposal",
				],
			})
			.addTick("automationPropose", {
				label: messages.message("tickAutomationPropose"),
				gives: ["automationRead", "proposeAutomation"],
			})
			.addTick("automationWork", {
				label: messages.message("tickAutomationWork"),
				gives: ["automationRead", "dispatchAutomation", "beginAutomation", "finishAutomation"],
			})
			.addTick("automationServer", {
				label: messages.message("tickAutomationServer"),
				gives: [
					"automationRead",
					"claimAutomation",
					"recordAutomationDelivery",
					"nextAutomationAttempt",
					"markAutomationUnknown",
					"verifyAutomationClaim",
					"automationServerState",
				],
			}),
	{
		for: {
			automationRead: "all",
			automationEdit: "people",
			automationPropose: "agents",
			automationWork: "agents",
			automationServer: "people",
		},
		atLeast: {
			automationRead: viewer,
			automationEdit: editor,
			automationPropose: participant,
			automationWork: participant,
			automationServer: admin,
		},
	},
);

/** A project's id. */
export type ProjectId = IdOf<typeof ProjectKind>;

/** Whether a person lists a session under Projects in their sidebar. */
export const Listed = projectsPlugin.mark("listed", bool(), false);

/** The sessions a person lists as projects, the newest activity first. */
export const ProjectSessions = projectsPlugin.selection("sessions", {
	kinds: [SessionWorkspace],
	depth: "below",
	where: marked(Listed, true),
	sort: [{ by: "touchedAt", dir: "desc" }],
});

/** Every project of the Pi: what the server's watch of pull requests goes through. */
export const Projects = projectsPlugin.selection("projects", {
	kinds: [ProjectKind],
	depth: "everything",
	sort: [{ by: "touchedAt", dir: "desc" }],
});

/** Every project, in id order: the automations scheduler walks it a page at a time without waking workers. */
export const AutomationProjects = projectsPlugin.selection("automation-projects", {
	kinds: [ProjectKind],
	depth: "everything",
	sort: [],
});

/** Everything living in a session, the newest first: the page picks what people open (documents, widgets, boards). */
export const SessionItems = projectsPlugin.selection("session-items", {
	kinds: "all",
	depth: "here",
	sort: [{ by: "touchedAt", dir: "desc" }],
});

/**
 * What came into a thread's run beside the orchestrator's own words, written into its conversation just before the run's
 * report. The page shows nothing for it: the report's line leads to the thread, where it was said.
 */
export const HeardEntry = projectsPlugin.entry<{ readonly thread: string }>("heard");

/**
 * Has the model read what changed in the project ahead of entry `before`, the newest one it hasn't answered yet
 * (`src/agents/told.ts`); none where it takes such news out again. The page shows nothing for it: people see the project
 * itself in the panel.
 */
export const ChangesEntry = projectsPlugin.entry<{ readonly before?: number }>("changes");
