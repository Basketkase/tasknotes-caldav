/** Just enough of the `obsidian` module for the pure CalDAV modules to load under Jest. */
export const requestUrl = (): never => {
	throw new Error("requestUrl is not available in tests; inject requestFn instead");
};

export class TFile {
	stat = { mtime: 0 };
	constructor(public path: string) {}
	get basename(): string {
		return (this.path.split("/").pop() ?? "").replace(/\.md$/u, "");
	}
}

export class Notice {
	constructor(public message: string) {}
}

export const moment = (): never => {
	throw new Error("moment is not available in tests");
};
