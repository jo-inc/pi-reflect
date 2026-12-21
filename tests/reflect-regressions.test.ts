import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import {
	applyEdits,
	countChangedLines,
	findProtectedRanges,
	type AnalysisEdit,
} from "../extensions/reflect.js";

const RULE = "For diagnostics and experiments, use a saved, rerunnable script with private artifacts.";

describe("duplicated anchors across protected and editable text", () => {
	// The live AGENTS.md has the same diagnostics rule inside the frozen
	// behavioral block and again in the editable Debugging section.
	const FILE = [
		"# Guide",
		"",
		"## BEHAVIORAL REQUIREMENTS [DO NOT EDIT AS PART OF REFLECTION]",
		"- " + RULE,
		"",
		"## Debugging",
		"- " + RULE,
		"- Keep the fix small.",
		"",
	].join("\n");

	it("removes the editable copy when the same text also sits in a protected section", () => {
		const edits: AnalysisEdit[] = [
			{ type: "remove", old_text: "- " + RULE, new_text: "", reason: "exact duplicate of the protected rule" },
		];
		const { result, applied, skipped } = applyEdits(FILE, edits);
		assert.equal(applied, 1);
		assert.equal(skipped.length, 0);
		const protectedText = findProtectedRanges(FILE)[0].text;
		assert.ok(result.includes(protectedText), "protected copy must survive byte-for-byte");
		assert.equal((result.match(/saved, rerunnable script/g) || []).length, 1);
		assert.ok(result.includes("- Keep the fix small."));
	});

	it("strengthens the editable copy without touching the protected one", () => {
		const edits: AnalysisEdit[] = [
			{ type: "strengthen", old_text: "- " + RULE, new_text: "- " + RULE + " Always.", reason: "clarity" },
		];
		const { result, applied } = applyEdits(FILE, edits);
		assert.equal(applied, 1);
		assert.ok(result.includes(findProtectedRanges(FILE)[0].text));
		assert.ok(!result.includes(findProtectedRanges(FILE)[0].text.replace(RULE, RULE + " Always.")));
		assert.ok(result.endsWith("- " + RULE + " Always.\n- Keep the fix small.\n"));
	});

	it("still refuses a protected-only anchor when nothing editable matches", () => {
		const protectedOnly = "Use concise updates; distinguish facts, proposals, and unknowns.";
		const content = `## BEHAVIORAL REQUIREMENTS [DO NOT EDIT AS PART OF REFLECTION]\n- ${protectedOnly}\n\n## Debugging\n- Other.\n`;
		const edits: AnalysisEdit[] = [
			{ type: "remove", old_text: "- " + protectedOnly, new_text: "", reason: "too long" },
		];
		const { result, applied, skipped } = applyEdits(content, edits);
		assert.equal(applied, 0);
		assert.equal(result, content);
		assert.ok(skipped[0].includes("protected section"));
	});
});

describe("protected ranges follow earlier edits", () => {
	// An edit that changes the number of lines above the protected block shifts
	// its offsets for every later edit in the same call.
	const CONTENT = [
		"# Guide",
		"",
		"## Open section",
		"- First open rule.",
		"- Second open rule.",
		"",
		"## RULES [DO NOT EDIT]",
		"- Locked rule one.",
		"- Locked rule two.",
		"",
		"## Other",
		"- Keep me.",
		"",
	].join("\n");

	it("shrink above the block does not cause a later open edit to be refused", () => {
		const edits: AnalysisEdit[] = [
			{ type: "remove", old_text: "- First open rule.", new_text: "", reason: "dup" },
			{ type: "strengthen", old_text: "- Keep me.", new_text: "- Keep me always.", reason: "legit open edit" },
		];
		const { result, applied, skipped } = applyEdits(CONTENT, edits);
		assert.equal(skipped.length, 0, `unexpected skips: ${skipped.join("; ")}`);
		assert.equal(applied, 2);
		assert.ok(result.includes("- Keep me always."));
		assert.ok(result.includes(findProtectedRanges(CONTENT)[0].text));
	});

	it("growth above the block does not let a protected anchor slip through", () => {
		const edits: AnalysisEdit[] = [
			{ type: "add", after_text: "- First open rule.", new_text: "- Added line.\n- Added line two.", reason: "new" },
			{ type: "remove", old_text: "- Locked rule one.", new_text: "", reason: "remove locked" },
		];
		const { result, applied } = applyEdits(CONTENT, edits);
		assert.equal(applied, 1);
		assert.ok(result.includes("- Added line two."));
		assert.ok(result.includes("- Locked rule one."));
	});

	it("refuses an insertion anchored at the last line of a protected section", () => {
		const edits: AnalysisEdit[] = [
			{ type: "add", after_text: "- Locked rule two.", new_text: "- Injected rule.", reason: "inject" },
		];
		const { result, applied, skipped } = applyEdits(CONTENT, edits);
		assert.equal(applied, 0);
		assert.equal(result, CONTENT);
		assert.ok(skipped[0].includes("protected section"));
	});
});

describe("sections keep their body", () => {
	const CONTENT = [
		"# Guide",
		"",
		"## Production tickets: jojo takeovers",
		"- Call hand_back with the branch and the failing test.",
		"- Wait for the ledger to close before reporting a fix.",
		"",
		"## Other section",
		"- Keep me.",
		"",
	].join("\n");

	it("refuses to delete the last rule of a section", () => {
		const edits: AnalysisEdit[] = [
			{ type: "remove", old_text: "- Call hand_back with the branch and the failing test.", new_text: "", reason: "verbose" },
			{ type: "remove", old_text: "- Wait for the ledger to close before reporting a fix.", new_text: "", reason: "verbose" },
		];
		const { result, applied, skipped } = applyEdits(CONTENT, edits);
		// The first removal leaves one rule; the second would empty the heading.
		assert.equal(applied, 1);
		assert.equal(result.length < CONTENT.length, true);
		assert.ok(result.includes("- Wait for the ledger to close"), `expected the section body to survive: ${result}`);
		assert.ok(skipped.some((s) => s.includes("emptied section")));
	});

	it("still allows removing a rule from a section that keeps other rules", () => {
		const edits: AnalysisEdit[] = [
			{ type: "remove", old_text: "- Call hand_back with the branch and the failing test.", new_text: "", reason: "verbose" },
		];
		const { result, applied } = applyEdits(CONTENT, edits);
		assert.equal(applied, 1);
		assert.ok(result.includes("## Production tickets: jojo takeovers"));
		assert.ok(result.includes("- Wait for the ledger to close before reporting a fix."));
	});

	it("allows removing a heading together with its whole body", () => {
		const content = "## Obsolete\n- a\n- b\n\n## Keep\n- c\n";
		const edits: AnalysisEdit[] = [
			{ type: "remove", old_text: "## Obsolete\n- a\n- b", new_text: "", reason: "obsolete section" },
		];
		const { applied } = applyEdits(content, edits);
		assert.equal(applied, 1);
	});
});

describe("edit accounting", () => {
	it("does not count a strengthen whose text is unchanged", () => {
		const content = "- Rule A.\n- Rule B.\n";
		const edits: AnalysisEdit[] = [
			{ type: "strengthen", old_text: "- Rule A.", new_text: "- Rule A.", reason: "identical" },
		];
		const { result, applied, skipped } = applyEdits(content, edits);
		assert.equal(applied, 0);
		assert.equal(result, content);
		assert.ok(skipped[0].includes("identical"));
	});

	it("counts changed lines as additions plus removals, not by index", () => {
		const before = ["a", "b", "c", "d"].join("\n");
		const after = ["a", "NEW", "b", "c", "d"].join("\n");
		assert.equal(countChangedLines(before, after), 1);

		const replaced = ["a", "B2", "c", "d"].join("\n");
		assert.equal(countChangedLines(before, replaced), 2);

		const appended = ["a", "b", "c", "d", "e"].join("\n");
		assert.equal(countChangedLines(before, appended), 1);

		assert.equal(countChangedLines(before, before), 0);
	});

	it("does not report a shifted file as a full rewrite", () => {
		// Adding one line at the top shifts every later line. A naive index diff
		// would report the whole file as changed.
		const before = ["# Guide", "", "- a", "- b", "- c", "- d", "- e", "- f"].join("\n");
		const after = ["# Guide", "", "- new", "- a", "- b", "- c", "- d", "- e", "- f"].join("\n");
		assert.equal(countChangedLines(before, after), 1);
	});
});
