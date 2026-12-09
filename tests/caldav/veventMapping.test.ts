import { DEFAULT_PRIORITIES, DEFAULT_STATUSES } from "../fixtures";
import type { TaskInfo } from "../../src/tasknotes";
import {
	applyTaskToEvent,
	describeTask,
	eventKind,
	eventOwnerUid,
	eventUid,
	eventView,
	importableEvent,
	readEventIntoTaskPatch,
	readEventReminders,
	remindersForEvent,
	stripTitle,
	wantedEvents,
	type EventMappingContext,
} from "../../src/caldav/veventMapping";
import {
	createVTodoDocument,
	getProperty,
	getTextProperty,
	parseVTodoDocument,
	serializeVTodoDocument,
} from "../../src/caldav/vtodoDocument";
import { changedFields } from "../../src/caldav/vtodoMapping";

const context: EventMappingContext = {
	statuses: DEFAULT_STATUSES,
	priorities: DEFAULT_PRIORITIES,
	prefix: "Task: ",
	dueBlock: true,
	defaultMinutes: 15,
};

function task(overrides: Partial<TaskInfo> = {}): TaskInfo {
	return { title: "Call dentist", status: "open", priority: "normal", path: "Tasks/Call dentist.md", archived: false, ...overrides };
}

function event(t: TaskInfo, kind: "scheduled" | "due" = "scheduled", ctx = context) {
	const doc = createVTodoDocument("VEVENT");
	applyTaskToEvent(doc, t, kind, ctx, { uid: "abc@tasknotes", now: "2026-12-08T10:00:00Z" });
	return doc;
}

function parse(lines: string[]) {
	const doc = parseVTodoDocument(["BEGIN:VCALENDAR", "BEGIN:VEVENT", ...lines, "END:VEVENT", "END:VCALENDAR"].join("\r\n"), "VEVENT");
	if (!doc) throw new Error("fixture did not parse");
	return doc;
}

describe("wantedEvents", () => {
	it("wants nothing for a task without dates", () => {
		expect(wantedEvents(task(), context)).toEqual({ scheduled: false, due: false });
	});

	it("wants an event per date", () => {
		expect(wantedEvents(task({ scheduled: "2026-12-10T09:00", due: "2026-12-12" }), context)).toEqual({
			scheduled: true,
			due: true,
		});
	});

	it("skips the due event when due blocks are off", () => {
		expect(wantedEvents(task({ due: "2026-12-12" }), { dueBlock: false }).due).toBe(false);
	});

	it("wants nothing for a recurring task", () => {
		expect(wantedEvents(task({ scheduled: "2026-12-10", recurrence: "FREQ=WEEKLY" }), context).scheduled).toBe(false);
	});

	it("wants nothing for an archived task", () => {
		expect(wantedEvents(task({ scheduled: "2026-12-10", archived: true }), context).scheduled).toBe(false);
	});
});

describe("applyTaskToEvent", () => {
	it("writes a timed event as long as the estimate", () => {
		const doc = event(task({ scheduled: "2026-12-10T09:00", timeEstimate: 45 }));
		const dtstart = getProperty(doc, "DTSTART");
		const dtend = getProperty(doc, "DTEND");
		expect(dtstart?.value).toMatch(/^\d{8}T\d{6}Z$/u);
		expect(readEventIntoTaskPatch(doc, "scheduled", context, true)).toMatchObject({
			scheduled: "2026-12-10T09:00",
			timeEstimate: 45,
		});
		expect(dtend).toBeDefined();
	});

	it("uses the default length without an estimate", () => {
		const doc = event(task({ scheduled: "2026-12-10T09:00" }));
		expect(readEventIntoTaskPatch(doc, "scheduled", context, true).timeEstimate).toBe(15);
	});

	it("writes an all-day event for a date with no time", () => {
		const doc = event(task({ scheduled: "2026-12-10", timeEstimate: 45 }));
		expect(getProperty(doc, "DTSTART")).toMatchObject({ value: "20261210", params: { VALUE: "DATE" } });
		expect(getProperty(doc, "DTEND")).toMatchObject({ value: "20261211", params: { VALUE: "DATE" } });
		expect(readEventIntoTaskPatch(doc, "scheduled", context, true)).not.toHaveProperty("timeEstimate");
	});

	it("writes the due event short and free", () => {
		const doc = event(task({ due: "2026-12-12T17:00" }), "due");
		expect(getTextProperty(doc, "SUMMARY")).toBe("Task Due: Call dentist");
		expect(getTextProperty(doc, "UID")).toBe("due-abc@tasknotes");
		expect(getTextProperty(doc, "X-TASKNOTES-UID")).toBe("abc@tasknotes");
		expect(getProperty(doc, "TRANSP")?.value).toBe("TRANSPARENT");
		expect(readEventIntoTaskPatch(doc, "due", context, false)).toEqual({ due: "2026-12-12T17:00" });
	});

	it("prefixes the title and marks a done task", () => {
		expect(getTextProperty(event(task({ scheduled: "2026-12-10" })), "SUMMARY")).toBe("Task: Call dentist");
		expect(getTextProperty(event(task({ scheduled: "2026-12-10", status: "done" })), "SUMMARY")).toBe("Task: ✓ Call dentist");
	});

	it("keeps routing tags and the task tag off the event", () => {
		const doc = event(task({ scheduled: "2026-12-10", tags: ["task", "work", "home"] }), "scheduled", { ...context, hiddenTags: ["task", "work"] });
		expect(readEventIntoTaskPatch(doc, "scheduled", context, true).tags).toEqual(["home"]);
	});

	it("keeps what the plugin does not own", () => {
		const doc = parse(["UID:x", "SUMMARY:old", "LOCATION:Office", "DTSTART:20261210T090000Z", "DTEND:20261210T100000Z"]);
		applyTaskToEvent(doc, task({ scheduled: "2026-12-10T09:00" }), "scheduled", context, { uid: "x" });
		expect(serializeVTodoDocument(doc)).toContain("LOCATION:Office");
	});

	it("rejects a task without the date", () => {
		expect(() => event(task())).toThrow();
	});
});

describe("description", () => {
	const lines = (t: TaskInfo) => describeTask(t, context).split("\n");

	it("lists the fields that are set", () => {
		expect(
			lines(task({ status: "in-progress", priority: "high", scheduled: "2026-12-10T09:00", due: "2026-12-12", timeEstimate: 45, tags: ["home"], projects: ["[[Projects/House|House]]"] }))
		).toEqual([
			"TaskNotes task",
			"Status: in-progress",
			"Priority: high",
			"Scheduled: 2026-12-10 09:00",
			"Due: 2026-12-12",
			"Estimate: 45 min",
			"Tags: #home",
			"Projects: House",
		]);
	});

	it("leaves out unset fields", () => {
		expect(lines(task({ status: "none", priority: "none" }))).toEqual(["TaskNotes task"]);
	});

	it("keeps text written below the block, and replaces the block", () => {
		const doc = event(task({ scheduled: "2026-12-10" }));
		const typed = serializeVTodoDocument(doc).replace("DESCRIPTION:", "DESCRIPTION:TaskNotes task\\nStatus: old\\n\\nBring the form\\n");
		const again = parseVTodoDocument(typed, "VEVENT") as NonNullable<ReturnType<typeof parseVTodoDocument>>;
		applyTaskToEvent(again, task({ scheduled: "2026-12-10", status: "done" }), "scheduled", context, { uid: "abc@tasknotes" });
		const description = getTextProperty(again, "DESCRIPTION");
		expect(description).toContain("Status: done");
		expect(description).not.toContain("Status: old");
		expect(description).toContain("Bring the form");
	});

	it("puts the block above a description someone else wrote", () => {
		const doc = parse(["UID:x", "DESCRIPTION:Bring the form", "DTSTART:20261210T090000Z"]);
		applyTaskToEvent(doc, task({ scheduled: "2026-12-10" }), "scheduled", context, { uid: "x" });
		expect(getTextProperty(doc, "DESCRIPTION")).toMatch(/^TaskNotes task\n[\s\S]*\n\nBring the form$/u);
	});
});

describe("reading an event back", () => {
	it("round-trips unchanged, so a pull changes nothing", () => {
		const t = task({ scheduled: "2026-12-10T09:00", tags: ["home"], timeEstimate: 30 });
		const doc = event(t);
		expect(changedFields(readEventIntoTaskPatch(doc, "scheduled", context, true), readEventIntoTaskPatch(event(t), "scheduled", context, true))).toEqual({});
	});

	it("takes a move, a resize and a rename made on a phone", () => {
		const t = task({ scheduled: "2026-12-10T09:00" });
		const phone = parse([
			"UID:abc@tasknotes",
			"SUMMARY:Task: Call the dentist",
			"DTSTART:20261211T100000Z",
			"DTEND:20261211T104500Z",
		]);
		const changed = changedFields(
			readEventIntoTaskPatch(phone, "scheduled", context, true),
			readEventIntoTaskPatch(event(t), "scheduled", context, true)
		);
		expect(changed.title).toBe("Call the dentist");
		expect(changed.timeEstimate).toBe(45);
		expect(changed.scheduled).toMatch(/^2026-12-11T/u);
	});

	it("reads a zoned time", () => {
		const phone = parse(["UID:z", "SUMMARY:Task: x", "DTSTART;TZID=Europe/Berlin:20261211T100000", "DTEND;TZID=Europe/Berlin:20261211T110000"]);
		const patch = readEventIntoTaskPatch(phone, "scheduled", { ...context, zoneToUtc: (wall) => `${wall}Z` }, true);
		expect(patch.timeEstimate).toBe(60);
	});

	it("takes the title and tags only from the primary event", () => {
		const doc = event(task({ due: "2026-12-12" }), "due");
		expect(readEventIntoTaskPatch(doc, "due", context, false)).not.toHaveProperty("title");
		expect(readEventIntoTaskPatch(doc, "due", context, true)).toHaveProperty("title", "Call dentist");
	});
});

describe("stripTitle", () => {
	it("removes the prefix, the due label and the done mark", () => {
		expect(stripTitle("Task: ✓ Call dentist", "scheduled", "Task: ")).toBe("Call dentist");
		expect(stripTitle("task due: ✓ Call dentist", "due", "Task: ")).toBe("Call dentist");
	});

	it("builds the due prefix from whatever prefix is set", () => {
		const doc = event(task({ due: "2026-12-12" }), "due", { ...context, prefix: "To do: " });
		expect(getTextProperty(doc, "SUMMARY")).toBe("To do Due: Call dentist");
	});

	it("does not take a due title for a task to import", () => {
		expect(importableEvent(parse(["UID:x", "SUMMARY:Task Due: x", "DTSTART:20261210"]), "Task: ")).toBe(false);
	});

	it("accepts a prefix whose trailing space a phone dropped", () => {
		expect(stripTitle("Task:Call dentist", "scheduled", "Task: ")).toBe("Call dentist");
	});
});

describe("importableEvent", () => {
	const base = ["UID:p1", "SUMMARY:Task: Call dentist", "DTSTART:20261210T090000Z", "DTEND:20261210T100000Z"];

	it("accepts a prefixed event, whatever its case", () => {
		expect(importableEvent(parse(base), "Task: ")).toBe(true);
		expect(importableEvent(parse(["UID:p1", "SUMMARY:TASK: x", "DTSTART:20261210"]), "Task: ")).toBe(true);
	});

	it("ignores events without the prefix", () => {
		expect(importableEvent(parse(["UID:p1", "SUMMARY:Dentist", "DTSTART:20261210"]), "Task: ")).toBe(false);
	});

	it("ignores recurring, cancelled and due events", () => {
		expect(importableEvent(parse([...base, "RRULE:FREQ=WEEKLY"]), "Task: ")).toBe(false);
		expect(importableEvent(parse([...base, "STATUS:CANCELLED"]), "Task: ")).toBe(false);
		expect(importableEvent(parse([...base, "X-TASKNOTES-KIND:due"]), "Task: ")).toBe(false);
	});

	it("imports nothing when the prefix is blank", () => {
		expect(importableEvent(parse(base), "  ")).toBe(false);
	});

	it("ignores an event without a start", () => {
		expect(importableEvent(parse(["UID:p1", "SUMMARY:Task: x"]), "Task: ")).toBe(false);
	});
});

describe("identity", () => {
	it("tells our events from foreign ones", () => {
		const ours = event(task({ due: "2026-12-12" }), "due");
		expect(eventKind(ours)).toBe("due");
		expect(eventOwnerUid(ours)).toBe("abc@tasknotes");
		const foreign = parse(["UID:phone-1", "SUMMARY:Task: x", "DTSTART:20261210"]);
		expect(eventKind(foreign)).toBe("scheduled");
		expect(eventOwnerUid(foreign)).toBe("phone-1");
		expect(eventUid("a", "due")).toBe("due-a");
		expect(eventUid("a", "scheduled")).toBe("a");
	});
});

describe("reminders", () => {
	const reminders = [
		{ id: "r1", type: "relative" as const, relatedTo: "scheduled" as const, offset: "-PT15M" },
		{ id: "r2", type: "relative" as const, relatedTo: "due" as const, offset: "-P1D" },
		{ id: "r3", type: "absolute" as const, absoluteTime: "2026-12-09T08:00:00Z" },
	];

	it("puts each reminder on the event it is anchored to", () => {
		const wanted = { scheduled: true, due: true };
		expect(remindersForEvent(reminders, "scheduled", wanted).map((r) => r.id)).toEqual(["r1", "r3"]);
		expect(remindersForEvent(reminders, "due", wanted).map((r) => r.id)).toEqual(["r2"]);
	});

	it("puts an absolute reminder on the due event when nothing is scheduled", () => {
		expect(remindersForEvent(reminders, "due", { scheduled: false, due: true }).map((r) => r.id)).toEqual(["r2", "r3"]);
	});

	it("round-trips alarms, triggering the due event from its start", () => {
		const t = task({ scheduled: "2026-12-10T09:00", due: "2026-12-12T17:00", reminders });
		const scheduled = event(t, "scheduled");
		const due = event(t, "due");
		expect(readEventReminders(scheduled, "scheduled").map((r) => r.id)).toEqual(["r1", "r3"]);
		expect(serializeVTodoDocument(due)).toContain("TRIGGER;RELATED=START:-P1D");
		expect(readEventReminders(due, "due")).toEqual([{ id: "r2", type: "relative", relatedTo: "due", offset: "-P1D" }]);
	});

	it("leaves an alarm set on a phone alone", () => {
		const doc = parse(["UID:x", "DTSTART:20261210T090000Z", "BEGIN:VALARM", "ACTION:DISPLAY", "TRIGGER:-PT5M", "END:VALARM"]);
		applyTaskToEvent(doc, task({ scheduled: "2026-12-10T09:00" }), "scheduled", context, { uid: "x" });
		expect(serializeVTodoDocument(doc)).toContain("TRIGGER:-PT5M");
	});
});

describe("eventView", () => {
	it("is equal for the same event written twice", () => {
		const t = task({ scheduled: "2026-12-10T09:00", tags: ["b", "a"] });
		expect(eventView(event(t), context)).toBe(eventView(event({ ...t, tags: ["a", "b"] }), context));
	});

	it("differs when the prefix changes", () => {
		const t = task({ scheduled: "2026-12-10T09:00" });
		expect(eventView(event(t), context)).not.toBe(eventView(event(t, "scheduled", { ...context, prefix: "To do: " }), context));
	});

	it("ignores an app turning UTC into a zone", () => {
		const t = task({ scheduled: "2026-12-10T09:00" });
		const own = event(t);
		const zoned = parseVTodoDocument(
			serializeVTodoDocument(own).replace(/DTSTART:(\d{8}T\d{6})Z/u, "DTSTART;TZID=UTC:$1"),
			"VEVENT"
		) as NonNullable<ReturnType<typeof parseVTodoDocument>>;
		const utc = { zoneToUtc: (wall: string) => `${wall}Z` };
		expect(eventView(zoned, utc)).toBe(eventView(own, utc));
	});
});
