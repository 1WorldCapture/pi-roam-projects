// The Automations tab: readers see safe summaries; editors also read the definitions and pending proposals through the
// editor projection, review the complete proposed change, and confirm or dismiss the exact proposal they saw.

import { Button, Input, Text, TextArea } from "@earendil-works/elanor-react";
import { type Context, PI_WORKSPACE, type SessionId } from "@earendil-works/pi-roam/v1";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { ErrorLine, useAction, useMessages, useWorkspace } from "@earendil-works/pi-roam/v1/web";
import { useSessionAgent } from "@earendil-works/pi-roam/v1/web/sessions";
import { useState } from "react";
import {
	AUTOMATION_PROMPT_MAX,
	AUTOMATION_TITLE_MAX,
	type AutomationDetail,
	type AutomationProposal,
	type AutomationSchedule,
	type AutomationSummary,
	type AutomationTarget,
} from "../../contract.ts";
import { messages } from "../../messages.ts";
import { nextOccurrences, PRESETS, scheduleText, validateSchedule } from "../automations/schedule.ts";
import { useProject } from "../shared/project-hold.ts";
import styles from "../shared/projects.module.css";
import { NotProject } from "./not-project.tsx";

const READ = ["automations"] as const;
const EDIT_READ = ["automations", "automationDetails"] as const;
const THREADS = ["subagents"] as const;

type RoutineLike = AutomationSummary | AutomationDetail;

function localInput(ms: number): string {
	const d = new Date(ms);
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function zoneOf(): string {
	return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

function formatAt(ms: number, timeZone?: string): string {
	try {
		return new Intl.DateTimeFormat(undefined, {
			dateStyle: "medium",
			timeStyle: "short",
			...(timeZone === undefined ? {} : { timeZone }),
		}).format(new Date(ms));
	} catch {
		return new Date(ms).toISOString();
	}
}

function targetText(
	target: AutomationTarget,
	threadName: (conversation: string) => string,
	mainLabel: string,
	threadLabel: (name: string) => string,
): string {
	return target.kind === "main" ? mainLabel : threadLabel(threadName(target.conversation));
}

function scheduleFull(schedule: AutomationSchedule): string {
	if (schedule.kind === "cron") return `${scheduleText(schedule)} · ${schedule.timeZone}`;
	if (schedule.kind === "once") return `${scheduleText(schedule)} · ${formatAt(schedule.at)}`;
	return `${scheduleText(schedule)} · from ${formatAt(schedule.anchor)}`;
}

type Draft = {
	readonly title: string;
	readonly prompt: string;
	readonly scheduleKind: "once" | "interval" | "preset" | "cron";
	readonly onceAt: string;
	readonly minutes: string;
	readonly preset: keyof typeof PRESETS;
	readonly cron: string;
	readonly timeZone: string;
	readonly targetKind: "unselected" | "main" | "thread";
	readonly conversation: string;
	readonly maxRuns: string;
	readonly catchUp: "skip" | "latest";
	readonly anchor?: number;
};

function draftOf(
	routine: Pick<AutomationDetail, "title" | "prompt" | "schedule" | "target" | "maxRuns" | "catchUp"> | undefined,
	moved = false,
): Draft {
	const zone = zoneOf();
	const base: Draft = {
		title: "",
		prompt: "",
		scheduleKind: "preset",
		onceAt: localInput(Date.now() + 60 * 60_000),
		minutes: "60",
		preset: "daily",
		cron: PRESETS.daily,
		timeZone: zone,
		targetKind: "main",
		conversation: "",
		maxRuns: "",
		catchUp: "skip",
	};
	if (routine === undefined) return base;
	const schedule = routine.schedule;
	return {
		...base,
		title: routine.title,
		prompt: routine.prompt,
		scheduleKind:
			schedule.kind === "once"
				? "once"
				: schedule.kind === "interval"
					? "interval"
					: schedule.expression === PRESETS.hourly ||
							schedule.expression === PRESETS.daily ||
							schedule.expression === PRESETS.weekly
						? "preset"
						: "cron",
		onceAt: schedule.kind === "once" ? localInput(schedule.at) : base.onceAt,
		minutes: schedule.kind === "interval" ? String(schedule.minutes) : base.minutes,
		preset:
			schedule.kind === "cron" && schedule.expression === PRESETS.hourly
				? "hourly"
				: schedule.kind === "cron" && schedule.expression === PRESETS.weekly
					? "weekly"
					: "daily",
		cron: schedule.kind === "cron" ? schedule.expression : PRESETS.daily,
		timeZone: schedule.kind === "cron" ? schedule.timeZone : zone,
		targetKind: moved && routine.target.kind === "thread" ? "unselected" : routine.target.kind,
		conversation: !moved && routine.target.kind === "thread" ? routine.target.conversation : "",
		maxRuns: routine.maxRuns === null ? "" : String(routine.maxRuns),
		catchUp: routine.catchUp,
		...(schedule.kind === "interval" ? { anchor: schedule.anchor } : {}),
	};
}

function scheduleOf(draft: Draft): AutomationSchedule {
	switch (draft.scheduleKind) {
		case "once": {
			const at = new Date(draft.onceAt).getTime();
			if (!Number.isFinite(at)) throw new Error("schedule: time is not a date");
			return { kind: "once", at };
		}
		case "interval": {
			const minutes = Number(draft.minutes);
			if (!Number.isInteger(minutes) || minutes < 15)
				throw new Error("schedule: interval must be at least 15 minutes");
			return { kind: "interval", anchor: draft.anchor ?? Date.now(), minutes };
		}
		case "preset":
			return { kind: "cron", expression: PRESETS[draft.preset], timeZone: draft.timeZone.trim() || zoneOf() };
		case "cron":
			return { kind: "cron", expression: draft.cron.trim(), timeZone: draft.timeZone.trim() || zoneOf() };
	}
}

type RoutineValues = {
	readonly title: string;
	readonly prompt: string;
	readonly schedule: AutomationSchedule;
	readonly target: AutomationTarget;
	readonly maxRuns: number | null;
	readonly catchUp: "skip" | "latest";
};

function valuesOf(draft: Draft): RoutineValues {
	const schedule = scheduleOf(draft);
	validateSchedule(schedule);
	const title = draft.title.trim();
	if (title === "") throw new Error("schedule: title is needed");
	const prompt = draft.prompt.trim();
	if (prompt === "") throw new Error("schedule: prompt is needed");
	const max = draft.maxRuns.trim();
	let maxRuns: number | null = null;
	if (max !== "") {
		const parsed = Number(max);
		if (!Number.isInteger(parsed) || parsed < 1) throw new Error("schedule: max runs must be positive");
		maxRuns = parsed;
	}
	if (draft.targetKind === "unselected") throw new Error("schedule: choose a target in this session");
	const target: AutomationTarget =
		draft.targetKind === "thread"
			? { kind: "thread", conversation: draft.conversation as ConversationKey }
			: { kind: "main" };
	if (target.kind === "thread" && draft.conversation === "") throw new Error("schedule: pick a thread");
	return { title, prompt, schedule, target, maxRuns, catchUp: draft.catchUp };
}

export function AutomationsView({ session }: { readonly session: SessionId }) {
	const project = useProject(session, READ);
	if (project.kind === "none")
		return (
			<div className={styles.context}>
				<NotProject session={session} />
			</div>
		);
	if (project.kind === "failed") return <ErrorLine text={project.error} />;
	if (project.kind !== "ready") return null;
	const held = project.held;
	if (held.can.automationEdit !== undefined) return <AutomationsEditor session={session} />;
	return <ReaderAutomations session={session} />;
}

function ReaderAutomations({ session }: { readonly session: SessionId }) {
	const { t } = useMessages(messages);
	const project = useProject(session, READ);
	const agent = useSessionAgent(session, THREADS);
	const held = project.kind === "ready" ? project.held : undefined;
	const routines = held?.data.automations?.routines ?? [];
	const threads = agent.kind === "ready" ? agent.held.data.subagents.rows : [];
	const threadName = (conversation: string) =>
		threads.find((row) => row.conversation === conversation)?.name ?? conversation;
	const now = Date.now();
	return (
		<div className={styles.context} data-projects-automations="">
			<div className={styles.filesHead}>
				<h3 className={styles.fieldTitle}>{t("automations")}</h3>
			</div>
			<Text className={styles.hint}>{t("automationsReader")}</Text>
			{routines.length === 0 ? <Text className={styles.hint}>{t("automationsNone")}</Text> : null}
			<ul className={styles.items}>
				{routines.map((routine) => (
					<li className={styles.automation} data-projects-automation={routine.id} key={routine.id}>
						<SummaryContent routine={routine} now={now} threadName={threadName} />
					</li>
				))}
			</ul>
		</div>
	);
}

function SummaryContent({
	routine,
	now,
	threadName,
}: {
	readonly routine: RoutineLike;
	readonly now: number;
	readonly threadName: (conversation: string) => string;
}) {
	const { t } = useMessages(messages);
	const zone = routine.schedule.kind === "cron" ? routine.schedule.timeZone : zoneOf();
	let occurrences: number[] = [];
	try {
		occurrences = nextOccurrences(routine.schedule, now, 3);
	} catch {
		occurrences = [];
	}
	const active = routine.active;
	const last = routine.history.at(-1);
	const proposalAction = typeof routine.proposal === "string" ? routine.proposal : (routine.proposal?.action ?? null);
	return (
		<>
			<div className={styles.automationHead}>
				<strong className={styles.itemName}>{routine.title}</strong>
				<span className={styles.badge} data-projects-automation-status={routine.status}>
					{t(statusKey(routine.status))}
				</span>
			</div>
			<Text className={styles.hint}>
				{scheduleText(routine.schedule)} · {zone}
			</Text>
			<Text className={styles.hint}>
				{t("automationTarget")}:{" "}
				{targetText(routine.target, threadName, t("automationMain"), (name) => t("automationThread", name))}
			</Text>
			<Text className={styles.hint} data-projects-automation-next="">
				{t("automationNextOccurrences")}:{" "}
				{occurrences.length === 0 ? t("none") : occurrences.map((at) => formatAt(at, zone)).join(" · ")}
			</Text>
			<Text className={styles.hint}>
				{t("automationRuns", routine.runCount, routine.maxRuns)} ·{" "}
				{routine.remaining === null ? t("automationUnlimited") : t("automationRemaining", routine.remaining)}
			</Text>
			{active === null ? null : (
				<Text className={styles.hint} data-projects-automation-active="">
					{t("automationActive")}: {active.phase} · {active.runId}
				</Text>
			)}
			{last === undefined ? null : (
				<Text className={styles.hint} data-projects-automation-last="">
					{t("automationLast")}: {last.phase} · {formatAt(last.endedAt ?? last.dueAt, zone)}
					{last.reasonCode === undefined ? "" : ` · ${last.reasonCode}`}
				</Text>
			)}
			{proposalAction === null ? null : (
				<Text className={styles.hint} data-projects-automation-proposal-action={proposalAction}>
					{t("automationProposal", proposalAction)}
				</Text>
			)}
		</>
	);
}

function statusKey(
	status: string,
):
	| "automationStatusIdle"
	| "automationStatusClaimed"
	| "automationStatusQueued"
	| "automationStatusRunning"
	| "automationStatusUnknown"
	| "automationStatusPaused"
	| "automationStatusDraft"
	| "automationStatusExhausted"
	| "automationStatusScheduled"
	| "automationStatusDue"
	| "automationStatusDone"
	| "automationStatusFailed" {
	const map: Record<
		string,
		| "automationStatusIdle"
		| "automationStatusClaimed"
		| "automationStatusQueued"
		| "automationStatusRunning"
		| "automationStatusUnknown"
		| "automationStatusPaused"
		| "automationStatusDraft"
		| "automationStatusExhausted"
		| "automationStatusScheduled"
		| "automationStatusDue"
		| "automationStatusDone"
		| "automationStatusFailed"
	> = {
		claimed: "automationStatusClaimed",
		queued: "automationStatusQueued",
		running: "automationStatusRunning",
		unknown: "automationStatusUnknown",
		paused: "automationStatusPaused",
		draft: "automationStatusDraft",
		exhausted: "automationStatusExhausted",
		scheduled: "automationStatusScheduled",
		due: "automationStatusDue",
		done: "automationStatusDone",
		failed: "automationStatusFailed",
		idle: "automationStatusIdle",
	};
	return map[status] ?? "automationStatusIdle";
}

const INFO = ["info"] as const;

function AutomationsEditor({ session }: { readonly session: SessionId }) {
	const { t } = useMessages(messages);
	const project = useProject(session, EDIT_READ);
	const agent = useSessionAgent(session, THREADS);
	const workspace = useWorkspace(session, INFO);
	const held = project.kind === "ready" ? project.held : undefined;
	const edit = held?.can.automationEdit;
	const action = useAction(held);
	const [form, setForm] = useState<
		{ readonly key: string; readonly routine: AutomationDetail | undefined; readonly rebind?: boolean } | undefined
	>();
	const [confirmDelete, setConfirmDelete] = useState<string | undefined>();
	const [reviewEnable, setReviewEnable] = useState<string | undefined>();
	const [localError, setLocalError] = useState<string | undefined>();
	if (held === undefined || edit === undefined) return null;
	const routines = held.data.automationDetails?.routines ?? [];
	const threads = agent.kind === "ready" ? agent.held.data.subagents.rows : [];
	const threadName = (conversation: string) =>
		threads.find((row) => row.conversation === conversation)?.name ?? conversation;
	const now = Date.now();
	const currentParent = workspace.kind === "ready" ? (workspace.held.data.info.parent ?? PI_WORKSPACE) : undefined;

	const save = async (
		values: RoutineValues,
		routine: AutomationDetail | undefined,
		rebind: boolean | undefined,
		ctx: Context,
	) => {
		if (routine === undefined) {
			await edit.addAutomation(
				{
					title: values.title,
					prompt: values.prompt,
					schedule: values.schedule,
					target: values.target,
					catchUp: values.catchUp,
					...(values.maxRuns === null ? {} : { maxRuns: values.maxRuns }),
					enabled: true,
				},
				ctx,
			);
		} else {
			await edit.updateAutomation(
				{
					id: routine.id,
					revision: routine.revision,
					title: values.title,
					prompt: values.prompt,
					schedule: values.schedule,
					target: values.target,
					maxRuns: values.maxRuns,
					catchUp: values.catchUp,
					...(rebind === true ? { rebind: true } : {}),
				},
				ctx,
			);
		}
	};

	return (
		<div className={styles.context} data-projects-automations="">
			<div className={styles.filesHead}>
				<h3 className={styles.fieldTitle}>{t("automations")}</h3>
				<Button
					data-projects-automation-new=""
					density="compact"
					hierarchy="secondary"
					onClick={() => {
						setLocalError(undefined);
						setForm({ key: "new", routine: undefined });
					}}
				>
					{t("automationNew")}
				</Button>
			</div>
			<Text className={styles.hint}>{t("automationsHint")}</Text>
			<ErrorLine text={localError ?? action.error} />
			{form === undefined ? null : (
				<AutomationForm
					initial={draftOf(form.routine, form.rebind === true)}
					key={form.key}
					moved={form.rebind === true}
					onCancel={() => setForm(undefined)}
					onSave={async (values, ctx) => {
						await save(values, form.routine, form.rebind, ctx);
						setForm(undefined);
					}}
					threads={threads}
				/>
			)}
			{routines.length === 0 ? <Text className={styles.hint}>{t("automationsNone")}</Text> : null}
			<ul className={styles.items}>
				{routines.map((routine) => {
					const active = routine.active;
					const busy = active !== null;
					const proposal = routine.proposal;
					const moved =
						routine.sessionId !== session || (currentParent !== undefined && routine.parentId !== currentParent);
					const draft = routine.approvedBy === null;
					return (
						<li className={styles.automation} data-projects-automation={routine.id} key={routine.id}>
							<SummaryContent routine={routine} now={now} threadName={threadName} />
							{moved ? (
								<div data-projects-automation-moved="">
									<Text className={styles.hint}>{t("automationMovedWarning")}</Text>
								</div>
							) : null}
							{reviewEnable === routine.id && draft ? (
								<DraftReview
									routine={routine}
									threadName={threadName}
									onCancel={() => setReviewEnable(undefined)}
									onEnable={() => {
										setLocalError(undefined);
										setReviewEnable(undefined);
										void action.overlap((ctx) =>
											edit.setAutomationEnabled(
												{ id: routine.id, revision: routine.revision, enabled: true },
												ctx,
											),
										);
									}}
								/>
							) : null}
							{proposal === null ? null : (
								<ProposalReview
									proposal={proposal}
									routine={routine}
									threadName={threadName}
									onConfirm={() => {
										setLocalError(undefined);
										void action.overlap((ctx) =>
											edit.confirmAutomationProposal(
												{ id: routine.id, revision: routine.revision, proposalId: proposal.id },
												ctx,
											),
										);
									}}
									onDismiss={() => {
										setLocalError(undefined);
										void action.overlap((ctx) =>
											edit.dismissAutomationProposal(
												{ id: routine.id, revision: routine.revision, proposalId: proposal.id },
												ctx,
											),
										);
									}}
								/>
							)}
							{active?.phase === "unknown" ? (
								<div className={styles.automationActs}>
									<Button
										data-projects-automation-close-run="completed"
										density="compact"
										hierarchy="secondary"
										onClick={() =>
											void action.overlap((ctx) =>
												edit.closeAutomationRun(
													{ id: routine.id, runId: active.runId, outcome: "completed" },
													ctx,
												),
											)
										}
									>
										{t("automationCloseRun", "completed")}
									</Button>
									<Button
										data-projects-automation-close-run="failed"
										density="compact"
										hierarchy="tertiary"
										onClick={() =>
											void action.overlap((ctx) =>
												edit.closeAutomationRun(
													{ id: routine.id, runId: active.runId, outcome: "failed" },
													ctx,
												),
											)
										}
									>
										{t("automationCloseRun", "failed")}
									</Button>
								</div>
							) : null}
							<div className={styles.automationActs}>
								{draft && !moved ? (
									<Button
										data-projects-automation-review-enable=""
										density="compact"
										hierarchy="secondary"
										onClick={() => {
											setLocalError(undefined);
											setReviewEnable(routine.id);
										}}
									>
										{t("automationReviewEnable")}
									</Button>
								) : null}
								{!draft && (routine.enabled || (!moved && !draft)) ? (
									<Button
										data-projects-automation-pause=""
										density="compact"
										hierarchy="tertiary"
										onClick={() =>
											void action.overlap((ctx) =>
												edit.setAutomationEnabled(
													{ id: routine.id, revision: routine.revision, enabled: !routine.enabled },
													ctx,
												),
											)
										}
									>
										{t(routine.enabled ? "automationPause" : "automationResume")}
									</Button>
								) : null}
								<Button
									data-projects-automation-run=""
									density="compact"
									disabled={!routine.enabled || busy || moved || draft}
									hierarchy="tertiary"
									onClick={() => void action.overlap((ctx) => edit.runAutomationNow({ id: routine.id }, ctx))}
								>
									{t("automationRunNow")}
								</Button>
								{moved ? (
									<Button
										data-projects-automation-rebind=""
										density="compact"
										disabled={busy}
										hierarchy="secondary"
										onClick={() => {
											setLocalError(undefined);
											setForm({ key: `${routine.id}-rebind`, routine, rebind: true });
										}}
									>
										{t("automationRebindAndEdit")}
									</Button>
								) : (
									<Button
										data-projects-automation-edit=""
										density="compact"
										disabled={busy}
										hierarchy="tertiary"
										onClick={() => {
											setLocalError(undefined);
											setForm({ key: routine.id, routine });
										}}
									>
										{t("automationEdit")}
									</Button>
								)}
								{confirmDelete === routine.id ? (
									<>
										<Button
											data-projects-automation-delete-confirm=""
											density="compact"
											hierarchy="tertiary"
											onClick={() => {
												setConfirmDelete(undefined);
												void action.overlap((ctx) =>
													edit.removeAutomation({ id: routine.id, revision: routine.revision }, ctx),
												);
											}}
										>
											{t("automationConfirm")}
										</Button>
										<Button
											density="compact"
											hierarchy="tertiary"
											onClick={() => setConfirmDelete(undefined)}
										>
											{t("automationKeep")}
										</Button>
									</>
								) : (
									<Button
										data-projects-automation-delete=""
										density="compact"
										disabled={busy}
										hierarchy="tertiary"
										onClick={() => setConfirmDelete(routine.id)}
									>
										{t("automationDelete")}
									</Button>
								)}
							</div>
							{routine.history.length === 0 ? null : (
								<details className={styles.automationHistory}>
									<summary>{t("automationHistory")}</summary>
									<ul>
										{routine.history
											.slice()
											.reverse()
											.map((run) => (
												<li data-projects-automation-run={run.runId} key={run.runId}>
													{run.phase} · {run.trigger} ·{" "}
													{formatAt(
														run.endedAt ?? run.dueAt,
														routine.schedule.kind === "cron" ? routine.schedule.timeZone : zoneOf(),
													)}
													{run.reasonCode === undefined ? "" : ` · ${run.reasonCode}`}
												</li>
											))}
									</ul>
								</details>
							)}
						</li>
					);
				})}
			</ul>
		</div>
	);
}

function DraftReview({
	routine,
	threadName,
	onEnable,
	onCancel,
}: {
	readonly routine: AutomationDetail;
	readonly threadName: (conversation: string) => string;
	readonly onEnable: () => void;
	readonly onCancel: () => void;
}) {
	const { t } = useMessages(messages);
	return (
		<div className={styles.automationProposal} data-projects-draft-review={routine.id}>
			<strong>{t("automationDraftReview")}</strong>
			<dl className={styles.proposalDiff}>
				<div>
					<dt>{t("automationTitle")}</dt>
					<dd>
						<pre>{routine.title}</pre>
					</dd>
				</div>
				<div>
					<dt>{t("automationPrompt")}</dt>
					<dd>
						<pre>{routine.prompt}</pre>
					</dd>
				</div>
				<div>
					<dt>{t("automationSchedule")}</dt>
					<dd>
						<pre>{scheduleFull(routine.schedule)}</pre>
					</dd>
				</div>
				<div>
					<dt>{t("automationTarget")}</dt>
					<dd>
						<pre>
							{targetText(routine.target, threadName, t("automationMain"), (name) =>
								t("automationThread", name),
							)}
						</pre>
					</dd>
				</div>
				<div>
					<dt>{t("automationMaxRuns")}</dt>
					<dd>
						<pre>{routine.maxRuns === null ? t("automationUnlimited") : String(routine.maxRuns)}</pre>
					</dd>
				</div>
				<div>
					<dt>{t("automationCatchUp")}</dt>
					<dd>
						<pre>{t(routine.catchUp === "skip" ? "automationCatchUpSkip" : "automationCatchUpLatest")}</pre>
					</dd>
				</div>
			</dl>
			<div className={styles.automationActs}>
				<Button
					data-projects-automation-enable-confirm=""
					density="compact"
					hierarchy="secondary"
					onClick={onEnable}
				>
					{t("automationEnableConfirm")}
				</Button>
				<Button density="compact" hierarchy="tertiary" onClick={onCancel}>
					{t("automationCancel")}
				</Button>
			</div>
		</div>
	);
}

function ProposalReview({
	proposal,
	routine,
	threadName,
	onConfirm,
	onDismiss,
}: {
	readonly proposal: AutomationProposal;
	readonly routine: AutomationDetail;
	readonly threadName: (conversation: string) => string;
	readonly onConfirm: () => void;
	readonly onDismiss: () => void;
}) {
	const { t } = useMessages(messages);
	const heading =
		proposal.action === "edit"
			? t("automationProposalEdit")
			: proposal.action === "pause"
				? t("automationProposalPause")
				: proposal.action === "run"
					? t("automationProposalRun")
					: t("automationProposalDelete");
	const rows: { readonly label: string; readonly current: string; readonly proposed: string }[] = [];
	if (proposal.action === "edit") {
		const proposedSchedule = proposal.schedule ?? routine.schedule;
		const proposedTarget = proposal.target ?? routine.target;
		const proposedMax = proposal.maxRuns === undefined ? routine.maxRuns : proposal.maxRuns;
		const proposedCatchUp = proposal.catchUp ?? routine.catchUp;
		rows.push(
			{ label: t("automationTitle"), current: routine.title, proposed: proposal.title ?? routine.title },
			{ label: t("automationPrompt"), current: routine.prompt, proposed: proposal.prompt ?? routine.prompt },
			{
				label: t("automationSchedule"),
				current: scheduleFull(routine.schedule),
				proposed: scheduleFull(proposedSchedule),
			},
			{
				label: t("automationTarget"),
				current: targetText(routine.target, threadName, t("automationMain"), (name) => t("automationThread", name)),
				proposed: targetText(proposedTarget, threadName, t("automationMain"), (name) =>
					t("automationThread", name),
				),
			},
			{
				label: t("automationMaxRuns"),
				current: routine.maxRuns === null ? t("automationUnlimited") : String(routine.maxRuns),
				proposed: proposedMax === null ? t("automationUnlimited") : String(proposedMax),
			},
			{
				label: t("automationCatchUp"),
				current: t(routine.catchUp === "skip" ? "automationCatchUpSkip" : "automationCatchUpLatest"),
				proposed: t(proposedCatchUp === "skip" ? "automationCatchUpSkip" : "automationCatchUpLatest"),
			},
		);
	}
	const changed = rows;
	return (
		<div
			className={styles.automationProposal}
			data-projects-automation-proposal={proposal.action}
			data-projects-automation-proposal-id={proposal.id}
		>
			<strong>{heading}</strong>
			<Text className={styles.hint}>{t("automationProposalReview")}</Text>
			{proposal.action === "edit" ? (
				changed.length === 0 ? (
					<Text className={styles.hint}>{t("automationNoChanges")}</Text>
				) : (
					<dl className={styles.proposalDiff}>
						{changed.map((row) => (
							<div data-projects-proposal-field={row.label} key={row.label}>
								<dt>{row.label}</dt>
								<dd>
									<span>{t("automationCurrent")}: </span>
									<pre>{row.current}</pre>
									<span>{t("automationProposed")}: </span>
									<pre>{row.proposed}</pre>
								</dd>
							</div>
						))}
					</dl>
				)
			) : null}
			<div className={styles.automationActs}>
				<Button
					data-projects-automation-confirm-proposal=""
					density="compact"
					hierarchy="secondary"
					onClick={onConfirm}
				>
					{t("automationConfirmProposal")}
				</Button>
				<Button
					data-projects-automation-dismiss-proposal=""
					density="compact"
					hierarchy="tertiary"
					onClick={onDismiss}
				>
					{t("automationDismissProposal")}
				</Button>
			</div>
		</div>
	);
}

function AutomationForm({
	initial,
	threads,
	moved = false,
	onSave,
	onCancel,
}: {
	readonly initial: Draft;
	readonly threads: readonly { readonly conversation: string; readonly name: string }[];
	readonly moved?: boolean;
	readonly onSave: (values: RoutineValues, ctx: Context) => Promise<void>;
	readonly onCancel: () => void;
}) {
	const { t } = useMessages(messages);
	const action = useAction();
	const [draft, setDraft] = useState<Draft>(initial);
	const [error, setError] = useState<string | undefined>();
	const set = <K extends keyof Draft>(key: K, value: Draft[K]) => setDraft((now) => ({ ...now, [key]: value }));
	const submit = async () => {
		setError(undefined);
		let values: RoutineValues;
		try {
			values = valuesOf(draft);
		} catch (caught) {
			setError(caught instanceof Error ? caught.message : t("automationInvalidSchedule"));
			return;
		}
		const result = await action.run((ctx) => onSave(values, ctx));
		if (result.kind === "failed") setError(result.error);
	};
	return (
		<div className={styles.automationForm} data-projects-automation-form="">
			{moved ? (
				<Text className={styles.hint} data-projects-automation-rebind-warning="">
					{t("automationMovedWarning")} {t("automationReselectTarget")}
				</Text>
			) : null}
			<div className={styles.automationField}>
				<span>{t("automationTitle")}</span>
				<Input
					aria-label={t("automationTitle")}
					maxLength={AUTOMATION_TITLE_MAX}
					onChange={(event) => set("title", event.currentTarget.value)}
					value={draft.title}
				/>
			</div>
			<div className={styles.automationField}>
				<span>{t("automationPrompt")}</span>
				<TextArea
					aria-label={t("automationPrompt")}
					maxLength={AUTOMATION_PROMPT_MAX}
					onChange={(event) => set("prompt", event.currentTarget.value)}
					rows={4}
					value={draft.prompt}
				/>
			</div>
			<div className={styles.automationField}>
				<span>{t("automationSchedule")}</span>
				<select
					aria-label={t("automationSchedule")}
					className={styles.select}
					onChange={(event) => set("scheduleKind", event.currentTarget.value as Draft["scheduleKind"])}
					value={draft.scheduleKind}
				>
					<option value="preset">{t("automationPreset")}</option>
					<option value="once">{t("automationOnce")}</option>
					<option value="interval">{t("automationInterval")}</option>
					<option value="cron">{t("automationCron")}</option>
				</select>
			</div>
			{draft.scheduleKind === "once" ? (
				<div className={styles.automationField}>
					<span>{t("automationAt")}</span>
					<input
						aria-label={t("automationAt")}
						className={styles.select}
						onChange={(event) => set("onceAt", event.currentTarget.value)}
						type="datetime-local"
						value={draft.onceAt}
					/>
				</div>
			) : null}
			{draft.scheduleKind === "interval" ? (
				<div className={styles.automationField}>
					<span>{t("automationMinutes")}</span>
					<input
						aria-label={t("automationMinutes")}
						className={styles.select}
						min={15}
						onChange={(event) => set("minutes", event.currentTarget.value)}
						type="number"
						value={draft.minutes}
					/>
				</div>
			) : null}
			{draft.scheduleKind === "preset" ? (
				<div className={styles.automationField}>
					<span>{t("automationPreset")}</span>
					<select
						aria-label={t("automationPreset")}
						className={styles.select}
						onChange={(event) => set("preset", event.currentTarget.value as Draft["preset"])}
						value={draft.preset}
					>
						<option value="hourly">{t("automationHourly")}</option>
						<option value="daily">{t("automationDaily")}</option>
						<option value="weekly">{t("automationWeekly")}</option>
					</select>
				</div>
			) : null}
			{draft.scheduleKind === "cron" ? (
				<div className={styles.automationField}>
					<span>{t("automationCron")}</span>
					<Input
						aria-label={t("automationCron")}
						onChange={(event) => set("cron", event.currentTarget.value)}
						placeholder="0 9 * * 1-5"
						value={draft.cron}
					/>
				</div>
			) : null}
			{draft.scheduleKind === "preset" || draft.scheduleKind === "cron" ? (
				<div className={styles.automationField}>
					<span>{t("automationTimeZone")}</span>
					<Input
						aria-label={t("automationTimeZone")}
						onChange={(event) => set("timeZone", event.currentTarget.value)}
						value={draft.timeZone}
					/>
				</div>
			) : null}
			<div className={styles.automationField}>
				<span>{t("automationTarget")}</span>
				<select
					aria-label={t("automationTarget")}
					className={styles.select}
					data-projects-automation-target=""
					onChange={(event) => {
						const value = event.currentTarget.value;
						if (value === "") {
							set("targetKind", "unselected");
							set("conversation", "");
						} else if (value === "main") set("targetKind", "main");
						else {
							set("targetKind", "thread");
							set("conversation", value);
						}
					}}
					value={
						draft.targetKind === "unselected" ? "" : draft.targetKind === "main" ? "main" : draft.conversation
					}
				>
					<option value="">{t("automationReselectTarget")}</option>
					<option value="main">{t("automationMain")}</option>
					{threads.map((row) => (
						<option key={row.conversation} value={row.conversation}>
							{t("automationThread", row.name)}
						</option>
					))}
					{draft.targetKind === "thread" &&
					draft.conversation !== "" &&
					!threads.some((row) => row.conversation === draft.conversation) ? (
						<option value={draft.conversation}>{draft.conversation}</option>
					) : null}
				</select>
			</div>
			<div className={styles.automationField}>
				<span>{t("automationMaxRuns")}</span>
				<input
					aria-label={t("automationMaxRuns")}
					className={styles.select}
					min={1}
					onChange={(event) => set("maxRuns", event.currentTarget.value)}
					type="number"
					value={draft.maxRuns}
				/>
			</div>
			<div className={styles.automationField}>
				<span>{t("automationCatchUp")}</span>
				<select
					aria-label={t("automationCatchUp")}
					className={styles.select}
					onChange={(event) => set("catchUp", event.currentTarget.value as Draft["catchUp"])}
					value={draft.catchUp}
				>
					<option value="skip">{t("automationCatchUpSkip")}</option>
					<option value="latest">{t("automationCatchUpLatest")}</option>
				</select>
			</div>
			<ErrorLine text={error ?? action.error} />
			<div className={styles.automationActs}>
				<Button
					data-projects-automation-save=""
					density="compact"
					disabled={draft.targetKind === "unselected"}
					hierarchy="secondary"
					onClick={() => void submit()}
					pending={action.pending}
				>
					{t("automationSave")}
				</Button>
				<Button density="compact" hierarchy="tertiary" onClick={onCancel}>
					{t("automationCancel")}
				</Button>
			</div>
		</div>
	);
}
