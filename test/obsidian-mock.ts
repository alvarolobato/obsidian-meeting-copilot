// Minimal `obsidian` stand-in for unit tests. Obsidian bundles moment at
// runtime; here we re-export the real moment package so date formatting in
// template rendering can be exercised without the Obsidian app.
import moment from "moment";

export { moment };

// Obsidian ships types only (no runtime module), so production code that
// imports `TFile`/`normalizePath` at the top level needs a real stand-in here
// to run under vitest. Tests build instances via `new TFile()` (matching the
// real class's zero-arg constructor) and assign fields directly.
export class TFile {
	path = "";
	name = "";
	basename = "";
	extension = "";
	parent: unknown = null;
}

export class TFolder {
	path = "";
	name = "";
	parent: unknown = null;
	children: unknown[] = [];
}

/** Obsidian's display-language getter; tests always run in English. */
export function getLanguage(): string {
	return "en";
}

/** Obsidian's normalizePath: forward slashes, no leading/trailing/duplicate slashes. */
export function normalizePath(path: string): string {
	return path
		.replace(/\\/g, "/")
		.split("/")
		.filter((part) => part.length > 0)
		.join("/");
}

// Below: bare stand-ins so modules that merely *reference* these classes
// (e.g. a settings tab extending PluginSettingTab) can be imported by a test
// that never renders UI. None of this is meant to behave like real Obsidian.
export class Notice {
	constructor(_message?: string, _timeout?: number) {}
}

export class PluginSettingTab {
	app: unknown;
	containerEl: unknown = {};
	constructor(app?: unknown, _plugin?: unknown) {
		this.app = app;
	}
	display(): void {}
	hide(): void {}
}

export class Setting {
	constructor(_containerEl?: unknown) {}
	setName(): this {
		return this;
	}
	setDesc(): this {
		return this;
	}
	setHeading(): this {
		return this;
	}
	addText(): this {
		return this;
	}
	addTextArea(): this {
		return this;
	}
	addToggle(): this {
		return this;
	}
	addButton(): this {
		return this;
	}
	addDropdown(): this {
		return this;
	}
	addSearch(): this {
		return this;
	}
}

/** Minimal stand-in so settings code that attaches model type-ahead can import. */
export abstract class AbstractInputSuggest<T> {
	limit = 100;
	constructor(_app?: unknown, _inputEl?: unknown) {}
	setValue(_value: string): void {}
	getValue(): string {
		return "";
	}
	close(): void {}
	onSelect(_callback: (value: T, evt: MouseEvent | KeyboardEvent) => unknown): this {
		return this;
	}
	protected abstract getSuggestions(query: string): T[] | Promise<T[]>;
	abstract renderSuggestion(value: T, el: HTMLElement): void;
	abstract selectSuggestion(
		value: T,
		evt: MouseEvent | KeyboardEvent
	): void;
}

// --- requestUrl: tests swap in an implementation via __setRequestUrl ---
export interface MockRequestResponse {
	status: number;
	json?: unknown;
	text?: string;
	arrayBuffer?: ArrayBuffer;
}
type RequestUrlImpl = (opts: {
	url: string;
	method?: string;
	headers?: Record<string, string>;
	body?: string;
	throw?: boolean;
}) => Promise<MockRequestResponse> | MockRequestResponse;

let requestUrlImpl: RequestUrlImpl = () => ({ status: 200, json: {}, text: "" });

/** Test hook: set the response `requestUrl` returns. */
export function __setRequestUrl(fn: RequestUrlImpl): void {
	requestUrlImpl = fn;
}

export function requestUrl(
	opts: Parameters<RequestUrlImpl>[0]
): Promise<MockRequestResponse> {
	return Promise.resolve(requestUrlImpl(opts));
}

export const Platform = { isDesktop: true, isMacOS: true };

/** Minimal Menu/MenuItem recorder for menu-building tests. */
export class MenuItem {
	title = "";
	icon: string | null = null;
	checked: boolean | null = null;
	disabled = false;
	click: (() => void) | null = null;
	setTitle(title: string): this {
		this.title = title;
		return this;
	}
	setIcon(icon: string | null): this {
		this.icon = icon;
		return this;
	}
	setChecked(checked: boolean | null): this {
		this.checked = checked;
		return this;
	}
	setDisabled(disabled: boolean): this {
		this.disabled = disabled;
		return this;
	}
	onClick(cb: () => void): this {
		this.click = cb;
		return this;
	}
}

export class Menu {
	items: MenuItem[] = [];
	addItem(cb: (item: MenuItem) => unknown): this {
		const item = new MenuItem();
		cb(item);
		this.items.push(item);
		return this;
	}
	addSeparator(): this {
		return this;
	}
}

export function setIcon(_el: unknown, _icon: string): void {}
