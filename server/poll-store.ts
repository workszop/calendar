import fs from "fs";
import path from "path";
import type { Poll } from "../src/types";
import { MAX_POLL_BYTES, POLL_ID_RE } from "../src/utils/limits";
import { decodePoll, encodePoll } from "../src/utils/pollCodec";

// ─── Store contract ───
// Every poll is its own record. Callers never see or rewrite other polls, so a
// write to one poll cannot conflict with a write to another.

/**
 * Read-modify-write step for one poll. It receives a private draft and may
 * mutate it. Returning null or undefined means "do not write". The closure may
 * run more than once (compare-and-swap retries), so it must not keep side
 * effects from an earlier run. An exception it throws aborts the update
 * without a write and reaches the caller as is.
 */
export type PollUpdater<T> = (draft: Poll) => T | null | undefined;

export interface PollStore {
  /** The poll, or null when it does not exist. Rejects with PollUnreadableError when its record is corrupt. */
  get(id: string): Promise<Poll | null>;
  /** Existing polls among `ids`, in the order asked for. Missing and unreadable ids are skipped. */
  getMany(ids: string[]): Promise<Poll[]>;
  /**
   * Stores a new poll. Resolves true when it is stored (including a replay of the
   * very same poll), false when a different poll already owns the id.
   */
  create(poll: Poll): Promise<boolean>;
  /** Applies `fn` to the stored poll. Resolves null when the poll is missing or `fn` skipped the write. */
  update<T>(id: string, fn: PollUpdater<T>): Promise<T | null>;
  /** Removes the poll if it exists. */
  delete(id: string): Promise<void>;
  /**
   * Removes several polls in one write. Only stores where every delete rewrites
   * shared state implement it; the retention sweep prefers it when present.
   */
  deleteMany?(ids: string[]): Promise<void>;
  /** Ids of every stored poll, for the retention sweep. */
  listIds(): Promise<string[]>;
}

// ─── Store errors ───

/** Contention outlasted the retries. The API answers 409 with `retryable: true`. */
export class PollStoreConflictError extends Error {
  readonly status = 409;
  readonly statusCode = 409;
  readonly retryable = true;

  constructor() {
    super("The poll was changed by someone else at the same moment. Please try again.");
    this.name = "PollStoreConflictError";
  }
}

/** A write would make one stored poll larger than MAX_POLL_BYTES. */
export class PollTooLargeError extends Error {
  readonly status = 413;
  readonly statusCode = 413;

  constructor() {
    super(
      `This poll has reached its storage limit of ${Math.round(MAX_POLL_BYTES / 1_000_000)} MB. ` +
        "Remove old responses or dates before saving more."
    );
    this.name = "PollTooLargeError";
  }
}

/** A stored record that is not a readable poll. The API answers 500 with this message. */
export class PollUnreadableError extends Error {
  readonly status = 500;
  readonly statusCode = 500;
  readonly pollId: string;

  constructor(pollId: string, cause: unknown) {
    super(`The stored record for poll ${pollId} is unreadable.`, { cause });
    this.name = "PollUnreadableError";
    this.pollId = pollId;
  }
}

// ─── Shared checks ───

/** Size in bytes of a poll already in the storage format, as compact JSON. */
export function encodedPollBytes(encoded: unknown): number {
  return Buffer.byteLength(JSON.stringify(encoded), "utf8");
}

/** Size of a poll in bytes as it is stored: compact JSON in the storage format. */
export function pollBytes(poll: Poll): number {
  return encodedPollBytes(encodePoll(poll));
}

function assertStoredSize(bytes: number): void {
  if (bytes > MAX_POLL_BYTES) throw new PollTooLargeError();
}

/** Throws PollTooLargeError when the encoded poll may not be stored. */
export function assertEncodedPollSize(encoded: unknown): void {
  assertStoredSize(encodedPollBytes(encoded));
}

/** Whether two polls store as the same record. */
export function samePoll(a: Poll, b: Poll): boolean {
  return JSON.stringify(encodePoll(a)) === JSON.stringify(encodePoll(b));
}

/** Ids outside the public id format can never name a stored poll. */
export function isStorableId(id: string): boolean {
  return POLL_ID_RE.test(id);
}

/** Decodes one stored record, naming the poll in the error when it is corrupt. */
export function readStoredPoll(id: string, data: unknown): Poll {
  try {
    return decodePoll(data);
  } catch (err) {
    throw new PollUnreadableError(id, err);
  }
}

// ─── File store (local server) ───

/**
 * One JSON array file behind the per-poll interface. Writes go through one
 * in-process queue, so concurrent requests never lose updates. The file stays
 * one array of polls; availability is written compactly (see src/utils/pollCodec) and
 * older verbose files keep working. An entry that is not a readable poll is
 * skipped by every read and written back untouched, so one corrupt record
 * neither takes the other polls down nor gets silently dropped.
 */
export function createFilePollStore(dataFile: string): PollStore {
  let cache: { polls: Poll[]; unreadable: unknown[] } | null = null;
  let cacheStamp = "";
  // Cached polls are never mutated, only replaced, so each one's stored text can
  // be reused: a write serialises the poll it changed, not every poll in the file.
  const storedText = new WeakMap<Poll, string>();
  let queue: Promise<unknown> = Promise.resolve();

  function ensureDataFile() {
    fs.mkdirSync(path.dirname(dataFile), { recursive: true });
    if (!fs.existsSync(dataFile)) fs.writeFileSync(dataFile, "[]", "utf-8");
  }

  /** Cheap fingerprint of the file on disk, so out-of-band edits invalidate the cache. */
  function diskStamp(): string {
    try {
      const stat = fs.statSync(dataFile);
      return `${stat.mtimeMs}:${stat.size}`;
    } catch {
      return "";
    }
  }

  function readAll(): { polls: Poll[]; unreadable: unknown[] } {
    let stamp = diskStamp();
    if (cache && stamp === cacheStamp) return cache;
    // No stamp means no file yet: create it, then read it like any other.
    if (!stamp) {
      ensureDataFile();
      stamp = diskStamp();
    }

    // Do not turn malformed storage into an empty one. If JSON.parse or the
    // shape check fails, no write can reach savePolls below.
    const parsed: unknown = JSON.parse(fs.readFileSync(dataFile, "utf-8"));
    if (!Array.isArray(parsed)) throw new Error("Poll store must contain an array.");
    const polls: Poll[] = [];
    const unreadable: unknown[] = [];
    parsed.forEach((entry, index) => {
      try {
        polls.push(decodePoll(entry));
      } catch (err) {
        unreadable.push(entry);
        console.error(`Poll store: entry ${index} of ${dataFile} is not a readable poll; skipping it:`, err);
      }
    });
    cache = { polls, unreadable };
    cacheStamp = stamp;
    return cache;
  }

  const readPolls = () => readAll().polls;

  /** One poll as compact JSON in the storage format. */
  function serialize(poll: Poll): string {
    let text = storedText.get(poll);
    if (text === undefined) {
      text = JSON.stringify(encodePoll(poll));
      storedText.set(poll, text);
    }
    return text;
  }

  /** The store's own copy of a poll about to be written. Throws PollTooLargeError when it may not be stored. */
  function toStored(poll: Poll): Poll {
    const stored = structuredClone(poll);
    assertStoredSize(Buffer.byteLength(serialize(stored), "utf8"));
    return stored;
  }

  function savePolls(polls: Poll[]) {
    const { unreadable } = readAll();
    const tempFile = `${dataFile}.tmp`;
    // Still one JSON array, with one poll per line.
    const entries = [...polls.map(serialize), ...unreadable.map((entry) => JSON.stringify(entry))];
    fs.writeFileSync(tempFile, `[\n${entries.join(",\n")}\n]\n`, "utf-8");
    fs.renameSync(tempFile, dataFile);
    // Publish the new state only once it is durable on disk.
    cache = { polls, unreadable };
    cacheStamp = diskStamp();
  }

  /** Runs one write after every earlier one has finished. */
  function enqueue<T>(fn: () => T): Promise<T> {
    const run = queue.then(fn);
    // Keep the chain alive even when one write rejects.
    queue = run.catch(() => undefined);
    return run;
  }

  async function get(id: string): Promise<Poll | null> {
    if (!isStorableId(id)) return null;
    const found = readPolls().find((poll) => poll.id === id);
    return found ? structuredClone(found) : null;
  }

  async function getMany(ids: string[]): Promise<Poll[]> {
    const polls = readPolls();
    return ids.flatMap((id) => {
      const found = isStorableId(id) ? polls.find((poll) => poll.id === id) : undefined;
      return found ? [structuredClone(found)] : [];
    });
  }

  function create(poll: Poll): Promise<boolean> {
    return enqueue(() => {
      if (!isStorableId(poll.id)) throw new Error("Poll id is not storable.");
      const polls = readPolls();
      const existing = polls.find((candidate) => candidate.id === poll.id);
      if (existing) return samePoll(existing, poll);
      savePolls([toStored(poll), ...polls]);
      return true;
    });
  }

  function update<T>(id: string, fn: PollUpdater<T>): Promise<T | null> {
    return enqueue(() => {
      if (!isStorableId(id)) return null;
      const polls = readPolls();
      const index = polls.findIndex((poll) => poll.id === id);
      if (index === -1) return null;
      const draft = structuredClone(polls[index]);
      const result = fn(draft);
      if (result === null || result === undefined) return null;
      const next = [...polls];
      // The caller keeps the draft (and results pointing into it); the cache gets its own copy.
      next[index] = toStored(draft);
      savePolls(next);
      return result;
    });
  }

  /** One rewrite of the file however many polls go. */
  function deleteMany(ids: string[]): Promise<void> {
    return enqueue(() => {
      const doomed = new Set(ids);
      const polls = readPolls();
      const kept = polls.filter((poll) => !doomed.has(poll.id));
      // Nothing to remove: no write.
      if (kept.length !== polls.length) savePolls(kept);
    });
  }

  async function listIds(): Promise<string[]> {
    return readPolls().map((poll) => poll.id);
  }

  return { get, getMany, create, update, delete: (id) => deleteMany([id]), deleteMany, listIds };
}
