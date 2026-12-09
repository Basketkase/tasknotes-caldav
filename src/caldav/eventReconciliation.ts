/**
 * What to do with one of a task's events (the scheduled one or the due one).
 *
 * Unlike a VTODO, an event may legitimately not exist: a task without a
 * scheduled date has no scheduled event. So "linked but missing on the server"
 * cannot mean "deleted, archive the note" here. It means the date was removed
 * on the other side, and the task keeps everything else.
 *
 * Pure: no Obsidian runtime, no network, no DOM or timer globals.
 */

import { resolveConflict } from "./caldavReconciliation";

export interface EventSlot {
	/** The task has a date for this event, so the event should exist. */
	wanted: boolean;
	/** The `href` and `etag` stored in the note, empty until the event was written. */
	href?: string;
	etag?: string;
	/** The task changed since the last sync. */
	localChanged: boolean;
	changedAtMs: number | null;
	/** The event as found on the server, if it is there. */
	remote?: { etag?: string; revisionMs: number | null };
	/** The event differs from what the task would write: a changed prefix, say. */
	stale: boolean;
}

export type EventAction =
	/** Nothing to do. */
	| "none"
	/** Write the event, which is missing or out of date. */
	| "write"
	/** Take the event's values into the task. */
	| "pull"
	/** The event is gone on the server: the task loses that date. */
	| "clear"
	/** The task lost that date: remove the event. */
	| "delete"
	/** The note still links an event that no longer exists and is not wanted. */
	| "forget";

export function planEventSlot(slot: EventSlot): EventAction {
	const { remote } = slot;

	if (!remote) {
		if (!slot.href) return slot.wanted ? "write" : "none";
		if (!slot.wanted) return "forget";
		// Deleted on the server. An edit made since then wins, so nothing is lost.
		return slot.localChanged ? "write" : "clear";
	}
	if (!slot.wanted) return "delete";

	const remoteChanged = slot.etag === undefined || slot.etag !== remote.etag;
	if (remoteChanged && slot.localChanged) {
		return resolveConflict(slot.changedAtMs, remote.revisionMs) === "local" ? "write" : "pull";
	}
	if (remoteChanged) return "pull";
	return slot.localChanged || slot.stale ? "write" : "none";
}
