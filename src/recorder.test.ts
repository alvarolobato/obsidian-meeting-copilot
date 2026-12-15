import { describe, it, expect, vi, afterEach } from "vitest";
import { parseDeviceList, parseStatusLines, Recorder } from "./recorder";

const { spawnMock } = vi.hoisted(() => ({ spawnMock: vi.fn() }));
vi.mock("child_process", async (importOriginal) => ({
	...(await importOriginal<typeof import("child_process")>()),
	spawn: spawnMock,
}));

describe("parseDeviceList", () => {
	it("parses the helper's device JSON", () => {
		const out = JSON.stringify({
			devices: [
				{ uid: "BuiltInMicrophoneDevice", name: "MacBook Pro Microphone" },
				{ uid: "AppleUSBAudio:Jabra", name: "Jabra Link 380" },
			],
		});
		expect(parseDeviceList(out)).toEqual([
			{ uid: "BuiltInMicrophoneDevice", name: "MacBook Pro Microphone" },
			{ uid: "AppleUSBAudio:Jabra", name: "Jabra Link 380" },
		]);
	});

	it("finds the JSON line among surrounding noise", () => {
		const out = [
			"some stderr-ish warning leaked to stdout",
			JSON.stringify({ devices: [{ uid: "u1", name: "Mic One" }] }),
			"",
		].join("\n");
		expect(parseDeviceList(out)).toEqual([{ uid: "u1", name: "Mic One" }]);
	});

	it("drops entries missing a uid or with the wrong shape", () => {
		const out = JSON.stringify({
			devices: [
				{ uid: "", name: "No UID" },
				{ uid: "ok", name: "Good" },
				{ name: "missing uid key" },
				{ uid: 42, name: "wrong type" },
				null,
				"nonsense",
			],
		});
		expect(parseDeviceList(out)).toEqual([{ uid: "ok", name: "Good" }]);
	});

	it("returns [] for empty, non-JSON, or device-less output", () => {
		expect(parseDeviceList("")).toEqual([]);
		expect(parseDeviceList("not json at all")).toEqual([]);
		expect(parseDeviceList("{}")).toEqual([]);
		expect(parseDeviceList(JSON.stringify({ devices: [] }))).toEqual([]);
		expect(parseDeviceList(JSON.stringify({ devices: "oops" }))).toEqual([]);
	});
});

describe("parseStatusLines", () => {
	it("parses complete JSON lines and keeps a partial trailing line", () => {
		const first = parseStatusLines(
			'{"status":"recording","file":"/a.wav"}\n{"status":"sto',
			""
		);
		expect(first.statuses).toEqual([
			{ status: "recording", file: "/a.wav" },
		]);
		expect(first.buffer).toBe('{"status":"sto');

		const second = parseStatusLines('pped"}\n', first.buffer);
		expect(second.statuses).toEqual([{ status: "stopped" }]);
		expect(second.buffer).toBe("");
	});

	it("parses CRLF-terminated JSON status lines", () => {
		const { statuses, buffer } = parseStatusLines(
			'{"status":"recording","file":"/a.wav"}\r\n',
			""
		);
		expect(statuses).toEqual([{ status: "recording", file: "/a.wav" }]);
		expect(buffer).toBe("");
	});
});

describe("Recorder.stop idempotency (#130)", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("writes the stop-file once when stop() is called twice", () => {
		const writes: string[] = [];
		const recorder = new Recorder({
			writeStopFile: (p) => {
				writes.push(p);
			},
		});
		recorder.armForStopTest("/tmp/stop-test");
		expect(recorder.isRecording).toBe(true);

		recorder.stop();
		recorder.stop();
		expect(writes).toEqual(["/tmp/stop-test"]);
		expect(recorder.hasStopBeenSignaled).toBe(true);
	});
});

describe("Recorder.setMicControl (#178)", () => {
	function fakeProcess() {
		const handlers = () => ({ on: vi.fn() });
		return { stdout: handlers(), stderr: handlers(), on: vi.fn(), kill: vi.fn() };
	}

	afterEach(() => {
		spawnMock.mockReset();
	});

	it("is a no-op when not recording", () => {
		const writeControlFile = vi.fn();
		const recorder = new Recorder({ writeControlFile });
		expect(recorder.setMicControl("muted")).toBe(false);
		expect(writeControlFile).not.toHaveBeenCalled();
	});

	it("passes --control-file (and --follow-zoom-mute when asked) and writes commands to it", () => {
		spawnMock.mockReturnValue(fakeProcess());
		const writeControlFile = vi.fn();
		const recorder = new Recorder({ writeControlFile });
		recorder.start("/bin/helper", "/vault/rec.m4a", { followZoomMute: true });
		const args = (spawnMock.mock.calls[0]?.[1] ?? []) as string[];
		const controlFile = args[args.indexOf("--control-file") + 1];
		expect(controlFile).toMatch(/system-recorder-control-/);
		expect(args).toContain("--follow-zoom-mute");

		expect(recorder.setMicControl("muted")).toBe(true);
		expect(recorder.setMicControl("auto")).toBe(true);
		expect(writeControlFile.mock.calls).toEqual([
			[controlFile, "muted"],
			[controlFile, "auto"],
		]);
	});

	it("omits --follow-zoom-mute when following is off", () => {
		spawnMock.mockReturnValue(fakeProcess());
		new Recorder().start("/bin/helper", "/vault/rec.m4a", {});
		const args = (spawnMock.mock.calls[0]?.[1] ?? []) as string[];
		expect(args).toContain("--control-file");
		expect(args).not.toContain("--follow-zoom-mute");
	});

	it("reports a failed write instead of throwing", () => {
		spawnMock.mockReturnValue(fakeProcess());
		const recorder = new Recorder({
			writeControlFile: () => {
				throw new Error("EACCES");
			},
		});
		recorder.start("/bin/helper", "/vault/rec.m4a", {});
		expect(recorder.setMicControl("muted")).toBe(false);
	});
});

describe("parseStatusLines mute statuses (#178)", () => {
	it("passes zoom-mute and mic statuses through", () => {
		const { statuses } = parseStatusLines(
			'{"status":"zoom-mute","state":"muted"}\n{"status":"mic","muted":true}\n',
			""
		);
		expect(statuses).toEqual([
			{ status: "zoom-mute", state: "muted" },
			{ status: "mic", muted: true },
		]);
	});
});

describe("Recorder start/stop around mic control (#178)", () => {
	function fakeProcess() {
		const handlers = () => ({ on: vi.fn() });
		return { stdout: handlers(), stderr: handlers(), on: vi.fn(), kill: vi.fn() };
	}

	afterEach(() => {
		spawnMock.mockReset();
	});

	it("start reports whether it spawned", () => {
		spawnMock.mockReturnValue(fakeProcess());
		const recorder = new Recorder({ writeStopFile: vi.fn() });
		expect(recorder.start("/bin/helper", "/vault/a.m4a", {})).toBe(true);
		expect(recorder.start("/bin/helper", "/vault/b.m4a", {})).toBe(false);
		expect(spawnMock).toHaveBeenCalledOnce();
	});

	it("refuses mic control once a stop is requested, and announces the stop", () => {
		spawnMock.mockReturnValue(fakeProcess());
		const writeControlFile = vi.fn();
		const recorder = new Recorder({ writeStopFile: vi.fn(), writeControlFile });
		const onStop = vi.fn();
		recorder.onStopRequested = onStop;
		recorder.start("/bin/helper", "/vault/a.m4a", {});
		recorder.stop();
		expect(onStop).toHaveBeenCalledOnce();
		expect(recorder.setMicControl("muted")).toBe(false);
		expect(writeControlFile).not.toHaveBeenCalled();
	});
});
