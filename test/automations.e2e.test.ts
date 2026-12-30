// The Automations tab in the real app: an editor sees the summary, reviews the complete proposed change with its
// exact proposal identity, confirms it, pauses/resumes and deletes with confirmation.

import assert from "node:assert/strict";
import { afterEach, beforeEach, it } from "node:test";
import { BACKGROUND_CONTEXT as context, PI_WORKSPACE, ThingsList, until, Workspace } from "@earendil-works/pi-roam/v1";
import { Project } from "@earendil-works/pi-roam/v1/coding";
import { Machines } from "@earendil-works/pi-roam/v1/environments";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { AgentKind, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	DESKTOP,
	type OpenedPage,
	openPage,
	owner,
	TEST_MODEL_PROVIDER,
	thingsStore,
} from "@earendil-works/pi-roam/v1/testing";
import { ProjectKind } from "../contract.ts";
import { knownConflicts } from "./card-conflicts.ts";
import { pluginCopy } from "./plugin-copy.ts";

let copy: Awaited<ReturnType<typeof pluginCopy>>;
let page: OpenedPage;

beforeEach(async () => {
	delete process.env.BENV_PROJECTS_AUTOMATIONS_NOW_MS;
	process.env.BENV_PROJECTS_AUTOMATIONS_MS = "1000000";
	copy = await pluginCopy();
	page = await openPage(
		{
			plugins: [copy.dir, TEST_MODEL_PROVIDER],
			as: owner,
			viewport: DESKTOP,
			colorScheme: "dark",
			ownServer: "each case builds its own copy",
		},
		context,
	);
	await knownConflicts(page.browser);
});

afterEach(async () => {
	try {
		await page?.close(context);
	} finally {
		await copy?.remove();
		delete process.env.BENV_PROJECTS_AUTOMATIONS_NOW_MS;
		delete process.env.BENV_PROJECTS_AUTOMATIONS_MS;
	}
});

it("reviews and confirms an agent proposal, then pauses, resumes and deletes a routine", async () => {
	const { server, browser } = page;
	const made = await server.host.root(
		async (ctx) => {
			const pi = await ctx.get(Workspace, { workspace: PI_WORKSPACE });
			const root = pi.info.value.workspace;
			const session = await pi.makeWorkspace!(
				{ kind: SessionWorkspace.name, name: "Automations", input: { model: null, location: null } },
				ctx,
			);
			const here = await ctx.get(Workspace, { workspace: session.workspace });
			const thing = await here.makeThing!({ kind: ProjectKind.name, name: "Films", input: {} }, ctx);
			const ref = await ctx.get(ProjectKind.contract, { workspace: session.workspace, thing: thing.thing });
			try {
				const routine = await ref.addAutomation!(
					{
						title: "Release check",
						prompt: "Check the release queue and flag only new blockers.",
						schedule: { kind: "cron", expression: "0 9 * * 1-5", timeZone: "UTC" },
						target: { kind: "main" },
						maxRuns: 5,
					},
					ctx,
				);
				return { root, session: session.workspace, project: thing.thing, routine: routine.routine.id };
			} finally {
				ref.release();
			}
		},
		context,
		{ principal: page.as },
	);
	await server.host.root(async (ctx) => {
		const ref = await ctx.get(ProjectKind.contract, { workspace: made.session, thing: made.project });
		try {
			await ref.proposeAutomation!(
				{ action: "edit", id: made.routine, title: "Weekday release check", prompt: "Only flag new blockers." },
				ctx,
			);
		} finally {
			ref.release();
		}
	}, context);
	await page.open(`/w/${made.root}/${made.session}?app=pi.coding.app`);
	await browser.settled("[data-projects-panel]");
	await browser.evaluate("document.querySelector('[data-projects-tab=\"automations\"]').click()");
	await browser.settled("[data-projects-automations]");
	await browser.settled("[data-projects-automation-proposal]");
	// The full proposal diff is shown, not just "Agent proposal: edit".
	const proposal = await browser.text("[data-projects-automation-proposal]");
	assert.match(proposal, /Agent proposed an edit/);
	assert.match(proposal, /Release check/);
	assert.match(proposal, /Weekday release check/);
	assert.match(proposal, /Check the release queue and flag only new blockers\./);
	assert.match(proposal, /Only flag new blockers\./);
	assert.match(proposal, /0 9 \* \* 1-5/);
	const proposalId = await browser.evaluate(
		"document.querySelector('[data-projects-automation-proposal]')?.getAttribute('data-projects-automation-proposal-id')",
	);
	assert.ok(typeof proposalId === "string" && proposalId.length > 0);
	// Confirming applies the reviewed proposal and clears it.
	await browser.evaluate("document.querySelector('[data-projects-automation-confirm-proposal]').click()");
	await browser.wait(
		"document.querySelector('[data-projects-automation]')?.textContent.includes('Weekday release check') && document.querySelector('[data-projects-automation-proposal]') === null",
	);
	// Pause, resume, and confirmed delete.
	await browser.evaluate("document.querySelector('[data-projects-automation-pause]').click()");
	await browser.wait("document.querySelector('[data-projects-automation-status]')?.textContent.includes('Paused')");
	await browser.evaluate("document.querySelector('[data-projects-automation-pause]').click()");
	await browser.wait("!document.querySelector('[data-projects-automation-status]')?.textContent.includes('Paused')");
	await browser.evaluate("document.querySelector('[data-projects-automation-delete]').click()");
	await browser.settled("[data-projects-automation-delete-confirm]");
	await browser.evaluate("document.querySelector('[data-projects-automation-delete-confirm]').click()");
	await browser.wait("document.querySelector('[data-projects-automation]') === null");
	// An agent-created draft is not enabled by a blind Resume: the editor reviews its full definition (including the
	// interval anchor) first, then confirms.
	const anchor = Date.now() + 3_600_000;
	await server.host.root(async (ctx) => {
		const ref = await ctx.get(ProjectKind.contract, { workspace: made.session, thing: made.project });
		try {
			await ref.proposeAutomation!(
				{
					action: "create",
					title: "Draft check",
					prompt: "DRAFT_PROMPT_VALUE",
					schedule: { kind: "interval", anchor, minutes: 30 },
					target: { kind: "main" },
					maxRuns: 3,
				},
				ctx,
			);
		} finally {
			ref.release();
		}
	}, context);
	await browser.settled("[data-projects-automation-review-enable]");
	assert.equal(
		await browser.evaluate("document.querySelector('[data-projects-automation-pause]')"),
		null,
		"a draft has no direct Resume control",
	);
	await browser.evaluate("document.querySelector('[data-projects-automation-review-enable]').click()");
	await browser.settled("[data-projects-draft-review]");
	const draftReview = await browser.text("[data-projects-draft-review]");
	assert.match(draftReview, /DRAFT_PROMPT_VALUE/);
	assert.match(draftReview, /Every 30 minutes/);
	assert.match(draftReview, /from /, "the interval anchor is shown in the review");
	assert.match(draftReview, /3/);
	await browser.evaluate("document.querySelector('[data-projects-automation-enable-confirm]').click()");
	await browser.wait("document.querySelector('[data-projects-draft-review]') === null");
	await browser.wait(
		"document.querySelector('[data-projects-automation]')?.textContent.includes('Draft check') && !document.querySelector('[data-projects-automation-status]')?.textContent.includes('Draft')",
	);
	// Ignore the known locale-fallback message reports on a non-English machine; anything else is a real page error.
	const unexpected = browser.errors.filter((line) => !line.startsWith("chord page:"));
	assert.deepEqual(unexpected, []);
	assert.deepEqual(server.errors, []);
});

it("shows Rebind and edit for a parent-only move and requires choosing a target for a moved direct routine", async () => {
	const { server, browser } = page;
	const setup = await server.host.root(
		async (ctx) => {
			const pi = await ctx.get(Workspace, { workspace: PI_WORKSPACE });
			const root = pi.info.value.workspace;
			const session = await pi.makeWorkspace!(
				{ kind: SessionWorkspace.name, name: "Moved", input: { model: null, location: null } },
				ctx,
			);
			const here = await ctx.get(Workspace, { workspace: session.workspace });
			const thing = await here.makeThing!({ kind: ProjectKind.name, name: "Films", input: {} }, ctx);
			return { root, session: session.workspace, project: thing.thing };
		},
		context,
		{ principal: page.as },
	);
	const machine = await server.host.root(
		async (ctx) => {
			const machines = await ctx.get(Machines, { workspace: setup.session });
			try {
				const rows = await until(machines.machines, (value) => value.rows.length > 0, ctx);
				const chosen = rows.rows.find((row) => row.agentsWork) ?? rows.rows[0]!;
				const ref = await ctx.get(ProjectKind.contract, { workspace: setup.session, thing: setup.project });
				try {
					await ref.setPlace!(
						{
							machine: chosen.machine,
							place: {
								machine: chosen.machine,
								name: chosen.name.slice(0, 200),
								folder: "/tmp" as never,
								vms: false,
							},
						},
						ctx,
					);
				} finally {
					ref.release();
				}
				return chosen.machine;
			} finally {
				machines.release();
			}
		},
		context,
		{ principal: page.as },
	);
	const conversation = "77" as ConversationKey;
	await server.host.root(async (ctx) => {
		const things = await ctx.get(ThingsList, {
			workspace: setup.session,
			kind: AgentKind.name,
			from: "here",
		});
		try {
			const rows = await until(things.list, (value) => value !== undefined, ctx);
			const ref = await ctx.get(AgentKind.contract, {
				workspace: setup.session,
				thing: rows.rows[0]!.thing,
			});
			try {
				await ref.addAgent!({ conversation, name: "Runner", location: { machine, folder: "/tmp" as never } }, ctx);
			} finally {
				ref.release();
			}
		} finally {
			things.release();
		}
	}, context);
	const made = await server.host.root(
		async (ctx) => {
			const ref = await ctx.get(ProjectKind.contract, { workspace: setup.session, thing: setup.project });
			try {
				return (
					await ref.addAutomation!(
						{
							title: "Direct bound",
							prompt: "Check the queue.",
							schedule: { kind: "once", at: Date.now() + 3_600_000 },
							target: { kind: "thread", conversation },
						},
						ctx,
					)
				).routine;
			} finally {
				ref.release();
			}
		},
		context,
		{ principal: page.as },
	);
	// Move the session itself to a coding Project: the session id stays the same, only its parent changes.
	const container = await server.host.root(
		async (ctx) => {
			const pi = await ctx.get(Workspace, { workspace: PI_WORKSPACE });
			return (await pi.makeWorkspace!({ kind: Project.name, name: "Container", input: { folder: "/tmp" } }, ctx))
				.workspace;
		},
		context,
		{ principal: page.as },
	);
	const store = await thingsStore(server.host, context);
	await store.moveWorkspace({ parent: setup.root, workspace: setup.session, to: container }, context);
	await page.open(`/w/${setup.root}/${container}/${setup.session}?app=pi.coding.app`);
	await browser.settled("[data-projects-panel]");
	await browser.evaluate("document.querySelector('[data-projects-tab=\"automations\"]').click()");
	await browser.settled("[data-projects-automation-moved]");
	await browser.settled("[data-projects-automation-rebind]");
	await browser.evaluate("document.querySelector('[data-projects-automation-rebind]').click()");
	await browser.settled("[data-projects-automation-form]");
	// A moved direct routine starts with no target chosen, and Save is refused until the editor deliberately chooses one.
	const target = await browser.evaluate(
		"JSON.stringify({ value: document.querySelector('[data-projects-automation-target]').value, disabled: document.querySelector('[data-projects-automation-save]').disabled })",
	);
	assert.deepEqual(JSON.parse(String(target)), { value: "", disabled: true });
	await browser.evaluate(`(() => {
		const select = document.querySelector('[data-projects-automation-target]');
		const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set;
		setter.call(select, "main");
		select.dispatchEvent(new Event("change", { bubbles: true }));
	})()`);
	await browser.wait("document.querySelector('[data-projects-automation-save]').disabled === false");
	await browser.evaluate("document.querySelector('[data-projects-automation-save]').click()");
	await browser.wait(
		"document.querySelector('[data-projects-automation-form]') === null && document.querySelector('[data-projects-automation-moved]') === null",
	);
	const after = await server.host.root(async (ctx) => {
		const ref = await ctx.get(ProjectKind.contract, { workspace: setup.session, thing: setup.project });
		try {
			return await until(
				ref.automationDetails!,
				(value) => value?.routines.some((one) => one.id === made.id) === true,
				ctx,
			).then((value) => value.routines.find((one) => one.id === made.id)!);
		} finally {
			ref.release();
		}
	}, context);
	assert.equal(after.target.kind, "main");
	assert.equal(after.enabled, true);
	assert.equal(after.parentId as string, container);
	assert.equal(after.lastThread, null);
	const unexpected = browser.errors.filter((line) => !line.startsWith("chord page:"));
	assert.deepEqual(unexpected, []);
	assert.deepEqual(server.errors, []);
});
