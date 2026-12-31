// Pull requests as the server reads them, with a stand-in for `gh`: whose are read, and how many at once.
import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context, until, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { ids, type KindServer, kindServer, within } from "@earendil-works/pi-roam/v1/testing";
import { type ProjectId, ProjectKind } from "../contract.ts";
import { projectsPlugin } from "../plugin.ts";
import server from "../server.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const PATH = process.env.PATH;

/** Signed in as maya, it answers from a file for each pull request and notes when each call began and ended. */
const GH = `#!/bin/sh
cd "$(dirname "$0")"
echo "+ $*" >> calls
sleep 0.05
case "$1 $2" in
"api --hostname") [ -f signed-in ] && cat signed-in ;;
"pr view") f=$(printf %s "$3" | tr / _); [ -f "$f" ] && cat "$f" ;;
esac
code=$?
echo "- $*" >> calls
exit $code
`;

let bin: string;
let k: KindServer<typeof ProjectKind>;
let project: ProjectId;
let where: WorkspaceId;
const SESSION = ids.session("s1");
beforeEach(async () => {
	bin = await mkdtemp(join(tmpdir(), "pi-projects-gh-"));
	await writeFile(join(bin, "gh"), GH);
	await chmod(join(bin, "gh"), 0o755);
	await writeFile(join(bin, "signed-in"), "maya\n");
	process.env.PATH = `${bin}${delimiter}${PATH}`;
	k = await kindServer({ name: projectsPlugin.name, root: ROOT, server }, ProjectKind, context);
	where = await k.workspace(SESSION);
	project = await k.thingIn(where);
});
afterEach(async () => {
	process.env.PATH = PATH;
	await k.close();
	await rm(bin, { recursive: true, force: true });
});

const url = (number: number, repo = "maya/films") => `https://github.com/${repo}/pull/${number}`;
const onGitHub = (address: string, pull: object) =>
	writeFile(
		join(bin, address.replaceAll("/", "_")),
		JSON.stringify({ state: "OPEN", isDraft: false, author: { login: "maya" }, headRefOid: "aaaaaaaa", ...pull }),
	);
const calls = async (what: string) =>
	(await readFile(join(bin, "calls"), "utf8").catch(() => "")).split("\n").filter((line) => line.startsWith(what));
const THREAD = "2" as ConversationKey;
type Ref = Parameters<Parameters<typeof k.holding>[3]>[0];
type Ctx = Parameters<Parameters<typeof k.holding>[3]>[1];
const asPerson = async (work: (ref: Ref, ctx: Ctx) => Promise<void>) => {
	const ann = await k.person("Ann");
	await k.role(where, project, { kind: "person", person: ann.person }, "viewer");
	await k.holding(ann, where, project, work);
};
const asAgents = <T>(work: (ref: Ref, ctx: Ctx) => Promise<T>) =>
	k.holding({ kind: "worker", session: SESSION }, where, project, work);

it("shows people only what the signed-in person wrote", async () => {
	await onGitHub(url(1), { title: "Mine" });
	await onGitHub(url(2), { title: "Kim's", author: { login: "kim" }, state: "MERGED" });
	await asAgents((ref, ctx) => ref.addPulls!({ conversation: THREAD, pulls: [url(1), url(2)] }, ctx));
	await asPerson(async (ref, ctx) => {
		await ref.refreshPulls!({}, ctx);
		const read = await until(ref.pulls!, (all) => Object.keys(all).length === 2, within("both", ctx));
		assert.equal(read[url(1)]?.is.title, "Mine");
		assert.deepEqual(read[url(2)]?.is, { state: "unknown", checks: "none", title: "" });
	});
});

it("asks nothing of GitHub while nobody is signed in", async () => {
	await rm(join(bin, "signed-in"));
	await onGitHub(url(1), { title: "Mine" });
	await asAgents((ref, ctx) => ref.addPulls!({ conversation: THREAD, pulls: [url(1)] }, ctx));
	await asPerson(async (ref, ctx) => {
		await ref.refreshPulls!({}, ctx);
		const read = await until(ref.pulls!, (all) => Object.keys(all).length === 1, within("it", ctx));
		assert.equal(read[url(1)]?.is.state, "unknown");
	});
	assert.deepEqual(await calls("+ pr"), []);
});

it("refreshes a project once at a time, so many and no more, the others next", async () => {
	const all = Array.from({ length: 60 }, (_, index) => url(index + 1));
	await asAgents((ref, ctx) => ref.addPulls!({ conversation: THREAD, pulls: all }, ctx));
	await asPerson(async (ref, ctx) => {
		await Promise.all(Array.from({ length: 10 }, () => ref.refreshPulls!({}, ctx)));
		assert.equal((await calls("+ pr")).length, 50);
		assert.equal((await calls("+ api")).length, 1);
		await ref.refreshPulls!({}, ctx);
		assert.equal(new Set(await calls("+ pr")).size, 60);
	});
	let running = 0;
	let most = 0;
	for (const line of (await readFile(join(bin, "calls"), "utf8")).trim().split("\n")) {
		running += line.startsWith("+") ? 1 : -1;
		most = Math.max(most, running);
	}
	assert.ok(most <= 6, `${most} at once`);
});
