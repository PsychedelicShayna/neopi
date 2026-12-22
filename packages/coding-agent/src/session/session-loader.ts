import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { setImmediate } from "node:timers/promises";
import {
	ConcatSink,
	getBlobsDir,
	isEisdir,
	isEnoent,
	isEnotdir,
	isRecord,
	JSONL_PARSE_WINDOW,
	jsonlWindowEnd,
	parseJsonlLenient,
	parseJsonlLenientAsync,
} from "@oh-my-pi/pi-utils";
import * as snapcompact from "@oh-my-pi/snapcompact";
import { Semaphore } from "../task/parallel";
import {
	BlobStore,
	isBlobRef,
	lazyImageDataSync,
	resolveImageData,
	resolveImageDataSync,
	resolveImageDataUrl,
	resolveImageDataUrlSync,
} from "./blob-store";
import { buildSessionContext } from "./session-context";
import type { FileEntry, SessionEntry, SessionHeader } from "./session-entries";
import { migrateToCurrentVersion } from "./session-migrations";
import { isExternalizableImagePosition, isPersistenceTruncatedString } from "./session-persistence";
import { customSessionStorage, FileSessionStorage, type SessionStorage } from "./session-storage";
import { enotdir } from "./session-storage-errors";
import { readSessionHeaderPrefix } from "./session-header-id";
import {
	parseTitleSlotFromContent,
	parseTitleSlotLine,
	type SessionTitleUpdate,
	titleUpdateFromSlot,
} from "./session-title-slot";
import { hasUnindexedSessionEntries } from "./session-migrations";
import { walkSessionBranch } from "./session-context";

const LF = new Uint8Array([0x0a]);

const STREAM_LOAD_THRESHOLD_BYTES = 8 * 1024 * 1024;
const STREAM_YIELD_BYTES = 1 * 1024 * 1024;
const STREAM_YIELD_ENTRIES = 8_192;
/**
 * Bytes per read of the streaming loader: the first read is small so a scan
 * that stops after a few records parses little, and each later read doubles up
 * to the full size.
 */
const STREAM_FIRST_READ_BYTES = 64 * 1024;
const STREAM_READ_BYTES = 1 * 1024 * 1024;
const BLOB_READ_CONCURRENCY = 8;

/**
 * Complete optional accounting fields from persisted/imported assistant turns.
 * Complete provider usage is left untouched; missing prices never discard reported tokens.
 */
export function normalizeAssistantUsage(message: Extract<AgentMessage, { role: "assistant" }>): boolean {
	const usage = message.usage;
	if (
		usage &&
		usage.input !== undefined &&
		usage.output !== undefined &&
		usage.cacheRead !== undefined &&
		usage.cacheWrite !== undefined &&
		usage.totalTokens !== undefined &&
		usage.cost?.input !== undefined &&
		usage.cost.output !== undefined &&
		usage.cost.cacheRead !== undefined &&
		usage.cost.cacheWrite !== undefined &&
		usage.cost.total !== undefined
	) {
		return false;
	}
	const input = usage?.input ?? 0;
	const output = usage?.output ?? 0;
	const cacheRead = usage?.cacheRead ?? 0;
	const cacheWrite = usage?.cacheWrite ?? 0;
	const cost = usage?.cost;
	message.usage = {
		...usage,
		input,
		output,
		cacheRead,
		cacheWrite,
		totalTokens:
			usage?.totalTokens ??
			input +
				output +
				cacheRead +
				cacheWrite +
				(usage?.orchestration?.input ?? 0) +
				(usage?.orchestration?.cacheRead ?? 0) +
				(usage?.orchestration?.output ?? 0),
		cost: {
			...cost,
			input: cost?.input ?? 0,
			output: cost?.output ?? 0,
			cacheRead: cost?.cacheRead ?? 0,
			cacheWrite: cost?.cacheWrite ?? 0,
			total:
				cost?.total ?? (cost?.input ?? 0) + (cost?.output ?? 0) + (cost?.cacheRead ?? 0) + (cost?.cacheWrite ?? 0),
		},
	};
	return true;
}

export interface VisitEntriesFromFileStreamOptions {
	/** Stop after the visitor returns `false`. */
	shouldContinue?: () => boolean;
	/** Stop after this many valid or malformed JSONL records have been consumed. */
	maxRecords?: number;
	/** Read at most this many bytes from the file's current prefix. */
	maxBytes?: number;
	/** Yield to the macrotask queue after this many bytes have been consumed. */
	yieldEveryBytes?: number;
	/** Yield to the macrotask queue after this many entries have been visited. */
	yieldEveryEntries?: number;
	/** Called once for every malformed JSONL record skipped by the stream. */
	onMalformedRecord?: () => void;
	/** Rethrow missing source instead of visiting nothing (fork backstop). */
	throwIfMissing?: boolean;
	/**
	 * Called with each stream chunk's byte length as it is consumed. Lets
	 * callers derive the exact snapshot size without re-stating the file.
	 */
	onBytesConsumed?: (bytes: number) => void;
}

/** Controls how a missing session file is handled. */
export interface LoadSessionOptions {
	/** Propagate ENOENT instead of treating the path as a new empty session. */
	throwIfMissing?: boolean;
}

/** Parsed session entries plus corruption metadata needed by writable loaders. */
export interface SessionLoadResult {
	entries: FileEntry[];
	titleSlot: SessionTitleUpdate | undefined;
	malformedRecords: number;
	/** Byte length of the snapshot actually parsed, or `null` when the path did not exist. */
	sourceSize?: number | null;
	/** Whether non-empty session data was found without a valid leading session header. */
	invalidHeader: boolean;
}

function splitTitleSlot(content: string): { body: string; slot: SessionTitleUpdate | undefined } {
	const slot = titleUpdateFromSlot(parseTitleSlotFromContent(content));
	if (!slot) return { body: content, slot: undefined };
	const newlineIndex = content.indexOf("\n");
	return { body: content.slice(newlineIndex + 1), slot };
}

function isValidSessionHeader(entry: FileEntry | undefined): entry is SessionHeader {
	return entry?.type === "session" && typeof entry.id === "string";
}

function applyTitleSlot(entry: FileEntry | undefined, slot: SessionTitleUpdate | undefined): void {
	if (!slot || !isValidSessionHeader(entry)) return;
	if (slot.title && slot.title.length > 0) {
		entry.title = slot.title;
	} else {
		delete entry.title;
	}
	if (slot.source) {
		entry.titleSource = slot.source;
	} else {
		delete entry.titleSource;
	}
}

function sessionContentReader(content: string) {
	const { body, slot } = splitTitleSlot(content);
	let malformedRecords = 0;
	return {
		body,
		onMalformedRecord: () => {
			malformedRecords++;
		},
		result(entries: FileEntry[]): SessionLoadResult {
			applyTitleSlot(entries[0], slot);
			return {
				entries,
				titleSlot: slot,
				malformedRecords,
				sourceSize: Buffer.byteLength(content, "utf8"),
				invalidHeader: entries.length > 0 ? !isValidSessionHeader(entries[0]) : malformedRecords > 0,
			};
		},
	};
}

/** Parse session JSONL while stripping and folding the optional fixed title slot. */
export function parseSessionContent(content: string): SessionLoadResult {
	const reader = sessionContentReader(content);
	return reader.result(parseJsonlLenient<FileEntry>(reader.body, reader));
}

/** Read the bounded session header without parsing the rest of the transcript. */
export async function readSessionHeader(filePath: string): Promise<SessionHeader | undefined> {
	try {
		return (await readSessionHeaderPrefix(filePath))?.header;
	} catch (err) {
		if (isEnoent(err) || isEnotdir(err) || isEisdir(err)) return undefined;
		throw err;
	}
}

/**
 * The session id in `filePath`'s header, or `undefined` when there is no file
 * there or it does not start with a valid session header. Reads
 * {@link SESSION_HEADER_FIRST_READ} bytes, and up to
 * {@link SESSION_HEADER_READ_LIMIT} only when the first record runs past them.
 */
export async function readSessionHeaderId(filePath: string): Promise<string | undefined> {
	return (await readSessionHeader(filePath))?.id;
}

/** Parse session JSONL and visit each entry without retaining prior entries. */
export async function visitEntriesFromFileStream(
	filePath: string,
	visit: (entry: FileEntry) => void | boolean,
	options: VisitEntriesFromFileStreamOptions = {},
): Promise<SessionTitleUpdate | undefined> {
	let titleSlot: SessionTitleUpdate | undefined;
	let sawFirstLine = false;
	let sawFirstEntry = false;
	let bytesSinceYield = 0;
	let parseWorkSinceYield = 0;
	let entriesSinceYield = 0;
	let recordsSeen = 0;
	const maxRecords = Math.max(0, options.maxRecords ?? Number.POSITIVE_INFINITY);
	let stopped = false;
	let visitorThrew = false;
	const yieldEveryBytes = Math.max(0, options.yieldEveryBytes ?? STREAM_YIELD_BYTES);
	const yieldEveryEntries = Math.max(0, options.yieldEveryEntries ?? STREAM_YIELD_ENTRIES);
	const maxBytes = Math.max(0, options.maxBytes ?? Number.POSITIVE_INFINITY);
	const remainingBytes = Number.isFinite(maxBytes) ? Math.trunc(maxBytes) : Number.POSITIVE_INFINITY;
	// Bytes, not text: a multibyte UTF-8 sequence straddling a chunk boundary
	// stays intact, and Bun.JSONL.parseChunk takes typed arrays directly. Only
	// the unconsumed remainder is held (≤ one record + a chunk), so the ≥8MiB
	// memory guard holds — the file is never fully loaded.
	const sink = new ConcatSink();
	const decoder = new TextDecoder();

	const yieldToMacrotask = (nextParse = 0): Promise<void> | undefined => {
		const bytesReady = yieldEveryBytes === 0 || bytesSinceYield < yieldEveryBytes;
		const entriesReady = yieldEveryEntries === 0 || entriesSinceYield < yieldEveryEntries;
		const parseReady = parseWorkSinceYield === 0 || parseWorkSinceYield + nextParse <= JSONL_PARSE_WINDOW;
		if (bytesReady && entriesReady && parseReady) return;
		bytesSinceYield = 0;
		entriesSinceYield = 0;
		parseWorkSinceYield = 0;
		return setImmediate();
	};

	const hasPayload = (bytes: Uint8Array, start: number, end: number): boolean => {
		for (let index = start; index < end; index++) {
			const byte = bytes[index];
			if (byte !== 0x09 && byte !== 0x0a && byte !== 0x0d && byte !== 0x20) return true;
		}
		return false;
	};

	const drain = async (endOfInput = false): Promise<void> => {
		const view = sink.flush();
		if (!view) return;
		// Only newline-terminated bytes may reach the parser: a trailing fragment
		// in the same call turns an end-of-input `done` into a syntax error at the
		// preceding newline, which would then be miscounted as a malformed record.
		const lastNewline = view.lastIndexOf(0x0a);
		if (lastNewline === -1) return;
		let buffer: Uint8Array = view.subarray(0, lastNewline + 1);
		let consumed = 0;
		const advance = (count: number): void => {
			consumed += count;
			buffer = buffer.subarray(count);
		};
		// Bound the native parse itself, not just the subsequent visitor calls.
		let window = JSONL_PARSE_WINDOW;
		while (buffer.length > 0 && !stopped) {
			if (recordsSeen >= maxRecords) {
				stopped = true;
				break;
			}
			const end = jsonlWindowEnd(buffer, 0, window);
			const partial = end < buffer.length;
			const input = partial ? buffer.subarray(0, end) : buffer;
			const pause = yieldToMacrotask(input.length);
			if (pause) await pause;
			parseWorkSinceYield += input.length;
			const { values, error, read, done } = Bun.JSONL.parseChunk(input);
			for (const value of values) {
				if (recordsSeen >= maxRecords) {
					stopped = true;
					break;
				}
				if (options.shouldContinue && !options.shouldContinue()) {
					stopped = true;
					break;
				}
				const entry = value as FileEntry;
				if (!sawFirstEntry) {
					sawFirstEntry = true;
					applyTitleSlot(entry, titleSlot);
				}
				try {
					if (visit(entry) === false) {
						stopped = true;
						break;
					}
					recordsSeen++;
					entriesSinceYield++;
					if (recordsSeen >= maxRecords) {
						stopped = true;
						break;
					}
				} catch (err) {
					visitorThrew = true;
					throw err;
				}
				const pause = yieldToMacrotask();
				if (pause) await pause;
			}
			if (stopped) break;
			if (error) {
				// Malformed record: skip past the next newline and continue.
				const nextNewline = buffer.indexOf(0x0a, read);
				if (nextNewline === -1) break; // rest of the bad line not yet received
				if (hasPayload(buffer, read, nextNewline)) options.onMalformedRecord?.();
				recordsSeen++;
				advance(nextNewline + 1);
				window = 1;
				if (recordsSeen >= maxRecords) {
					stopped = true;
					break;
				}
				continue;
			}
			if (read === 0) {
				if (done && partial) {
					// An entire window of whitespace is consumed without producing a value.
					advance(input.length);
					window = JSONL_PARSE_WINDOW;
					continue;
				}
				if (partial) {
					// The record runs past the window, not past the buffered input.
					window = Math.max(window, input.length) * 2;
					continue;
				}
				// Incomplete value awaiting more bytes. Once the input has ended nothing more
				// is coming, so it is a truncated record (parseJsonlLenient counts it too).
				if (endOfInput) {
					if (hasPayload(buffer, 0, buffer.length)) options.onMalformedRecord?.();
					recordsSeen++;
					advance(buffer.length);
				}
				break;
			}
			advance(read);
			if (done) {
				// The parser reached the end of its input; whatever trails the last value is whitespace.
				advance(input.length - read);
				if (!partial) break;
			}
			if (partial) window = Math.min(JSONL_PARSE_WINDOW, Math.max(window, input.length) * 2);
		}
		sink.consume(consumed);
	};

	let handle: fs.FileHandle | undefined;
	try {
		// One reused buffer read through the file handle, not Bun.file().stream(),
		// whose chunk size depends on the platform. sink.append copies each chunk,
		// so the next read may overwrite it. Reading stops at the size the file had
		// when opened: records appended while the visitor runs are left for the next
		// load, as are bytes past the byte budget.
		handle = await fs.open(filePath, "r");
		let unread = Math.min(maxBytes, (await handle.stat()).size);
		const readBuffer = Buffer.allocUnsafe(Math.min(STREAM_READ_BYTES, unread));
		let readSize = STREAM_FIRST_READ_BYTES;
		while (unread > 0 && !stopped) {
			const { bytesRead } = await handle.read(readBuffer, 0, Math.min(readSize, unread), null);
			if (bytesRead === 0) break;
			readSize = Math.min(readSize * 2, STREAM_READ_BYTES);
			const chunk = readBuffer.subarray(0, bytesRead);
			unread -= bytesRead;
			bytesSinceYield += bytesRead;
			options.onBytesConsumed?.(bytesRead);
			// Parsing before the chunk closes a line re-scans the unfinished record
			// on every chunk, which is quadratic for large records.
			if (chunk.lastIndexOf(0x0a) === -1) {
				// Skipping drain() also skips the only enforcement of the record cap,
				// so re-check it here: a delimiter-free file would otherwise be read
				// and buffered in full despite an exhausted budget.
				if (recordsSeen >= maxRecords) {
					stopped = true;
					break;
				}
				sink.append(chunk);
				await yieldToMacrotask();
				continue;
			}
			sink.append(chunk);
			// The optional fixed-width title slot is a physical first line that is
			// NOT JSON; peel it before the parser would (correctly) reject it. The
			// first line ends at a '\n' byte, so it is a complete UTF-8 sequence and
			// safe to decode. A non-slot first line is a real entry and is left for
			// the parser; a blank first line is left for the parser to skip.
			if (!sawFirstLine) {
				const buffered = sink.flush()!;
				const newline = buffered.indexOf(0x0a);
				if (newline !== -1) {
					sawFirstLine = true;
					const firstLine = decoder.decode(buffered.subarray(0, newline)).trim();
					if (firstLine) {
						const slot = parseTitleSlotLine(firstLine);
						if (slot) {
							titleSlot = titleUpdateFromSlot(slot);
							sink.consume(newline + 1);
						}
					}
				}
			}
			// parseChunk can leave a value unfinished even after a newline; the
			// sink keeps that remainder for the next chunk.
			await drain();
			await yieldToMacrotask();
		}
		// A trailing record without a final newline: terminate it so the parser
		// can complete it (readline yielded it; parseChunk needs the delimiter).
		if (!stopped && !sink.isEmpty) {
			sink.append(LF);
			await drain(true);
		}
	} catch (err) {
		if (visitorThrew) throw err;
		if (options.throwIfMissing && (isEnoent(err) || isEnotdir(err))) {
			throw err;
		}
		if (isEnoent(err)) {
			return undefined;
		}
		throw err;
	} finally {
		await handle?.close();
	}

	return titleSlot;
}
/** Exported for testing — the ≥8MiB streaming path (works on any file size). */
export async function loadEntriesFromFileStream(
	filePath: string,
	options?: Pick<VisitEntriesFromFileStreamOptions, "throwIfMissing">,
): Promise<SessionLoadResult> {
	const entries: FileEntry[] = [];
	let malformedRecords = 0;
	let bytesConsumed = 0;
	const titleSlot = await visitEntriesFromFileStream(
		filePath,
		entry => {
			entries.push(entry);
		},
		{
			onMalformedRecord: () => {
				malformedRecords++;
			},
			throwIfMissing: options?.throwIfMissing,
			onBytesConsumed: bytes => {
				bytesConsumed += bytes;
			},
		},
	);
	return {
		entries,
		titleSlot,
		malformedRecords,
		sourceSize: bytesConsumed,
		invalidHeader: entries.length > 0 ? !isValidSessionHeader(entries[0]) : malformedRecords > 0,
	};
}
/** Exported for compaction.test.ts */
export function parseSessionEntries(content: string): FileEntry[] {
	return parseSessionContent(content).entries;
}
function shouldStreamEntries(storage: SessionStorage, size: number): boolean {
	return customSessionStorage(storage) === undefined && size >= STREAM_LOAD_THRESHOLD_BYTES;
}

async function loadWithKnownSize(
	filePath: string,
	storage: SessionStorage,
	size: number,
	options?: { throwIfMissing?: boolean },
): Promise<SessionLoadResult> {
	let loaded: SessionLoadResult;
	if (shouldStreamEntries(storage, size)) {
		loaded = await loadEntriesFromFileStream(filePath, { throwIfMissing: options?.throwIfMissing });
	} else {
		const reader = sessionContentReader(await storage.readText(filePath));
		loaded = reader.result(await parseJsonlLenientAsync<FileEntry>(reader.body, reader));
	}
	return loaded.invalidHeader ? { ...loaded, entries: [] } : loaded;
}

/**
 * Windows reports ENOENT when a path component is a regular file, where POSIX
 * yields ENOTDIR. Inspecting the leaf itself and then climbing to the first
 * existing ancestor distinguishes that path error from a genuinely missing
 * file.
 */
export async function hasFileAsPathComponent(filePath: string): Promise<boolean> {
	let current = path.resolve(filePath);
	for (;;) {
		try {
			return !(await fs.stat(current)).isDirectory();
		} catch {
			// Missing component: climb to the first existing ancestor.
		}
		const parent = path.dirname(current);
		if (parent === current) return false;
		current = parent;
	}
}

/** Load and validate a session while retaining malformed-record diagnostics. */
export async function loadSessionFile(
	filePath: string,
	storage: SessionStorage = new FileSessionStorage(),
	options: LoadSessionOptions = {},
): Promise<SessionLoadResult> {
	try {
		const statSize = storage.statSync(filePath).size;
		return await loadWithKnownSize(filePath, storage, statSize, options);
	} catch (caught) {
		// Windows reports ENOENT where POSIX reports ENOTDIR for a path running
		// through a regular file; restore ENOTDIR so that path error is never
		// masked as a missing session.
		const err =
			isEnoent(caught) &&
			process.platform === "win32" &&
			customSessionStorage(storage) === undefined &&
			(await hasFileAsPathComponent(filePath))
				? enotdir(filePath)
				: caught;
		if (options?.throwIfMissing && (isEnoent(err) || isEnotdir(err))) {
			throw err;
		}
		if (isEnoent(err)) {
			return {
				entries: [],
				titleSlot: undefined,
				malformedRecords: 0,
				sourceSize: null,
				invalidHeader: false,
			};
		}
		throw err;
	}
}

/**
 * Load the valid entries from a session file, skipping malformed records.
 * Each call returns freshly parsed entries owned by the caller.
 */
export async function loadEntriesFromFile(
	filePath: string,
	storage: SessionStorage = new FileSessionStorage(),
	options?: { throwIfMissing?: boolean },
): Promise<FileEntry[]> {
	return (await loadSessionFile(filePath, storage, options)).entries;
}

/**
 * Visit session entries, using bounded streaming for large file-backed journals.
 * Small files and non-file backends keep the existing full-load path.
 */
export async function visitEntriesFromFile(
	filePath: string,
	visit: (entry: FileEntry) => void | boolean,
	storage: SessionStorage = new FileSessionStorage(),
): Promise<void> {
	const size = storage.statSync(filePath).size;
	if (shouldStreamEntries(storage, size)) {
		let sawFirstEntry = false;
		await visitEntriesFromFileStream(filePath, entry => {
			if (!sawFirstEntry) {
				sawFirstEntry = true;
				if (!isValidSessionHeader(entry)) return false;
			}
			return visit(entry);
		});
		return;
	}

	for (const entry of (await loadWithKnownSize(filePath, storage, size)).entries) {
		if (visit(entry) === false) return;
	}
}

function hexDigit(byte: number): number {
	if (byte >= 0x30 && byte <= 0x39) return byte - 0x30;
	if (byte >= 0x41 && byte <= 0x46) return byte - 0x37;
	if (byte >= 0x61 && byte <= 0x66) return byte - 0x57;
	return -1;
}

/**
 * The ways JSON text can spell one string: verbatim, or with some UTF-16 units as `\uXXXX` escapes. Only
 * for strings without `"`, `\`, `/` or control characters, which JSON also spells with short escapes.
 */
interface StringSpellings {
	/** The string's JSON form with no escapes. */
	quoted: Buffer;
	/** `\uXXX` (all but the last hex digit, each letter in either case) of an escaped unit, and its value. */
	escapes: { prefix: Buffer; high: number }[];
	units: ReadonlySet<number>;
}

function stringSpellings(value: string): StringSpellings {
	const units = new Set<number>();
	for (let index = 0; index < value.length; index++) units.add(value.charCodeAt(index));
	const escapes = new Map<string, number>();
	for (const unit of units) {
		let spellings = ["\\u"];
		for (const digit of unit.toString(16).padStart(4, "0").slice(0, 3)) {
			const upper = digit.toUpperCase();
			spellings = spellings.flatMap(head => (upper === digit ? [head + digit] : [head + digit, head + upper]));
		}
		for (const spelling of spellings) escapes.set(spelling, unit >> 4);
	}
	return {
		quoted: Buffer.from(JSON.stringify(value), "utf8"),
		escapes: Array.from(escapes, ([prefix, high]) => ({ prefix: Buffer.from(prefix, "latin1"), high })),
		units,
	};
}

/**
 * Whether the JSON text in `line` may hold a string equal to the one `spellings` describes: verbatim, or
 * with at least one of its units escaped as `\uXXXX`. Lines with neither cannot hold it.
 */
function mayHoldString(line: Buffer, spellings: StringSpellings): boolean {
	if (line.indexOf(spellings.quoted) !== -1) return true;
	for (const { prefix, high } of spellings.escapes) {
		for (let at = line.indexOf(prefix); at !== -1; at = line.indexOf(prefix, at + 1)) {
			const last = at + prefix.length < line.length ? hexDigit(line[at + prefix.length]) : -1;
			if (last !== -1 && spellings.units.has(high * 16 + last)) return true;
		}
	}
	return false;
}

function isJsonWhitespace(byte: number): boolean {
	return byte === 0x20 || byte === 0x09 || byte === 0x0d || byte === 0x0a;
}

/**
 * The header and the entries a large journal's lines may hold an entry of `type` in, in file order, without
 * decoding or parsing the other lines. `null` when the journal is not framed one record per line (a record
 * spanning lines, a line that is not an object) or its header does not parse on its own line: skipping
 * lines is sound only for line-framed records, so the caller visits the whole journal instead.
 */
async function scanEntriesOfType(filePath: string, type: string): Promise<FileEntry[] | null> {
	const spellings = stringSpellings(type);
	const entries: FileEntry[] = [];
	let titleSlot: SessionTitleUpdate | undefined;
	let sawFirstLine = false;
	let sawHeader = false;
	let framed = true;

	/** Scan one newline-terminated line, clearing `framed` once the journal proves not line-framed. */
	const scanLine = (line: Buffer): void => {
		if (!sawFirstLine) {
			sawFirstLine = true;
			const slot = parseTitleSlotLine(line.toString("utf8").trim());
			if (slot) {
				titleSlot = titleUpdateFromSlot(slot);
				return;
			}
		}
		let start = 0;
		while (start < line.length && isJsonWhitespace(line[start])) start++;
		if (start === line.length) return;
		let end = line.length - 1;
		while (isJsonWhitespace(line[end])) end--;
		// A record spanning lines leaves a line that does not both open and close an object: after a
		// line closing a value, JSON continues with `,`, `}` or `]`, never `{`.
		if (line[start] !== 0x7b || line[end] !== 0x7d) {
			framed = false;
			return;
		}
		if (!sawHeader) {
			const { values, error } = Bun.JSONL.parseChunk(line);
			const header = values[0] as FileEntry | undefined;
			if (error || values.length !== 1 || !isValidSessionHeader(header)) {
				framed = false;
				return;
			}
			sawHeader = true;
			applyTitleSlot(header, titleSlot);
			entries.push(header);
			return;
		}
		if (!mayHoldString(line, spellings)) return;
		// Like the full parser, keep the records before a malformed one and skip the rest of its line.
		for (const value of Bun.JSONL.parseChunk(line).values) entries.push(value as FileEntry);
	};

	const sink = new ConcatSink();
	const scanBuffered = (): void => {
		const view = sink.flush();
		if (!view) return;
		const buffered = Buffer.from(view.buffer, view.byteOffset, view.byteLength);
		let offset = 0;
		while (framed) {
			const newline = buffered.indexOf(0x0a, offset);
			if (newline === -1) break;
			scanLine(buffered.subarray(offset, newline + 1));
			offset = newline + 1;
		}
		sink.consume(offset);
	};

	const handle = await fs.open(filePath, "r");
	try {
		const readBuffer = Buffer.allocUnsafe(STREAM_READ_BYTES);
		let bytesSinceYield = 0;
		while (framed) {
			const { bytesRead } = await handle.read(readBuffer, 0, readBuffer.length, null);
			if (bytesRead === 0) break;
			const chunk = readBuffer.subarray(0, bytesRead);
			sink.append(chunk);
			if (chunk.lastIndexOf(0x0a) !== -1) scanBuffered();
			bytesSinceYield += bytesRead;
			if (bytesSinceYield >= STREAM_YIELD_BYTES) {
				bytesSinceYield = 0;
				await setImmediate();
			}
		}
	} finally {
		await handle.close();
	}
	// A trailing record without a final newline.
	if (framed && !sink.isEmpty) {
		sink.append(LF);
		scanBuffered();
	}
	return framed && sawHeader ? entries : null;
}

/**
 * Visit the session header and every entry of `type`, as {@link visitEntriesFromFile} would, plus possibly
 * other entries. A large file-backed journal framed one record per line is scanned without decoding or
 * parsing the lines that cannot hold such an entry; any other journal is visited in full.
 */
export async function visitEntriesOfTypeFromFile(
	filePath: string,
	type: string,
	visit: (entry: FileEntry) => void | boolean,
	storage: SessionStorage = new FileSessionStorage(),
): Promise<void> {
	const size = storage.statSync(filePath).size;
	const scanned = shouldStreamEntries(storage, size) ? await scanEntriesOfType(filePath, type) : null;
	if (!scanned) {
		await visitEntriesFromFile(filePath, visit, storage);
		return;
	}
	for (const entry of scanned) {
		if (visit(entry) === false) return;
	}
}

function hasImageUrl(value: unknown): value is { image_url: string } {
	return typeof value === "object" && value !== null && "image_url" in value && typeof value.image_url === "string";
}

function hasAudioUrl(value: unknown): value is { audio_url: string } {
	return typeof value === "object" && value !== null && "audio_url" in value && typeof value.audio_url === "string";
}

/** A persisted blob reference and the field that holds it. */
interface BlobRefSite {
	ref: string;
	/** Provider image URLs and text records persist the whole string; image payloads persist bare base64. */
	asDataUrl: boolean;
	/** Store the resolved data in place; a blob that is gone resolves to `ref` itself. */
	settle(data: string): void;
}

function fieldSite(holder: Record<string, unknown>, key: string, ref: string, asDataUrl: boolean): BlobRefSite {
	return {
		ref,
		asDataUrl,
		settle: data => {
			holder[key] = data;
		},
	};
}

/**
 * Sites for a Cursor assistant turn's externalized server records. A record whose blob is gone voids the turn's
 * payload: the provider then rebuilds the turn from its content, rather than sending a storage ref as a record.
 */
function collectCursorRecordSites(message: Record<string, unknown>, sites: BlobRefSite[]): void {
	const payload = message.providerPayload;
	if (!isRecord(payload) || payload.type !== "cursorHistory" || !Array.isArray(payload.records)) return;
	const records: unknown[] = payload.records;
	for (let index = 0; index < records.length; index++) {
		const ref = records[index];
		if (typeof ref !== "string" || !isBlobRef(ref)) continue;
		sites.push({
			ref,
			asDataUrl: true,
			settle: data => {
				if (isBlobRef(data)) delete message.providerPayload;
				else records[index] = data;
			},
		});
	}
}

/**
 * Collect the blob references in session image blocks and provider image URLs.
 * Snapcompact frames stay as references until context rebuilding selects them.
 */
function collectBlobRefSites(value: unknown, sites: BlobRefSite[], key?: string): void {
	if (key !== "frames" && isExternalizableImagePosition(value, key) && isBlobRef(value.data)) {
		sites.push(fieldSite(value, "data", value.data, false));
		return;
	}

	if (Array.isArray(value)) {
		for (const item of value) collectBlobRefSites(item, sites, key);
		return;
	}

	if (typeof value !== "object" || value === null) return;
	const holder = value as Record<string, unknown>;
	if (holder.type === "image_generation_call" && typeof holder.result === "string" && isBlobRef(holder.result)) {
		sites.push(fieldSite(holder, "result", holder.result, false));
	}

	if (hasImageUrl(value) && isBlobRef(value.image_url)) {
		sites.push(fieldSite(holder, "image_url", value.image_url, true));
	}
	if (hasAudioUrl(value) && isBlobRef(value.audio_url)) {
		sites.push(fieldSite(holder, "audio_url", value.audio_url, true));
	}

	if (holder.role === "assistant") collectCursorRecordSites(holder, sites);

	for (const childKey in holder) collectBlobRefSites(holder[childKey], sites, childKey);
}

/**
 * Cheap synchronous precheck: does this value's tree contain any `blob:sha256:` string?
 * Early-exits on the first hit, so blob-free entries skip the
 * {@link collectBlobRefSites} descent entirely. Conservative — a blob ref in a
 * non-resolved position still returns true, which only costs an extra (no-op) walk.
 * `skip` is a subtree known to hold only unresolved refs.
 */
function containsBlobRef(value: unknown, skip?: unknown): boolean {
	if (typeof value === "string") return isBlobRef(value);
	if (value === skip) return false;
	if (Array.isArray(value)) {
		for (const item of value) {
			if (containsBlobRef(item, skip)) return true;
		}
		return false;
	}
	if (typeof value !== "object" || value === null) return false;
	const holder = value as Record<string, unknown>;
	for (const key in holder) {
		if (containsBlobRef(holder[key], skip)) return true;
	}
	return false;
}

/**
 * The frames of a compaction's snapcompact archive: their image refs stay unresolved until context
 * rebuilding selects them, and frames hold nothing else that resolves.
 */
function snapcompactArchiveFrames(value: unknown): unknown {
	if (!isRecord(value) || value.type !== "compaction" || !isRecord(value.preserveData)) return undefined;
	const slot = value.preserveData[snapcompact.PRESERVE_KEY];
	return isRecord(slot) ? slot.frames : undefined;
}

/**
 * Older persistence versions truncated oversized frame base64 in place. Recover
 * those archives from their retained source text so an already-wedged session
 * resumes as text instead of sending malformed image data to the provider.
 */
function repairTruncatedSnapcompactFrames(entry: FileEntry): void {
	if (entry.type !== "compaction") return;
	const archive = snapcompact.getPreservedArchive(entry.preserveData);
	if (!archive?.frames.some(frame => isPersistenceTruncatedString(frame.data))) return;
	const slot = entry.preserveData?.[snapcompact.PRESERVE_KEY];
	if (typeof slot !== "object" || slot === null) return;

	if (archive.text) {
		Object.assign(slot, { frames: [], textHead: archive.text, textTail: "" });
		return;
	}
	Object.assign(slot, {
		frames: archive.frames.filter(frame => !isPersistenceTruncatedString(frame.data)),
	});
}

function blobRefSites(values: readonly unknown[]): BlobRefSite[] {
	const sites: BlobRefSite[] = [];
	for (const value of values) {
		if (containsBlobRef(value, snapcompactArchiveFrames(value))) collectBlobRefSites(value, sites);
	}
	return sites;
}

function blobSiteKey(site: BlobRefSite): string {
	return `${site.asDataUrl ? "url" : "base64"}:${site.ref}`;
}

async function resolveBlobRefs(values: readonly unknown[], blobStore: BlobStore): Promise<void> {
	const semaphore = new Semaphore(BLOB_READ_CONCURRENCY);
	const resolved = new Map<string, Promise<string>>();
	await Promise.all(
		blobRefSites(values).map(async site => {
			const key = blobSiteKey(site);
			let data = resolved.get(key);
			if (!data) {
				data = (async () => {
					await semaphore.acquire();
					try {
						return await (site.asDataUrl
							? resolveImageDataUrl(blobStore, site.ref)
							: resolveImageData(blobStore, site.ref));
					} finally {
						semaphore.release();
					}
				})();
				resolved.set(key, data);
			}
			site.settle(await data);
		}),
	);
}

/** The non-header entries, with legacy truncated snapcompact frames repaired before their blobs resolve. */
function entriesForBlobResolution(entries: FileEntry[]): FileEntry[] {
	const sessionEntries = entries.filter(entry => entry.type !== "session");
	for (const entry of sessionEntries) repairTruncatedSnapcompactFrames(entry);
	return sessionEntries;
}

/** Restore the image data that persistence externalized to the blob store, in place. */
export async function resolveBlobRefsInEntries(entries: FileEntry[], blobStore: BlobStore): Promise<void> {
	await resolveBlobRefs(entriesForBlobResolution(entries), blobStore);
}

/** Synchronous {@link resolveBlobRefsInEntries}. */
export function resolveBlobRefsInEntriesSync(entries: FileEntry[], blobStore: BlobStore): void {
	const resolved = new Map<string, string>();
	for (const site of blobRefSites(entriesForBlobResolution(entries))) {
		const key = blobSiteKey(site);
		let data = resolved.get(key);
		if (data === undefined) {
			data = site.asDataUrl
				? resolveImageDataUrlSync(blobStore, site.ref)
				: resolveImageDataSync(blobStore, site.ref);
			resolved.set(key, data);
		}
		site.settle(data);
	}
}

/**
 * Load complete native selected-branch ancestry and the existing collapsed
 * display transcript from one snapshot, without creating a writer/lease.
 * The final journal entry is the authoritative leaf, just as when
 * SessionManager rebuilds its entry index.
 * Pre-tree or wholly unindexed journals retain their transcript, but return null
 * native entries because migration invents IDs that cannot serve as stable identities.
 */
export async function loadSessionBranchReadOnly(
	filePath: string,
): Promise<{ entries: SessionEntry[] | null; leafId: string | null; messages: AgentMessage[] }> {
	const entries = await loadEntriesFromFile(filePath);
	const header = entries.find((entry): entry is SessionHeader => entry.type === "session");
	if ((header && (header.version ?? 1) < 2) || hasUnindexedSessionEntries(entries)) {
		migrateToCurrentVersion(entries);
		return {
			entries: null,
			leafId: null,
			messages: await buildReadOnlySessionMessages(readOnlySessionEntries(entries)),
		};
	}
	migrateToCurrentVersion(entries);
	const byId = new Map<string, SessionEntry>();
	let leafId: string | null = null;
	for (const entry of entries) {
		if (entry.type === "session") continue;
		byId.set(entry.id, entry);
		leafId = entry.id;
	}
	return {
		entries: walkSessionBranch(leafId, byId),
		leafId,
		messages: await buildReadOnlySessionMessages(readOnlySessionEntries(entries)),
	};
}

/**
 * Read-only transcript view of a session file: load entries, migrate to the
 * current version, resolve blob refs, and build the display transcript along
 * the persisted leaf path (last entry). Uses transcript mode (collapsed to the
 * latest compaction) so failed/aborted tail turns stay visible, unlike the
 * provider-context builder which drops them. Does NOT create a writer or take
 * the session lock — safe to call against a file another session is writing.
 */
export async function loadSessionMessagesReadOnly(filePath: string, storage?: SessionStorage): Promise<AgentMessage[]> {
	const sessionEntries = await loadSessionEntriesReadOnly(filePath, storage);
	if (sessionEntries.length === 0) return [];
	return buildReadOnlySessionMessages(sessionEntries);
}

async function buildReadOnlySessionMessages(sessionEntries: SessionEntry[]): Promise<AgentMessage[]> {
	const blobs = new BlobStore(getBlobsDir());
	const { messages } = buildSessionContext(sessionEntries, undefined, undefined, {
		transcript: true,
		collapseCompactedHistory: true,
		resolveFrameData: data => lazyImageDataSync(blobs, data),
	});
	// A collapsed summary carries the remote-compaction replacement history for
	// provider replay only; this transcript is never replayed, and the renderer
	// reads just the summary. Dropping it keeps hydration off every image blob
	// buried in that hidden history.
	const displayMessages = messages.map(message =>
		message.role === "compactionSummary" && message.providerPayload !== undefined
			? { ...message, providerPayload: undefined }
			: message,
	);
	await resolveBlobRefs(displayMessages, blobs);
	return displayMessages;
}

/**
 * Whole text transcript of a session file along the persisted leaf path: every
 * turn, each compaction inline as its summary, so turns number as in the file
 * however often the context was compacted. Image blob refs stay unresolved; the
 * transcript renders text only. No writer, no session lock.
 */
export async function loadSessionTranscriptReadOnly(
	filePath: string,
	storage?: SessionStorage,
): Promise<AgentMessage[]> {
	const sessionEntries = await loadSessionEntriesReadOnly(filePath, storage);
	if (sessionEntries.length === 0) return [];
	return buildSessionContext(sessionEntries, undefined, undefined, { transcript: true }).messages;
}

/** A session file's entries, migrated to the current version, legacy snapcompact frames repaired. */
async function loadSessionEntriesReadOnly(filePath: string, storage?: SessionStorage): Promise<SessionEntry[]> {
	const entries = await loadEntriesFromFile(filePath, storage);
	if (entries.length === 0) return [];
	migrateToCurrentVersion(entries);
	return readOnlySessionEntries(entries);
}

function readOnlySessionEntries(entries: FileEntry[]): SessionEntry[] {
	for (const entry of entries) repairTruncatedSnapcompactFrames(entry);
	return entries.filter((e): e is SessionEntry => e.type !== "session");
}
