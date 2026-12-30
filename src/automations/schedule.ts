// Pure scheduling: five-field cron expressions in an explicit IANA zone, anchored intervals and one-offs. Times are
// UTC epoch milliseconds. Cron matches calendar wall times in the zone; a wall time that does not exist (spring
// forward) is skipped, and a wall time that occurs twice (fall back) fires once at its first occurrence.

import type { AutomationSchedule } from "../../contract.ts";

/** How late a scheduled slot may be picked up before it counts as missed. */
export const GRACE_MS = 90_000;
/** The least spacing between two scheduled slots of one routine. */
export const SPACING_MS = 15 * 60_000;
/** How far back catch-up `latest` looks for a missed slot. */
export const CATCHUP_WINDOW_MS = 24 * 60 * 60_000;
/** A delivery claim's lease. */
export const LEASE_MS = 120_000;
/** How many delivery attempts one claim may make (initial plus three retries). */
export const MAX_DELIVERY_ATTEMPTS = 4;
/** A queued run without pickup this long, or running this long, becomes unknown. */
export const QUEUED_UNKNOWN_MS = 10 * 60_000;
export const RUNNING_UNKNOWN_MS = 60 * 60_000;
/** The project-wide cap of admitted starts in a rolling hour. */
export const HOURLY_MAX = 12;
export const HOURLY_WINDOW_MS = 60 * 60_000;

/** Cron presets: hourly at minute 0, daily at 09:00, Mondays at 09:00. */
export const PRESETS = {
	hourly: "0 * * * *",
	daily: "0 9 * * *",
	weekly: "0 9 * * 1",
} as const;

export type CronSpec = {
	readonly minutes: readonly number[];
	readonly hours: readonly number[];
	readonly dom: readonly number[];
	readonly dow: readonly number[];
	readonly months: readonly number[];
	readonly domRestricted: boolean;
	readonly dowRestricted: boolean;
	readonly source: string;
};

const MONTHS: Record<string, number> = {
	JAN: 1,
	FEB: 2,
	MAR: 3,
	APR: 4,
	MAY: 5,
	JUN: 6,
	JUL: 7,
	AUG: 8,
	SEP: 9,
	OCT: 10,
	NOV: 11,
	DEC: 12,
};
const DAYS: Record<string, number> = { SUN: 0, MON: 1, TUE: 2, WED: 3, THU: 4, FRI: 5, SAT: 6 };

function parseAtom(atom: string, names?: Record<string, number>): number {
	const upper = atom.toUpperCase();
	if (names !== undefined && names[upper] !== undefined) return names[upper]!;
	if (!/^[0-9]+$/.test(atom)) throw new Error(`cron: "${atom}" is not a number`);
	return Number(atom);
}

function parseField(field: string, min: number, max: number, names?: Record<string, number>): number[] {
	if (field === "") throw new Error("cron: empty field");
	const out = new Set<number>();
	for (const part of field.split(",")) {
		if (part === "") throw new Error(`cron: empty list item in "${field}"`);
		const [base, stepText, extra] = part.split("/");
		if (extra !== undefined || base === undefined || base === "") throw new Error(`cron: bad item "${part}"`);
		let step = 1;
		if (stepText !== undefined) {
			if (!/^[0-9]+$/.test(stepText) || Number(stepText) <= 0) throw new Error(`cron: bad step "${stepText}"`);
			step = Number(stepText);
		}
		let from: number;
		let to: number;
		if (base === "*") {
			from = min;
			to = max;
		} else if (base.includes("-")) {
			const [a, b, more] = base.split("-");
			if (a === undefined || b === undefined || more !== undefined) throw new Error(`cron: bad range "${base}"`);
			from = parseAtom(a, names);
			to = parseAtom(b, names);
		} else {
			from = parseAtom(base, names);
			to = stepText === undefined ? from : max;
		}
		if (from > to || from < min || to > max) throw new Error(`cron: range ${from}-${to} out of ${min}-${max}`);
		for (let value = from; value <= to; value += step) out.add(value);
	}
	return [...out].sort((a, b) => a - b);
}

/** Parses a five-field cron expression (minute hour day-of-month month day-of-week). */
export function parseCron(expression: string): CronSpec {
	const fields = expression.trim().split(/\s+/);
	if (fields.length !== 5) throw new Error("cron: expected five fields (minute hour day month weekday)");
	const [minute, hour, dom, month, dow] = fields as [string, string, string, string, string];
	const minutes = parseField(minute, 0, 59);
	const hours = parseField(hour, 0, 23);
	const daysOfMonth = parseField(dom, 1, 31);
	const months = parseField(month, 1, 12, MONTHS);
	const days = parseField(dow, 0, 7, DAYS).map((day) => (day === 7 ? 0 : day));
	return {
		minutes,
		hours,
		dom: daysOfMonth,
		months,
		dow: [...new Set(days)].sort((a, b) => a - b),
		domRestricted: dom !== "*",
		dowRestricted: dow !== "*",
		source: expression.trim(),
	};
}

type Local = { y: number; m: number; d: number; h: number; min: number; s: number };

function formatterOf(timeZone: string): Intl.DateTimeFormat {
	try {
		return new Intl.DateTimeFormat("en-US", {
			timeZone,
			hourCycle: "h23",
			year: "numeric",
			month: "2-digit",
			day: "2-digit",
			hour: "2-digit",
			minute: "2-digit",
			second: "2-digit",
		});
	} catch {
		throw new Error(`cron: "${timeZone}" is not an IANA time zone`);
	}
}

/** Validates an IANA time zone name. */
export function validateTimeZone(timeZone: string): void {
	formatterOf(timeZone);
}

function localAt(ms: number, formatter: Intl.DateTimeFormat): Local {
	const parts = formatter.formatToParts(new Date(ms));
	const read = (type: Intl.DateTimeFormatPartTypes): number => {
		const found = parts.find((part) => part.type === type)?.value;
		return found === undefined ? 0 : Number(found);
	};
	const hour = read("hour");
	return {
		y: read("year"),
		m: read("month"),
		d: read("day"),
		h: hour === 24 ? 0 : hour,
		min: read("minute"),
		s: read("second"),
	};
}

function localAsUtc(l: Local): number {
	return Date.UTC(l.y, l.m - 1, l.d, l.h, l.min, l.s);
}

function offsetAt(ms: number, formatter: Intl.DateTimeFormat): number {
	return localAsUtc(localAt(ms, formatter)) - ms;
}

/** UTC instants of local wall time y-m-d h:min in the formatter's zone, earliest first; empty when skipped. */
function resolveLocal(
	y: number,
	m: number,
	d: number,
	h: number,
	min: number,
	formatter: Intl.DateTimeFormat,
): number[] {
	const target = Date.UTC(y, m - 1, d, h, min, 0);
	const offsets = new Set<number>();
	for (const probe of [target - 86_400_000, target, target + 86_400_000]) {
		offsets.add(offsetAt(probe, formatter));
	}
	let offset = offsetAt(target, formatter);
	for (let n = 0; n < 3; n++) {
		offsets.add(offset);
		const next = offsetAt(target - offset, formatter);
		if (next === offset) break;
		offset = next;
	}
	const found: number[] = [];
	for (const off of offsets) {
		const candidate = target - off;
		const local = localAt(candidate, formatter);
		if (local.y === y && local.m === m && local.d === d && local.h === h && local.min === min && local.s === 0)
			found.push(candidate);
	}
	return [...new Set(found)].sort((a, b) => a - b);
}

function dayMatches(spec: CronSpec, dom: number, dow: number): boolean {
	const domOk = spec.dom.includes(dom);
	const dowOk = spec.dow.includes(dow);
	if (!spec.domRestricted && !spec.dowRestricted) return true;
	if (spec.domRestricted && spec.dowRestricted) return domOk || dowOk;
	return spec.domRestricted ? domOk : dowOk;
}

function nextCron(spec: CronSpec, timeZone: string, afterMs: number): number | undefined {
	const formatter = formatterOf(timeZone);
	const start = localAt(afterMs, formatter);
	let year = start.y;
	let month = start.m;
	let day = start.d;
	// Ten years covers leap-day and calendar combinations; a valid expression always finds one within it.
	const maxDays = 366 * 10 + 3;
	for (let n = 0; n < maxDays; n++) {
		const date = new Date(Date.UTC(year, month - 1, day));
		const y = date.getUTCFullYear();
		const m = date.getUTCMonth() + 1;
		const d = date.getUTCDate();
		const dow = date.getUTCDay();
		if (spec.months.includes(m) && dayMatches(spec, d, dow)) {
			for (const h of spec.hours) {
				for (const minute of spec.minutes) {
					const found = resolveLocal(y, m, d, h, minute, formatter);
					const first = found[0];
					if (first !== undefined && first > afterMs) return first;
				}
			}
		}
		const next = new Date(Date.UTC(y, m - 1, d + 1));
		year = next.getUTCFullYear();
		month = next.getUTCMonth() + 1;
		day = next.getUTCDate();
	}
	return undefined;
}

/** Validates a schedule's fields; throws an Error explaining what is wrong. */
export function validateSchedule(schedule: AutomationSchedule): void {
	switch (schedule.kind) {
		case "once":
			if (!Number.isInteger(schedule.at) || schedule.at < 0)
				throw new Error("schedule: time must be a positive epoch");
			return;
		case "interval":
			if (!Number.isInteger(schedule.minutes) || schedule.minutes < 15)
				throw new Error("schedule: interval must be at least 15 minutes");
			if (!Number.isInteger(schedule.anchor) || schedule.anchor < 0)
				throw new Error("schedule: interval anchor must be an epoch");
			return;
		case "cron":
			parseCron(schedule.expression);
			validateTimeZone(schedule.timeZone);
			return;
	}
}

/** The first occurrence strictly after `afterMs`; for a one-off, its time when still in the future. */
export function nextOccurrence(schedule: AutomationSchedule, afterMs: number): number | undefined {
	switch (schedule.kind) {
		case "once":
			return schedule.at > afterMs ? schedule.at : undefined;
		case "interval": {
			const step = schedule.minutes * 60_000;
			if (afterMs < schedule.anchor) return schedule.anchor;
			const n = Math.floor((afterMs - schedule.anchor) / step) + 1;
			return schedule.anchor + n * step;
		}
		case "cron": {
			const spec = parseCron(schedule.expression);
			formatterOf(schedule.timeZone);
			return nextCron(spec, schedule.timeZone, afterMs);
		}
	}
}

/**
 * The next scheduled slot after `afterMs`, respecting the fifteen-minute spacing from `fromSlot` when one is given.
 * A one-off has no slot after it was fired.
 */
export function nextScheduled(schedule: AutomationSchedule, afterMs: number, fromSlot?: number): number | undefined {
	if (schedule.kind === "once") return fromSlot === undefined ? nextOccurrence(schedule, afterMs) : undefined;
	const lower = fromSlot === undefined ? afterMs : Math.max(afterMs, fromSlot + SPACING_MS - 1);
	return nextOccurrence(schedule, lower);
}

/** The next `count` scheduled occurrences from `afterMs`, spaced like real slots. */
export function nextOccurrences(schedule: AutomationSchedule, afterMs: number, count = 3): number[] {
	const out: number[] = [];
	let previous: number | undefined;
	let cursor = afterMs;
	for (let i = 0; i < count; i++) {
		const next = nextScheduled(schedule, cursor, previous);
		if (next === undefined) break;
		out.push(next);
		previous = next;
		cursor = next;
	}
	return out;
}

/**
 * The latest scheduled occurrence at or after `slot` and at or before `now` (within the catch-back window), used by
 * catch-up `latest`. `undefined` when none is within 24 hours of `now`.
 */
export function latestMissed(
	schedule: AutomationSchedule,
	slot: number,
	now: number,
	windowMs = CATCHUP_WINDOW_MS,
): number | undefined {
	if (schedule.kind === "once") return undefined;
	if (slot > now) return undefined;
	let current: number;
	if (slot < now - windowMs) {
		const lower = Math.max(slot + SPACING_MS, now - windowMs);
		const found = nextOccurrence(schedule, lower - 1);
		if (found === undefined || found > now) return undefined;
		current = found;
	} else current = slot;
	let latest: number | undefined;
	while (current <= now) {
		latest = current;
		const next = nextScheduled(schedule, current, current);
		if (next === undefined || next <= current || next > now) break;
		current = next;
	}
	if (latest === undefined || now - latest > windowMs) return undefined;
	return latest;
}

/** Human words for a schedule (the panel uses these beside a time zone). */
export function scheduleText(schedule: AutomationSchedule): string {
	switch (schedule.kind) {
		case "once":
			return "Once";
		case "interval": {
			const minutes = schedule.minutes;
			if (minutes % 1440 === 0) return `Every ${minutes / 1440} day${minutes === 1440 ? "" : "s"}`;
			if (minutes % 60 === 0) return `Every ${minutes / 60} hour${minutes === 60 ? "" : "s"}`;
			return `Every ${minutes} minutes`;
		}
		case "cron": {
			const trimmed = schedule.expression.trim();
			if (trimmed === PRESETS.hourly) return "Hourly";
			if (trimmed === PRESETS.daily) return "Daily at 09:00";
			if (trimmed === PRESETS.weekly) return "Weekly on Monday at 09:00";
			return `Cron ${trimmed}`;
		}
	}
}
