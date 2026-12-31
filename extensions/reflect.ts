/**
 * Reflect core logic — all pure/testable functions.
 * The extension entry point (index.ts) wires these into the pi extension API.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";

// --- Paths ---

const HOME = process.env.HOME ?? "~";
const CONFIG_DIR = path.join(HOME, ".pi", "agent");
const CONFIG_FILE = path.join(CONFIG_DIR, "reflect.json");
const SESSIONS_DIR = path.join(HOME, ".pi", "agent", "sessions");
const DEFAULT_BACKUP_DIR = path.join(CONFIG_DIR, "reflect-backups");
const HISTORY_FILE = path.join(CONFIG_DIR, "reflect-history.json");

// --- Types ---

export interface TranscriptSource {
	type: "pi-sessions" | "command";
	/** Shell command that outputs transcript text to stdout. `{lookbackDays}` is interpolated. */
	command?: string;
}

export interface ContextSource {
	type: "files" | "command" | "url";
	/** Label shown in the context block (e.g. "daily logs", "recent conversations") */
	label?: string;
	/** For "files": glob patterns or file paths. */
	paths?: string[];
	/** For "command": shell command. `{lookbackDays}` is interpolated. */
	command?: string;
	/** For "url": HTTP GET endpoint. `{lookbackDays}` is interpolated. */
	url?: string;
	/** Max bytes to read from this source (default: 100KB) */
	maxBytes?: number;
}

export interface ReflectTarget {
	path: string;
	schedule: "daily" | "manual";
	model: string;
	lookbackDays: number;
	maxSessionBytes: number;
	backupDir: string;
	/** Transcript sources. Can be a single TranscriptSource (legacy) or array of ContextSource[].
	 *  Multiple sources are concatenated with --- separators. */
	transcriptSource?: TranscriptSource;
	transcripts?: ContextSource[];
	/** Reasoning effort passed to the model (e.g. "low", "medium", "high"). When omitted the
	 *  model's own default applies, except for models that cannot disable thinking: pass
	 *  "low" for those (e.g. zai/glm-5.x rejects a disabled-thinking request). */
	reasoning?: string;
	/** Custom prompt template. Use {fileName}, {targetContent}, {transcripts}, {context} as placeholders.
	 *  If omitted, uses the default correction-pattern prompt. */
	prompt?: string;
	/** Additional context sources to read and inject. Available via {context} placeholder in prompts.
	 *  Each source has a type: "files" (glob/paths), "command" (shell, stdout), or "url" (HTTP GET). */
	context?: ContextSource[];
}

export interface ReflectConfig {
	targets: ReflectTarget[];
}

export interface EditRecord {
	type: "strengthen" | "add" | "remove" | "merge";
	section: string;
	reason: string;
}

export interface ReflectRun {
	timestamp: string;
	targetPath: string;
	sessionsAnalyzed: number;
	correctionsFound: number;
	editsApplied: number;
	summary: string;
	diffLines: number;
	correctionRate: number;
	edits?: EditRecord[];
	sourceDate?: string;
	date?: string; // legacy field from bash-script/batch runs
	/** File size metrics after this run */
	fileSize?: { chars: number; words: number; lines: number; estTokens: number };
}

export interface SessionExchange {
	role: "user" | "assistant";
	text: string | null;
	thinking: string | null;
}

export interface SessionData {
	userCount: number;
	exchangeCount: number;
	transcript: string;
	size: number;
	project: string;
	time: string;
}

export interface TranscriptResult {
	transcripts: string;
	sessionCount: number;
	includedCount: number;
	/** Individual sessions for chunked processing when transcripts exceed context budget */
	sessions?: SessionData[];
}

export interface EditResult {
	result: string;
	applied: number;
	skipped: string[];
}

export interface AnalysisEdit {
	type: "strengthen" | "add" | "remove" | "merge";
	section?: string;
	old_text?: string | null;
	new_text: string;
	after_text?: string | null;
	/** For "merge": array of exact text strings to remove (they're consolidated into new_text) */
	merge_sources?: string[];
	reason?: string;
}

export interface ReflectionOptions {
	sourceDateOverride?: string;
	transcriptsOverride?: TranscriptResult;
	dryRun?: boolean;
	/** Override model — use the current session model instead of target.model */
	currentModel?: any;
	currentModelApiKey?: string;
	currentModelHeaders?: Record<string, string>;
}

export type NotifyFn = (msg: string, level: "info" | "warning" | "error") => void;

// --- Defaults ---

export const DEFAULT_TARGET: ReflectTarget = {
	path: "",
	schedule: "daily",
	model: "anthropic/claude-sonnet-4-5",
	lookbackDays: 1,
	maxSessionBytes: 600 * 1024,
	backupDir: DEFAULT_BACKUP_DIR,
	transcriptSource: { type: "pi-sessions" },
};

export const MAX_ASSISTANT_MSG_CHARS = 2000;
export const MAX_THINKING_MSG_CHARS = 1500;

// --- File size metrics ---

export function computeFileMetrics(content: string): { chars: number; words: number; lines: number; estTokens: number } {
	const chars = content.length;
	const words = content.split(/\s+/).filter(Boolean).length;
	const lines = content.split("\n").length;
	// Rough estimate: ~4 chars per token for English/code mix
	const estTokens = Math.round(chars / 4);
	return { chars, words, lines, estTokens };
}

// --- Config ---

/**
 * Targets for a `/reflect` run with no path and no UI to ask which one: a
 * scheduled or headless run. Every configured target is reflected on, in the
 * order it is listed. (Previously only the first target ran, so the others
 * were never reviewed by an unattended schedule.)
 */
export function unattendedTargets(configured: ReflectTarget[]): ReflectTarget[] {
	return [...configured];
}

export function loadConfig(): ReflectConfig {
	try {
		const raw = fs.readFileSync(CONFIG_FILE, "utf-8");
		const parsed = JSON.parse(raw);
		return {
			targets: (parsed.targets ?? []).map((t: any) => ({
				...DEFAULT_TARGET,
				...t,
			})),
		};
	} catch {
		return { targets: [] };
	}
}

export function saveConfig(config: ReflectConfig): void {
	fs.mkdirSync(CONFIG_DIR, { recursive: true });
	fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2), "utf-8");
}

export function loadHistory(): ReflectRun[] {
	try {
		return JSON.parse(fs.readFileSync(HISTORY_FILE, "utf-8"));
	} catch {
		return [];
	}
}

export function saveHistory(runs: ReflectRun[]): void {
	const trimmed = runs.slice(-100);
	fs.writeFileSync(HISTORY_FILE, JSON.stringify(trimmed, null, 2), "utf-8");
}

// --- Helpers ---

export function resolvePath(p: string): string {
	if (p.startsWith("~")) {
		return path.join(HOME, p.slice(1));
	}
	return path.resolve(p);
}

export function formatTimestamp(): string {
	return new Date().toISOString().replace("T", "_").replace(/[:.]/g, "").slice(0, 15);
}

export function escapeRegex(str: string): string {
	return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function truncateText(text: string | null, limit: number): string | null {
	if (!text) return text;
	if (text.length > limit) {
		return text.slice(0, limit) + `\n[...truncated, ${text.length - limit} chars omitted]`;
	}
	return text;
}

// --- Session extraction ---

export function projectNameFromDir(dirname: string): string {
	let name = dirname;
	const user = process.env.USER ?? "user";
	const homePrefix = `--Users-${user}-`;
	if (name.startsWith(homePrefix)) {
		name = name.slice(homePrefix.length);
	}
	const linuxPrefix = `--home-${user}-`;
	if (name.startsWith(linuxPrefix)) {
		name = name.slice(linuxPrefix.length);
	}
	name = name.replace(/--/g, "/").replace(/^[-/]+|[-/]+$/g, "");
	return name || "workspace";
}

export async function extractTranscript(filepath: string): Promise<SessionExchange[]> {
	const exchanges: SessionExchange[] = [];
	try {
		const rl = createInterface({ input: createReadStream(filepath), crlfDelay: Infinity });
		for await (const line of rl) {
			let entry: any;
			try {
				entry = JSON.parse(line);
			} catch {
				continue;
			}

			if (entry.type !== "message") continue;
			const msg = entry.message;
			if (!msg) continue;
			const role = msg.role;
			if (role !== "user" && role !== "assistant") continue;

			const content = msg.content;
			if (!Array.isArray(content)) continue;

			const textParts: string[] = [];
			const thinkingParts: string[] = [];

			for (const part of content) {
				if (!part || typeof part !== "object") continue;
				if (part.type === "text" && part.text?.trim()) {
					textParts.push(part.text.trim());
				} else if (part.type === "thinking" && part.thinking?.trim()) {
					thinkingParts.push(part.thinking.trim());
				}
			}

			if (textParts.length === 0 && thinkingParts.length === 0) continue;

			exchanges.push({
				role,
				text: textParts.length > 0 ? textParts.join("\n") : null,
				thinking: thinkingParts.length > 0 ? thinkingParts.join("\n") : null,
			});
		}
	} catch {
		// Skip unreadable files
	}
	return exchanges;
}

export function formatSessionTranscript(exchanges: SessionExchange[], sessionId: string, project: string): string {
	const lines: string[] = [];
	lines.push(`### Session: ${project} [${sessionId}]`);
	lines.push("");

	for (const ex of exchanges) {
		if (ex.role === "user") {
			lines.push(`**USER:** ${ex.text}`);
			lines.push("");
		} else if (ex.role === "assistant") {
			if (ex.thinking) {
				lines.push(`**THINKING:** ${truncateText(ex.thinking, MAX_THINKING_MSG_CHARS)}`);
				lines.push("");
			}
			if (ex.text) {
				lines.push(`**AGENT:** ${truncateText(ex.text, MAX_ASSISTANT_MSG_CHARS)}`);
				lines.push("");
			}
		}
	}

	return lines.join("\n");
}

// --- Shared session scanning logic ---

function scanSessionFiles(
	effectiveSessionsDir: string,
	targetDates: string[],
	maxBytes: number,
): { allSessions: SessionData[]; totalScanned: number } {
	// Include "next day" for UTC/local timezone overlap
	const nextDates = targetDates.map((d) => {
		const next = new Date(d + "T00:00:00Z");
		next.setDate(next.getDate() + 1);
		return next.toISOString().slice(0, 10);
	});
	const allDates = new Set([...targetDates, ...nextDates]);

	const sessionDirs: string[] = [];
	try {
		for (const dir of fs.readdirSync(effectiveSessionsDir)) {
			if (dir.includes("var-folders")) continue;
			const fullDir = path.join(effectiveSessionsDir, dir);
			if (fs.statSync(fullDir).isDirectory()) {
				sessionDirs.push(fullDir);
			}
		}
	} catch {
		return { allSessions: [], totalScanned: 0 };
	}

	return { allSessions: [], totalScanned: 0, _sessionDirs: sessionDirs, _allDates: allDates, _targetDates: new Set(targetDates) } as any;
}

async function collectSessionsForDates(
	targetDates: string[],
	maxBytes: number,
	sessionsDir?: string,
): Promise<TranscriptResult> {
	const effectiveSessionsDir = sessionsDir ?? SESSIONS_DIR;

	const nextDates = targetDates.map((d) => {
		const next = new Date(d + "T00:00:00Z");
		next.setDate(next.getDate() + 1);
		return next.toISOString().slice(0, 10);
	});
	const allDates = new Set([...targetDates, ...nextDates]);
	const targetDateSet = new Set(targetDates);

	const sessionDirs: string[] = [];
	try {
		for (const dir of fs.readdirSync(effectiveSessionsDir)) {
			if (dir.includes("var-folders")) continue;
			const fullDir = path.join(effectiveSessionsDir, dir);
			if (fs.statSync(fullDir).isDirectory()) {
				sessionDirs.push(fullDir);
			}
		}
	} catch {
		return { transcripts: "", sessionCount: 0, includedCount: 0 };
	}

	const allSessions: SessionData[] = [];
	let totalScanned = 0;

	for (const dir of sessionDirs) {
		const project = projectNameFromDir(path.basename(dir));
		let files: string[];
		try {
			files = fs.readdirSync(dir).filter((f) => f.endsWith(".jsonl")).sort();
		} catch {
			continue;
		}

		for (const file of files) {
			const fileDate = file.slice(0, 10);
			if (!allDates.has(fileDate)) continue;

			if (!targetDateSet.has(fileDate)) {
				try {
					const hour = parseInt(file.slice(11, 13));
					if (hour >= 8) continue;
				} catch {
					continue;
				}
			}

			totalScanned++;
			const filepath = path.join(dir, file);
			const exchanges = await extractTranscript(filepath);
			const userCount = exchanges.filter((e) => e.role === "user").length;

			if (userCount < 1 || exchanges.length < 3) continue;

			const sessionTime = file.slice(0, 19).replace("T", " ");
			const transcript = formatSessionTranscript(exchanges, sessionTime, project);

			allSessions.push({
				userCount,
				exchangeCount: exchanges.length,
				transcript,
				size: transcript.length,
				project,
				time: sessionTime,
			});
		}
	}

	if (allSessions.length === 0) {
		return { transcripts: "", sessionCount: totalScanned, includedCount: 0, sessions: [] };
	}

	allSessions.sort((a, b) => {
		const densityA = a.userCount / Math.max(a.exchangeCount, 1);
		const densityB = b.userCount / Math.max(b.exchangeCount, 1);
		if (densityB !== densityA) return densityB - densityA;
		return b.userCount - a.userCount;
	});

	const parts: string[] = [];
	let currentSize = 0;
	let included = 0;

	for (const sd of allSessions) {
		const entry = sd.transcript + "\n---\n\n";
		if (currentSize + entry.length > maxBytes) continue;
		parts.push(entry);
		currentSize += entry.length;
		included++;
	}

	const header =
		`# Session Transcripts\n` +
		`# Sessions scanned: ${totalScanned}, ${allSessions.length} with substantive conversation, ${included} included\n` +
		`# Total user messages: ${allSessions.reduce((s, sd) => s + sd.userCount, 0)}\n\n`;

	return {
		transcripts: header + parts.join(""),
		sessionCount: totalScanned,
		includedCount: included,
		sessions: allSessions,
	};
}

export async function collectTranscripts(lookbackDays: number, maxBytes: number, sessionsDir?: string): Promise<TranscriptResult> {
	const targetDates: string[] = [];
	for (let i = 1; i <= lookbackDays; i++) {
		const d = new Date();
		d.setDate(d.getDate() - i);
		targetDates.push(d.toISOString().slice(0, 10));
	}
	return collectSessionsForDates(targetDates, maxBytes, sessionsDir);
}

export async function collectTranscriptsForDate(targetDate: string, maxBytes: number, sessionsDir?: string): Promise<TranscriptResult> {
	return collectSessionsForDates([targetDate], maxBytes, sessionsDir);
}

export async function collectTranscriptsFromCommand(command: string, lookbackDays: number, maxBytes: number): Promise<TranscriptResult> {
	const { execSync } = await import("node:child_process");
	const interpolated = command.replace(/\{lookbackDays\}/g, String(lookbackDays));

	try {
		let output = execSync(interpolated, {
			encoding: "utf-8",
			timeout: 60_000,
			maxBuffer: maxBytes * 2,
		});

		if (output.length > maxBytes) {
			output = output.slice(0, maxBytes) + "\n\n[...truncated to fit context budget]";
		}

		const sessionMatches = output.match(/^### Session:/gm);
		const count = sessionMatches?.length ?? 1;

		return { transcripts: output, sessionCount: count, includedCount: count };
	} catch {
		return { transcripts: "", sessionCount: 0, includedCount: 0 };
	}
}

// --- Context collection ---

/** Compute the cutoff date string (YYYY-MM-DD) for lookbackDays ago */
function lookbackCutoff(lookbackDays: number): string {
	const d = new Date();
	d.setDate(d.getDate() - lookbackDays);
	return d.toISOString().slice(0, 10);
}

/** Check if a filename contains a date and whether it's within the lookback window */
function isWithinLookback(filename: string, cutoff: string): boolean {
	const match = filename.match(/(\d{4}-\d{2}-\d{2})/);
	if (!match) return true; // no date in filename → include it
	return match[1] >= cutoff;
}

function findGlobBaseDir(globPattern: string): string {
	const normalized = path.normalize(globPattern);
	const segments = normalized.split(path.sep);
	const globIndex = segments.findIndex((segment) => segment.includes("*"));

	if (globIndex === -1) return path.dirname(normalized);

	const baseSegments = segments.slice(0, globIndex).filter(Boolean);
	if (normalized.startsWith(path.sep)) {
		return baseSegments.length > 0 ? path.join(path.sep, ...baseSegments) : path.sep;
	}
	return baseSegments.length > 0 ? path.join(...baseSegments) : ".";
}

function globToRegex(globPattern: string): RegExp {
	const normalized = globPattern.split(path.sep).join("/");
	const escaped = normalized.replace(/[.+^${}()|[\]\\]/g, "\\$&");
	const globstarToken = "__PI_REFLECT_GLOBSTAR__";
	const withGlobstarToken = escaped.replace(/\*\*\/?/g, globstarToken);
	const withWildcards = withGlobstarToken.replace(/\*/g, "[^/]*");
	const withGlobstar = withWildcards.replaceAll(globstarToken, "(?:.*/)?");
	return new RegExp(`^${withGlobstar}$`);
}

function walkFilesRecursive(dir: string): string[] {
	const files: string[] = [];

	try {
		const entries = fs.readdirSync(dir, { withFileTypes: true });
		for (const entry of entries) {
			const fullPath = path.join(dir, entry.name);
			if (entry.isDirectory()) {
				files.push(...walkFilesRecursive(fullPath));
			} else if (entry.isFile()) {
				files.push(fullPath);
			}
		}
	} catch {}

	return files;
}

function findMatchingFiles(globPattern: string): { name: string; full: string }[] {
	const baseDir = findGlobBaseDir(globPattern);
	if (!fs.existsSync(baseDir)) return [];

	const relativePattern = path.relative(baseDir, globPattern);
	const relativeRegex = globToRegex(relativePattern);
	const basenameRegex = !relativePattern.includes(path.sep) ? globToRegex(path.basename(globPattern)) : null;

	return walkFilesRecursive(baseDir)
		.filter((fullPath) => {
			const relativePath = path.relative(baseDir, fullPath).split(path.sep).join("/");
			const baseName = path.basename(fullPath);
			return relativeRegex.test(relativePath) || (basenameRegex?.test(baseName) ?? false);
		})
		.map((fullPath) => ({
			name: path.relative(baseDir, fullPath).split(path.sep).join("/"),
			full: fullPath,
		}));
}

export async function collectContext(sources: ContextSource[], lookbackDays: number): Promise<string> {
	const parts: string[] = [];
	const cutoff = lookbackCutoff(lookbackDays);

	for (const source of sources) {
		const maxBytes = source.maxBytes ?? 100 * 1024;
		const label = source.label ?? source.type;
		let content = "";
		let totalBytes = 0;

		try {
			if (source.type === "files" && source.paths) {
				const fileParts: string[] = [];
				for (const pattern of source.paths) {
					const expanded = pattern.replace(/\{lookbackDays\}/g, String(lookbackDays));
					let candidates: { name: string; full: string }[] = [];

					if (expanded.includes("*")) {
						candidates = findMatchingFiles(expanded);
					} else if (fs.existsSync(expanded)) {
						candidates = [{ name: path.basename(expanded), full: expanded }];
					}

					// Prune by date, sort newest first
					candidates = candidates
						.filter(c => isWithinLookback(c.name, cutoff))
						.sort((a, b) => b.name.localeCompare(a.name));

					for (const c of candidates) {
						try {
							if (!fs.statSync(c.full).isFile()) continue;
							const fileContent = fs.readFileSync(c.full, "utf-8");
							if (totalBytes + fileContent.length > maxBytes) break;
							fileParts.push(`### ${c.name}\n${fileContent}`);
							totalBytes += fileContent.length;
						} catch {}
					}
				}
				content = fileParts.join("\n\n");
			} else if (source.type === "command" && source.command) {
				const { execSync } = await import("node:child_process");
				const interpolated = source.command.replace(/\{lookbackDays\}/g, String(lookbackDays));
				content = execSync(interpolated, {
					encoding: "utf-8",
					timeout: 30_000,
					maxBuffer: maxBytes * 2,
				});
			} else if (source.type === "url" && source.url) {
				const interpolated = source.url.replace(/\{lookbackDays\}/g, String(lookbackDays));
				const response = await fetch(interpolated, { signal: AbortSignal.timeout(15_000) });
				if (response.ok) {
					content = await response.text();
				}
			}
		} catch {}

		if (content) {
			if (content.length > maxBytes) {
				content = content.slice(0, maxBytes) + "\n\n[...truncated to fit context budget]";
			}
			parts.push(`## ${label}\n${content}`);
		}
	}

	return parts.join("\n\n---\n\n");
}

// --- Scan available session dates ---

export function getAvailableSessionDates(): string[] {
	const dates = new Set<string>();
	try {
		for (const dir of fs.readdirSync(SESSIONS_DIR)) {
			if (dir.includes("var-folders")) continue;
			const fullDir = path.join(SESSIONS_DIR, dir);
			if (!fs.statSync(fullDir).isDirectory()) continue;
			for (const file of fs.readdirSync(fullDir)) {
				if (!file.endsWith(".jsonl")) continue;
				const fileDate = file.slice(0, 10);
				if (/^\d{4}-\d{2}-\d{2}$/.test(fileDate)) {
					dates.add(fileDate);
				}
			}
		}
	} catch {}
	return [...dates].sort();
}

// --- LLM prompt ---

export function buildReflectionPrompt(targetPath: string, targetContent: string, transcripts: string): string {
	const fileName = path.basename(targetPath);
	const charCount = targetContent.length;
	const lineCount = targetContent.split("\n").length;
	return `You are reviewing recent agent session transcripts to improve ${fileName}.

## CRITICAL: Conciseness

The target file is ${lineCount} lines / ${charCount} chars. Your #1 job is to keep it CONCISE.
- Every rule should be 1-2 sentences max. If a rule is longer, condense it.
- Remove session counts, escalating repetition tallies, and "this happened N times" histories — the rule itself is what matters, not how many times it was violated.
- Remove verbose examples when the rule is self-explanatory.
- Merge rules that say the same thing in different words.
- Remove rules that are subsumed by other, better-worded rules.
- A good rule file is SHORT and scannable. Walls of text get ignored by agents.

## Input

### Target file: ${fileName}
<target_file>
${targetContent}
</target_file>

### Session transcripts
<transcripts>
${transcripts}
</transcripts>

## Step 1: Identify Correction Patterns

Read the transcripts for genuine corrections — user redirecting the agent, expressing frustration, repeating themselves, or correcting approach. Ignore normal flow ("no worries", "actually that looks good").

For each correction: what the agent did wrong, what the user wanted, and which rule (if any) already covers it.

## Step 2: Propose Edits (prioritize conciseness)

Four edit types available:
1. **strengthen**: Tighten an existing rule's wording (make it clearer/shorter, not longer).
2. **add**: Add a new rule for a pattern with 2+ occurrences. Keep it to 1-2 sentences.
3. **remove**: Delete a rule that is redundant (covered by another rule), obsolete, or overly verbose noise.
4. **merge**: Consolidate 2+ rules that overlap into one concise rule.

Guidelines:
- Prefer strengthen/merge/remove over add. The file should get SHORTER or stay the same size, not grow.
- When strengthening, make the rule SHORTER and CLEARER — don't add history or examples unless essential.
- Strip "This happened in N sessions", "RECURRING", session dates, escalating violation counts. The rule text is enough.
- Don't reorganize or restructure the file. Minimal, targeted edits only.
- Sections whose heading contains "DO NOT EDIT" are maintained by the user and are READ-ONLY. Never propose strengthen/remove/merge/add edits whose anchors fall inside them, never shorten or move their examples, and do not duplicate their rules elsewhere. Edits touching them are rejected automatically.
- Copy anchors character-for-character from the target file. Do not abbreviate, paraphrase, truncate, normalize punctuation, or use ellipses in old_text, after_text, or merge_sources.
- If you cannot copy one unique exact anchor, return no edit for that pattern.

## Step 3: Output

IMPORTANT: Your ENTIRE response must be a single JSON object. No markdown, no preamble.

For "strengthen": old_text = COMPLETE bullet/rule copied exactly. new_text = shorter/clearer replacement.
For "add": after_text = COMPLETE bullet/line copied exactly. new_text = concise new bullet (1-2 sentences).
For "remove": old_text = COMPLETE bullet/rule to delete. new_text = "" (empty string).
For "merge": merge_sources = array of COMPLETE bullets to consolidate. new_text = single concise replacement. The merged text replaces the first source; others are removed.

{
  "corrections_found": <number>,
  "sessions_with_corrections": <number>,
  "edits": [
    {
      "type": "strengthen" | "add" | "remove" | "merge",
      "section": "which section of the file",
      "old_text": "exact text to find (strengthen/remove) or null (add/merge)",
      "new_text": "replacement/new text, or empty string for remove",
      "after_text": "insertion point (add only) or null",
      "merge_sources": ["exact text 1", "exact text 2"] or null (merge only),
      "reason": "brief reason for this edit"
    }
  ],
  "patterns_not_added": [
    { "pattern": "description", "reason": "why not added" }
  ],
  "summary": "2-3 sentence summary"
}`;
}

/** Build the prompt for a target. If target has a custom prompt, interpolate it. Otherwise use default. */
export function buildPromptForTarget(target: ReflectTarget, targetPath: string, targetContent: string, transcripts: string, context?: string): string {
	if (!target.prompt) {
		return buildReflectionPrompt(targetPath, targetContent, transcripts);
	}
	const values: Record<string, string> = {
		fileName: path.basename(targetPath),
		targetContent,
		transcripts,
		context: context ?? "",
	};
	// One pass with a replacer function: inserted text is used as is, so "$&" or "$'"
	// in a transcript is not a replacement pattern and "{context}" is not filled again.
	return target.prompt.replace(/\{(fileName|targetContent|transcripts|context)\}/g, (_match, key: string) => values[key]);
}

// --- Protected sections ---

/** True when the target file has uncommitted changes in its Git repository. */
export function hasUncommittedChanges(targetPath: string): boolean {
	try {
		const realPath = fs.realpathSync(targetPath);
		const repoDir = path.dirname(realPath);
		if (!fs.existsSync(path.join(repoDir, ".git"))) return false;
		const out = execFileSync("git", ["status", "--porcelain", "--", path.basename(realPath)], { cwd: repoDir, timeout: 5000 }).toString();
		return out.trim().length > 0;
	} catch {
		return false;
	}
}

/**
 * A Markdown section is protected when its heading contains "DO NOT EDIT" (for
 * example "## BEHAVIORAL REQUIREMENTS [DO NOT EDIT AS PART OF REFLECTION]"),
 * or when text is wrapped in <!-- reflect:protected --> ... <!-- /reflect:protected -->.
 * A heading-based section runs until the next heading of the same or higher level.
 */
export interface ProtectedRange {
	start: number;
	end: number; // exclusive
	text: string;
	label: string;
}

const PROTECTED_HEADING = /^(#{1,6})\s.*DO NOT EDIT/i;
const PROTECTED_OPEN = "<!-- reflect:protected -->";
const PROTECTED_CLOSE = "<!-- /reflect:protected -->";

export function findProtectedRanges(content: string): ProtectedRange[] {
	const ranges: ProtectedRange[] = [];
	const lines = content.split("\n");
	const offsets: number[] = [];
	let pos = 0;
	for (const line of lines) {
		offsets.push(pos);
		pos += line.length + 1;
	}

	for (let i = 0; i < lines.length; i++) {
		const m = lines[i].match(PROTECTED_HEADING);
		if (!m) continue;
		const level = m[1].length;
		let j = i + 1;
		for (; j < lines.length; j++) {
			const h = lines[j].match(/^(#{1,6})\s/);
			if (h && h[1].length <= level) break;
		}
		const start = offsets[i];
		const end = j < lines.length ? offsets[j] : content.length;
		ranges.push({ start, end, text: content.slice(start, end), label: lines[i].trim() });
		i = j - 1;
	}

	let from = 0;
	while (true) {
		const open = content.indexOf(PROTECTED_OPEN, from);
		if (open === -1) break;
		const close = content.indexOf(PROTECTED_CLOSE, open);
		const end = close === -1 ? content.length : close + PROTECTED_CLOSE.length;
		ranges.push({ start: open, end, text: content.slice(open, end), label: "reflect:protected block" });
		from = end;
	}

	return ranges.sort((a, b) => a.start - b.start);
}

/** All start offsets of `anchor` in `content`. */
function anchorOffsets(content: string, anchor: string): number[] {
	const offsets: number[] = [];
	if (!anchor) return offsets;
	let from = 0;
	while (true) {
		const idx = content.indexOf(anchor, from);
		if (idx === -1) break;
		offsets.push(idx);
		from = idx + 1;
	}
	return offsets;
}

function rangeCovering(offset: number, length: number, ranges: ProtectedRange[]): ProtectedRange | null {
	const endIdx = offset + length;
	for (const r of ranges) {
		if (offset < r.end && endIdx > r.start) return r;
	}
	return null;
}

/**
 * The protected range that covers EVERY occurrence of `anchor`, or null when the
 * anchor also appears in editable text. A rule can be duplicated from a protected
 * section into an open one; the open copy must stay editable.
 */
function anchorFullyProtected(anchor: string, offsets: number[], ranges: ProtectedRange[]): ProtectedRange | null {
	if (!offsets.length) return null;
	let hit: ProtectedRange | null = null;
	for (const offset of offsets) {
		const r = rangeCovering(offset, anchor.length, ranges);
		if (!r) return null; // an editable occurrence exists
		hit = hit ?? r;
	}
	return hit;
}

function editTouchesProtected(content: string, edit: AnalysisEdit, ranges: ProtectedRange[]): string | null {
	if (ranges.length === 0) return null;
	const anchors: string[] = [];
	if (edit.old_text) anchors.push(edit.old_text);
	if (edit.after_text) anchors.push(edit.after_text);
	if (edit.merge_sources) anchors.push(...edit.merge_sources);
	for (const a of anchors) {
		const hit = anchorFullyProtected(a, anchorOffsets(content, a), ranges);
		if (hit) return hit.label;
	}
	return null;
}

/** First occurrence of `anchor` that is NOT inside a protected range, or -1. */
function editableAnchorOffset(content: string, anchor: string, ranges: ProtectedRange[]): number {
	for (const offset of anchorOffsets(content, anchor)) {
		if (!rangeCovering(offset, anchor.length, ranges)) return offset;
	}
	return -1;
}

/** Offsets of occurrences of `anchor` that are NOT inside a protected range. */
function editableAnchorOffsets(content: string, anchor: string, ranges: ProtectedRange[]): number[] {
	return anchorOffsets(content, anchor).filter((offset) => !rangeCovering(offset, anchor.length, ranges));
}

function protectedIntact(result: string, ranges: ProtectedRange[]): boolean {
	return ranges.every((r) => result.includes(r.text));
}

/**
 * Headings whose body (text up to the next heading of the same or higher level)
 * is non-empty, keyed by heading line. Used to detect a section being emptied.
 */
function filledSections(content: string): Map<string, string> {
	const lines = content.split("\n");
	const out = new Map<string, string>();
	for (let i = 0; i < lines.length; i++) {
		const m = lines[i].match(/^(#{1,6})\s/);
		if (!m) continue;
		const level = m[1].length;
		let j = i + 1;
		for (; j < lines.length; j++) {
			const h = lines[j].match(/^(#{1,6})\s/);
			if (h && h[1].length <= level) break;
		}
		const body = lines.slice(i + 1, j).join("\n").trim();
		const key = lines[i].trim();
		if (!out.has(key)) out.set(key, body);
	}
	return out;
}

/**
 * The first heading whose body was non-empty in the original file and is now
 * completely empty, or null. Sections with a single body line are exempt: a
 * one-rule sub-section is routinely deleted, while losing a written section
 * body in one run is what this guards against.
 */
function emptiedSection(baseline: string, after: string): string | null {
	const beforeSections = filledSections(baseline);
	const afterSections = filledSections(after);
	for (const [heading, body] of beforeSections) {
		if (!body) continue;
		const bodyLines = body.split("\n").filter((l) => l.trim().length > 0);
		if (bodyLines.length < 2) continue;
		if (!afterSections.has(heading)) continue; // heading itself removed, a deliberate delete
		if (!afterSections.get(heading)) return heading;
	}
	return null;
}

/** Lines added and removed between two versions of a file, counted from a real diff. */
export function countChangedLines(before: string, after: string): number {
	const a = before.split("\n");
	const b = after.split("\n");
	// Trim the common prefix and suffix so the DP only sees the changed middle.
	let start = 0;
	while (start < a.length && start < b.length && a[start] === b[start]) start++;
	let endA = a.length;
	let endB = b.length;
	while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
	const midA = a.slice(start, endA);
	const midB = b.slice(start, endB);
	const n = midA.length;
	const m = midB.length;
	if (n === 0) return m;
	if (m === 0) return n;
	// Longest common subsequence length over the changed middle.
	let prev = new Array<number>(m + 1).fill(0);
	let cur = new Array<number>(m + 1).fill(0);
	for (let i = 1; i <= n; i++) {
		cur[0] = 0;
		for (let j = 1; j <= m; j++) {
			cur[j] = midA[i - 1] === midB[j - 1]
				? prev[j - 1] + 1
				: Math.max(prev[j], cur[j - 1]);
		}
		[prev, cur] = [cur, prev];
	}
	const lcs = prev[m];
	return (n - lcs) + (m - lcs);
}

// --- Edit application ---

export function applyEdits(content: string, edits: AnalysisEdit[]): EditResult {
	let result = content;
	let applied = 0;
	const skipped: string[] = [];

	for (const edit of edits) {
		// Recompute after every applied edit: earlier edits can add or remove lines
		// above a protected section and shift its byte offsets.
		const protectedRanges = findProtectedRanges(result);
		const protectedLabel = editTouchesProtected(result, edit, protectedRanges);
		if (protectedLabel) {
			skipped.push(`Refused edit inside protected section (${protectedLabel}): ${JSON.stringify(edit.reason ?? edit.type).slice(0, 80)}`);
			continue;
		}
		const before = result;
		const appliedBefore = applied;

		if (edit.type === "strengthen" && edit.old_text && edit.new_text) {
			const matches = editableAnchorOffsets(result, edit.old_text, protectedRanges);
			if (matches.length === 0) {
				skipped.push(`Could not find text to strengthen: "${edit.old_text.slice(0, 80)}..."`);
				continue;
			}
			if (matches.length > 1) {
				skipped.push(`Ambiguous match (appears multiple times): "${edit.old_text.slice(0, 80)}..."`);
				continue;
			}
			if (edit.new_text === edit.old_text) {
				skipped.push(`Replacement text is identical to the original: "${edit.old_text.slice(0, 80)}..."`);
				continue;
			}

			if (edit.old_text.length > 50) {
				const checkSnippet = edit.old_text.slice(0, 50);
				const occurrences = (edit.new_text.match(new RegExp(escapeRegex(checkSnippet), "g")) || []).length;
				if (occurrences > 1) {
					skipped.push(`Duplication detected in replacement text: "${edit.old_text.slice(0, 80)}..."`);
					continue;
				}
			}

			const idx = matches[0];
			result = result.slice(0, idx) + edit.new_text + result.slice(idx + edit.old_text.length);
			applied++;
		} else if (edit.type === "add" && edit.new_text && edit.after_text) {
			const matches = editableAnchorOffsets(result, edit.after_text, protectedRanges);
			if (matches.length === 0) {
				skipped.push(`Could not find insertion point: "${edit.after_text.slice(0, 80)}..."`);
				continue;
			}
			if (matches.length > 1) {
				skipped.push(`Ambiguous insertion point (appears multiple times): "${edit.after_text.slice(0, 80)}..."`);
				continue;
			}

			if (result.includes(edit.new_text.trim())) {
				skipped.push(`Text already exists in file: "${edit.new_text.trim().slice(0, 80)}..."`);
				continue;
			}

			const idx = matches[0] + edit.after_text.length;
			result = result.slice(0, idx) + "\n" + edit.new_text + result.slice(idx);
			applied++;
		} else if (edit.type === "remove" && edit.old_text) {
			const matches = editableAnchorOffsets(result, edit.old_text, protectedRanges);
			if (matches.length === 0) {
				skipped.push(`Could not find text to remove: "${edit.old_text.slice(0, 80)}..."`);
				continue;
			}
			if (matches.length > 1) {
				skipped.push(`Ambiguous match for removal (appears multiple times): "${edit.old_text.slice(0, 80)}..."`);
				continue;
			}

			// Remove the text and one trailing newline, at the editable occurrence
			const idx = matches[0];
			const afterText = result.slice(idx + edit.old_text.length);
			const cut = afterText.startsWith("\n") ? 1 : 0;
			result = result.slice(0, idx) + afterText.slice(cut);
			applied++;
		} else if (edit.type === "merge" && edit.merge_sources && edit.merge_sources.length > 0 && edit.new_text) {
			// Remove all source texts, then insert the consolidated new_text where the first source was
			let firstSourceIdx = Infinity;
			let firstSourceText = "";
			let allFound = true;

			for (const src of edit.merge_sources) {
				const matches = editableAnchorOffsets(result, src, protectedRanges);
				if (matches.length === 0) {
					skipped.push(`Merge source not found: "${src.slice(0, 80)}..."`);
					allFound = false;
					break;
				}
				if (matches[0] < firstSourceIdx) {
					firstSourceIdx = matches[0];
					firstSourceText = src;
				}
			}
			if (!allFound) continue;

			// Replace the first source with the merged text, then remove the rest
			result = result.slice(0, firstSourceIdx) + edit.new_text + result.slice(firstSourceIdx + firstSourceText.length);
			for (const src of edit.merge_sources) {
				if (src === firstSourceText) continue;
				const idx = editableAnchorOffset(result, src, protectedRanges);
				if (idx === -1) continue;
				const afterSrc = result.slice(idx + src.length);
				const cut = afterSrc.startsWith("\n") ? 1 : 0;
				result = result.slice(0, idx) + afterSrc.slice(cut);
			}
			applied++;
		} else {
			skipped.push(`Invalid edit: ${JSON.stringify(edit).slice(0, 100)}`);
		}

		// Hard guarantee: protected text must survive every edit byte-for-byte.
		if (applied > appliedBefore && !protectedIntact(result, protectedRanges)) {
			result = before;
			applied = appliedBefore;
			skipped.push(`Reverted edit that altered a protected section: ${JSON.stringify(edit.reason ?? edit.type).slice(0, 80)}`);
			continue;
		}

		// A section heading must keep its body: rules can be rewritten but not silently lost.
		if (applied > appliedBefore) {
			const emptied = emptiedSection(content, result);
			if (emptied) {
				result = before;
				applied = appliedBefore;
				skipped.push(`Refused edit that emptied section (${emptied}): ${JSON.stringify(edit.reason ?? edit.type).slice(0, 80)}`);
			}
		}
	}

	return { result, applied, skipped };
}

// --- Batch helpers ---

/** Split sessions into batches that each fit within maxBytes */
export function buildTranscriptBatches(sessions: SessionData[], maxBytes: number): string[][] {
	const batches: string[][] = [];
	let currentBatch: string[] = [];
	let currentSize = 0;

	for (const sd of sessions) {
		let entry = sd.transcript + "\n---\n\n";
		// A single long session can exceed the batch budget by itself. Truncate it
		// rather than sending an oversized request that the provider must reject.
		if (entry.length > maxBytes) {
			const notice = "\n\n[...session truncated to fit the reflection context budget]\n---\n\n";
			entry = entry.slice(0, maxBytes - notice.length) + notice;
		}
		if (currentSize + entry.length > maxBytes && currentBatch.length > 0) {
			batches.push(currentBatch);
			currentBatch = [];
			currentSize = 0;
		}
		currentBatch.push(entry);
		currentSize += entry.length;
	}
	if (currentBatch.length > 0) {
		batches.push(currentBatch);
	}
	return batches;
}

function formatBatchTranscripts(parts: string[], batchIndex: number, totalBatches: number, totalSessions: number): string {
	const header =
		`# Session Transcripts (batch ${batchIndex + 1}/${totalBatches})\n` +
		`# ${parts.length} sessions in this batch, ${totalSessions} total\n\n`;
	return header + parts.join("");
}

interface AnalysisResult {
	edits: AnalysisEdit[];
	correctionsFound: number;
	sessionsWithCorrections: number;
	summary: string;
	patternsNotAdded?: any[];
}

/** Run a single LLM analysis call on one batch of transcripts */
export function buildReflectAnalysisTool() {
	return {
		name: "submit_analysis",
		description: "Submit the reflection analysis results",
		parameters: {
			type: "object" as const,
			properties: {
				corrections_found: { type: "number", description: "Number of facts/rules added, updated, or removed" },
				sessions_with_corrections: { type: "number", description: "Number of conversations containing new facts or corrections" },
				edits: {
					type: "array",
					items: {
						type: "object",
						properties: {
							type: { type: "string", enum: ["strengthen", "add", "remove", "merge"], description: "strengthen = update existing text, add = insert new text, remove = delete redundant text, merge = consolidate multiple rules into one" },
							section: { type: "string", description: "Which section of the file" },
							old_text: { type: "string", description: "Exact text to find for strengthen or remove; omit otherwise" },
							new_text: { type: "string", description: "Replacement/new text, or empty string for remove" },
							after_text: { type: "string", description: "Exact insertion point for add; omit otherwise" },
							merge_sources: { type: "array", items: { type: "string" }, description: "Exact source texts for merge; omit otherwise" },
							reason: { type: "string", description: "Brief reason for this edit" },
						},
						required: ["type", "new_text"],
					},
				},
				patterns_not_added: {
					type: "array",
					items: {
						type: "object",
						properties: {
							pattern: { type: "string" },
							reason: { type: "string" },
						},
					},
				},
				summary: { type: "string", description: "2-3 sentence summary of what was added/updated" },
			},
			required: ["corrections_found", "sessions_with_corrections", "edits", "summary"],
		},
	};
}

async function analyzeTranscriptBatch(
	target: ReflectTarget,
	targetPath: string,
	targetContent: string,
	transcripts: string,
	context: string,
	model: any,
	apiKey: string,
	headers: Record<string, string> | undefined,
	modelLabel: string,
	notify: NotifyFn,
	completeFn: (model: any, request: any, options: any) => Promise<any>,
	anchorFailures: string[] = [],
	reasoning?: string,
): Promise<AnalysisResult | null> {
	const prompt = buildPromptForTarget(target, targetPath, targetContent, transcripts, context)
		+ (anchorFailures.length > 0
			? `\n\n## Required retry\nYour prior edit anchors did not exactly match the target file:\n${anchorFailures.map((failure) => `- ${failure}`).join("\n")}\nReturn only edits with anchors copied character-for-character from <target_file>. Do not abbreviate, paraphrase, or use ellipses. If there is no exact unique anchor, return no edit.`
			: "");

	const reflectAnalysisTool = buildReflectAnalysisTool();

	const response = await completeFn(model, {
		systemPrompt: "You are a behavioral analysis tool that prioritizes CONCISENESS. Your goal is to keep the target file short and scannable — prefer merging, removing, and tightening rules over adding new ones. The file should get shorter or stay the same size, not grow. Analyze the session transcripts and call the submit_analysis tool with your results. Always call the tool — never respond with plain text.",
		messages: [
			{
				role: "user" as const,
				content: [{ type: "text" as const, text: prompt }],
				timestamp: Date.now(),
			},
		],
		tools: [reflectAnalysisTool],
	}, { apiKey, headers, maxTokens: 16384, ...(reasoning ? { reasoning } : {}) });

	if (response.stopReason === "error") {
		notify(`LLM error: ${response.errorMessage ?? 'unknown'}`, "error");
		return null;
	}

	let analysis: any;
	const toolCall = response.content.find((c: any) => c.type === "toolCall" && c.name === "submit_analysis");
	if (toolCall && (toolCall as any).arguments) {
		analysis = (toolCall as any).arguments;
	} else {
		const responseText = response.content
			.filter((c: any) => c.type === "text")
			.map((c: any) => c.text)
			.join("")
			.trim();
		try {
			const jsonStr = responseText.replace(/^```json?\s*\n?/m, "").replace(/\n?```\s*$/m, "");
			analysis = JSON.parse(jsonStr);
		} catch {
			notify(`Failed to parse LLM response as JSON. Raw response:\n${responseText.slice(0, 500)}`, "error");
			return null;
		}
	}

	return {
		edits: analysis.edits ?? [],
		correctionsFound: analysis.corrections_found ?? 0,
		sessionsWithCorrections: analysis.sessions_with_corrections ?? 0,
		summary: analysis.summary ?? "",
		patternsNotAdded: analysis.patterns_not_added,
	};
}

// --- Main reflection logic ---

export async function resolveModelAuth(
	modelRegistry: any,
	model: any,
): Promise<{ ok: true; apiKey?: string; headers?: Record<string, string> } | { ok: false; error?: string }> {
	if (!modelRegistry) return { ok: false, error: "model registry unavailable" };
	// Per-request headers set on the model (e.g. X-User-ID for LLM-proxy
	// attribution/auth) are NOT returned by getApiKeyAndHeaders, which only
	// yields provider auth headers. completeSimple does not merge them either,
	// so carry them through here or the proxy rejects reflect calls (403).
	const modelHeaders: Record<string, string> | undefined = model?.headers;
	const mergeHeaders = (authHeaders?: Record<string, string>) =>
		modelHeaders || authHeaders
			? { ...(modelHeaders ?? {}), ...(authHeaders ?? {}) }
			: undefined;
	if (typeof modelRegistry.getApiKeyAndHeaders === "function") {
		const auth = await modelRegistry.getApiKeyAndHeaders(model);
		return auth?.ok
			? { ok: true, apiKey: auth.apiKey, headers: mergeHeaders(auth.headers) }
			: { ok: false, error: auth?.error };
	}
	if (typeof modelRegistry.getApiKey === "function") {
		const apiKey = await modelRegistry.getApiKey(model);
		if (!apiKey) return { ok: false, error: "No API key" };
		const merged = mergeHeaders(undefined);
		return merged ? { ok: true, apiKey, headers: merged } : { ok: true, apiKey };
	}
	return { ok: false, error: "unsupported model registry" };
}

export interface RunReflectionDeps {
	completeSimple: (model: any, request: any, options: any) => Promise<any>;
	/** Streams through the session's ModelRegistry so extension-registered providers and
	 *  models.json providers resolve through the same runtime as normal chat. */
	streamSimple?: (model: any, request: any, options: any) => Promise<any>;
	getModel: (provider: string, modelId: string) => any;
	collectTranscriptsFn?: (lookbackDays: number, maxBytes: number) => Promise<TranscriptResult>;
	collectTranscriptsFromCommandFn?: (command: string, lookbackDays: number, maxBytes: number) => Promise<TranscriptResult>;
}

export async function runReflection(
	target: ReflectTarget,
	modelRegistry: any,
	notify: NotifyFn,
	deps?: RunReflectionDeps,
	options?: ReflectionOptions,
): Promise<ReflectRun | null> {
	const targetPath = resolvePath(target.path);

	if (!fs.existsSync(targetPath)) {
		notify(`Target file not found: ${targetPath}`, "error");
		return null;
	}

	const targetContent = fs.readFileSync(targetPath, "utf-8");
	if (targetContent.length < 100) {
		notify(`Target file too small (${targetContent.length} bytes): ${targetPath}`, "error");
		return null;
	}
	const preexistingTargetChanges = hasUncommittedChanges(targetPath);
	if (preexistingTargetChanges) {
		notify(`${path.basename(targetPath)} has uncommitted manual edits; they will be committed separately before the reflect commit.`, "info");
	}

	// Collect transcripts — supports new `transcripts` array (ContextSource[]) or legacy `transcriptSource`
	let transcripts: string;
	let sessionCount = 0;
	let includedCount = 0;
	let allSessions: SessionData[] | undefined;

	if (options?.transcriptsOverride) {
		({ transcripts, sessionCount, includedCount } = options.transcriptsOverride);
		allSessions = options.transcriptsOverride.sessions;
	} else if (target.transcripts && target.transcripts.length > 0) {
		// New array-based transcript sources
		notify(`Extracting transcripts from ${target.transcripts.length} source(s) (last ${target.lookbackDays} day(s))...`, "info");
		transcripts = await collectContext(target.transcripts, target.lookbackDays);
		// Estimate session count from section headers
		const headerMatches = transcripts.match(/^###\s/gm);
		sessionCount = headerMatches?.length ?? 1;
		includedCount = sessionCount;
	} else if (target.transcriptSource?.type === "command" && target.transcriptSource.command) {
		notify(`Extracting transcripts (last ${target.lookbackDays} day(s))...`, "info");
		const fn = deps?.collectTranscriptsFromCommandFn ?? collectTranscriptsFromCommand;
		const result = await fn(
			target.transcriptSource.command,
			target.lookbackDays,
			target.maxSessionBytes,
		);
		({ transcripts, sessionCount, includedCount } = result);
		allSessions = result.sessions;
	} else {
		notify(`Extracting transcripts (last ${target.lookbackDays} day(s))...`, "info");
		const fn = deps?.collectTranscriptsFn ?? collectTranscripts;
		const result = await fn(
			target.lookbackDays,
			target.maxSessionBytes,
		);
		({ transcripts, sessionCount, includedCount } = result);
		allSessions = result.sessions;
	}

	if (!transcripts || includedCount === 0) {
		notify(`No substantive sessions found (${sessionCount} scanned). Nothing to reflect on.`, "info");
		return null;
	}

	// Use total session count from allSessions if available (includes sessions that didn't fit the budget)
	const totalSessionCount = allSessions ? allSessions.length : includedCount;
	const totalBytes = allSessions ? allSessions.reduce((sum, s) => sum + s.size, 0) : transcripts.length;
	notify(`Extracted ${totalSessionCount} sessions (${sessionCount} scanned, ${(totalBytes / 1024).toFixed(0)}KB)`, "info");

	// Dedup: skip if we already reflected on this target+sourceDate
	if (!options?.sourceDateOverride) {
		const sourceDate = new Date();
		sourceDate.setDate(sourceDate.getDate() - target.lookbackDays);
		const sourceDateStr = sourceDate.toISOString().slice(0, 10);
		const history = loadHistory();
		const alreadyRan = history.some(
			(r) => r.targetPath === targetPath && r.sourceDate === sourceDateStr,
		);
		if (alreadyRan) {
			notify(`Already reflected on ${sourceDateStr} for this target — skipping`, "info");
			return null;
		}
	}

	// Resolve model — prefer current session model over target.model config
	let model: any;
	let apiKey: string | undefined;
	let headers: Record<string, string> | undefined;
	let modelLabel: string;

	if (options?.currentModel && options?.currentModelApiKey) {
		model = options.currentModel;
		apiKey = options.currentModelApiKey;
		headers = options.currentModelHeaders;
		modelLabel = `${model.provider}/${model.id}`;
	} else {
		const [provider, modelId] = target.model.split("/", 2);
		const getModelFallback = async (provider: string, modelId: string) => {
			const fn = deps?.getModel ?? (await import("@earendil-works/pi-ai/compat")).getModel;
			return fn(provider as any, modelId as any);
		};
		// Resolve through the registry first: extension-registered and models.json providers only
		// exist there, never in the built-in compat catalog.
		model = modelRegistry?.find?.(provider, modelId);
		if (!model) {
			model = await getModelFallback(provider, modelId);
		}
		if (!model) {
			notify(`Model not found: ${target.model}`, "error");
			return null;
		}

		const auth = await resolveModelAuth(modelRegistry, model);
		if (!auth.ok) {
			notify(`No API key for model: ${target.model}${auth?.error ? ` (${auth.error})` : ''}`, "error");
			return null;
		}
		apiKey = auth.apiKey;
		headers = auth.headers;
		modelLabel = target.model;
	}

	// Collect additional context
	let context = "";
	if (target.context && target.context.length > 0) {
		notify(`Collecting context from ${target.context.length} source(s)...`, "info");
		context = await collectContext(target.context, target.lookbackDays);
		if (context) {
			notify(`Collected ${(context.length / 1024).toFixed(0)}KB of additional context`, "info");
		}
	}

	// Build batches and call LLM. Prefer the registry's streamSimple: it resolves through the
	// session's ModelRuntime, so extension-registered providers and models.json providers (and
	// their auth) work. Fall back to compat.completeSimple only on pi versions that lack it.
	const registryStreamSimple = modelRegistry?.streamSimple;
	const reasoning = target.reasoning;
	let compatModule: any = null;
	let completeFn: (model: any, request: any, options: any) => Promise<any>;
	if (deps?.completeSimple) {
		completeFn = deps.completeSimple;
	} else if (typeof registryStreamSimple === "function") {
		completeFn = async (m: any, request: any, options: any) => {
			const stream = registryStreamSimple.call(modelRegistry, m, request, options);
			return typeof stream?.result === "function" ? await stream.result() : await stream;
		};
	} else {
		compatModule = await import("@earendil-works/pi-ai/compat");
		completeFn = compatModule.completeSimple;
	}

	// Determine if we need multiple batches
	// Reserve space for target file, system prompt, tool schema, and context
	const overhead = targetContent.length + (context?.length ?? 0) + 20_000; // 20KB for prompt/tool schema
	const batchBudget = Math.max(target.maxSessionBytes - overhead, 100_000); // at least 100KB per batch
	const needsBatching = allSessions && allSessions.length > 0 && totalBytes > batchBudget;
	let allEdits: AnalysisEdit[] = [];
	let totalCorrectionsFound = 0;
	let allSummaries: string[] = [];
	let totalApplied = 0;

	if (needsBatching) {
		const batches = buildTranscriptBatches(allSessions!, batchBudget);
		notify(`Sessions exceed context budget — splitting into ${batches.length} batches`, "info");

		for (let i = 0; i < batches.length; i++) {
			const batchTranscripts = formatBatchTranscripts(batches[i], i, batches.length, totalSessionCount);
			// Re-read target content for each batch so later batches see earlier edits
			const currentContent = i === 0 ? targetContent : fs.readFileSync(targetPath, "utf-8");
			notify(`Analyzing batch ${i + 1}/${batches.length} (${batches[i].length} sessions, ${(batchTranscripts.length / 1024).toFixed(0)}KB) with ${modelLabel}...`, "info");

			let result = await analyzeTranscriptBatch(
				target, targetPath, currentContent, batchTranscripts, context,
				model, apiKey!, headers, modelLabel, notify, completeFn, [], reasoning,
			);

			if (!result) continue;

			const firstAttempt = result.edits.length > 0 ? applyEdits(currentContent, result.edits) : undefined;
			if (firstAttempt && firstAttempt.applied === 0) {
				notify(`Batch ${i + 1}: retrying ${result.edits.length} edit(s) with exact target-file anchors.`, "warning");
				const retry = await analyzeTranscriptBatch(
					target, targetPath, currentContent, batchTranscripts, context,
					model, apiKey!, headers, modelLabel, notify, completeFn, firstAttempt.skipped, reasoning,
				);
				if (retry) result = retry;
			}

			allEdits.push(...result.edits);
			totalCorrectionsFound += result.correctionsFound;
			if (result.summary) allSummaries.push(result.summary);

			// Apply this batch's edits immediately so the next batch sees the updated file
			if (result.edits.length > 0) {
				const currentForApply = fs.readFileSync(targetPath, "utf-8");
				const { result: updated, applied } = applyEdits(currentForApply, result.edits);
				if (applied > 0) {
					// Backup before first edit
					if (i === 0) {
						const bkDir = resolvePath(target.backupDir);
						fs.mkdirSync(bkDir, { recursive: true });
						const bkPath = path.join(bkDir, `${path.basename(targetPath, ".md")}_${formatTimestamp()}.md`);
						fs.copyFileSync(targetPath, bkPath);
					}
					fs.writeFileSync(targetPath, updated, "utf-8");
					totalApplied += applied;
					notify(`Batch ${i + 1}: applied ${applied} edit(s)`, "info");
				}
			}
		}
	} else {
		notify(`Analyzing with ${modelLabel}...`, "info");
		let result = await analyzeTranscriptBatch(
			target, targetPath, targetContent, transcripts, context,
			model, apiKey!, headers, modelLabel, notify, completeFn, [], reasoning,
		);
		if (!result) return null;

		// A model can still paraphrase an anchor despite the prompt. Retry once with
		// the rejected anchors and the original target instead of silently losing a
		// valid reflection opportunity. applyEdits remains exact and safe.
		const firstAttempt = result.edits.length > 0 ? applyEdits(targetContent, result.edits) : undefined;
		if (firstAttempt && firstAttempt.applied === 0) {
			notify(`Retrying ${result.edits.length} edit(s) with exact target-file anchors.`, "warning");
			const retry = await analyzeTranscriptBatch(
				target, targetPath, targetContent, transcripts, context,
				model, apiKey!, headers, modelLabel, notify, completeFn, firstAttempt.skipped, reasoning,
			);
			if (retry) result = retry;
		}
		allEdits = result.edits;
		totalCorrectionsFound = result.correctionsFound;
		if (result.summary) allSummaries.push(result.summary);
	}

	const edits = allEdits;
	const correctionsFound = totalCorrectionsFound;
	const correctionRate = totalSessionCount > 0 ? correctionsFound / totalSessionCount : 0;

	// sourceDate = the date of sessions being analyzed, not when reflect ran
	let sourceDateStr: string;
	if (options?.sourceDateOverride) {
		sourceDateStr = options.sourceDateOverride;
	} else {
		const sourceDate = new Date();
		sourceDate.setDate(sourceDate.getDate() - target.lookbackDays);
		sourceDateStr = sourceDate.toISOString().slice(0, 10);
	}

	const combinedSummary = allSummaries.join(" ") || `${edits.length} edits from ${totalSessionCount} sessions.`;

	if (edits.length === 0) {
		notify(`No edits needed. ${combinedSummary}`, "info");
		return {
			timestamp: new Date().toISOString(),
			targetPath,
			sessionsAnalyzed: totalSessionCount,
			correctionsFound,
			editsApplied: 0,
			summary: combinedSummary,
			diffLines: 0,
			correctionRate,
			edits: [],
			sourceDate: sourceDateStr,
			fileSize: computeFileMetrics(fs.readFileSync(targetPath, "utf-8")),
		};
	}

	// In dryRun mode, skip applying edits — just record the analysis
	if (options?.dryRun) {
		const editRecords: EditRecord[] = edits
			.filter((e: any) => e.section && e.reason)
			.map((e: any) => ({
				type: e.type ?? "add",
				section: e.section,
				reason: e.reason,
			}));

		notify(`[dry run] ${combinedSummary}`, "info");

		return {
			timestamp: new Date().toISOString(),
			targetPath,
			sessionsAnalyzed: totalSessionCount,
			correctionsFound,
			editsApplied: 0,
			summary: combinedSummary,
			diffLines: 0,
			correctionRate,
			edits: editRecords,
			sourceDate: sourceDateStr,
			fileSize: computeFileMetrics(fs.readFileSync(targetPath, "utf-8")),
		};
	}

	// Apply edits
	const backupDir = resolvePath(target.backupDir);

	if (needsBatching) {
		// Batched: edits were already applied inline in the loop above and their
		// real applied counts were accumulated in totalApplied there.
	} else {
		// Single batch — backup and apply
		fs.mkdirSync(backupDir, { recursive: true });
		const backupPath = path.join(backupDir, `${path.basename(targetPath, ".md")}_${formatTimestamp()}.md`);
		fs.copyFileSync(targetPath, backupPath);

		const { result, applied, skipped } = applyEdits(targetContent, edits);

		if (applied === 0) {
			notify(`All ${edits.length} edits failed to apply. Skipped: ${skipped.join("; ")}`, "warning");
			try { fs.unlinkSync(backupPath); } catch {}
			return null;
		}

		if (result.length < targetContent.length * 0.5) {
			notify(`Result is suspiciously small (${result.length} vs ${targetContent.length} bytes). Aborting.`, "error");
			return null;
		}

		fs.writeFileSync(targetPath, result, "utf-8");
		totalApplied = applied;

		if (skipped.length > 0) {
			notify(`Applied ${applied}/${edits.length} edits (${skipped.length} skipped). Backup: ${backupPath}`, "warning");
		} else {
			notify(`Applied ${applied} edit(s). Backup: ${backupPath}`, "info");
		}
	}

	// Compute final diff
	const finalContent = fs.readFileSync(targetPath, "utf-8");
	const diffLines = countChangedLines(targetContent, finalContent);

	notify(combinedSummary, "info");

	// Git commit — only the target file, so unrelated work in the repo is untouched.
	try {
		const realPath = fs.realpathSync(targetPath);
		const repoDir = path.dirname(realPath);
		if (fs.existsSync(path.join(repoDir, ".git"))) {
			const rel = path.basename(realPath);
			if (preexistingTargetChanges) {
				// Manual edits were sitting uncommitted before reflection ran. Commit them
				// on their own so they are visible in history instead of being folded into
				// the reflect commit.
				fs.writeFileSync(targetPath, targetContent, "utf-8");
				execFileSync("git", ["add", "--", rel], { cwd: repoDir, stdio: "ignore", timeout: 5000 });
				execFileSync("git", ["commit", "-m", `reflect: preserve manual edits to ${rel} made before reflection`, "--no-verify"], { cwd: repoDir, stdio: "ignore", timeout: 5000 });
				fs.writeFileSync(targetPath, finalContent, "utf-8");
			}
			execFileSync("git", ["add", "--", rel], { cwd: repoDir, stdio: "ignore", timeout: 5000 });
			execFileSync("git", ["commit", "-m", `reflect: ${rel} — ${totalApplied} edits from ${totalSessionCount} sessions`, "--no-verify"], { cwd: repoDir, stdio: "ignore", timeout: 5000 });
			notify(`Committed ${rel} to ${path.basename(repoDir)}`, "info");
		}
	} catch {}

	const editRecords: EditRecord[] = edits
		.filter((e: any) => e.section && e.reason)
		.map((e: any) => ({ type: e.type ?? "add", section: e.section, reason: e.reason }));

	return {
		timestamp: new Date().toISOString(),
		targetPath,
		sessionsAnalyzed: totalSessionCount,
		correctionsFound,
		editsApplied: totalApplied,
		summary: combinedSummary,
		diffLines,
		correctionRate,
		edits: editRecords,
		sourceDate: sourceDateStr,
		fileSize: computeFileMetrics(fs.readFileSync(targetPath, "utf-8")),
	};
}

// Re-export path constants for the extension entry point
export { CONFIG_FILE, CONFIG_DIR, SESSIONS_DIR, DEFAULT_BACKUP_DIR, HISTORY_FILE, HOME };
