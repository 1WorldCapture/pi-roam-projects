// What changed in a project since one of its agents was last told, as the message that tells it. Plain text, no state:
// `told.ts` knows what each agent was told.

import { openThreads } from "./places.ts";
import { FILES_LISTED, type Item, items, PINNED, type ProjectContext, placesWords, type Role, VM } from "./prompt.ts";

/** What stands above the changes: the message comes between an agent's own work, or right after a person's words. */
const HEAD =
	"The project changed since you were last told. This is for you to know and asks for no answer: go on with what you were doing.";

/** The message that brings an agent from `before` to `now`; none when nothing it is told of changed. */
export function changesText(role: Role, before: ProjectContext, now: ProjectContext): string | undefined {
	const parts = [
		instructionsChange(before.instructions.trim(), now.instructions.trim()),
		memoryChange(before.memory, now.memory),
		...(role === "orchestrator" ? [placesChange(before, now)] : [vmChange(before.vm, now.vm)]),
		...pinsChange(before.pins, now.pins),
		...filesChange(before, now),
	].filter((part) => part !== undefined);
	return parts.length === 0 ? undefined : [HEAD, ...parts].join("\n\n");
}

function instructionsChange(before: string, now: string): string | undefined {
	if (before === now) return undefined;
	if (now === "") return "A person removed the project's instructions: they no longer hold.";
	return `A person changed the project's instructions. They now read:\n${now}`;
}

/** The lines that came and went, an edited one as both; the whole memory where that is no longer. */
function memoryChange(before: string, now: string): string | undefined {
	const [old, current] = [linesOf(before), linesOf(now)];
	if (old.join("\n") === current.join("\n")) return undefined;
	if (current.length === 0) return "The shared memory is empty now: what it said no longer holds.";
	const whole = `The shared memory, whole, as it is now; what it no longer says no longer holds:\n${current.join("\n")}`;
	const gone = without(old, current);
	const added = without(current, old);
	const parts = [
		...(gone.length === 0 ? [] : ["No longer in the shared memory, so don't rely on it any more:", ...gone]),
		...(added.length === 0 ? [] : ["New in the shared memory:", ...added]),
	].join("\n");
	// The same lines in another order: what one says may hang on those above it.
	return parts === "" || parts.length >= whole.length ? whole : parts;
}

/** Only how busy the machines are, unless it is other machines. */
function placesChange(before: ProjectContext, now: ProjectContext): string | undefined {
	const where = ({ places, own }: ProjectContext) =>
		places.length === 0 ? [own] : places.map(({ name, at }) => `${name}: ${at}`);
	if (JSON.stringify(where(before)) !== JSON.stringify(where(now)))
		return ["Where threads run has changed. This holds now:", ...placesWords(now)].join("\n");
	if (now.places.every(({ threads }, index) => threads === before.places[index]?.threads)) return undefined;
	return `Open threads now: ${now.places.map(({ name, threads }) => `${name}: ${openThreads(threads)}`).join("; ")}.`;
}

function vmChange(before: boolean, now: boolean): string | undefined {
	if (before === now) return undefined;
	return now ? VM.join("\n") : "Builds and tests no longer go to a Boxery VM here: run them on the machine itself.";
}

function pinsChange(before: readonly Item[], now: readonly Item[]): (string | undefined)[] {
	return [list("No longer pinned in the project:", others(before, now)), list(PINNED, others(now, before))];
}

/** Files that came and went; one that was pinned, or no longer is, is still there. */
function filesChange(before: ProjectContext, now: ProjectContext): (string | undefined)[] {
	const gone = others(before.files, [...now.files, ...now.pins]);
	const added = others(now.files, [...before.files, ...before.pins]);
	return [
		list("No longer among the project's files:", gone.slice(-FILES_LISTED)),
		list("Added to the project's files:", added.slice(-FILES_LISTED)),
	];
}

function list(title: string, those: readonly Item[]): string | undefined {
	return those.length === 0 ? undefined : [title, ...items(those)].join("\n");
}

/** Those of `list` that `known` hasn't: a machine called otherwise by now makes no other file. */
function others(list: readonly Item[], known: readonly Item[]): Item[] {
	const ids = new Set(known.map(({ id }) => id));
	return list.filter(({ id }) => !ids.has(id));
}

/** The lines that say something. */
function linesOf(memory: string): string[] {
	return memory.split("\n").flatMap((line) => (line.trim() === "" ? [] : [line.trimEnd()]));
}

/** `lines` without those of `others`, each of which takes away one. */
function without(lines: readonly string[], others: readonly string[]): string[] {
	const left = new Map<string, number>();
	for (const line of others) left.set(line, (left.get(line) ?? 0) + 1);
	return lines.filter((line) => {
		const count = left.get(line) ?? 0;
		if (count > 0) left.set(line, count - 1);
		return count === 0;
	});
}
