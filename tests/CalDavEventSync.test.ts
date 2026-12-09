import { CalDavSyncService, EMPTY_SYNC_STATE } from "../src/CalDavSyncService";
import { DEFAULT_ACCOUNT, DEFAULT_SETTINGS, type CalDavAccountSettings } from "../src/settings";
import type { TaskInfo, TaskNotesApi } from "../src/tasknotes";
import { DEFAULT_PRIORITIES, DEFAULT_STATUSES } from "./fixtures";
import { TFile } from "obsidian";

/** A CalDAV collection in memory, standing in for the server behind CalDavClient. */
class FakeServer {
	resources = new Map<string, { data: string; etag: string }>();
	private version = 0;

	put(url: string, data: string): string {
		const etag = `v${++this.version}`;
		this.resources.set(url, { data, etag });
		return etag;
	}
}

const mockServer = new FakeServer();

jest.mock("../src/caldav/CalDavClient", () => ({
	...jest.requireActual("../src/caldav/CalDavClient"),
	CalDavClient: class {
		async getCollectionTag() {
			return { ctag: String(mockServer.resources.size) };
		}
		async fetchAllEvents(listUrl: string) {
			return [...mockServer.resources].filter(([url]) => url.startsWith(listUrl)).map(([url, r]) => ({ url, etag: r.etag, data: r.data }));
		}
		async getResource(url: string) {
			const r = mockServer.resources.get(url);
			return r ? { url, etag: r.etag, data: r.data } : null;
		}
		async putResource(url: string, data: string, options: { ifMatch?: string; ifNoneMatch?: string } = {}) {
			const current = mockServer.resources.get(url);
			if (options.ifNoneMatch && current) return { conflict: true };
			if (options.ifMatch && current?.etag !== options.ifMatch) return { conflict: true };
			return { etag: mockServer.put(url, data), conflict: false };
		}
		async deleteResource(url: string, options: { ifMatch?: string } = {}) {
			const current = mockServer.resources.get(url);
			if (!current) return { deleted: false, conflict: false };
			if (options.ifMatch && current.etag !== options.ifMatch) return { deleted: false, conflict: true };
			mockServer.resources.delete(url);
			return { deleted: true, conflict: false };
		}
	},
}));
jest.mock("../src/caldav/CalDavSecretStore", () => ({
	CalDavSecretStore: class {
		getCredentials() {
			return { username: "u", password: "p" };
		}
	},
}));

const CAL = "https://dav.example.com/cal/work/";
const ACCOUNT_ID = "acct";
const LIST_ID = "list-work";

interface Harness {
	service: CalDavSyncService;
	tasks: Map<string, TaskInfo>;
	frontmatter: Map<string, Record<string, unknown>>;
	account: CalDavAccountSettings;
}

function setup(accountOverrides: Partial<CalDavAccountSettings> = {}): Harness {
	const tasks = new Map<string, TaskInfo>();
	const frontmatter = new Map<string, Record<string, unknown>>();
	const files = new Map<string, TFile>();
	const fileFor = (path: string) => {
		if (!files.has(path)) files.set(path, new (TFile as unknown as new (path: string) => TFile)(path));
		return files.get(path) as TFile;
	};
	const account: CalDavAccountSettings = {
		...DEFAULT_ACCOUNT,
		id: ACCOUNT_ID,
		name: "Test",
		enabled: true,
		syncMode: "vevent",
		serverUrl: "https://dav.example.com",
		lists: [{ id: LIST_ID, url: CAL, name: "Work", tags: [], initialSyncCompleted: true }],
		defaultListId: LIST_ID,
		...accountOverrides,
	};

	const api = {
		apiVersion: 1,
		tasks: {
			get: async (path: string) => (tasks.has(path) ? { ...tasks.get(path)! } : null),
			list: async () => [...tasks.values()].map((task) => ({ ...task })),
			update: async (path: string, patch: Partial<TaskInfo>) => {
				const next = { ...tasks.get(path)!, ...patch } as TaskInfo;
				for (const key of Object.keys(patch) as (keyof TaskInfo)[]) if (patch[key] === undefined) delete next[key];
				tasks.set(path, next);
				return { ...next };
			},
			create: async (data: Partial<TaskInfo> & { customFrontmatter?: Record<string, unknown> }) => {
				const path = `Tasks/${data.title}.md`;
				const { customFrontmatter, creationContext: _ignored, ...fields } = data as Record<string, unknown> & { customFrontmatter?: Record<string, unknown> };
				const task = { status: "open", priority: "normal", archived: false, ...fields, path } as TaskInfo;
				for (const key of ["due", "scheduled", "completedDate", "recurrence"] as const) if (!task[key]) delete task[key];
				tasks.set(path, task);
				frontmatter.set(path, { ...customFrontmatter });
				return { ...task };
			},
		},
		catalog: { statuses: () => DEFAULT_STATUSES, priorities: () => DEFAULT_PRIORITIES },
		settings: { snapshot: () => ({ taskIdentificationMethod: "tag", taskTag: "task" }) },
		relationships: { parents: async () => [], dependencies: async () => [] },
	} as unknown as TaskNotesApi;

	const plugin = {
		data: { settings: { ...DEFAULT_SETTINGS, accounts: [account] }, state: JSON.parse(JSON.stringify(EMPTY_SYNC_STATE)) },
		saveState: async () => undefined,
		saveSettings: async () => undefined,
		notify: () => undefined,
		app: {
			secretStorage: {},
			vault: { getAbstractFileByPath: (path: string) => (tasks.has(path) ? fileFor(path) : null) },
			metadataCache: {
				getFileCache: (file: TFile) => ({ frontmatter: frontmatter.get(file.path) }),
				getFirstLinkpathDest: () => null,
			},
			fileManager: {
				processFrontMatter: async (file: TFile, fn: (fm: Record<string, unknown>) => void) => {
					const fm = frontmatter.get(file.path) ?? {};
					frontmatter.set(file.path, fm);
					fn(fm);
				},
			},
		},
	};
	return { service: new CalDavSyncService(plugin as never, api), tasks, frontmatter, account };
}

function addTask(h: Harness, overrides: Partial<TaskInfo>): string {
	const task: TaskInfo = { title: "Call dentist", status: "open", priority: "normal", archived: false, path: "Tasks/Call dentist.md", ...overrides };
	h.tasks.set(task.path, task);
	h.frontmatter.set(task.path, {});
	return task.path;
}

const urls = () => [...mockServer.resources.keys()].sort();
const bodyOf = (url: string) => mockServer.resources.get(url)?.data ?? "";

let uidCounter = 0;
beforeAll(() => {
	Object.defineProperty(window, "crypto", { configurable: true, value: { randomUUID: () => `uuid-${++uidCounter}` } });
});
beforeEach(() => {
	uidCounter = 0;
	mockServer.resources.clear();
});

describe("event mode: tasks to events", () => {
	it("writes a scheduled event and a due event, and links the note", async () => {
		const h = setup();
		const path = addTask(h, { scheduled: "2026-12-10T09:00", due: "2026-12-12T17:00", timeEstimate: 45, tags: ["home"] });
		await h.service.pushTask(path);

		expect(urls()).toEqual([`${CAL}uuid-1@tasknotes.ics`, `${CAL}due-uuid-1@tasknotes.ics`].sort());
		const scheduled = bodyOf(`${CAL}uuid-1@tasknotes.ics`);
		expect(scheduled).toContain("BEGIN:VEVENT");
		expect(scheduled).toContain("SUMMARY:Task: Call dentist");
		expect(scheduled).toContain("DTSTART:20261210T090000Z");
		expect(scheduled).toContain("DTEND:20261210T094500Z");
		expect(scheduled).toContain("CATEGORIES:home");
		expect(bodyOf(`${CAL}due-uuid-1@tasknotes.ics`)).toContain("SUMMARY:Task Due: Call dentist");

		expect(h.frontmatter.get(path)).toMatchObject({
			caldav_uid: "uuid-1@tasknotes",
			caldav_account: LIST_ID,
			caldav_href: `${CAL}uuid-1@tasknotes.ics`,
			caldav_due_href: `${CAL}due-uuid-1@tasknotes.ics`,
		});
	});

	it("writes nothing for a task with no dates", async () => {
		const h = setup();
		const path = addTask(h, {});
		await h.service.pushTask(path);
		expect(urls()).toEqual([]);
		expect(h.frontmatter.get(path)).toEqual({});
	});

	it("skips the due event when due blocks are off", async () => {
		const h = setup({ eventDueBlock: false });
		await h.service.pushTask(addTask(h, { due: "2026-12-12" }));
		expect(urls()).toEqual([]);
	});

	it("removes an event when its date is removed, and keeps the link for later", async () => {
		const h = setup();
		const path = addTask(h, { scheduled: "2026-12-10T09:00", due: "2026-12-12" });
		await h.service.pushTask(path);
		h.tasks.set(path, { ...h.tasks.get(path)!, due: undefined });
		await h.service.pushTask(path);

		expect(urls()).toEqual([`${CAL}uuid-1@tasknotes.ics`]);
		const fm = h.frontmatter.get(path)!;
		expect(fm.caldav_due_href).toBeUndefined();
		expect(fm.caldav_uid).toBeDefined();
	});

	it("marks a completed task with a check", async () => {
		const h = setup();
		const path = addTask(h, { scheduled: "2026-12-10", status: "done" });
		await h.service.pushTask(path);
		expect(bodyOf(urls()[0])).toContain("SUMMARY:Task: ✓ Call dentist");
	});

	it("leaves the server alone when nothing changed", async () => {
		const h = setup();
		const path = addTask(h, { scheduled: "2026-12-10T09:00" });
		await h.service.pushTask(path);
		const etag = mockServer.resources.get(urls()[0])?.etag;
		expect(await h.service.syncAccount(ACCOUNT_ID, { force: true })).toEqual([]);
		expect(mockServer.resources.get(urls()[0])?.etag).toBe(etag);
	});
});

describe("event mode: events to tasks", () => {
	async function synced(overrides: Partial<TaskInfo> = { scheduled: "2026-12-10T09:00", due: "2026-12-12T17:00" }) {
		const h = setup();
		const path = addTask(h, overrides);
		await h.service.pushTask(path);
		return { h, path };
	}

	it("takes a move, a resize and a rename made on a phone", async () => {
		const { h, path } = await synced();
		const url = `${CAL}uuid-1@tasknotes.ics`;
		mockServer.put(
			url,
			bodyOf(url)
				.replace("SUMMARY:Task: Call dentist", "SUMMARY:Task: Call the dentist")
				.replace("DTSTART:20261210T090000Z", "DTSTART:20261211T100000Z")
				.replace("DTEND:20261210T091500Z", "DTEND:20261211T103000Z")
		);
		expect(await h.service.syncAccount(ACCOUNT_ID, { force: true })).toEqual([]);

		expect(h.tasks.get(path)).toMatchObject({ title: "Call the dentist", scheduled: "2026-12-11T10:00", timeEstimate: 30 });
	});

	it("takes a moved due event", async () => {
		const { h, path } = await synced();
		const url = `${CAL}due-uuid-1@tasknotes.ics`;
		mockServer.put(url, bodyOf(url).replace("DTSTART:20261212T170000Z", "DTSTART:20261213T180000Z"));
		expect(await h.service.syncAccount(ACCOUNT_ID, { force: true })).toEqual([]);
		expect(h.tasks.get(path)?.due).toBe("2026-12-13T18:00");
	});

	it("clears a date, and keeps the note, when its event is deleted", async () => {
		const { h, path } = await synced();
		mockServer.resources.delete(`${CAL}due-uuid-1@tasknotes.ics`);
		expect(await h.service.syncAccount(ACCOUNT_ID, { force: true })).toEqual([]);

		expect(h.tasks.get(path)).toBeDefined();
		expect(h.tasks.get(path)?.due).toBeUndefined();
		expect(h.tasks.get(path)?.scheduled).toBe("2026-12-10T09:00");
		expect(h.frontmatter.get(path)?.caldav_due_href).toBeUndefined();
		expect(urls()).toEqual([`${CAL}uuid-1@tasknotes.ics`]);
	});

	it("restores a prefix a phone removed", async () => {
		const { h } = await synced({ scheduled: "2026-12-10T09:00" });
		const url = `${CAL}uuid-1@tasknotes.ics`;
		mockServer.put(url, bodyOf(url).replace("SUMMARY:Task: Call dentist", "SUMMARY:Call dentist"));
		expect(await h.service.syncAccount(ACCOUNT_ID, { force: true })).toEqual([]);
		expect(bodyOf(url)).toContain("SUMMARY:Task: Call dentist");
	});

	it("imports an event that starts with the prefix, and ignores the rest", async () => {
		const h = setup();
		const ics = (uid: string, summary: string) =>
			`BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:${uid}\r\nSUMMARY:${summary}\r\nDTSTART:20261210T140000Z\r\nDTEND:20261210T150000Z\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n`;
		mockServer.put(`${CAL}p1.ics`, ics("p1", "Task: Buy stamps").replace("T150000Z", "T141500Z"));
		mockServer.put(`${CAL}p2.ics`, ics("p2", "Dentist"));
		mockServer.put(`${CAL}p3.ics`, ics("p3", "task:Book flights"));
		expect(await h.service.syncAccount(ACCOUNT_ID, { force: true })).toEqual([]);

		expect([...h.tasks.values()].map((task) => task.title)).toEqual(["Buy stamps", "Book flights"]);
		const [task, longer] = [...h.tasks.values()];
		expect(task.scheduled).toBe("2026-12-10T14:00");
		expect(task.timeEstimate).toBeUndefined(); // a quarter of an hour is the default length
		expect(longer.timeEstimate).toBe(60);
		expect(h.frontmatter.get(task.path)).toMatchObject({ caldav_uid: "p1", caldav_href: `${CAL}p1.ics` });
	});

	it("does not import the same event twice", async () => {
		const h = setup();
		mockServer.put(`${CAL}p1.ics`, `BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:p1\r\nSUMMARY:Task: Buy stamps\r\nDTSTART:20261210T140000Z\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n`);
		expect(await h.service.syncAccount(ACCOUNT_ID, { force: true })).toEqual([]);
		expect(await h.service.syncAccount(ACCOUNT_ID, { force: true })).toEqual([]);
		expect(h.tasks.size).toBe(1);
	});

	it("rewrites events when the prefix changes", async () => {
		const { h } = await synced({ scheduled: "2026-12-10T09:00" });
		h.account.eventPrefix = "To do: ";
		expect(await h.service.syncAccount(ACCOUNT_ID, { force: true })).toEqual([]);
		expect(bodyOf(urls()[0])).toContain("SUMMARY:To do: Call dentist");
	});
});

describe("event mode: deleting and first sync", () => {
	it("deletes both events when the note is deleted", async () => {
		const h = setup();
		const path = addTask(h, { scheduled: "2026-12-10T09:00", due: "2026-12-12" });
		await h.service.pushTask(path);
		await h.service.handleTaskFileDeleted(path, h.frontmatter.get(path));
		expect(urls()).toEqual([]);
	});

	it("previews only tasks that would have events, and prefixed events to import", async () => {
		const h = setup({ lists: [{ id: LIST_ID, url: CAL, name: "Work", tags: [], initialSyncCompleted: false }] });
		addTask(h, { title: "Dated", path: "Tasks/Dated.md", scheduled: "2026-12-10" });
		addTask(h, { title: "Undated", path: "Tasks/Undated.md" });
		mockServer.put(`${CAL}p1.ics`, `BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:p1\r\nSUMMARY:Task: Buy stamps\r\nDTSTART:20261210T140000Z\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n`);
		mockServer.put(`${CAL}p2.ics`, `BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:p2\r\nSUMMARY:Dentist\r\nDTSTART:20261210T140000Z\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n`);

		const [preview] = await h.service.previewFirstSync(ACCOUNT_ID);
		expect(preview.plan.toUpload.map((local) => local.path)).toEqual(["Tasks/Dated.md"]);
		expect(preview.plan.toImport.map((remote) => remote.uid)).toEqual(["p1"]);
	});

	it("uploads and imports on the first sync", async () => {
		const h = setup({ lists: [{ id: LIST_ID, url: CAL, name: "Work", tags: [], initialSyncCompleted: false }] });
		addTask(h, { title: "Dated", path: "Tasks/Dated.md", scheduled: "2026-12-10" });
		mockServer.put(`${CAL}p1.ics`, `BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:p1\r\nSUMMARY:Task: Buy stamps\r\nDTSTART:20261210T140000Z\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n`);

		const previews = await h.service.previewFirstSync(ACCOUNT_ID);
		expect(await h.service.applyFirstSync(ACCOUNT_ID, previews)).toEqual([]);

		expect(h.account.lists[0].initialSyncCompleted).toBe(true);
		expect([...h.tasks.values()].map((task) => task.title).sort()).toEqual(["Buy stamps", "Dated"]);
		expect(urls()).toHaveLength(2);
	});
});
