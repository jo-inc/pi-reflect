import { describe, it, before, after } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { makeTempDir, cleanup } from "./helpers.js";

// The extension reads its config from $HOME at import time, so point HOME at a
// temp dir before importing it. (node --test runs each test file in its own process.)
const home = makeTempDir();
const agentDir = path.join(home, ".pi", "agent");
fs.mkdirSync(agentDir, { recursive: true });
const files = ["MEMORY.md", "AGENTS.md", "SOUL.md"].map((name) => path.join(home, name));
// Tiny files: each run stops at the "too small" check, before any model call,
// which is enough to see which targets the command attempted.
for (const f of files) fs.writeFileSync(f, "tiny");
fs.writeFileSync(
	path.join(agentDir, "reflect.json"),
	JSON.stringify({ targets: files.map((p) => ({ path: p })) }),
);
process.env.HOME = home;

async function loadReflectCommand() {
	const commands = new Map<string, any>();
	const pi = {
		on: () => {},
		registerCommand: (name: string, spec: any) => commands.set(name, spec),
	};
	const extension = (await import("../extensions/index.js")).default;
	extension(pi as any);
	return commands.get("reflect");
}

async function attempted(args: string, ctx: any): Promise<string[]> {
	const command = await loadReflectCommand();
	const lines: string[] = [];
	const origLog = console.log;
	const origError = console.error;
	console.log = (...a: any[]) => lines.push(a.join(" "));
	console.error = (...a: any[]) => lines.push(a.join(" "));
	try {
		await command.handler(args, ctx);
	} finally {
		console.log = origLog;
		console.error = origError;
	}
	return files.map((f) => path.basename(f)).filter((name) => lines.some((l) => l.includes(name)));
}

describe("/reflect with no path and no UI", () => {
	after(() => cleanup(home));

	it("reflects on every configured target, in order", async () => {
		assert.deepEqual(await attempted("", { hasUI: false, modelRegistry: null }), ["MEMORY.md", "AGENTS.md", "SOUL.md"]);
	});

	it("still runs only the named target when a path is given", async () => {
		assert.deepEqual(await attempted(files[1], { hasUI: false, modelRegistry: null }), ["AGENTS.md"]);
	});
});

describe("unattendedTargets", () => {
	it("returns all configured targets and does not alias the config array", async () => {
		const { unattendedTargets } = await import("../extensions/reflect.js");
		const configured = [{ path: "a" }, { path: "b" }] as any[];
		const out = unattendedTargets(configured);
		assert.deepEqual(out, configured);
		assert.notEqual(out, configured);
	});
});
