import { mkdir, readFile, readdir, rename, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { URL, fileURLToPath } from "node:url";
import { defineTool } from "@deepseek-ai/dsh-tools";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, openSync, readFileSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { setTimeout as setTimeout$1 } from "node:timers/promises";
// src/board-core.ts
/**
* Core kanban domain: a workspace-scoped KANBAN.json file with card CRUD.
*
* Shared by the model-facing tools (src/index.ts) and the webServer route that
* backs the Web board page (also src/index.ts). The file lives at the workspace
* root so it is git-trackable, human-editable, and survives session switches.
*
* The board shape is deliberately minimal: one flat card list with a three-state
* status. No columns to configure, no per-card nesting — the workspace owns one
* board, and a "plan" is expressed as a tag or a group of cards.
*/
/** The single git-trackable board filename at the workspace root. */
const KANBAN_FILE = "KANBAN.json";
const BOARD_STATUSES = [
	"todo",
	"in_progress",
	"done"
];
/** The resolved board file path for one workspace. */
function boardPath(cwd) {
	if (!isAbsolute(cwd)) throw new TypeError(`kanban: workspace must be an absolute path, got ${JSON.stringify(cwd)}`);
	return join(cwd, KANBAN_FILE);
}
/** Empty board document. */
function emptyBoard() {
	return {
		version: 1,
		cards: []
	};
}
/** Whether a parsed KANBAN.json value is structurally a {@link BoardData}. */
function isBoardData(value) {
	if (typeof value !== "object" || value === null) return false;
	const board = value;
	if (board.version !== 1 || !Array.isArray(board.cards)) return false;
	return board.cards.every(isBoardCard);
}
/** Whether a parsed value is structurally a {@link BoardCard}. */
function isBoardCard(value) {
	if (typeof value !== "object" || value === null) return false;
	const card = value;
	if (typeof card.id !== "string" || card.id === "") return false;
	if (typeof card.title !== "string" || card.title.trim() === "") return false;
	if (!BOARD_STATUSES.includes(card.status)) return false;
	if (!Array.isArray(card.tags) || !card.tags.every((tag) => typeof tag === "string")) return false;
	if (typeof card.createdAt !== "number" || typeof card.updatedAt !== "number") return false;
	if (card.description !== void 0 && typeof card.description !== "string") return false;
	if (card.summary !== void 0 && typeof card.summary !== "string") return false;
	if (card.rationale !== void 0 && typeof card.rationale !== "string") return false;
	if (card.rejected !== void 0 && typeof card.rejected !== "string") return false;
	return card.sourceSessionId === void 0 || typeof card.sourceSessionId === "string";
}
/**
* One card as a single model-visible render line. The id must lead the line:
* `output.render` is the only content a tool result exposes to the model, so an
* id present only in the canonical value is unreachable (board_update would be
* uncallable without shelling out to read KANBAN.json).
* @param card - the card to render.
* @returns the line, with tags and missing-field flags.
*/
function renderCardLine(card) {
	const missing = missingCardFields(card);
	const mark = missing.length > 0 ? ` ⚠️缺:${missing.map((field) => CARD_FIELD_LABELS[field]).join(",")}` : "";
	return `- [${card.status}] ${card.id} ${card.title}${card.tags.length > 0 ? ` ${card.tags.map((tag) => `#${tag}`).join(" ")}` : ""}${mark}`;
}
/**
* Short labels for the what/why/rejected fields, used by model-visible render
* (tool output, `/kanban` command, session-start snapshot). Chinese matches
* the Web board page's zh copy for the three fields.
*/
const CARD_FIELD_LABELS = {
	summary: "做了什么",
	rationale: "为什么",
	rejected: "放弃了什么"
};
/**
* Which of the three what/why/rejected fields a card is missing under the
* card-completeness discipline:
*   - every card must carry rationale (why it exists and why now) — a
*     title-only card is incomplete;
*   - a done card must be self-explanatory for the next session: summary +
*     rationale + rejected all present.
* Open cards may legitimately lack summary (nothing done yet) and rejected
* (no alternative decision made yet), so only rationale is required while
* open. Returns missing field names in fixed order (rationale, summary,
* rejected). Shared by the tool render, the session-start snapshot, and the
* completeness audit so every surface applies the same rule.
*/
function missingCardFields(card) {
	const missing = [];
	if (card.rationale === void 0 || card.rationale.trim() === "") missing.push("rationale");
	if (card.status === "done") {
		if (card.summary === void 0 || card.summary.trim() === "") missing.push("summary");
		if (card.rejected === void 0 || card.rejected.trim() === "") missing.push("rejected");
	}
	return missing;
}
/**
* Parse a timestamp field that may have been written as a string (ISO 8601 etc.)
* into epoch milliseconds. Numbers pass through; unparseable values stay undefined
* so {@link isBoardCard} still rejects them (fail-closed).
* @param value - a card's `createdAt`/`updatedAt` candidate.
* @returns epoch ms when the value is a finite number or a parseable date string, otherwise `undefined`.
*/
function epochOf(value) {
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value !== "string" || value.trim() === "") return void 0;
	const parsed = Date.parse(value);
	return Number.isFinite(parsed) ? parsed : void 0;
}
/**
* Normalize timestamp fields a hand-edited or migrated KANBAN.json may carry as
* strings. **Only** `createdAt`/`updatedAt` are touched: one such card used to reject
* the whole board (2026-11-28, workspace "Structo"), because {@link isBoardData}
* requires numbers for every card. Every other shape violation still fails loud.
* Works for both `{ version, cards }` and `{ version, archived }` documents.
* @param value - the parsed JSON value.
* @returns the same document with parseable timestamp strings replaced by epoch ms.
*/
function normalizeBoardTimestamps(value) {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return value;
	const doc = { ...value };
	const normalizeCard = (card) => {
		if (typeof card !== "object" || card === null || Array.isArray(card)) return card;
		const record = card;
		const createdAt = epochOf(record.createdAt);
		const updatedAt = epochOf(record.updatedAt);
		if (createdAt === void 0 && updatedAt === void 0) return card;
		return {
			...record,
			...createdAt === void 0 ? {} : { createdAt },
			...updatedAt === void 0 ? {} : { updatedAt }
		};
	};
	if (Array.isArray(doc.cards)) doc.cards = doc.cards.map(normalizeCard);
	if (Array.isArray(doc.archived)) doc.archived = doc.archived.map(normalizeCard);
	return doc;
}
/**
* Read the board document for one workspace. A missing file yields the empty
* board; a structurally invalid document throws (never silently repaired, so a
* hand-edited KANBAN.json that breaks shape fails loud instead of losing data).
* @param cwd - absolute workspace root.
* @returns the parsed board document.
*/
async function readBoard(cwd) {
	const path = boardPath(cwd);
	let raw;
	try {
		raw = await readFile(path, "utf8");
	} catch (error) {
		if (error.code === "ENOENT") return emptyBoard();
		throw error;
	}
	let parsed;
	try {
		parsed = normalizeBoardTimestamps(JSON.parse(raw));
	} catch (error) {
		throw new Error(`kanban: ${path} is not valid JSON: ${error.message}`);
	}
	if (!isBoardData(parsed)) throw new Error(`kanban: ${path} does not match the KANBAN.json shape (expected { version: 1, cards: [...] })`);
	return parsed;
}
/**
* Synchronous read for prompt-assembly-time use (systemPrompt.context text is
* a sync `(context) => string`). Same semantics as {@link readBoard}: a missing
* file yields the empty board; a structurally invalid document throws.
* @param cwd - absolute workspace root.
* @returns the parsed board document.
*/
function readBoardSync(cwd) {
	const path = boardPath(cwd);
	let raw;
	try {
		raw = readFileSync(path, "utf8");
	} catch (error) {
		if (error.code === "ENOENT") return emptyBoard();
		throw error;
	}
	let parsed;
	try {
		parsed = normalizeBoardTimestamps(JSON.parse(raw));
	} catch (error) {
		throw new Error(`kanban: ${path} is not valid JSON: ${error.message}`);
	}
	if (!isBoardData(parsed)) throw new Error(`kanban: ${path} does not match the KANBAN.json shape (expected { version: 1, cards: [...] })`);
	return parsed;
}
/**
* Atomically write one JSON document (temp file + rename). Shared by the live
* board and the archive: both are read-modify-write files under the workspace,
* and a torn write would lose the other writer's change.
*/
async function writeJsonAtomic(path, value, fence) {
	await mkdir(dirname(path), { recursive: true });
	const tmp = `${path}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`;
	await writeFile(tmp, JSON.stringify(value, null, 2) + "\n", "utf8");
	try {
		fence?.();
		await renameWithRetry(tmp, path);
	} catch (error) {
		try {
			await unlink(tmp);
		} catch {}
		throw error;
	}
}
/** Atomically write the board document (tmp + rename). */
async function writeBoard(cwd, board) {
	await writeJsonAtomic(boardPath(cwd), board, () => fenceBoardLock(cwd));
}
/**
* Rename with bounded retry for Windows: the board page polls KANBAN.json and
* can hold a read handle for a few milliseconds; `rename()` over a file that
* is momentarily open fails with EPERM there. Retry with short backoff before
* giving up; POSIX targets rename on the first attempt.
*/
async function renameWithRetry(tmp, path, attempts = 5) {
	for (let attempt = 0;; attempt++) try {
		await rename(tmp, path);
		return;
	} catch (error) {
		if (error.code !== "EPERM" || attempt >= attempts - 1) throw error;
		await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
	}
}
/** The archive document path under .agents/notes (git-trackable). */
function archivePath(cwd) {
	if (!isAbsolute(cwd)) throw new TypeError(`kanban: workspace must be an absolute path, got ${JSON.stringify(cwd)}`);
	return join(cwd, ".agents", "notes", "archive.json");
}
/**
* Archive done cards beyond {@link MAX_DONE_CARDS}: the oldest done cards
* (by createdAt) are appended to `.agents/notes/archive.json` and removed from
* the live board. Returns how many were archived (0 when none). Callers must
* write the (mutated) board after this.
*/
async function archiveExcessDone(cwd, board) {
	const done = board.cards.filter((card) => card.status === "done");
	if (done.length <= 100) return {
		count: 0,
		path: archivePath(cwd)
	};
	const excess = done.length - 100;
	const toArchive = [...done].sort((a, b) => a.createdAt - b.createdAt).slice(0, excess);
	const ids = new Set(toArchive.map((card) => card.id));
	board.cards = board.cards.filter((card) => !ids.has(card.id));
	const path = archivePath(cwd);
	const existing = (await readArchiveDocument(cwd)).archived;
	const known = new Set(existing.map((card) => card.id));
	const appended = toArchive.filter((card) => !known.has(card.id));
	existing.push(...appended);
	await writeJsonAtomic(path, {
		version: 1,
		archived: existing
	}, () => fenceBoardLock(cwd));
	return {
		count: appended.length,
		path
	};
}
/**
* Read and validate the archive document. A missing file yields an empty
* archive; invalid JSON or an unrecognized shape throws instead of being
* repaired — the archive is user data, and silently rewriting a file we did
* not understand is how cards get lost.
*
* Timestamps are normalized exactly like the live board's (parseable ISO
* strings become epoch ms; every other shape violation still fails closed).
* @param cwd - absolute workspace root.
* @returns the archive document.
*/
async function readArchiveDocument(cwd) {
	const path = archivePath(cwd);
	let raw;
	try {
		raw = await readFile(path, "utf8");
	} catch (error) {
		if (error.code === "ENOENT") return {
			version: 1,
			archived: []
		};
		throw error;
	}
	let parsed;
	try {
		parsed = normalizeBoardTimestamps(JSON.parse(raw));
	} catch (error) {
		throw new Error(`kanban: archive ${path} is not valid JSON (${error.message}); refusing to overwrite it`);
	}
	const archive = parsed;
	if (typeof parsed !== "object" || parsed === null || archive.version !== 1 || !Array.isArray(archive.archived) || !archive.archived.every(isBoardCard)) throw new Error(`kanban: archive ${path} is not a recognized {version:1, archived:[…]} document; refusing to overwrite it`);
	return {
		version: 1,
		archived: archive.archived
	};
}
/** Build a detached {@link ArchiveView} from a document. */
function archiveViewOf(cwd, archive) {
	return {
		path: archivePath(cwd),
		archived: archive.archived,
		count: archive.archived.length
	};
}
/**
* Read one workspace's archive (done cards moved out of the live board).
* A missing file yields the empty view; a broken document fails loud and is
* never rewritten.
*
* Reads do not take the board lock: every writer commits with an atomic
* temp-file + rename, so a reader always sees one complete document.
* @param cwd - absolute workspace root.
* @returns the archive view.
*/
async function readArchive(cwd) {
	return archiveViewOf(cwd, await readArchiveDocument(cwd));
}
/** The editable keys of an archive card; every other key is rejected. */
const ARCHIVED_CARD_FIELDS = [
	"title",
	"description",
	"summary",
	"rationale",
	"rejected",
	"tags"
];
/**
* Validate an archive edit before any file work. `status`, `id`, `createdAt`
* and `updatedAt` are structurally out of reach: an archived card is read-only
* history except for its prose and tags, and `updatedAt` is the edit stamp the
* mutation writes itself. Unknown keys are rejected too (with a specific error
* for the forbidden ones) so a caller that meant to change status gets a loud
* error instead of a no-op.
*/
function assertArchivedCardInput(input) {
	if (typeof input !== "object" || input === null || Array.isArray(input)) throw new TypeError("kanban: archived card update requires a field object");
	const record = input;
	for (const key of Object.keys(record)) {
		if (ARCHIVED_CARD_FIELDS.includes(key)) continue;
		if (key === "status" || key === "id" || key === "createdAt" || key === "updatedAt") throw new TypeError(`kanban: archived card update cannot change ${key}`);
		throw new TypeError(`kanban: archived card update does not accept field ${JSON.stringify(key)}`);
	}
	if (record.title !== void 0 && typeof record.title !== "string") throw new TypeError("kanban: archived card title must be a string");
	for (const field of [
		"description",
		"summary",
		"rationale",
		"rejected"
	]) if (record[field] !== void 0 && typeof record[field] !== "string") throw new TypeError(`kanban: archived card ${field} must be a string`);
	if (record.tags !== void 0 && (!Array.isArray(record.tags) || record.tags.some((tag) => typeof tag !== "string"))) throw new TypeError("kanban: tags must be an array of strings");
	if (input.title !== void 0 && input.title.trim() === "") throw new TypeError("kanban: archived card title must be a non-empty string");
}
/**
* Edit one archived card in place: title, description, summary, rationale,
* rejected and tags only. `status`, `id` and `createdAt` are immutable (the
* card stays the done-history record it was), `updatedAt` is bumped, and every
* other archived card is kept exactly as it was.
*
* The write takes the SAME advisory lock as the live board
* (`KANBAN.json.lock` — one workspace, one mutation at a time) and commits with
* a temp-file + rename. It does NOT call {@link archiveExcessDone}: editing the
* archive must never move cards between the board and the archive, and it never
* removes a card.
* @param cwd - absolute workspace root.
* @param id - exact archived card id.
* @param input - the editable fields.
* @returns the fresh archive view plus the updated card.
*/
async function updateArchivedCard(cwd, id, input) {
	if (id === "" || id.trim() !== id) throw new TypeError("kanban: archived card id must be a non-empty, untrimmed string");
	assertArchivedCardInput(input);
	if (input.title === void 0 && input.description === void 0 && input.summary === void 0 && input.rationale === void 0 && input.rejected === void 0 && input.tags === void 0) throw new TypeError("kanban: archived card update requires at least one field");
	return await withBoardLock(cwd, async () => {
		const archive = await readArchiveDocument(cwd);
		const card = archive.archived.find((candidate) => candidate.id === id);
		if (card === void 0) throw new Error(`kanban: no archived card with id ${JSON.stringify(id)}`);
		if (input.title !== void 0) card.title = input.title.trim();
		for (const field of [
			"description",
			"summary",
			"rationale",
			"rejected"
		]) {
			const value = input[field];
			if (value === void 0) continue;
			const trimmed = value.trim();
			if (trimmed === "") delete card[field];
			else card[field] = trimmed;
		}
		if (input.tags !== void 0) card.tags = normalizeTags(input.tags);
		card.updatedAt = Date.now();
		await writeJsonAtomic(archivePath(cwd), archive, () => fenceBoardLock(cwd));
		return {
			view: archiveViewOf(cwd, archive),
			card
		};
	});
}
/** Build a detached {@link BoardView} from a document. */
function viewOf$1(cwd, board, archived) {
	const counts = {
		todo: 0,
		inProgress: 0,
		done: 0
	};
	for (const card of board.cards) if (card.status === "todo") counts.todo += 1;
	else if (card.status === "in_progress") counts.inProgress += 1;
	else counts.done += 1;
	return {
		path: boardPath(cwd),
		cards: board.cards,
		counts,
		...archived !== void 0 && archived.count > 0 ? { archived } : {}
	};
}
/** Path of the advisory lock guarding one board's read-modify-write. */
function boardLockPath(cwd) {
	return `${boardPath(cwd)}.lock`;
}
/** How long a writer waits for a live holder before failing loudly. */
const BOARD_LOCK_WAIT_MS = 1e4;
/** Retry interval while another live writer holds the lock. */
const BOARD_LOCK_RETRY_MS = 25;
/** Age after which a lock written on another host (unverifiable pid) is stale. */
const BOARD_LOCK_REMOTE_STALE_MS = 12e4;
/** Age after which an unreadable/legacy lock file is treated as stale. */
const BOARD_LOCK_UNREADABLE_STALE_MS = 15e3;
/** Heartbeat interval: keeps mtime fresh for the cross-host age fallback. */
const BOARD_LOCK_HEARTBEAT_MS = 2e3;
/** Lock paths currently held BY THIS PROCESS → their token. */
const heldBoardLocks = /* @__PURE__ */ new Map();
/** Read and validate a lock file; undefined when unreadable/legacy/corrupt. */
function readBoardLockInfo(lock) {
	try {
		const parsed = JSON.parse(readFileSync(lock, "utf8"));
		if (typeof parsed.token !== "string" || parsed.token === "") return void 0;
		if (typeof parsed.pid !== "number" || !Number.isInteger(parsed.pid)) return void 0;
		if (typeof parsed.host !== "string") return void 0;
		return {
			token: parsed.token,
			pid: parsed.pid,
			host: parsed.host,
			acquiredAt: typeof parsed.acquiredAt === "number" ? parsed.acquiredAt : 0
		};
	} catch {
		return;
	}
}
/** Whether a same-host pid still exists (EPERM counts as alive). */
function pidAlive(pid) {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return error.code === "EPERM";
	}
}
/** Age of the lock file in ms, or undefined when it cannot be stat-ed. */
function boardLockAgeMs(lock) {
	try {
		return Date.now() - statSync(lock).mtimeMs;
	} catch {
		return;
	}
}
/**
* Decide whether a lock may be taken over:
*  - same host: the recorded pid must be gone (a suspended/GC-paused live
*    holder keeps its pid, so its lock is never stolen);
*  - other/unreadable host: age-based fallback (no cross-host liveness probe).
*/
function isBoardLockStale(lock, info, age) {
	if (info === void 0 || info.host !== hostname()) return age !== void 0 && age > (info === void 0 ? BOARD_LOCK_UNREADABLE_STALE_MS : BOARD_LOCK_REMOTE_STALE_MS);
	if (info.pid === process.pid) {
		if (heldBoardLocks.get(lock) === info.token) return false;
		return true;
	}
	return !pidAlive(info.pid);
}
/**
* Break a stale lock without ever unlinking a live holder's lock: move the
* candidate aside, verify the moved inode still carries the token we judged
* stale, then delete it. A racing takeover restores the file if the token
* changed between the decision and the rename.
*/
async function takeOverBoardLock(lock, expected) {
	const moved = `${lock}.stale-${randomUUID()}`;
	try {
		await rename(lock, moved);
	} catch (error) {
		if (error.code === "ENOENT") return;
		throw error;
	}
	const observed = readBoardLockInfo(moved);
	if (!(expected === void 0 ? observed === void 0 : observed?.token === expected.token)) {
		try {
			await rename(moved, lock);
		} catch {}
		return;
	}
	try {
		await unlink(moved);
	} catch {}
}
/**
* Acquire the advisory board lock (`KANBAN.json.lock`, created with O_EXCL).
* Multiple sessions/agents share one KANBAN.json; without this a read-modify-write
* pair can lose an update (each writer reads the same snapshot, last rename wins).
* Ownership is token-checked: release only removes the file this acquisition
* created, and a live holder is never treated as stale (a dead same-host pid is
* the takeover signal; cross-host locks fall back to age).
* @param cwd - absolute workspace root.
* @returns the release function (idempotent, ownership-checked).
*/
async function acquireBoardLock(cwd) {
	const lock = boardLockPath(cwd);
	const token = randomUUID();
	const deadline = Date.now() + BOARD_LOCK_WAIT_MS;
	for (;;) try {
		const fd = openSync(lock, "wx");
		try {
			const info = {
				token,
				pid: process.pid,
				host: hostname(),
				acquiredAt: Date.now()
			};
			writeFileSync(fd, JSON.stringify(info), "utf8");
		} finally {
			closeSync(fd);
		}
		heldBoardLocks.set(lock, token);
		const heartbeat = setInterval(() => {
			try {
				const now = /* @__PURE__ */ new Date();
				utimesSync(lock, now, now);
			} catch {}
		}, BOARD_LOCK_HEARTBEAT_MS);
		heartbeat.unref?.();
		return () => {
			clearInterval(heartbeat);
			releaseBoardLock(lock, token);
			if (heldBoardLocks.get(lock) === token) heldBoardLocks.delete(lock);
		};
	} catch (error) {
		if (error.code !== "EEXIST") throw error;
		const info = readBoardLockInfo(lock);
		if (isBoardLockStale(lock, info, boardLockAgeMs(lock))) {
			await takeOverBoardLock(lock, info);
			continue;
		}
		if (Date.now() > deadline) {
			const holder = info === void 0 ? "an unreadable lock file" : `pid ${info.pid} on ${info.host}`;
			throw new Error(`kanban: board is locked by ${holder} (${lock}); retry the operation`);
		}
		await setTimeout$1(BOARD_LOCK_RETRY_MS);
	}
}
/** Remove the lock only when this acquisition still owns it. */
function releaseBoardLock(lock, token) {
	if (readBoardLockInfo(lock)?.token !== token) return;
	try {
		unlinkSync(lock);
	} catch {}
}
/**
* Raised when this writer's lock was taken over before its commit.
*
* Cross-host takeover can only judge staleness by mtime, so a writer suspended
* longer than {@link BOARD_LOCK_REMOTE_STALE_MS} (VM pause, SIGSTOP, event-loop
* stall, forward clock jump) can wake up after another writer legitimately
* acquired the lock. Without a fence its stale snapshot would be renamed over
* the newer commit (lost update). Callers see this error instead; nothing was
* written and the operation can be retried.
*/
var BoardLockStolenError = class extends Error {
	constructor(cwd) {
		super(`kanban: the board lock for ${boardPath(cwd)} was taken over before this write committed; refusing to overwrite a newer board — retry the operation`);
		this.name = "BoardLockStolenError";
	}
};
/**
* Fence one commit on the lock this process acquired: re-read the lock file
* immediately before the rename and throw {@link BoardLockStolenError} when it
* no longer carries this writer's token. A write made without a lock held
* (direct {@link archiveExcessDone} use) is not fenced.
*
* This cannot make an advisory file lock atomic — a takeover that lands
* between the read below and the rename still wins — but it closes the missed
* wake-up window that would otherwise let a suspended writer overwrite a newer
* commit. The lock token doubles as the fencing token; no new file format is
* needed.
*/
function fenceBoardLock(cwd) {
	const lock = boardLockPath(cwd);
	const token = heldBoardLocks.get(lock);
	if (token === void 0) return;
	if (readBoardLockInfo(lock)?.token !== token) throw new BoardLockStolenError(cwd);
}
/**
* Run one board mutation under the advisory lock.
* @param cwd - absolute workspace root.
* @param fn - read → mutate → write body; must not call another locked mutation.
* @returns the body's result.
*/
async function withBoardLock(cwd, fn) {
	const release = await acquireBoardLock(cwd);
	try {
		return await fn();
	} finally {
		release();
	}
}
/** Normalize an optional tag list: trim, drop empties, dedupe. */
function normalizeTags(tags) {
	if (tags === void 0) return [];
	const seen = /* @__PURE__ */ new Set();
	for (const tag of tags) {
		const trimmed = tag.trim();
		if (trimmed !== "") seen.add(trimmed);
	}
	return [...seen];
}
/** Include a non-empty optional text field in a card object; empty clears it. */
function optionalText(target, field, value) {
	if (value === void 0) return;
	const trimmed = value.trim();
	if (trimmed === "") delete target[field];
	else target[field] = trimmed;
}
/** Add one card and return the fresh board view. */
async function addCard(cwd, input) {
	const title = input.title.trim();
	if (title === "") throw new TypeError("kanban: card title must be a non-empty string");
	if (input.status !== void 0 && !BOARD_STATUSES.includes(input.status)) throw new TypeError(`kanban: invalid status ${JSON.stringify(input.status)}`);
	return await withBoardLock(cwd, async () => {
		const board = await readBoard(cwd);
		const now = Date.now();
		const fields = {};
		optionalText(fields, "description", input.description);
		optionalText(fields, "summary", input.summary);
		optionalText(fields, "rationale", input.rationale);
		optionalText(fields, "rejected", input.rejected);
		const card = {
			id: `card-${randomUUID()}`,
			title,
			...fields,
			...input.sourceSessionId !== void 0 && input.sourceSessionId !== "" ? { sourceSessionId: input.sourceSessionId } : {},
			status: input.status ?? "todo",
			tags: normalizeTags(input.tags),
			createdAt: now,
			updatedAt: now
		};
		board.cards.push(card);
		const archived = await archiveExcessDone(cwd, board);
		await writeBoard(cwd, board);
		return {
			view: viewOf$1(cwd, board, archived),
			card
		};
	});
}
/** Update one card in place and return the fresh board view. */
async function updateCard(cwd, id, input) {
	if (id === "" || id.trim() !== id) throw new TypeError("kanban: card id must be a non-empty, untrimmed string");
	if (input.title !== void 0 && input.title.trim() === "") throw new TypeError("kanban: card title must be a non-empty string");
	if (input.status !== void 0 && !BOARD_STATUSES.includes(input.status)) throw new TypeError(`kanban: invalid status ${JSON.stringify(input.status)}`);
	if (input.title === void 0 && input.description === void 0 && input.summary === void 0 && input.rationale === void 0 && input.rejected === void 0 && input.status === void 0 && input.tags === void 0) throw new TypeError("kanban: card update requires at least one field");
	return await withBoardLock(cwd, async () => {
		const board = await readBoard(cwd);
		const card = board.cards.find((candidate) => candidate.id === id);
		if (card === void 0) throw new Error(`kanban: no card with id ${JSON.stringify(id)}`);
		if (input.title !== void 0) card.title = input.title.trim();
		if (input.description !== void 0) {
			const v = input.description.trim();
			if (v === "") delete card.description;
			else card.description = v;
		}
		if (input.summary !== void 0) {
			const v = input.summary.trim();
			if (v === "") delete card.summary;
			else card.summary = v;
		}
		if (input.rationale !== void 0) {
			const v = input.rationale.trim();
			if (v === "") delete card.rationale;
			else card.rationale = v;
		}
		if (input.rejected !== void 0) {
			const v = input.rejected.trim();
			if (v === "") delete card.rejected;
			else card.rejected = v;
		}
		if (input.status !== void 0) card.status = input.status;
		if (input.tags !== void 0) card.tags = normalizeTags(input.tags);
		card.updatedAt = Date.now();
		const archived = await archiveExcessDone(cwd, board);
		await writeBoard(cwd, board);
		return {
			view: viewOf$1(cwd, board, archived),
			card
		};
	});
}
/** Remove one card and return the fresh board view. */
async function removeCard(cwd, id) {
	if (id === "" || id.trim() !== id) throw new TypeError("kanban: card id must be a non-empty, untrimmed string");
	return await withBoardLock(cwd, async () => {
		const board = await readBoard(cwd);
		const index = board.cards.findIndex((card) => card.id === id);
		if (index < 0) throw new Error(`kanban: no card with id ${JSON.stringify(id)}`);
		board.cards.splice(index, 1);
		const archived = await archiveExcessDone(cwd, board);
		await writeBoard(cwd, board);
		return {
			view: viewOf$1(cwd, board, archived),
			removedId: id
		};
	});
}
// src/skill-sync.ts
/**
* kanban-use skill copy installer (host half) — the FALLBACK delivery path.
*
* Preferred path (DSH ≥ 0.1.6, i.e. when `ctx.skills` exists): src/skill-register.ts
* serves the skill out of the installed package, so the skill version always
* equals the plugin version and no per-machine copy is needed. This module is
* used only when that service is absent (older shells, or a profile without the
* skill packages): the skill ships inside the npm package (files:
* skills/kanban-use/SKILL.md), so `dsh plugin add/update dsh-kanban` puts the
* file on disk automatically — but ~/.agents/skills is a per-machine local asset
* that npm does NOT touch, so the plugin makes sure it is present there too.
*
* Sync policy (four states, driven by the `skill-version` fingerprint in the
* SKILL.md frontmatter — bump it whenever the skill CONTENT changes):
*
*   - target missing                      → copy the shipped SKILL.md in
*   - target identical to package copy    → no-op (fast path, every start)
*   - target has the SAME (or HIGHER)
*     skill-version but differs in content → KEEP the local file and warn —
*     that is a user edit of the current version (never clobber edits)
*   - target has an OLDER/DIFFERENT (or
*     absent pre-fingerprint) version      → sync the shipped copy over it —
*     that is stale package content from a previous install, NOT a user edit
*
* Copy-based (NOT symlink): pnpm lays out node_modules/.pnpm/<pkg>@<version>
* per version, so a symlink into the package would break on the next update;
* content copy + version check self-heals across updates via the restart
* that plugin installs require anyway. The check runs at plugin load only
* (once per dsh web start), never per request.
*
* The manual dev command remains `pnpm install:skill` (repo checkout) or
* `node scripts/install-skill.mjs --copy` (anywhere, incl. inside the
* installed package — the script is shipped too).
*/
/** Absolute path of the shipped skill file inside this package (lib/../skills). */
function skillSourceFile() {
	return join(dirname(fileURLToPath(import.meta.url)), "..", "skills", "kanban-use", "SKILL.md");
}
/** Absolute path of the installed skill file under the local agent skills dir. */
function skillTargetFile(home = homedir()) {
	return join(home, ".agents", "skills", "kanban-use", "SKILL.md");
}
/** Parse the numeric skill-version from the frontmatter head (0 when absent). */
function skillVersionOf(text) {
	const match = text.slice(0, 400).match(/^skill-version:\s*(\d+)\s*$/m);
	return match === null ? 0 : Number(match[1]);
}
/**
* Ensure the kanban-use skill is installed under the agent skills directory.
* Never throws: the plugin must keep loading even if the user home is
* read-only — failures warn and fall through to the manual installer.
*/
async function ensureSkillInstalled(home = homedir()) {
	const source = skillSourceFile();
	let sourceText;
	try {
		sourceText = await readFile(source, "utf8");
	} catch (error) {
		console.warn(`[dsh-kanban] shipped skill not found at ${source} (${error.message}) — skill auto-install skipped`);
		return;
	}
	const target = skillTargetFile(home);
	let targetText;
	try {
		targetText = await readFile(target, "utf8");
	} catch {}
	if (targetText === sourceText) return;
	const sourceVersion = skillVersionOf(sourceText);
	const manualSyncHint = "node " + JSON.stringify(join(dirname(skillSourceFile()), "..", "scripts", "install-skill.mjs")) + " --copy";
	if (targetText !== void 0) {
		if (skillVersionOf(targetText) >= sourceVersion) {
			console.warn(`[dsh-kanban] ~/.agents/skills/kanban-use/SKILL.md differs from the shipped v${sourceVersion} skill — your local copy is kept (same or newer skill-version: it is your own edit). Forced sync: ` + manualSyncHint + ". If you customize this skill, keep its frontmatter skill-version bumped so plugin updates never clobber your version.");
			return;
		}
	}
	try {
		await mkdir(dirname(target), { recursive: true });
		await writeFile(target, sourceText, "utf8");
		const action = targetText === void 0 ? "installed" : `updated to v${sourceVersion}`;
		console.log(`[dsh-kanban] kanban-use skill ${action} at ${target} (new sessions pick it up)`);
	} catch (error) {
		console.warn(`[dsh-kanban] could not auto-install the kanban-use skill (${error.message}) — run install-skill.mjs manually`);
	}
}
// src/note-files.ts
/**
* Agent Note file naming (dependency-free so the unit gates can run in CI).
*
* A topic with no ASCII letters/digits (Chinese, emoji, punctuation only) used
* to collapse onto `note.md`, so two different decisions silently shared one
* file. Non-ASCII topics now keep their readable letters and a short hash
* suffix (two topics differing only in punctuation must not collide), and the
* date is the local calendar day the note was written.
*/
/** Local calendar day as `YYYY-MM-DD` (note dates follow the author's day). */
function localDate(date) {
	const pad = (value) => String(value).padStart(2, "0");
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}
/**
* Canonical note file name: `<yyyy-mm-dd>-<kebab-topic>[-<hash>].md`.
* ASCII topics keep their historical kebab name (no hash); a topic with any
* non-ASCII letter/number keeps those characters for readability and appends
* an 8-char hash of the raw topic so different topics cannot share a file.
* @param topic - the note topic from `note_add`.
* @param date - the day the note is written (defaults to now).
* @returns the file name, including the `.md` extension.
*/
function noteFileName(topic, date = /* @__PURE__ */ new Date()) {
	const trimmed = topic.trim();
	const slug = trimmed.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+|-+$/g, "");
	const hadSlug = slug !== "";
	const base = hadSlug ? slug : "note";
	const asciiOnly = hadSlug && /^[a-z0-9-]+$/.test(base);
	const hash = createHash("sha256").update(trimmed).digest("hex").slice(0, 8);
	return `${localDate(date)}-${base}${asciiOnly ? "" : `-${hash}`}.md`;
}
// src/skill-register.ts
/**
* kanban-use skill delivery through the shell's own skill registry (host half).
*
* WHY this exists next to src/skill-sync.ts (which copies the skill into
* ~/.agents/skills): the copy is a per-machine artifact that the package cannot
* see. It goes stale, it can be edited into a shape DSH silently drops (0.2.7:
* an unquoted `description` made the whole file invisible to the model), and it
* needs a version fingerprint to tell "old package content" from "user edit".
* DSH's `ctx.skills` registry removes all three problems: `ctx.skills.register()`
* serves the skill straight out of the installed package, so the skill version
* IS the plugin version.
*
* Precedence (packages/skill/skill: "project entries outrank runtime entries,
* which outrank user entries"): a runtime registration beats anything in
* ~/.agents/skills, so a stale copy left behind by an older plugin version
* cannot shadow the shipped skill — while a project-level copy
* (<workspace>/.agents/skills or <workspace>/.dsh/skills) still wins, which is
* the documented way to customize it.
*
* Fallback: when the service is absent (an older shell, or a profile without
* the skill packages) `registerSkillRuntime` returns false and the caller keeps
* the copy-based self-heal. The service is reached through `ctx.get('skills')`
* rather than `inject`, so a shell without it degrades to the fallback instead
* of failing the plugin load.
*
* The frontmatter reader below is deliberately a MINIMAL parser for this file's
* own shape (name / description / skill-version as single-line scalars), not a
* YAML implementation: it refuses anything it does not understand, and the
* refusal path is the copy fallback (which DSH's real YAML parser then handles).
* scripts/verify-skill-runtime.mjs pins the shipped SKILL.md against this
* parser, so a frontmatter edit that breaks it fails the suite instead of
* silently degrading.
*/
/** Strip one layer of YAML quoting from a scalar and unescape `\"` / `\\`. */
function scalarValue(raw) {
	const value = raw.trim();
	if (value === "") return void 0;
	const quoted = /^"(.*)"$/s.exec(value);
	if (quoted !== null) return quoted[1]?.replaceAll("\\\"", "\"").replaceAll("\\\\", "\\");
	const single = /^'(.*)'$/s.exec(value);
	if (single !== null) return single[1]?.replaceAll("''", "'");
	if (/[#{}[\],&*?|>@`]/.test(value) || value.includes(": ")) return void 0;
	return value;
}
/**
* Parse the packaged SKILL.md into runtime-registration fields.
* @param text - the raw SKILL.md contents.
* @returns the parsed fields, or undefined when the file is not the flat
*   frontmatter shape this parser accepts (caller falls back to the copy path).
*/
function parseSkillMarkdown(text) {
	const opening = /^---\r?\n/.exec(text);
	if (opening === null) return void 0;
	const closing = /\r?\n---\r?\n/.exec(text.slice(opening[0].length));
	if (closing === null) return void 0;
	const headerEnd = opening[0].length + closing.index;
	const header = text.slice(opening[0].length, headerEnd);
	const content = text.slice(headerEnd + closing[0].length).trim();
	let name;
	let description;
	for (const line of header.split(/\r?\n/)) {
		if (line.trim() === "" || line.trimStart().startsWith("#")) continue;
		const entry = /^([A-Za-z0-9_-]+):[ \t]*(.*)$/.exec(line);
		if (entry === null) return void 0;
		const key = entry[1];
		const value = scalarValue(entry[2] ?? "");
		if (value === void 0) return void 0;
		if (key === "name") name = value;
		else if (key === "description") description = value;
	}
	if (name === void 0 || description === void 0) return void 0;
	if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) return void 0;
	if (content === "") return void 0;
	return {
		name,
		description,
		content
	};
}
/**
* Register the packaged kanban-use skill with the shell's skill registry.
* Never throws and never blocks plugin load: a missing service, a missing file,
* or an unparseable frontmatter all return false so the caller can fall back.
* @param ctx - the host plugin context.
* @param sourceFile - the packaged SKILL.md path (injectable for tests).
* @returns true when the skill was registered at runtime.
*/
function registerSkillRuntime(ctx, sourceFile) {
	const skills = ctx.get?.("skills");
	if (skills === void 0 || typeof skills.register !== "function") return false;
	let text;
	try {
		text = readFileSync(sourceFile ?? defaultSkillFile(), "utf8");
	} catch (error) {
		ctx.logger?.warn?.(`[dsh-kanban] packaged skill could not be read (${error.message}) — falling back to the copy installer`);
		return false;
	}
	const parsed = parseSkillMarkdown(text);
	if (parsed === void 0) {
		ctx.logger?.warn?.("[dsh-kanban] skills/kanban-use/SKILL.md frontmatter is not the flat name/description shape — serving it through the filesystem fallback instead");
		return false;
	}
	try {
		const disposer = skills.register({
			name: parsed.name,
			description: parsed.description,
			content: parsed.content,
			source: "runtime"
		});
		ctx.effect?.(() => disposer, "dsh-kanban: kanban-use skill registration");
		return true;
	} catch (error) {
		ctx.logger?.warn?.(`[dsh-kanban] runtime skill registration failed (${error.message}) — falling back to the copy installer`);
		return false;
	}
}
/** Absolute path of the packaged SKILL.md, resolved relative to the bundle. */
function defaultSkillFile() {
	return join(dirname(fileURLToPath(import.meta.url)), "..", "skills", "kanban-use", "SKILL.md");
}
/** The closed set of Agent Note classes (mirrors DSH's classification gate). */
const DEFAULT_NOTE_CLASSES = [
	"feature",
	"bug-fix",
	"simplification",
	"architecture",
	"process",
	"testing"
];
/**
* Default note body template. `{{title}}` and the section placeholders are
* replaced by note_add; section placeholders left empty drop their heading.
* Matches the DSH implemented-note shape (## Decision, ## Consequences,
* ## Alternatives considered optional).
*/
const DEFAULT_NOTE_FORMAT = [
	"# Agent Note: {{title}}",
	"",
	"Status: implemented",
	"",
	"## Problem",
	"",
	"{{problem}}",
	"",
	"## Decision",
	"",
	"{{decision}}",
	"{{alternatives_section}}",
	"{{consequences_section}}",
	""
].join("\n");
/**
* Default "non-trivial change" definition (mirrors DSH's note-scope rule, which
* moved from a root AGENTS.md sentence to `.agents/notes/README.md#when-to-write-one`
* — "lasting decision rationale that code, tests, and existing documentation do
* not explain"; the AGENTS.md line is now a pointer to it).
*/
const DEFAULT_NON_TRIVIAL_DEFINITION = "A change is NON-TRIVIAL (so it needs a note) only when it carries lasting decision rationale that code, tests, and existing documentation do not explain — behavior, architecture, cross-file or cross-package conventions, process or tooling, test strategy, on-disk storage format, wire/protocol format, or configuration format, or any decision a maintainer could reasonably revisit later. Mechanical or local edits are exempt, including local UI presentation and interaction changes. Updating the note that already owns the decision satisfies the rule — do not create a duplicate; and never edit an existing note into a DIFFERENT decision (supersede it with a new note and cross-link the two).";
/** Resolve the overrides file path for one workspace. */
function noteOverridesPath(cwd) {
	if (!isAbsolute(cwd)) throw new TypeError(`kanban: workspace must be an absolute path, got ${JSON.stringify(cwd)}`);
	return join(cwd, ".agents", "notes", "overrides.json");
}
/** Read a workspace's overrides (missing file => empty). */
async function readNoteOverrides(cwd) {
	try {
		const raw = await readFile(noteOverridesPath(cwd), "utf8");
		const parsed = JSON.parse(raw);
		return {
			...parsed.specVersion !== void 0 && Number.isSafeInteger(parsed.specVersion) ? { specVersion: parsed.specVersion } : {},
			...parsed.noteClasses !== void 0 && Array.isArray(parsed.noteClasses) && parsed.noteClasses.every((c) => typeof c === "string") ? { noteClasses: parsed.noteClasses } : {},
			...parsed.noteFormat !== void 0 && typeof parsed.noteFormat === "string" ? { noteFormat: parsed.noteFormat } : {},
			...parsed.nonTrivialDefinition !== void 0 && typeof parsed.nonTrivialDefinition === "string" ? { nonTrivialDefinition: parsed.nonTrivialDefinition } : {}
		};
	} catch (error) {
		if (error.code === "ENOENT") return {};
		throw error;
	}
}
/** Persist a workspace's overrides (empty overrides removes the file). */
async function writeNoteOverrides(cwd, overrides) {
	const clean = {};
	if (overrides.specVersion !== void 0) clean.specVersion = overrides.specVersion;
	if (overrides.noteClasses !== void 0 && overrides.noteClasses.length > 0) clean.noteClasses = overrides.noteClasses;
	if (overrides.noteFormat !== void 0 && overrides.noteFormat.trim() !== "") clean.noteFormat = overrides.noteFormat;
	if (overrides.nonTrivialDefinition !== void 0 && overrides.nonTrivialDefinition.trim() !== "") clean.nonTrivialDefinition = overrides.nonTrivialDefinition;
	const path = noteOverridesPath(cwd);
	if (Object.keys(clean).length === 0) return;
	await mkdir(join(path, ".."), { recursive: true });
	await writeFile(path, JSON.stringify(clean, null, 2) + "\n", "utf8");
}
/** Compute the effective spec for a workspace. */
async function effectiveNoteSpec(cwd) {
	const overrides = await readNoteOverrides(cwd);
	const noteClasses = overrides.noteClasses !== void 0 ? [...overrides.noteClasses] : [...DEFAULT_NOTE_CLASSES];
	return {
		specVersion: overrides.specVersion ?? 2,
		noteClasses,
		noteFormat: overrides.noteFormat ?? DEFAULT_NOTE_FORMAT,
		nonTrivialDefinition: overrides.nonTrivialDefinition ?? "A change is NON-TRIVIAL (so it needs a note) only when it carries lasting decision rationale that code, tests, and existing documentation do not explain — behavior, architecture, cross-file or cross-package conventions, process or tooling, test strategy, on-disk storage format, wire/protocol format, or configuration format, or any decision a maintainer could reasonably revisit later. Mechanical or local edits are exempt, including local UI presentation and interaction changes. Updating the note that already owns the decision satisfies the rule — do not create a duplicate; and never edit an existing note into a DIFFERENT decision (supersede it with a new note and cross-link the two).",
		hasOverrides: overrides.noteClasses !== void 0 || overrides.noteFormat !== void 0 || overrides.nonTrivialDefinition !== void 0
	};
}
// src/index.ts
const name = "dsh-kanban";
const inject = [
	"tools",
	"webServer",
	"systemPrompt",
	"commands"
];
const STATUSES = [
	"todo",
	"in_progress",
	"done"
];
/** Project one persisted card onto the tool-facing card shape. */
function toToolCard(card) {
	return {
		id: card.id,
		title: card.title,
		...card.description === void 0 ? {} : { description: card.description },
		...card.summary === void 0 ? {} : { summary: card.summary },
		...card.rationale === void 0 ? {} : { rationale: card.rationale },
		...card.rejected === void 0 ? {} : { rejected: card.rejected },
		...card.sourceSessionId === void 0 ? {} : { sourceSessionId: card.sourceSessionId },
		status: card.status,
		tags: card.tags,
		createdAt: card.createdAt,
		updatedAt: card.updatedAt
	};
}
/**
* Build a {@link BoardToolWriteValue} from one mutation. Write ops return only
* the touched card: echoing the whole board on every write burned ~2k tokens
* per operation on a mature board (108 cards) while the caller needs one line.
* `board_list` remains the full read path.
* @param mutation - the mutation outcome from board-core.
* @returns the card-scoped tool value.
*/
function toWriteValue(mutation) {
	return {
		path: mutation.view.path,
		...mutation.card !== void 0 ? { card: toToolCard(mutation.card) } : {},
		...mutation.removedId !== void 0 ? { removedId: mutation.removedId } : {},
		counts: mutation.view.counts,
		...mutation.view.archived !== void 0 ? { archived: mutation.view.archived } : {}
	};
}
/** Card shape shared by the read and write tool outputs. */
const BOARD_CARD_SCHEMA = {
	type: "object",
	additionalProperties: false,
	properties: {
		id: {
			type: "string",
			required: true
		},
		title: {
			type: "string",
			required: true
		},
		description: { type: "string" },
		summary: { type: "string" },
		rationale: { type: "string" },
		rejected: { type: "string" },
		sourceSessionId: { type: "string" },
		status: {
			type: "string",
			required: true,
			enum: [
				"todo",
				"in_progress",
				"done"
			]
		},
		tags: {
			type: "array",
			required: true,
			items: { type: "string" }
		},
		createdAt: {
			type: "integer",
			required: true
		},
		updatedAt: {
			type: "integer",
			required: true
		}
	}
};
/** Board counters shared by both tool outputs. */
const BOARD_COUNTS_SCHEMA = {
	type: "object",
	additionalProperties: false,
	required: true,
	properties: {
		todo: {
			type: "integer",
			required: true
		},
		inProgress: {
			type: "integer",
			required: true
		},
		done: {
			type: "integer",
			required: true
		}
	}
};
/** Archive notice shared by both tool outputs. */
const BOARD_ARCHIVED_SCHEMA = {
	type: "object",
	additionalProperties: false,
	properties: {
		count: {
			type: "integer",
			required: true
		},
		path: {
			type: "string",
			required: true
		}
	}
};
/** Full-board output: only board_list reads every card. */
const BOARD_OUTPUT = {
	schema: {
		type: "object",
		additionalProperties: false,
		properties: {
			path: {
				type: "string",
				required: true
			},
			cards: {
				type: "array",
				required: true,
				items: BOARD_CARD_SCHEMA
			},
			counts: BOARD_COUNTS_SCHEMA,
			archived: BOARD_ARCHIVED_SCHEMA
		}
	},
	render: (args, value) => {
		const incomplete = value.cards.filter((card) => missingCardFields(card).length > 0).length;
		const detail = args?.detail === true;
		const bodyLines = (card) => {
			if (!detail) return [];
			const truncate = (text) => text.length > 1200 ? text.slice(0, 1200) + "…" : text;
			return [
				card.description === void 0 ? "" : `  description: ${truncate(card.description)}`,
				card.summary === void 0 ? "" : `  summary: ${truncate(card.summary)}`,
				card.rationale === void 0 ? "" : `  rationale: ${truncate(card.rationale)}`,
				card.rejected === void 0 ? "" : `  rejected: ${truncate(card.rejected)}`
			].filter((line) => line !== "");
		};
		return [{
			type: "text",
			text: [
				`Board at ${value.path}`,
				...value.cards.flatMap((card) => [renderCardLine(card), ...bodyLines(card)]),
				...value.cards.length === 0 ? ["(no cards in this view)"] : [],
				...incomplete > 0 ? [`⚠️ ${incomplete} card(s) missing fields — fill the flagged 为什么 (why), and for done cards 做了什么 (what) + 放弃了什么 (rejected), when you can.`] : [],
				`counts: todo=${value.counts.todo} in_progress=${value.counts.inProgress} done=${value.counts.done}`,
				...value.archived !== void 0 ? [`Archived ${value.archived.count} done card(s) to ${value.archived.path}`] : []
			].join("\n")
		}];
	}
};
/** Write-op output: the touched card plus counters (never the whole board). */
const BOARD_WRITE_OUTPUT = {
	schema: {
		type: "object",
		additionalProperties: false,
		properties: {
			path: {
				type: "string",
				required: true
			},
			card: BOARD_CARD_SCHEMA,
			removedId: { type: "string" },
			counts: BOARD_COUNTS_SCHEMA,
			archived: BOARD_ARCHIVED_SCHEMA
		}
	},
	render: (_args, value) => {
		const lines = [`Board at ${value.path}`];
		if (value.card !== void 0) {
			lines.push(renderCardLine(value.card));
			const missing = missingCardFields(value.card);
			if (missing.length > 0) lines.push(`⚠️ 此卡缺 ${missing.map((field) => CARD_FIELD_LABELS[field]).join(",")} — 补齐后才能被别人接手。`);
		}
		if (value.removedId !== void 0) lines.push(`Removed card ${value.removedId}.`);
		lines.push(`counts: todo=${value.counts.todo} in_progress=${value.counts.inProgress} done=${value.counts.done}`);
		if (value.archived !== void 0) lines.push(`Archived ${value.archived.count} done card(s) to ${value.archived.path}`);
		return [{
			type: "text",
			text: lines.join("\n")
		}];
	}
};
/** Resolve the workspace root for a tool call: the owning session's cwd. */
function workspaceOf(cwd) {
	if (cwd === void 0 || cwd === "") throw new Error("kanban: no workspace — this call has no owning session cwd");
	return cwd;
}
function present(title, kind, rawInput) {
	return {
		card: "generic",
		title,
		kind,
		...rawInput === void 0 ? {} : { rawInput }
	};
}
/**
* The system-prompt guidance that tells the model to actually USE the board
* and to keep Agent Notes for non-trivial changes. This is what makes it an
* active maintenance habit instead of a passive tool: record plans as they
* appear with complete cards, move cards as work progresses, close them with
* the full what/why/rejected story when done — across sessions — and write a
* durable decision note for every non-trivial change.
*
* Card completeness is part of the contract, not a bonus: every card needs a
* rationale (why) at creation, rejected alternatives when a decision was made,
* and a done card must carry summary + rationale + rejected so the next
* session can pick the work up without asking. Tool outputs and the
* session-start snapshot flag cards missing fields (缺), giving the model an
* immediate feedback loop; the deep card-writing manual lives in the
* kanban-use skill, which this section points at when available.
*/
const BOARD_GUIDANCE = `You have a persistent kanban board (the board_* tools) backed by KANBAN.json at the workspace root — it survives session switches and branches, and it is shared with the Web "思磨力看板" page. Use it to track plans and todos that should outlive the current turn. Record each step with board_add (title + rationale (为什么 — why this task exists and why now); rejected (放弃了什么) when a decision ruled out an alternative; tags for grouping; summary (做了什么) is filled when the work is done). Write complete cards, not just titles: a title-only card is an incomplete card, because the next session must understand why it exists and what was decided against without asking. Cards missing fields are flagged (缺) in tool outputs and in the session-start snapshot — fill them when you can.

As work progresses, move cards with board_update (status in_progress → done), adding rationale/rejected information as decisions are made; when a card is finished or superseded, mark it done or remove it. Prefer the board over todo_write for anything the user should still see after switching branches or opening a new session: todo_write is the transient in-turn task list, while the board is the durable cross-session record. Check board_list when resuming work in a workspace to pick up what was planned before.

The board is shared by every session and agent working in this workspace: move a card to in_progress before you start it (claim it), and do not overwrite a card another session is already working on (board_list renders the card id and status; in_progress means someone owns it). When two sessions need the same work, split the card rather than racing on it.

Close the loop at the end of every work session: when the user's request is done or reaches a clear stopping point, update the board to reflect reality — move completed cards to done, add any new follow-up as a todo card, and make every done card self-explanatory with all three fields: summary (做了什么 — what was actually done), rationale (为什么 — why it was done), and rejected (放弃了什么 — what was tried or considered and given up, with why). Do not leave cards in stale states (e.g. in_progress with no work left) and do not close a card without its three fields — the board must be an honest hand-off for the next session, not a backlog that drifts. This wrap-up is what makes the board a durable memory across sessions. When a card ships, cite verifiable coordinates in its summary where they exist (commit/PR id, command output, artifact path) — "done" without a coordinate is not a hand-off the next session can check.

The full card-writing discipline (field semantics, examples, good/bad cards, templates) lives in the kanban-use skill — load it when it is available.

You also maintain Agent Notes (the note_add / note_list tools) at .agents/notes/implemented/<class>/<date>-<topic>.md, mirroring the DeepSeek Harness repository discipline. ${DEFAULT_NON_TRIVIAL_DEFINITION} After completing a non-trivial change, call note_add with: a class from {${DEFAULT_NOTE_CLASSES.join(", ")}}; a short kebab-case topic; the problem being solved; the decision made; what alternatives were rejected and why; and consequences. Write at DSH engineering depth: Decision states shipped reality in present tense with concrete names and negative guarantees (what is NOT done, boundaries, safety rules); Alternatives are real options that lost, each with why; Consequences records what the trade-off cost and bought. Keep it a few paragraphs, not a full essay. Never edit an existing note into a different decision: write a new note and cross-link it; note_add refuses to overwrite unless you pass supersede:true for the same decision.`;
/**
* Session-start board snapshot injected into every assembly (systemPrompt
* context, sync — prompt assembly is synchronous). Reads the current agent's
* workspace KANBAN.json and reports the OPEN items (todo + in_progress) so the
* model sees the board without having to remember to board_list. Only open
* items are injected: done cards churn and would disturb the prompt prefix /
* KV-cache stability for no benefit. Returns '' (contributes nothing) when the
* session has no cwd or the board is empty. Swallows read/parse errors — a
* broken KANBAN.json must never crash prompt assembly (the tools/route still
* fail loud on their own paths).
*/
function boardSnapshotText(context) {
	const cwd = context.agent?.session.header.cwd;
	if (cwd === void 0 || cwd === "") return "";
	let board;
	try {
		board = readBoardSync(cwd);
	} catch {
		return "";
	}
	const allOpen = board.cards.filter((card) => card.status === "todo" || card.status === "in_progress");
	if (allOpen.length === 0) return "";
	const open = allOpen.slice(0, 25);
	const lines = open.map((card) => {
		const tags = card.tags.length > 0 ? ` [${card.tags.join(", ")}]` : "";
		const status = card.status === "in_progress" ? " (in progress)" : "";
		const missing = missingCardFields(card);
		const missingNote = missing.length > 0 ? ` (缺:${missing.map((field) => CARD_FIELD_LABELS[field]).join(",")})` : "";
		return `- [${card.status}] ${card.id} ${card.title}${status}${tags}${missingNote}`;
	});
	const incomplete = open.filter((card) => missingCardFields(card).length > 0).length;
	const tail = incomplete > 0 ? ["", `${incomplete} open card(s) are missing fields (缺) — fill the flagged 为什么 (and other fields) when you pick the work up.`] : [];
	const overflow = allOpen.length > open.length ? ["", `… +${allOpen.length - open.length} more open card(s) not shown — use board_list.`] : [];
	return literalPromptText("Current workspace board (KANBAN.json) — open items:\n" + [
		...lines,
		...tail,
		...overflow
	].join("\n"));
}
/**
* Neutralize `{{` in literal text contributed to a DYNAMIC prompt context.
*
* DSH interpolates every context contribution when it renders the runtime
* snapshot (`renderContextSections`), and any `{{name}}` it cannot resolve —
* an unknown variable, a lowercase-name violation, an unmatched pair — throws,
* which fails the snapshot for EVERY request while such a card is open. Card
* titles are model- and user-authored, so `修复 {{TOKEN}} 渲染` on the board
* used to break assembly outright (reproduced against the built bundle before
* this guard existed). Contexts have no `interpolate: false` opt-out (that
* option exists on sections only), so the sequence itself has to go: a
* zero-width space keeps the braces visually intact for the model while making
* the text opaque to the interpolator.
* @param text - literal prompt text that may contain user data.
* @returns the same text with every `{{` broken apart.
*/
function literalPromptText(text) {
	return text.replaceAll("{{", "{​{");
}
/** Execute the human `/kanban` command against the receiving agent's workspace. */
async function executeBoardCommand(ctx, invocation) {
	const cwd = invocation.agent?.session.header.cwd;
	if (cwd === void 0 || cwd === "") return {
		kind: "error",
		text: "kanban: no workspace — this session has no cwd"
	};
	const input = invocation.rawInput.trim();
	const done = async (id) => {
		try {
			const { view, card } = await updateCard(cwd, id, { status: "done" });
			const missing = card === void 0 ? [] : missingCardFields(card);
			return renderBoardResult("Marked done." + (missing.length === 0 ? "" : `\n⚠️ 这张卡还缺 ${missing.map((field) => CARD_FIELD_LABELS[field]).join(",")} —— 用 board_update 补齐后才能算可交接的 done。`), view);
		} catch (error) {
			return {
				kind: "error",
				text: error instanceof Error ? error.message : String(error)
			};
		}
	};
	const run = async () => {
		if (input === "" || input === "list") try {
			const board = await readBoard(cwd);
			return renderBoardResult(void 0, {
				path: `${cwd}/KANBAN.json`,
				cards: board.cards,
				counts: {
					todo: board.cards.filter((c) => c.status === "todo").length,
					inProgress: board.cards.filter((c) => c.status === "in_progress").length,
					done: board.cards.filter((c) => c.status === "done").length
				}
			});
		} catch (error) {
			return {
				kind: "error",
				text: error instanceof Error ? error.message : String(error)
			};
		}
		if (input.startsWith("done ")) {
			const id = input.slice(5).trim();
			if (id === "") return {
				kind: "error",
				text: "Usage: /kanban done <card-id>"
			};
			return await done(id);
		}
		return {
			kind: "error",
			text: "Usage: /kanban [list|done <card-id>]"
		};
	};
	return run();
}
/** Render a board document as a `/kanban` command result. */
function renderBoardResult(heading, view) {
	return {
		kind: "success",
		text: [
			...heading !== void 0 ? [heading] : [],
			`Board at ${view.path}`,
			...view.cards.map((card) => renderCardLine(card)),
			...view.cards.length === 0 ? ["(no cards yet)"] : []
		].join("\n")
	};
}
/** Register the `/kanban` command (view + quick done). */
function registerBoardCommand(ctx) {
	ctx.commands.register({
		name: "kanban",
		description: "view or update the workspace kanban board",
		input: { hint: "[list|done <card-id>]" },
		handler: (invocation) => executeBoardCommand(ctx, invocation)
	});
}
/**
* The default closed set of Agent Note classes (mirrors DSH's classification
* gate). The tool schema advertises the defaults; at execution time the
* workspace's effective spec (defaults + user overrides) is authoritative.
*/
const NOTE_CLASSES = DEFAULT_NOTE_CLASSES;
/** Resolve a note path under the workspace. */
function notePath(cwd, noteClass, topic) {
	if (!isAbsolute(cwd)) throw new TypeError(`kanban: workspace must be an absolute path, got ${JSON.stringify(cwd)}`);
	return join(cwd, ".agents", "notes", "implemented", noteClass, noteFileName(topic));
}
/** Render the note body template with the note's fields. */
function renderNoteBody(spec, title, body) {
	const alternatives = body.alternatives?.trim() ?? "";
	const consequences = body.consequences?.trim() ?? "";
	const alternativesSection = alternatives === "" ? "" : `## Alternatives considered\n\n${alternatives}`;
	const consequencesSection = consequences === "" ? "" : `## Consequences\n\n${consequences}`;
	return spec.noteFormat.replaceAll("{{title}}", title).replaceAll("{{problem}}", body.problem.trim()).replaceAll("{{decision}}", body.decision.trim()).replaceAll("{{alternatives}}", alternatives).replaceAll("{{consequences}}", consequences).replaceAll("{{alternatives_section}}", alternativesSection).replaceAll("{{consequences_section}}", consequencesSection);
}
/** Write one Agent Note file using the workspace's effective spec. */
async function writeAgentNote(cwd, noteClass, topic, body, supersede = false) {
	const spec = await effectiveNoteSpec(cwd);
	if (noteClass !== void 0 && !spec.noteClasses.includes(noteClass)) throw new TypeError(`kanban: note class ${JSON.stringify(noteClass)} is not in the effective note classes (${spec.noteClasses.join(", ")})`);
	const path = notePath(cwd, noteClass, topic);
	const title = topic.trim();
	if (title === "") throw new TypeError("kanban: note topic must be a non-empty string");
	if (body.problem.trim() === "" || body.decision.trim() === "") throw new TypeError("kanban: note requires a problem and a decision");
	let exists = false;
	try {
		await stat(path);
		exists = true;
	} catch (error) {
		if (error.code !== "ENOENT") throw error;
	}
	if (exists && !supersede) throw new Error(`kanban: note already exists at ${path}; pass supersede:true only when superseding that decision (never edit an existing note into a different one)`);
	const content = renderNoteBody(spec, title, body) + "\n";
	await mkdir(join(path, ".."), { recursive: true });
	await writeFile(path, content, "utf8");
	return path;
}
const NOTE_OUTPUT = {
	schema: {
		type: "object",
		additionalProperties: false,
		properties: {
			path: {
				type: "string",
				required: true
			},
			noteClass: {
				type: "string",
				required: true
			},
			topic: {
				type: "string",
				required: true
			}
		}
	},
	render: (_args, value) => [{
		type: "text",
		text: `Agent Note written to ${value.path}`
	}]
};
/** List existing Agent Notes under the workspace, grouped by class. */
async function listAgentNotes(cwd, onlyClass) {
	if (!isAbsolute(cwd)) throw new TypeError(`kanban: workspace must be an absolute path, got ${JSON.stringify(cwd)}`);
	const root = join(cwd, ".agents", "notes", "implemented");
	const spec = await effectiveNoteSpec(cwd);
	const classes = onlyClass === void 0 ? spec.noteClasses : spec.noteClasses.filter((name) => name === onlyClass);
	const found = [];
	for (const noteClass of classes) try {
		const entries = await readdir(join(root, noteClass));
		for (const entry of entries) if (entry.endsWith(".md")) found.push(join(root, noteClass, entry));
	} catch (error) {
		if (error.code !== "ENOENT") throw error;
	}
	return found.sort();
}
/** Register the four model-facing board tools. */
function apply(ctx) {
	if (!registerSkillRuntime(ctx)) ensureSkillInstalled();
	ctx.systemPrompt.section({
		name: "tool:board",
		order: 113,
		text: BOARD_GUIDANCE,
		interpolate: false
	});
	ctx.systemPrompt.context({
		name: "board:open-items",
		order: 114,
		text: boardSnapshotText
	});
	registerBoardCommand(ctx);
	ctx.tools.register(defineTool({
		name: "board_list",
		description: "Read the current workspace kanban board. Call this before board_update / board_remove (board_add needs no prior state) so you operate on real ids and current state. By default returns only open cards (todo + in_progress) and renders each card with its exact id; pass status to filter or includeDone:true for the full board, detail:true to include the card bodies (description/summary/rationale/rejected). Counts always describe the whole board. The board is persisted to KANBAN.json at the workspace root and survives across sessions and branches.",
		parameters: {
			status: {
				type: "string",
				enum: STATUSES,
				description: "Only return cards in this status (explicitly passing done returns done cards)."
			},
			tag: {
				type: "string",
				description: "Only return cards carrying this tag (without the leading \"#\")."
			},
			includeDone: {
				type: "boolean",
				description: "Include done cards (default false: only open items are returned)."
			},
			detail: {
				type: "boolean",
				description: "Also render the card bodies (description, summary, rationale, rejected), truncated per field."
			},
			order: {
				type: "string",
				enum: ["created", "updated"],
				description: "Sort order over the filtered cards (default created = insertion order)."
			},
			limit: {
				type: "integer",
				description: "Return at most this many cards after filtering (positive integer)."
			}
		},
		output: BOARD_OUTPUT,
		execute(args, exec) {
			const cwd = workspaceOf(exec.agent?.session.header.cwd);
			return readBoard(cwd).then(async (board) => {
				const counts = {
					todo: board.cards.filter((c) => c.status === "todo").length,
					inProgress: board.cards.filter((c) => c.status === "in_progress").length,
					done: board.cards.filter((c) => c.status === "done").length
				};
				let cards = board.cards;
				const statusFilter = args.status;
				if (statusFilter !== void 0) cards = cards.filter((card) => card.status === statusFilter);
				else if (args.includeDone !== true) cards = cards.filter((card) => card.status !== "done");
				if (args.tag !== void 0) cards = cards.filter((card) => card.tags.includes(args.tag));
				if (args.order === "updated") cards = [...cards].sort((a, b) => b.updatedAt - a.updatedAt);
				if (args.limit !== void 0) {
					if (!Number.isInteger(args.limit) || args.limit < 1) throw new TypeError("kanban: limit must be a positive integer");
					cards = cards.slice(0, args.limit);
				}
				let archived;
				try {
					const parsed = JSON.parse(await readFile(archivePath(cwd), "utf8"));
					if (Array.isArray(parsed.archived)) archived = {
						count: parsed.archived.length,
						path: archivePath(cwd)
					};
				} catch (error) {
					if (error.code !== "ENOENT") {}
				}
				return {
					path: `${cwd}/KANBAN.json`,
					cards: cards.map(toToolCard),
					counts,
					...archived === void 0 ? {} : { archived }
				};
			});
		},
		presentCall: () => present("Read kanban board", "read")
	}));
	ctx.tools.register(defineTool({
		name: "board_add",
		description: "Add a card to the current workspace kanban board. Use it to persist a plan step or todo so it survives session switches and shows up on the Web board page. When the user states a multi-step plan or a list of tasks, record each concrete step here. Every card needs a rationale (为什么 — why it exists and why now) at creation — a title-only card is incomplete and is flagged as 缺 in the output; record rejected alternatives (放弃了什么) when a decision ruled one out. The board lives at KANBAN.json in the workspace root.",
		parameters: {
			title: {
				type: "string",
				required: true,
				description: "Non-empty card title (a concrete, actionable step)."
			},
			description: {
				type: "string",
				description: "Optional free-form detail for the card."
			},
			summary: {
				type: "string",
				description: "What was done — fill when the work is complete (Agent-Note style \"what\"; 做了什么)."
			},
			rationale: {
				type: "string",
				description: "Why this card exists and why now — expected on every card (Agent-Note style \"why\"; 为什么)."
			},
			rejected: {
				type: "string",
				description: "What was tried or considered and given up, with why — write when a decision ruled out an alternative (Agent-Note style \"rejected\"; 放弃了什么)."
			},
			status: {
				type: "string",
				enum: STATUSES,
				description: "Initial status; defaults to todo."
			},
			tags: {
				type: "array",
				items: { type: "string" },
				description: "Optional labels (e.g. [\"dsh\", \"urgent\"])."
			}
		},
		output: BOARD_WRITE_OUTPUT,
		execute(args, exec) {
			return addCard(workspaceOf(exec.agent?.session.header.cwd), {
				title: args.title,
				...args.description === void 0 ? {} : { description: args.description },
				...args.summary === void 0 ? {} : { summary: args.summary },
				...args.rationale === void 0 ? {} : { rationale: args.rationale },
				...args.rejected === void 0 ? {} : { rejected: args.rejected },
				...exec.agent !== void 0 ? { sourceSessionId: exec.agent.id } : {},
				...args.status === void 0 ? {} : { status: args.status },
				...args.tags === void 0 ? {} : { tags: args.tags }
			}).then(toWriteValue);
		},
		presentCall: (args) => present("Add kanban card", "other", args.title)
	}));
	ctx.tools.register(defineTool({
		name: "board_update",
		description: "Update one card on the current workspace kanban board by its exact id. Use it to move a card between todo / in_progress / done, or to edit its title, description, or tags. When moving a card to done, make it self-explanatory with all three fields: summary (做了什么) + rationale (为什么) + rejected (放弃了什么). A done card missing fields is flagged as 缺 in the output. Call board_list first to get the id.",
		parameters: {
			id: {
				type: "string",
				required: true,
				description: "Exact card id returned by board_list."
			},
			status: {
				type: "string",
				enum: STATUSES,
				description: "New status: todo | in_progress | done."
			},
			title: {
				type: "string",
				description: "Replacement title."
			},
			description: {
				type: "string",
				description: "Replacement description; empty string clears it."
			},
			summary: {
				type: "string",
				description: "Replacement \"what was done\"; empty string clears it."
			},
			rationale: {
				type: "string",
				description: "Replacement \"why it was done\"; empty string clears it."
			},
			rejected: {
				type: "string",
				description: "Replacement \"what was rejected\"; empty string clears it."
			},
			tags: {
				type: "array",
				items: { type: "string" },
				description: "Replacement tags."
			}
		},
		output: BOARD_WRITE_OUTPUT,
		execute(args, exec) {
			const cwd = workspaceOf(exec.agent?.session.header.cwd);
			const patch = {};
			if (args.status !== void 0) patch.status = args.status;
			if (args.title !== void 0) patch.title = args.title;
			if (args.description !== void 0) patch.description = args.description;
			if (args.summary !== void 0) patch.summary = args.summary;
			if (args.rationale !== void 0) patch.rationale = args.rationale;
			if (args.rejected !== void 0) patch.rejected = args.rejected;
			if (args.tags !== void 0) patch.tags = args.tags;
			return updateCard(cwd, args.id, patch).then(toWriteValue);
		},
		presentCall: (args) => present("Update kanban card", "other", args.status ? `${args.id} → ${args.status}` : args.id)
	}));
	ctx.tools.register(defineTool({
		name: "board_remove",
		description: "Remove one card permanently from the current workspace kanban board by its exact id. Prefer moving finished work to done: removal is NOT archived and cannot be undone. Use it only for mistaken/duplicate cards. Call board_list first to get the exact id.",
		parameters: { id: {
			type: "string",
			required: true,
			description: "Exact card id returned by board_list."
		} },
		output: BOARD_WRITE_OUTPUT,
		execute(args, exec) {
			return removeCard(workspaceOf(exec.agent?.session.header.cwd), args.id).then(toWriteValue);
		},
		presentCall: (args) => present("Remove kanban card", "other", args.id)
	}));
	ctx.tools.register(defineTool({
		name: "note_add",
		description: `Write an Agent Note documenting a NON-TRIVIAL change, at .agents/notes/implemented/<class>/<date>-<topic>.md (mirrors the DeepSeek Harness repository discipline). ${DEFAULT_NON_TRIVIAL_DEFINITION} Call this AFTER completing such a change, alongside any board cards — the note records the why and what was rejected that the code cannot. Write at DSH engineering depth: the Decision states shipped reality in the present tense (concrete names, contracts, boundaries — not a summary); include negative guarantees and edge cases (what is NOT done, permission/ownership boundaries, safety rules); Alternatives must be REAL options that lost, each with why (never invented); Consequences records what the trade-off COST and BOUGHT; cross-link related notes by relative path when they exist under .agents/notes.`,
		parameters: {
			class: {
				type: "string",
				required: true,
				description: "Note class (must be one of the workspace effective classes; defaults: feature | bug-fix | simplification | architecture | process | testing)."
			},
			topic: {
				type: "string",
				required: true,
				description: "Short kebab-case topic (e.g. \"web-kanban-plugin\")."
			},
			problem: {
				type: "string",
				required: true,
				description: "The motivation, written to stand without the solution (one short paragraph)."
			},
			decision: {
				type: "string",
				required: true,
				description: "Shipped reality in present tense: concrete implementation facts, names, contracts, boundaries, and negative guarantees (what is NOT done). A few paragraphs."
			},
			alternatives: {
				type: "string",
				description: "Real alternatives that were rejected, each with why it lost — one bold-led paragraph per alternative. Never invent alternatives."
			},
			consequences: {
				type: "string",
				description: "What the trade-off cost AND bought: side effects, follow-up obligations, named coverage gaps."
			},
			supersede: {
				type: "boolean",
				description: "Overwrite an existing note at the same path. Only pass true when superseding that decision; never use it to edit an existing note into a different decision (write a new note and cross-link instead)."
			}
		},
		output: NOTE_OUTPUT,
		execute(args, exec) {
			return writeAgentNote(workspaceOf(exec.agent?.session.header.cwd), args.class, args.topic, {
				problem: args.problem,
				decision: args.decision,
				...args.alternatives === void 0 ? {} : { alternatives: args.alternatives },
				...args.consequences === void 0 ? {} : { consequences: args.consequences }
			}, args.supersede === true).then((path) => ({
				path,
				noteClass: args.class,
				topic: args.topic
			}));
		},
		presentCall: (args) => present("Write Agent Note", "other", args.topic)
	}));
	ctx.tools.register(defineTool({
		name: "note_list",
		description: "List existing Agent Notes under the current workspace (.agents/notes/implemented/**). Use it before note_add to avoid duplicating a note that already covers the decision.",
		parameters: { class: {
			type: "string",
			description: "Only list notes of this class (must be one of the workspace effective note classes)."
		} },
		output: {
			schema: {
				type: "object",
				additionalProperties: false,
				properties: { notes: {
					type: "array",
					required: true,
					items: { type: "string" }
				} }
			},
			render: (_args, value) => [{
				type: "text",
				text: value.notes.length === 0 ? "No Agent Notes yet." : ["Agent Notes:", ...value.notes].join("\n")
			}]
		},
		execute(args, exec) {
			return listAgentNotes(workspaceOf(exec.agent?.session.header.cwd), args.class).then((notes) => ({ notes }));
		},
		presentCall: () => present("List Agent Notes", "read")
	}));
	ctx.inject(["webServer", "connection"], (scope) => registerWebApi(scope));
}
const JSON_HEADERS = { "content-type": "application/json; charset=utf-8" };
/** Write a JSON body with a status code. */
function sendJson(res, status, value) {
	res.writeHead(status, JSON_HEADERS);
	res.end(JSON.stringify(value));
}
/** Collect a request body (bounded). */
function readBody(req) {
	return new Promise((resolve, reject) => {
		const chunks = [];
		let size = 0;
		req.on("data", (chunk) => {
			size += chunk.length;
			if (size > 262144) {
				reject(/* @__PURE__ */ new Error("kanban: request body too large"));
				req.destroy();
				return;
			}
			chunks.push(chunk);
		});
		req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
		req.on("error", reject);
	});
}
/** Shared POST mutation dispatch; every op returns the fresh board view. */
async function applyMutation(cwd, body) {
	if (body.tags !== void 0 && (!Array.isArray(body.tags) || body.tags.some((tag) => typeof tag !== "string"))) throw new TypeError("kanban: tags must be an array of strings");
	if (body.status !== void 0 && !STATUSES.includes(body.status)) throw new TypeError(`kanban: invalid status ${JSON.stringify(body.status)}`);
	switch (body.op) {
		case "add": return (await addCard(cwd, {
			title: body.title ?? "",
			...body.description === void 0 ? {} : { description: body.description },
			...body.summary === void 0 ? {} : { summary: body.summary },
			...body.rationale === void 0 ? {} : { rationale: body.rationale },
			...body.rejected === void 0 ? {} : { rejected: body.rejected },
			...body.status === void 0 ? {} : { status: body.status },
			...body.tags === void 0 ? {} : { tags: body.tags }
		})).view;
		case "update": {
			if (body.id === void 0) throw new TypeError("kanban: update requires id");
			const patch = {};
			if (body.title !== void 0) patch.title = body.title;
			if (body.description !== void 0) patch.description = body.description;
			if (body.summary !== void 0) patch.summary = body.summary;
			if (body.rationale !== void 0) patch.rationale = body.rationale;
			if (body.rejected !== void 0) patch.rejected = body.rejected;
			if (body.status !== void 0) patch.status = body.status;
			if (body.tags !== void 0) patch.tags = body.tags;
			return (await updateCard(cwd, body.id, patch)).view;
		}
		case "remove":
			if (body.id === void 0) throw new TypeError("kanban: remove requires id");
			return (await removeCard(cwd, body.id)).view;
		default: throw new TypeError(`kanban: unknown op ${JSON.stringify(body.op)}`);
	}
}
/** Build the fresh board view for a workspace (the route's read path). */
async function viewOf(cwd) {
	const board = await readBoard(cwd);
	return {
		path: `${cwd}/KANBAN.json`,
		cards: board.cards,
		counts: {
			todo: board.cards.filter((c) => c.status === "todo").length,
			inProgress: board.cards.filter((c) => c.status === "in_progress").length,
			done: board.cards.filter((c) => c.status === "done").length
		}
	};
}
/** Resolve the host connection service; undefined in compositions without it. */
function connectionTrustOf(ctx) {
	return Reflect.get(ctx, "connection");
}
/**
* Reject a request the deployment's Host/Origin/browser-auth checks do not
* trust. Two host generations exist and this must work on both:
*
* - **DSH ≤ 0.1.x**: routes registered on `webServer` bypass the page
*   authentication unless they ask Connection, so the fence calls
*   `connection.requestRejection`.
* - **DSH 0.2.x**: that method is gone. `webServer` now owns the decision
*   (routes default to `auth: 'required'`: an unauthenticated request is
*   answered 401 before any handler runs) and hands the admitted Peer to the
*   handler. Calling the removed method here threw, and the server's
*   last-resort guard answered **400 with an empty body** — which is what turned
*   the whole Web board page (and the sidebar badge) into "Unexpected end of
*   JSON input" on dsh 0.2.2-rc.3.
*
* Fail closed: no fence AND no admitted Peer means the route must not answer.
* @param ctx - plugin context.
* @param req - incoming request.
* @param res - response to end when rejected.
* @param peer - the Peer the host admitted for this request, when it passes one.
* @returns true when the request was rejected and the handler must stop.
*/
function rejectUntrusted(ctx, req, res, peer) {
	const connection = connectionTrustOf(ctx);
	if (connection !== void 0 && typeof connection.requestRejection === "function") {
		const rejection = connection.requestRejection(req);
		if (rejection === void 0) return false;
		res.statusCode = rejection;
		res.end();
		return true;
	}
	if (peer !== void 0) return false;
	sendJson(res, 401, {
		ok: false,
		error: "kanban: this route requires an authenticated session"
	});
	return true;
}
/** Require `application/json` on mutating routes (blocks cross-site form posts). */
function requireJsonContentType(req, res) {
	const contentType = req.headers["content-type"] ?? "";
	if (/^application\/json\b/i.test(contentType)) return false;
	sendJson(res, 415, {
		ok: false,
		error: "kanban: content-type must be application/json"
	});
	return true;
}
/** Parse and validate a route workspace path; responds 400 and returns undefined. */
function routeWorkspace(value, res, field) {
	if (value === null || value === void 0 || value === "") {
		sendJson(res, 400, {
			ok: false,
			error: `kanban: ${field} requires a cwd`
		});
		return;
	}
	if (!isAbsolute(value) || value.includes("\0")) {
		sendJson(res, 400, {
			ok: false,
			error: "kanban: cwd must be an absolute path"
		});
		return;
	}
	return value;
}
/** Require the workspace to exist already; a route never creates directories. */
async function requireExistingWorkspace(cwd, res) {
	try {
		if ((await stat(cwd)).isDirectory()) return true;
	} catch {}
	sendJson(res, 400, {
		ok: false,
		error: `kanban: workspace does not exist (${cwd})`
	});
	return false;
}
/** Map a handler error to its response (payload limits get 413, not 500). */
function sendRouteError(res, error) {
	if (res.writableEnded) return;
	const message = error instanceof Error ? error.message : String(error);
	sendJson(res, /too large/i.test(message) ? 413 : 500, {
		ok: false,
		error: message
	});
}
/** Register GET/POST /kanban/api — the Web board page's data channel. */
function registerWebApi(ctx) {
	const server = ctx.get("webServer");
	if (server === void 0) return;
	ctx.effect(() => server.register({
		kind: "prefix",
		path: "/kanban/api",
		handler: (req, res, peer) => {
			if (rejectUntrusted(ctx, req, res, peer)) return;
			handle(req, res).catch((error) => sendRouteError(res, error));
		}
	}), "kanban: /kanban/api");
	ctx.effect(() => server.register({
		kind: "prefix",
		path: "/kanban/spec",
		handler: (req, res, peer) => {
			if (rejectUntrusted(ctx, req, res, peer)) return;
			handleSpec(req, res).catch((error) => sendRouteError(res, error));
		}
	}), "kanban: /kanban/spec");
	ctx.effect(() => server.register({
		kind: "prefix",
		path: "/kanban/counts",
		handler: (req, res, peer) => {
			if (rejectUntrusted(ctx, req, res, peer)) return;
			handleCounts(req, res).catch((error) => sendRouteError(res, error));
		}
	}), "kanban: /kanban/counts");
	ctx.effect(() => server.register({
		kind: "prefix",
		path: "/kanban/archive",
		handler: (req, res, peer) => {
			if (rejectUntrusted(ctx, req, res, peer)) return;
			handleArchive(req, res).catch((error) => sendRouteError(res, error));
		}
	}), "kanban: /kanban/archive");
	async function handleCounts(req, res) {
		if ((req.method ?? "GET") !== "GET") {
			sendJson(res, 405, {
				ok: false,
				error: `kanban: method ${req.method ?? ""} not allowed`
			});
			return;
		}
		const cwd = routeWorkspace(new URL(req.url ?? "/", "http://localhost").searchParams.get("cwd"), res, "GET /kanban/counts");
		if (cwd === void 0 || !await requireExistingWorkspace(cwd, res)) return;
		const open = (await readBoard(cwd)).cards.filter((card) => card.status === "todo" || card.status === "in_progress").length;
		sendJson(res, 200, {
			ok: true,
			open,
			cwd
		});
	}
	async function handleSpec(req, res) {
		const method = req.method ?? "GET";
		if (method === "GET") {
			const cwd = routeWorkspace(new URL(req.url ?? "/", "http://localhost").searchParams.get("cwd"), res, "GET /kanban/spec");
			if (cwd === void 0 || !await requireExistingWorkspace(cwd, res)) return;
			const spec = await effectiveNoteSpec(cwd);
			sendJson(res, 200, {
				ok: true,
				specVersion: spec.specVersion,
				pluginSpecVersion: 2,
				noteClasses: spec.noteClasses,
				noteFormat: spec.noteFormat,
				nonTrivialDefinition: spec.nonTrivialDefinition,
				hasOverrides: spec.hasOverrides,
				overridesPath: noteOverridesPath(cwd)
			});
			return;
		}
		if (method === "POST") {
			if (requireJsonContentType(req, res)) return;
			const raw = await readBody(req);
			let body;
			try {
				body = JSON.parse(raw);
			} catch (error) {
				sendJson(res, 400, {
					ok: false,
					error: `kanban: invalid JSON body: ${error.message}`
				});
				return;
			}
			const cwd = routeWorkspace(body.cwd, res, "POST /kanban/spec");
			if (cwd === void 0 || !await requireExistingWorkspace(cwd, res)) return;
			await writeNoteOverrides(cwd, {
				...body.noteClasses !== void 0 ? { noteClasses: body.noteClasses } : {},
				...body.noteFormat !== void 0 ? { noteFormat: body.noteFormat } : {},
				...body.nonTrivialDefinition !== void 0 ? { nonTrivialDefinition: body.nonTrivialDefinition } : {},
				...body.acknowledgeSpecVersion !== void 0 ? { specVersion: body.acknowledgeSpecVersion } : {}
			});
			const spec = await effectiveNoteSpec(cwd);
			sendJson(res, 200, {
				ok: true,
				specVersion: spec.specVersion,
				pluginSpecVersion: 2,
				noteClasses: spec.noteClasses,
				noteFormat: spec.noteFormat,
				nonTrivialDefinition: spec.nonTrivialDefinition,
				hasOverrides: spec.hasOverrides,
				overridesPath: noteOverridesPath(cwd)
			});
			return;
		}
		sendJson(res, 405, {
			ok: false,
			error: `kanban: method ${method} not allowed`
		});
	}
	async function handleArchive(req, res) {
		const method = req.method ?? "GET";
		if (method === "GET") {
			const cwd = routeWorkspace(new URL(req.url ?? "/", "http://localhost").searchParams.get("cwd"), res, "GET /kanban/archive");
			if (cwd === void 0 || !await requireExistingWorkspace(cwd, res)) return;
			sendJson(res, 200, {
				ok: true,
				...await readArchive(cwd)
			});
			return;
		}
		if (method === "POST") {
			if (requireJsonContentType(req, res)) return;
			const raw = await readBody(req);
			let body;
			try {
				body = JSON.parse(raw);
			} catch (error) {
				sendJson(res, 400, {
					ok: false,
					error: `kanban: invalid JSON body: ${error.message}`
				});
				return;
			}
			const cwd = routeWorkspace(body.cwd, res, "POST /kanban/archive");
			if (cwd === void 0 || !await requireExistingWorkspace(cwd, res)) return;
			try {
				if (body.op !== "update") throw new TypeError(`kanban: unknown archive op ${JSON.stringify(body.op)}`);
				if (body.id === void 0) throw new TypeError("kanban: archive update requires id");
				if (typeof body.id !== "string") throw new TypeError("kanban: archive update id must be a string");
				for (const field of [
					"status",
					"createdAt",
					"updatedAt"
				]) if (body[field] !== void 0) throw new TypeError(`kanban: archived card update cannot change ${field}`);
				const patch = {};
				if (body.title !== void 0) patch.title = body.title;
				if (body.description !== void 0) patch.description = body.description;
				if (body.summary !== void 0) patch.summary = body.summary;
				if (body.rationale !== void 0) patch.rationale = body.rationale;
				if (body.rejected !== void 0) patch.rejected = body.rejected;
				if (body.tags !== void 0) {
					if (!Array.isArray(body.tags) || body.tags.some((tag) => typeof tag !== "string")) throw new TypeError("kanban: tags must be an array of strings");
					patch.tags = body.tags;
				}
				sendJson(res, 200, {
					ok: true,
					...(await updateArchivedCard(cwd, body.id, patch)).view
				});
			} catch (error) {
				sendJson(res, 400, {
					ok: false,
					error: error instanceof Error ? error.message : String(error)
				});
			}
			return;
		}
		sendJson(res, 405, {
			ok: false,
			error: `kanban: method ${method} not allowed`
		});
	}
	async function handle(req, res) {
		const method = req.method ?? "GET";
		if (method === "GET") {
			const cwd = routeWorkspace(new URL(req.url ?? "/", "http://localhost").searchParams.get("cwd"), res, "GET /kanban/api");
			if (cwd === void 0 || !await requireExistingWorkspace(cwd, res)) return;
			sendJson(res, 200, {
				ok: true,
				...await viewOf(cwd)
			});
			return;
		}
		if (method === "POST") {
			if (requireJsonContentType(req, res)) return;
			const raw = await readBody(req);
			let body;
			try {
				body = JSON.parse(raw);
			} catch (error) {
				sendJson(res, 400, {
					ok: false,
					error: `kanban: invalid JSON body: ${error.message}`
				});
				return;
			}
			const cwd = routeWorkspace(body.cwd, res, "POST /kanban/api");
			if (cwd === void 0 || !await requireExistingWorkspace(cwd, res)) return;
			try {
				sendJson(res, 200, {
					ok: true,
					...await applyMutation(cwd, body)
				});
			} catch (error) {
				sendJson(res, 400, {
					ok: false,
					error: error instanceof Error ? error.message : String(error)
				});
			}
			return;
		}
		sendJson(res, 405, {
			ok: false,
			error: `kanban: method ${method} not allowed`
		});
	}
}
export { NOTE_CLASSES, apply, ensureSkillInstalled, inject, literalPromptText, name, parseSkillMarkdown, registerSkillRuntime, skillSourceFile, skillTargetFile };
