// What came into a thread's run, read off its entries, as the orchestrator is told it. No state: `reports.ts` says of which
// runs, and brings it. The words of others stand in quotes that their own can't end, each message on a line of its own.

import { inputAuthor, saidParts } from "@earendil-works/pi-roam/v1/harness";
import type { EntryRecord } from "@earendil-works/pi-roam/v1/worker";
import { oneLine, quoted } from "../shared/plain-text.ts";

/** The longest quote of one message, and how many messages a report names: the thread itself has them whole. */
const QUOTE_MAX = 400;
const SAID_MAX = 6;

/** Pi's own entries for the end of a question, and of another request. */
const REPLY = "pi.things.reply";
const REQUEST_STATUS = "pi.things.request-status";

/** What a run took in: whether the orchestrator is among its senders, and a line for each other one. */
export type Heard = { readonly orchestrator: boolean; readonly said: readonly string[] };

/** Reads a run's `entries`, the oldest first; `questions` are the thread's own, by request. */
export function heardIn(entries: readonly EntryRecord[], questions: Readonly<Record<string, string>>): Heard {
	let orchestrator = false;
	const said: string[] = [];
	for (const entry of entries) {
		const author = inputAuthor(entry);
		if (author === undefined) {
			const line = settledLine(entry, questions);
			if (line !== undefined) said.push(line);
			continue;
		}
		const words = quote(wordsOf(entry));
		switch (author.kind) {
			case "conversation":
				if (author.main === true) orchestrator = true;
				else said.push(`Thread ${quote(author.name)} wrote to it: ${words}`);
				break;
			case "subagent":
				said.push(`Thread ${quote(author.name)} reported to it: ${words}`);
				break;
			case "person":
				said.push(`A person, ${quote(author.name)}, wrote in it: ${words}`);
				break;
			case "agent":
				said.push(`The agent of another session, ${quote(author.name)}, wrote to it: ${words}`);
				break;
			case "plugin":
				said.push(`The plugin ${quote(author.name)} told it: ${words}`);
				break;
		}
	}
	return { orchestrator, said };
}

/** `said` as lines of a report, the first ones of many. */
export function saidLines(said: readonly string[]): string {
	const more = said.length - SAID_MAX;
	return [
		...said.slice(0, SAID_MAX),
		...(more > 0 ? [`And ${more} more messages, which stand in the thread.`] : []),
	].join("\n");
}

/** What came into a run of thread `name` that the orchestrator didn't ask for, told before the thread's own report. */
export function cameInto(name: string, said: readonly string[], stoppedByPerson = false): string {
	return [
		`Thread ${quote(name)} ran without you asking. What came in, in quotes (its report follows as its own message):`,
		said.length === 0 ? "It went on where its last run had stopped." : saidLines(said),
		...(stoppedByPerson ? ["A person stopped it before it answered."] : []),
	].join("\n");
}

/** An answer's words, as a report says them. */
export function answerWords(entry: EntryRecord | undefined): string {
	const words = wordsOf(entry).trim();
	return words === "" ? "It left no closing message." : words;
}

/** How a request of the thread's ended, where `entry` says so. */
function settledLine(entry: EntryRecord, questions: Readonly<Record<string, string>>): string | undefined {
	if (entry.kind !== REPLY && entry.kind !== REQUEST_STATUS) return undefined;
	// Cast: only Pi writes these kinds, with the request and how it ended.
	const { request, status, answer } = entry.data as {
		readonly request: string;
		readonly status: "resolved" | "declined" | "expired" | "closed";
		readonly answer?: { readonly text: string };
	};
	const asked = questions[request];
	const question = `${entry.kind === REPLY ? "its question" : "its request"}${asked === undefined ? "" : ` ${asked}`}`;
	switch (status) {
		case "resolved":
			return `A person answered ${question}${answer === undefined ? "." : ` with ${quote(answer.text)}`}`;
		case "declined":
			return `A person declined ${question}.`;
		case "expired":
			return `Nobody answered ${question} in time.`;
		case "closed":
			return `It took back ${question}.`;
	}
}

/** The start of `text` on one line, in quotes. */
export function quote(text: string): string {
	const line = oneLine(text);
	return quoted(line.length > QUOTE_MAX ? `${line.slice(0, QUOTE_MAX).trimEnd()}…` : line);
}

/** An entry's words: an input's without what Pi puts around them. */
function wordsOf(entry: EntryRecord | undefined): string {
	const message = entry?.model?.[0];
	const content = message?.content;
	if (content === undefined || typeof content === "string") return content ?? "";
	const parts: readonly { readonly type: string; readonly text?: string }[] =
		message?.role === "user" ? saidParts<(typeof content)[number]>(content, entry) : content;
	return parts.flatMap((part) => (part.type === "text" ? [part.text ?? ""] : [])).join("");
}
