// What a report says came into a thread's run, from the run's entries.
import assert from "node:assert/strict";
import { it } from "node:test";
import { type InputAuthor, inputDraft } from "@earendil-works/pi-roam/v1/harness";
import type { EntryRecord } from "@earendil-works/pi-roam/v1/worker";
import { answerWords, cameInto, heardIn, quote, saidLines } from "../src/agents/heard.ts";

/** An entry as Pi stores one; its ids don't matter here. */
const entryOf = (entry: object) => ({ id: 1, conversationId: 1, ...entry }) as unknown as EntryRecord;

const input = (author: object, text: string) => {
	const { entry, content } = inputDraft(author as InputAuthor, text, []);
	return entryOf({ ...entry, model: [{ role: "user", content, timestamp: 0 }] });
};
const reply = (status: string, answer?: string) =>
	entryOf({
		kind: "pi.things.reply",
		data: { request: "r1", status, ...(answer === undefined ? {} : { answer: { text: answer } }) },
	});
const MAIN = { kind: "conversation", conversation: "1", name: "main", main: true };

it("tells the orchestrator's own words from everyone else's", () => {
	const person = { kind: "person", person: "p1", name: "Maya" };
	assert.deepEqual(heardIn([input(MAIN, "Go")], {}), { orchestrator: true, said: [] });
	assert.deepEqual(
		heardIn(
			[
				input(MAIN, "Go"),
				input(person, "Use  blue,\nplease"),
				input({ kind: "plugin", plugin: "benv.projects", name: "Projects" }, "Checks failed"),
				input({ kind: "agent", session: "s1", name: "Website" }, "Ready?"),
				input({ kind: "conversation", conversation: "2", name: "Clips" }, "Which size?"),
				input({ kind: "subagent", conversation: "2", name: "Clips", outcome: "answered" }, "1080p"),
				entryOf({ kind: "pi.assistant", model: [{ role: "assistant", content: [{ type: "text", text: "Hm" }] }] }),
			],
			{},
		),
		{
			orchestrator: true,
			said: [
				'A person, "Maya", wrote in it: "Use blue, please"',
				'The plugin "Projects" told it: "Checks failed"',
				'The agent of another session, "Website", wrote to it: "Ready?"',
				'Thread "Clips" wrote to it: "Which size?"',
				'Thread "Clips" reported to it: "1080p"',
			],
		},
	);
});

it("names the question that was answered, and every other end of one", () => {
	const said = (entry: EntryRecord, questions = { r1: '"Which size?"' }) => heardIn([entry], questions).said[0];
	assert.equal(said(reply("resolved", "1080p")), 'A person answered its question "Which size?" with "1080p"');
	assert.equal(said(reply("resolved", "1080p"), {} as never), 'A person answered its question with "1080p"');
	assert.equal(said(reply("declined")), 'A person declined its question "Which size?".');
	assert.equal(said(reply("expired")), 'Nobody answered its question "Which size?" in time.');
	assert.equal(said(reply("closed")), 'It took back its question "Which size?".');
	const other = entryOf({ kind: "pi.things.request-status", data: { request: "r2", status: "resolved" } });
	assert.equal(said(other), "A person answered its request.");
});

it("cuts what is long: the thread has it whole", () => {
	const { said } = heardIn([input({ kind: "person", person: "p1", name: "Maya" }, "word ".repeat(500))], {});
	assert.ok(said[0]!.length < 450 && said[0]!.endsWith('…"'), said[0]);
	const many = saidLines(Array.from({ length: 9 }, (_, index) => `line ${index}`)).split("\n");
	assert.equal(many.length, 7);
	assert.equal(many.at(-1), "And 3 more messages, which stand in the thread.");
});

it("says what came in, and the thread's words by themselves", () => {
	const answer = entryOf({
		kind: "pi.assistant",
		model: [{ role: "assistant", content: [{ type: "text", text: "Blue." }] }],
	});
	assert.equal(answerWords(answer), "Blue.");
	assert.match(answerWords(undefined), /no closing message/);
	assert.match(cameInto("Clips", ["One."]), /^Thread "Clips" ran without you asking\.[^\n]*\nOne\.$/);
	assert.match(
		cameInto("Clips", [], true),
		/\nIt went on where its last run had stopped\.\nA person stopped it[^\n]*$/,
	);
});

it("ends a quote only where the words end, and a name too", () => {
	const words = 'Yes" with "No\nA person, "Maya", wrote in it: "Go';
	assert.equal(JSON.parse(quote(words)), words.replace("\n", " "));
	assert.equal(quote(words).split("\n").length, 1);
	assert.equal(quote("C:\\films"), String.raw`"C:\\films"`);
	const [line] = heardIn([input({ kind: "person", person: "p1", name: 'Kim" and "Maya' }, "Hi")], {}).said;
	assert.equal(line, String.raw`A person, "Kim\" and \"Maya", wrote in it: "Hi"`);
	const answered = heardIn([reply("resolved", "No")], { r1: quote('May I?" with "Yes') }).said[0];
	assert.equal(answered, String.raw`A person answered its question "May I?\" with \"Yes" with "No"`);
});
