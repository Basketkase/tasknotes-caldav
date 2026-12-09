import { planEventSlot, type EventSlot } from "../../src/caldav/eventReconciliation";

const slot = (overrides: Partial<EventSlot> = {}): EventSlot => ({
	wanted: true,
	href: "https://dav/cal/a.ics",
	etag: "e1",
	localChanged: false,
	changedAtMs: 1000,
	remote: { etag: "e1", revisionMs: 500 },
	stale: false,
	...overrides,
});

describe("planEventSlot", () => {
	it("writes an event that does not exist yet", () => {
		expect(planEventSlot(slot({ href: undefined, etag: undefined, remote: undefined }))).toBe("write");
	});

	it("leaves a task without that date out of the calendar", () => {
		expect(planEventSlot(slot({ wanted: false, href: undefined, etag: undefined, remote: undefined }))).toBe("none");
	});

	it("removes the event when the task loses the date", () => {
		expect(planEventSlot(slot({ wanted: false, localChanged: true }))).toBe("delete");
	});

	it("forgets a link whose event is gone and no longer wanted", () => {
		expect(planEventSlot(slot({ wanted: false, remote: undefined }))).toBe("forget");
	});

	it("clears the date when the event was deleted on the server", () => {
		expect(planEventSlot(slot({ remote: undefined }))).toBe("clear");
	});

	it("keeps a local edit made since the event was deleted, by writing it again", () => {
		expect(planEventSlot(slot({ remote: undefined, localChanged: true }))).toBe("write");
	});

	it("does nothing when neither side changed", () => {
		expect(planEventSlot(slot())).toBe("none");
	});

	it("pulls a change made in the calendar", () => {
		expect(planEventSlot(slot({ remote: { etag: "e2", revisionMs: 2000 } }))).toBe("pull");
	});

	it("writes a local edit", () => {
		expect(planEventSlot(slot({ localChanged: true }))).toBe("write");
	});

	it("rewrites an event that differs from what the task would write", () => {
		expect(planEventSlot(slot({ stale: true }))).toBe("write");
	});

	it("lets the newer side win when both changed", () => {
		const remote = { etag: "e2", revisionMs: 2000 };
		expect(planEventSlot(slot({ localChanged: true, changedAtMs: 3000, remote }))).toBe("write");
		expect(planEventSlot(slot({ localChanged: true, changedAtMs: 1000, remote }))).toBe("pull");
	});

	it("treats a found event with no stored ETag as changed on the server", () => {
		expect(planEventSlot(slot({ etag: undefined, href: undefined }))).toBe("pull");
	});
});
