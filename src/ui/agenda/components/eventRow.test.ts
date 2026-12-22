import { describe, expect, it, vi } from "vitest";
import { Menu, TFile } from "obsidian";
import { populateMeetingMenu, type RowHandlers } from "./eventRow";
import type { AgendaMeeting } from "../agendaModel";
import { t } from "../../../i18n";

type MockMenu = Menu & {
	items: Array<{ title: string; checked: boolean | null; click: (() => void) | null }>;
};

function meeting(note: TFile | null): AgendaMeeting {
	return { id: "e1", title: "Room sync", note, recording: null, meetingUrl: null } as unknown as AgendaMeeting;
}

function handlers(over: Partial<RowHandlers> = {}): RowHandlers {
	const noop = () => {};
	return {
		onOpenOrCreate: noop,
		onCreateAndRecord: noop,
		onCreateNote: noop,
		onStop: noop,
		onOpenRecording: noop,
		onTranscribe: noop,
		onImportTranscript: noop,
		onEnrich: noop,
		onOpenLink: null,
		onCopyLink: null,
		onSkip: noop,
		isRecordingThis: () => false,
		isStoppingThis: () => false,
		...over,
	};
}

const title = () => t().agenda.actions.ignoreMic;

describe("populateMeetingMenu — Ignore my microphone", () => {
	it("shows a checked item when the note ignores the mic, and toggles on click", () => {
		const toggle = vi.fn();
		const menu = new Menu() as MockMenu;
		const m = meeting(new TFile());
		populateMeetingMenu(menu, m, handlers({ isIgnoringMic: () => true, onToggleIgnoreMic: toggle }));
		const item = menu.items.find((i) => i.title === title());
		expect(item?.checked).toBe(true);
		item?.click?.();
		expect(toggle).toHaveBeenCalledWith(m);
	});

	it("shows it unchecked when off", () => {
		const menu = new Menu() as MockMenu;
		populateMeetingMenu(
			menu,
			meeting(new TFile()),
			handlers({ isIgnoringMic: () => false, onToggleIgnoreMic: () => {} })
		);
		expect(menu.items.find((i) => i.title === title())?.checked).toBe(false);
	});

	it("is absent without a note or without host support", () => {
		const noNote = new Menu() as MockMenu;
		populateMeetingMenu(noNote, meeting(null), handlers({ isIgnoringMic: () => false, onToggleIgnoreMic: () => {} }));
		expect(noNote.items.some((i) => i.title === title())).toBe(false);
		const noHost = new Menu() as MockMenu;
		populateMeetingMenu(noHost, meeting(new TFile()), handlers());
		expect(noHost.items.some((i) => i.title === title())).toBe(false);
	});
});
