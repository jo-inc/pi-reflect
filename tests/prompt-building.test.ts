import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import { buildPromptForTarget, buildReflectionPrompt, DEFAULT_TARGET } from "../extensions/reflect.js";
import { SAMPLE_AGENTS_MD } from "./helpers.js";

describe("buildReflectionPrompt", () => {
	it("includes the target file name", () => {
		const prompt = buildReflectionPrompt("/path/to/AGENTS.md", SAMPLE_AGENTS_MD, "transcripts here");
		assert.ok(prompt.includes("AGENTS.md"));
	});

	it("includes the target file content in <target_file> tags", () => {
		const prompt = buildReflectionPrompt("/path/to/AGENTS.md", SAMPLE_AGENTS_MD, "transcripts");
		assert.ok(prompt.includes("<target_file>"));
		assert.ok(prompt.includes("</target_file>"));
		assert.ok(prompt.includes("ANTI-OVER-ENGINEERING"));
	});

	it("includes transcripts in <transcripts> tags", () => {
		const transcriptContent = "### Session: project [2026-02-12]\n\n**USER:** fix the bug\n";
		const prompt = buildReflectionPrompt("/AGENTS.md", SAMPLE_AGENTS_MD, transcriptContent);
		assert.ok(prompt.includes("<transcripts>"));
		assert.ok(prompt.includes("</transcripts>"));
		assert.ok(prompt.includes("fix the bug"));
	});

	it("instructs JSON-only output", () => {
		const prompt = buildReflectionPrompt("/AGENTS.md", "content", "transcripts");
		assert.ok(prompt.includes("single JSON object"));
		assert.ok(prompt.includes("No markdown, no preamble"));
	});

	it("describes all edit types", () => {
		const prompt = buildReflectionPrompt("/AGENTS.md", "content", "transcripts");
		assert.ok(prompt.includes('"strengthen"'));
		assert.ok(prompt.includes('"add"'));
		assert.ok(prompt.includes('"remove"'));
		assert.ok(prompt.includes('"merge"'));
		assert.ok(prompt.includes("old_text"));
		assert.ok(prompt.includes("after_text"));
		assert.ok(prompt.includes("merge_sources"));
	});

	it("requires 2+ occurrences for new rules", () => {
		const prompt = buildReflectionPrompt("/AGENTS.md", "content", "transcripts");
		assert.ok(prompt.includes("2+ occurrences"));
	});

	it("lists correction signals to look for", () => {
		const prompt = buildReflectionPrompt("/AGENTS.md", "content", "transcripts");
		assert.ok(prompt.includes("frustration"));
		assert.ok(prompt.includes("correcting"));
	});

	it("warns about false positives", () => {
		const prompt = buildReflectionPrompt("/AGENTS.md", "content", "transcripts");
		assert.ok(prompt.includes("no worries"));
		assert.ok(prompt.includes("Ignore normal flow"));
	});

	it("uses basename, not full path in prompt", () => {
		const prompt = buildReflectionPrompt("/very/long/path/to/RULES.md", "content", "transcripts");
		assert.ok(prompt.includes("RULES.md"));
		// Should not leak full filesystem path into the prompt
		assert.ok(!prompt.includes("/very/long/path/to/RULES.md") || prompt.includes("Target file: RULES.md"));
	});

	it("includes expected JSON structure with all fields", () => {
		const prompt = buildReflectionPrompt("/AGENTS.md", "content", "transcripts");
		assert.ok(prompt.includes('"corrections_found"'));
		assert.ok(prompt.includes('"sessions_with_corrections"'));
		assert.ok(prompt.includes('"edits"'));
		assert.ok(prompt.includes('"patterns_not_added"'));
		assert.ok(prompt.includes('"summary"'));
		assert.ok(prompt.includes('"reason"'));
	});
});

describe("buildPromptForTarget with a custom prompt", () => {
	const target = {
		...DEFAULT_TARGET,
		prompt: "File {fileName}\n<target>{targetContent}</target>\n<transcripts>{transcripts}</transcripts>\n<context>{context}</context>",
	};

	it("inserts shell text with dollar signs unchanged", () => {
		const content = "- Name temp files `/tmp/build.$$`\n- Split lines with `IFS=$'\\n'`";
		const transcripts = "**USER:** use sed 's/x/[$&]/' and $` here";
		const prompt = buildPromptForTarget(target, "/a/AGENTS.md", content, transcripts, "cost: $$5");
		assert.equal(
			prompt,
			`File AGENTS.md\n<target>${content}</target>\n<transcripts>${transcripts}</transcripts>\n<context>cost: $$5</context>`,
		);
	});

	it("does not fill placeholders that appear inside the inserted text", () => {
		const transcripts = "**USER:** the {context} placeholder is empty";
		const prompt = buildPromptForTarget(target, "/a/AGENTS.md", "rules", transcripts, "daily log");
		assert.ok(prompt.includes(`<transcripts>${transcripts}</transcripts>`));
		assert.ok(prompt.endsWith("<context>daily log</context>"));
	});

	it("fills every occurrence and leaves missing context empty", () => {
		const prompt = buildPromptForTarget({ ...target, prompt: "{fileName} {fileName} [{context}]" }, "/a/SOUL.md", "x", "y");
		assert.equal(prompt, "SOUL.md SOUL.md []");
	});
});
