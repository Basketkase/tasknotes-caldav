/**
 * TaskInfo <-> VEVENT mapping for event mode.
 *
 * A task becomes up to two events: one at its scheduled time, lasting its time
 * estimate, and an optional short one at its due time. Each event carries
 * X-TASKNOTES-UID (the task) and X-TASKNOTES-KIND, which is how events are
 * matched to tasks whatever a calendar app does to the title.
 *
 * Only what a calendar app shows or edits is synced back: the title, the
 * start, the length, the categories and the reminders. Everything else about
 * the task goes out as text in DESCRIPTION, so it is visible but never read.
 *
 * Pure: no Obsidian runtime, no network, no DOM or timer globals.
 */

import type { Reminder, TaskInfo } from "../tasknotes";
import {
	type IcsDateValue,
	addMinutes,
	formatIcsDateValue,
	icsDateValueToTaskDate,
	isoToIcsUtcStamp,
	minutesBetween,
	parseIcsDateValue,
	taskDateToIcsDateValue,
} from "./icsDateValue";
import { applyReminders, readReminders } from "./vtodoAlarms";
import {
	getProperty,
	getTextListProperty,
	getTextProperty,
	removeProperty,
	setProperty,
	setTextListProperty,
	setTextProperty,
	type VTodoDocument,
} from "./vtodoDocument";
import { includesTag, taskStatusToVTodo, type VTodoMappingContext, type VTodoTaskPatch } from "./vtodoMapping";

export type EventKind = "scheduled" | "due";

export interface EventMappingContext extends VTodoMappingContext {
	/** Starts every title written, and marks a foreign event as a task to import. */
	prefix: string;
	dueBlock: boolean;
	/** Length in minutes of a timed event whose task has no estimate. */
	defaultMinutes: number;
}

const KIND_PROPERTY = "X-TASKNOTES-KIND";
const OWNER_PROPERTY = "X-TASKNOTES-UID";
const DONE_MARK = "✓";
const DUE_MINUTES = 15;
/** First line of the DESCRIPTION block this plugin owns. */
const SUMMARY_MARK = "TaskNotes task";

/**
 * Which of a task's events should exist. A task with neither date has none,
 * and neither has an archived or recurring one: an event series cannot yet
 * follow TaskNotes' per-instance completion.
 */
export function wantedEvents(task: TaskInfo, context: Pick<EventMappingContext, "dueBlock">): Record<EventKind, boolean> {
	const live = !task.archived && !task.recurrence;
	return {
		scheduled: live && taskDateToIcsDateValue(task.scheduled ?? "") !== null,
		due: live && context.dueBlock && taskDateToIcsDateValue(task.due ?? "") !== null,
	};
}

/** What starts a due event's title: the prefix without its colon, then "Due: ", as in "Task Due: Call dentist". */
function dueMarker(prefix: string): string {
	return `${prefix.trim().replace(/[:\s]+$/u, "")} Due: `.trimStart();
}

/** The due event gets its own UID: CalDAV allows one UID per resource. */
export function eventUid(taskUid: string, kind: EventKind): string {
	return kind === "due" ? `due-${taskUid}` : taskUid;
}

export function eventKind(doc: VTodoDocument): EventKind {
	return getTextProperty(doc, KIND_PROPERTY) === "due" ? "due" : "scheduled";
}

/** The task an event belongs to: ours say so, a foreign one is its own task. */
export function eventOwnerUid(doc: VTodoDocument): string | undefined {
	return (getTextProperty(doc, OWNER_PROPERTY) ?? getTextProperty(doc, "UID"))?.trim() || undefined;
}

/**
 * True for an event nobody linked yet that should become a task: its title
 * starts with the prefix, and it is a plain single event. Recurring events
 * are left alone, and so is a due event, which only exists next to its task.
 */
export function importableEvent(doc: VTodoDocument, prefix: string): boolean {
	const marker = prefix.trim().toLowerCase();
	if (!marker || eventKind(doc) === "due") return false;
	if (getProperty(doc, "RRULE") || getProperty(doc, "RECURRENCE-ID")) return false;
	if (getProperty(doc, "STATUS")?.value.trim().toUpperCase() === "CANCELLED") return false;
	const start = getProperty(doc, "DTSTART");
	if (!start || !parseIcsDateValue(start.value, start.params)) return false;
	return (getTextProperty(doc, "SUMMARY") ?? "").trim().toLowerCase().startsWith(marker);
}

// ---------------------------------------------------------------------------
// Task -> VEVENT
// ---------------------------------------------------------------------------

/** Patches a task's event of one kind, leaving every other line as it was. */
export function applyTaskToEvent(
	doc: VTodoDocument,
	task: TaskInfo,
	kind: EventKind,
	context: EventMappingContext,
	options: { uid: string; now?: string }
): void {
	const start = taskDateToIcsDateValue((kind === "due" ? task.due : task.scheduled) ?? "");
	if (!start) throw new Error(`Task has no ${kind} date to write an event for`);

	setTextProperty(doc, "UID", eventUid(options.uid, kind));
	setTextProperty(doc, OWNER_PROPERTY, options.uid);
	setTextProperty(doc, KIND_PROPERTY, kind);

	const done = taskStatusToVTodo(task.status, context) === "COMPLETED";
	setTextProperty(
		doc,
		"SUMMARY",
		`${kind === "due" ? dueMarker(context.prefix) : context.prefix}${done ? `${DONE_MARK} ` : ""}${task.title ?? ""}`
	);

	const minutes =
		kind === "due"
			? DUE_MINUTES
			: task.timeEstimate && task.timeEstimate > 0
				? Math.round(task.timeEstimate)
				: context.defaultMinutes;
	writeDate(doc, "DTSTART", start);
	writeDate(doc, "DTEND", addMinutes(start, start.dateOnly ? 24 * 60 : minutes));
	removeProperty(doc, "DURATION");
	if (kind === "due") setProperty(doc, "TRANSP", "TRANSPARENT");

	setTextListProperty(
		doc,
		"CATEGORIES",
		(task.tags ?? []).filter((tag) => !includesTag(context.hiddenTags ?? [], tag))
	);
	setTextProperty(doc, "DESCRIPTION", mergeDescription(getTextProperty(doc, "DESCRIPTION"), describeTask(task, context)));
	applyReminders(doc, remindersForEvent(task.reminders ?? [], kind, wantedEvents(task, context)));

	const stamp = isoToIcsUtcStamp(options.now ?? new Date().toISOString());
	if (stamp) {
		setProperty(doc, "DTSTAMP", stamp);
		setProperty(doc, "LAST-MODIFIED", stamp);
	}
	const sequence = Number.parseInt(getProperty(doc, "SEQUENCE")?.value ?? "0", 10);
	setProperty(doc, "SEQUENCE", String(Number.isFinite(sequence) ? sequence + 1 : 1));
}

function writeDate(doc: VTodoDocument, name: string, date: IcsDateValue): void {
	const { value, params } = formatIcsDateValue(date);
	setProperty(doc, name, value, params);
}

/**
 * The reminders that belong on one of a task's events. Relative ones follow
 * their anchor; the due event's alarms trigger from its start, which is the
 * due time. Absolute ones go on the scheduled event, else on the due one.
 */
export function remindersForEvent(
	reminders: readonly Reminder[],
	kind: EventKind,
	wanted: Record<EventKind, boolean>
): Reminder[] {
	return reminders
		.filter((reminder) =>
			reminder.type === "absolute"
				? kind === (wanted.scheduled ? "scheduled" : "due")
				: (reminder.relatedTo === "scheduled" ? "scheduled" : "due") === kind
		)
		.map((reminder) => (kind === "due" && reminder.type === "relative" ? { ...reminder, relatedTo: "scheduled" } : reminder));
}

export function readEventReminders(doc: VTodoDocument, kind: EventKind): Reminder[] {
	return readReminders(doc).map(({ description, ...reminder }) => ({
		...reminder,
		// "Reminder" is only what an alarm without a note is written with.
		...(description && description !== "Reminder" ? { description } : {}),
		...(kind === "due" && reminder.type === "relative" ? { relatedTo: "due" as const } : {}),
	}));
}

/** The text of an event's DESCRIPTION: a block this plugin owns, then whatever someone wrote below it. */
function mergeDescription(existing: string | undefined, block: string): string {
	let rest = existing ?? "";
	if (rest.startsWith(SUMMARY_MARK)) {
		const end = rest.indexOf("\n\n");
		rest = end === -1 ? "" : rest.slice(end + 2);
	}
	return rest.trim() ? `${block}\n\n${rest}` : block;
}

/** Every field the task has set, as lines a calendar app shows. */
export function describeTask(task: TaskInfo, context: Pick<EventMappingContext, "priorities" | "hiddenTags">): string {
	const lines = [SUMMARY_MARK];
	const add = (label: string, value: string | undefined) => value && lines.push(`${label}: ${value}`);
	const when = (value: string | undefined) => value?.replace("T", " ");

	if (task.status && task.status !== "none") add("Status", task.status);
	const weight = context.priorities.find((priority) => priority.value === task.priority)?.weight ?? 0;
	if (task.priority && task.priority !== "none" && weight > 0) add("Priority", task.priority);
	add("Scheduled", when(task.scheduled));
	add("Due", when(task.due));
	if (task.timeEstimate && task.timeEstimate > 0) add("Estimate", `${task.timeEstimate} min`);
	add("Completed", when(task.completedDate));
	// Sorted like the fingerprint, so reordering tags does not rewrite the event.
	const tags = (task.tags ?? []).filter((tag) => !includesTag(context.hiddenTags ?? [], tag)).sort();
	if (tags.length > 0) add("Tags", tags.map((tag) => `#${tag.replace(/^#/u, "")}`).join(", "));
	const projects = (task.projects ?? []).map((link) => linkName(link)).filter(Boolean);
	if (projects.length > 0) add("Projects", projects.join(", "));
	return lines.join("\n");
}

function linkName(link: string): string {
	return link.replace(/^\[\[|\]\]$/gu, "").split("|")[0].split("#")[0].split("/").pop()?.trim() ?? "";
}

// ---------------------------------------------------------------------------
// VEVENT -> Task
// ---------------------------------------------------------------------------

/**
 * What an event can change on its task. Only the primary event of a task (the
 * scheduled one, or the due one when there is no scheduled one) carries the
 * title and tags, so two events cannot disagree about them.
 */
export function readEventIntoTaskPatch(
	doc: VTodoDocument,
	kind: EventKind,
	context: EventMappingContext,
	primary: boolean
): VTodoTaskPatch {
	const patch: VTodoTaskPatch = {};
	const start = readValue(doc, "DTSTART");
	const date = start ? icsDateValueToTaskDate(start, context.zoneToUtc) : null;

	if (kind === "due") {
		if (date) patch.due = date;
	} else {
		if (date) patch.scheduled = date;
		const end = readValue(doc, "DTEND");
		const minutes = start && end ? minutesBetween(start, end) : null;
		if (minutes && minutes > 0) patch.timeEstimate = minutes;
	}
	if (primary) {
		patch.title = stripTitle(getTextProperty(doc, "SUMMARY") ?? "", kind, context.prefix);
		patch.tags = getTextListProperty(doc, "CATEGORIES");
	}
	return patch;
}

/** A title without the prefix (or due prefix) and the done mark this plugin adds. */
export function stripTitle(summary: string, kind: EventKind, prefix: string): string {
	let title = summary.trim();
	const marker = (kind === "due" ? dueMarker(prefix) : prefix).trim();
	if (marker && title.toLowerCase().startsWith(marker.toLowerCase())) title = title.slice(marker.length).trimStart();
	if (title.startsWith(DONE_MARK)) title = title.slice(DONE_MARK.length).trimStart();
	return title.trim();
}

function readValue(doc: VTodoDocument, name: string): IcsDateValue | null {
	const property = getProperty(doc, name);
	return property ? parseIcsDateValue(property.value, property.params) : null;
}

/**
 * The parts of an event this plugin writes, in a form that compares equal
 * whatever a server or app did to the raw text (a UTC time turned into a zoned
 * one, properties reordered). Two events with the same view need no write.
 */
export function eventView(doc: VTodoDocument, context: Pick<EventMappingContext, "zoneToUtc">): string {
	const date = (name: string) => {
		const value = readValue(doc, name);
		return value ? icsDateValueToTaskDate(value, context.zoneToUtc) : null;
	};
	return JSON.stringify({
		summary: getTextProperty(doc, "SUMMARY") ?? "",
		start: date("DTSTART"),
		end: date("DTEND"),
		tags: getTextListProperty(doc, "CATEGORIES").map((tag) => tag.toLowerCase()).sort(),
		description: getTextProperty(doc, "DESCRIPTION") ?? "",
		alarms: readReminders(doc)
			.map((r) => [r.id, r.type, r.relatedTo ?? "", r.offset ?? "", r.absoluteTime ?? "", r.description ?? ""].join("|"))
			.sort(),
	});
}
