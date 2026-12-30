// The server clock and ids for automations, with an override for fake-clock tests.

import { uuidv7 } from "@earendil-works/pi-roam/v1";

/** The current time in UTC epoch ms; `BENV_PROJECTS_AUTOMATIONS_NOW_MS` overrides it in tests. */
export function automationNow(): number {
	const raw = process.env.BENV_PROJECTS_AUTOMATIONS_NOW_MS;
	if (raw !== undefined && /^[0-9]+$/.test(raw)) return Number(raw);
	return Date.now();
}

export function newRoutineId(): string {
	return uuidv7();
}

export function newLeaseId(): string {
	return crypto.randomUUID();
}

export function newTicket(): string {
	return crypto.randomUUID();
}
