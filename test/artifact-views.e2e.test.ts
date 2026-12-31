// What the panel draws of an artifact the person hasn't opened: a widget as a picture that asks nothing in their name,
// on its card and in a custom view, until they open it; another plugin's artifact as its icon.
import assert from "node:assert/strict";
import { mkdtemp, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, it } from "node:test";
import {
	type Ctx,
	BACKGROUND_CONTEXT as context,
	idOf,
	type KindName,
	PI_WORKSPACE,
	type PiRoamPrincipal,
	sessionOf,
	type ThingId,
	ThingsList,
	until,
	Workspace,
	type WorkspaceId,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { WidgetKind } from "@earendil-works/pi-roam/v1/html-widgets";
import { AgentConversation, AgentKind, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { DESKTOP, ids, type OpenedPage, openPage, owner, within } from "@earendil-works/pi-roam/v1/testing";
import { ProjectKind } from "../contract.ts";
import { drawnAs, widgetOf } from "../src/panel/artifact-kinds.ts";
import { knownConflicts } from "./card-conflicts.ts";
import { MODELS, modelsByTask } from "./models-by-task.ts";
import { pluginCopy } from "./plugin-copy.ts";

let copy: Awaited<ReturnType<typeof pluginCopy>>;
let page: OpenedPage;
beforeEach(async () => {
	copy = await pluginCopy();
	const models = await modelsByTask(join(await realpath(await mkdtemp(join(tmpdir(), "pi-projects-"))), "models"));
	page = await openPage(
		{
			plugins: [copy.dir, models],
			as: owner,
			viewport: DESKTOP,
			colorScheme: "dark",
			idleMs: 60_000,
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
	}
});

const as = async <T>(work: (ctx: Ctx<PiRoamPrincipal>) => Promise<T>): Promise<T> =>
	(await page.server.client(page.as, context)).root(work, context);
const shot = async (name: string) => {
	const folder = process.env.PROJECTS_SHOTS;
	if (folder !== undefined) await page.browser.screenshot(`${folder}/${name}.png`);
};
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

/** A widget that says its number to the orchestrator as it loads. */
const html = (n: number) =>
	`<!doctype html><body style="margin:0;background:#1d4ed8;color:white;font:600 40px sans-serif"><p id="p">…</p><script>p.textContent = "Drawn ${n}"; pi.send(${n});</script>`;

/** A project with a widget that a custom view shows. */
async function world() {
	return as(async (ctx) => {
		const top = await ctx.get(Workspace, { workspace: PI_WORKSPACE });
		const provider = await top.makeThing!(
			{ kind: `${MODELS}.faux` as KindName, name: "Faux", input: { script: [JSON.stringify({ main: ["Seen."] })] } },
			ctx,
		);
		const model = { provider: provider.thing, model: ids.model("faux-1"), thinking: "off" } as const;
		const made = await top.makeWorkspace!(
			{ kind: SessionWorkspace.name, name: "Films", input: { model } } as never,
			ctx,
		);
		const { workspace } = made as { workspace: WorkspaceId };
		const here = await ctx.get(Workspace, { workspace });
		const { thing } = await here.makeThing!({ kind: ProjectKind.name, name: "Films", input: {} }, ctx);
		const widget = (await here.makeThing!({ kind: WidgetKind.name, name: "Budget", input: { html: html(1) } }, ctx))
			.thing;
		const project = await ctx.get(ProjectKind.contract, { workspace, thing: thing as never });
		const edit = withTicks(project, "edit")!;
		const { view } = await edit.addView({}, ctx);
		await edit.setView({ view, artifact: { thing: widget, name: "Budget" } }, ctx);
		return { workspace, widget, path: `/w/${top.info.value.workspace}/${workspace}?app=pi.coding.app` };
	});
}

const write = (workspace: WorkspaceId, widget: ThingId, n: number) =>
	as(async (ctx) => {
		const ref = await ctx.get(WidgetKind.contract, { workspace, thing: widgetOf(widget)! });
		await withTicks(ref, "write")!.writeVersion({ html: html(n) }, ctx);
	});

/** The numbers the orchestrator was sent, in order. */
const sent = (workspace: WorkspaceId, count: number) =>
	as(async (ctx) => {
		const things = await ctx.get(ThingsList, { workspace, kind: AgentKind.name, from: "" });
		const { rows } = await until(things.list, (list) => list.rows.length > 0, within("the agent", ctx));
		const agent = await ctx.get(AgentKind.contract, { workspace, thing: idOf(AgentKind, rows[0]!)! });
		const conversation = (await until(agent.main!, (key) => key !== null, within("the conversation", ctx)))!;
		const feed = await ctx.get(AgentConversation, { session: sessionOf(workspace), conversation });
		const numbers = (view: unknown) =>
			(view as { entries: { kind: string; model?: unknown }[] }).entries
				.filter(({ kind }) => kind === "pi.html-widgets.send")
				.map(({ model }) => Number(/>(\d+)<\/widget-send>/.exec(JSON.stringify(model))?.[1]));
		const view = await until(
			withTicks(feed, "read")!.view,
			(now) => now !== null && numbers(now).length >= count,
			within(`${count} sends`, ctx),
		);
		return numbers(view);
	});

const CARD = "[data-projects-artifact] iframe[data-projects-widget-picture]";

it("draws a widget as a picture until the person opens it, and again once it is another version", async () => {
	const { browser, server } = page;
	const { workspace, widget, path } = await world();
	await page.open(path);
	await browser.wait(`document.querySelector('${CARD}') !== null`);
	await pause(1_500);
	await shot("w1-card");
	assert.deepEqual(await sent(workspace, 0), [], "a card asks nothing");
	assert.equal(await browser.evaluate(`document.querySelector('${CARD}').getAttribute('sandbox')`), "allow-scripts");

	const view = "[...document.querySelectorAll('[data-projects-tab=\"view\"]')][0]";
	await browser.evaluate(`${view}.click()`);
	await browser.settled('[data-projects-view="shown"] iframe');
	assert.deepEqual(await sent(workspace, 1), [1], "opened by a press on its tab");

	await browser.reload();
	await browser.settled('[data-projects-view="shown"] iframe');
	assert.deepEqual(await sent(workspace, 2), [1, 1], "the version they had open opens again");

	await page.open("/_pi-roam/signed-in");
	await write(workspace, widget, 2);
	await page.open(path);
	await browser.wait(
		"document.querySelector('[data-projects-view=\"closed\"] iframe[data-projects-widget-picture]') !== null",
	);
	await pause(1_500);
	await shot("w2-view-closed");
	assert.deepEqual(await sent(workspace, 2), [1, 1], "a version they never opened is a picture");
	await browser.click("[data-projects-view-open]");
	await browser.settled('[data-projects-view="shown"] iframe');
	assert.deepEqual(await sent(workspace, 3), [1, 1, 2]);
	// While it is open they see it change, as in Pi's own view.
	await write(workspace, widget, 3);
	assert.deepEqual(await sent(workspace, 4), [1, 1, 2, 3]);
	assert.deepEqual(browser.errors, []);
	assert.deepEqual(server.errors, []);
});

it("knows which kinds only show what is in them", () => {
	assert.equal(drawnAs("pi.markdown-documents.document"), "plain");
	assert.equal(drawnAs("pi.canvas.board"), "plain");
	assert.equal(drawnAs(WidgetKind.name), "widget");
	assert.equal(drawnAs("acme.charts.chart"), "other");
});
