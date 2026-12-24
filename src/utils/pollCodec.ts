import type { ParticipantResponse, Poll, SlotStatus } from '../types';
import { hourToTimeStr } from './calendar';

// ─── Availability codec ───
// Availability is stored compactly, and sent compactly to clients that ask for
// it (X-Availability-Format: compact); everything else sees the verbose
// `availability` map. A stored participant carries `slots` instead:
// per answered date, one character per 15-minute index of the day (minutes / 15),
// with trailing unanswered slots trimmed. "2027-01-01": ".a.p" means 00:15
// available and 00:45 preferred. Records written before this format keep their
// verbose `availability` and are read as they are.

const STATUS_CHAR: Record<SlotStatus, string> = {
  available: 'a',
  preferred: 'p',
  if_needed: 'i',
  unavailable: 'u',
};
const CHAR_STATUS = Object.fromEntries(
  Object.entries(STATUS_CHAR).map(([status, char]) => [char, status as SlotStatus])
) as Record<string, SlotStatus>;
const NONE = '.';
const SLOT_MINUTES = 15;
const SLOTS_PER_DAY = (24 * 60) / SLOT_MINUTES;

/** "HH:mm" of every slot index, and back. A large poll converts over a million slots. */
const SLOT_TIMES = Array.from({ length: SLOTS_PER_DAY }, (_, index) => hourToTimeStr((index * SLOT_MINUTES) / 60));
const SLOT_INDEX = new Map(SLOT_TIMES.map((time, index) => [time, index]));

/** Length of the "YYYY-MM-DD" part of an availability key. */
const DATE_LENGTH = 10;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const SLOTS_RE = new RegExp(`^[${NONE}${Object.values(STATUS_CHAR).join('')}]{1,${SLOTS_PER_DAY}}$`);

type StoredParticipant = Omit<ParticipantResponse, 'availability'> & {
  availability?: Record<string, SlotStatus>;
  slots?: Record<string, string>;
};

/** Per-date slot strings, or null when some entry has no compact form (kept verbose then). */
function encodeAvailability(availability: Record<string, SlotStatus>): Record<string, string> | null {
  const days = new Map<string, string[]>();
  for (const [key, status] of Object.entries(availability)) {
    const char = STATUS_CHAR[status];
    const index = SLOT_INDEX.get(key.slice(DATE_LENGTH + 1));
    if (!char || index === undefined || key[DATE_LENGTH] !== 'T') return null;
    const date = key.slice(0, DATE_LENGTH);
    let day = days.get(date);
    if (!day) {
      if (!DATE_RE.test(date)) return null;
      day = [];
      days.set(date, day);
    }
    day[index] = char;
  }
  const slots: Record<string, string> = {};
  for (const date of [...days.keys()].sort()) {
    slots[date] = Array.from(days.get(date)!, (char) => char ?? NONE).join('');
  }
  return slots;
}

function decodeSlots(slots: unknown): Record<string, SlotStatus> {
  if (!slots || typeof slots !== 'object' || Array.isArray(slots)) {
    throw new Error('Participant slots are not an object.');
  }
  const availability: Record<string, SlotStatus> = {};
  for (const [date, day] of Object.entries(slots)) {
    if (!DATE_RE.test(date) || typeof day !== 'string' || !SLOTS_RE.test(day)) {
      throw new Error('Participant slots are malformed.');
    }
    for (let index = 0; index < day.length; index += 1) {
      if (day[index] === NONE) continue;
      availability[`${date}T${SLOT_TIMES[index]}`] = CHAR_STATUS[day[index]];
    }
  }
  return availability;
}

/** The record as stored or sent compactly: participants' availability in compact form where possible. */
export function encodePoll(poll: Poll): unknown {
  return {
    ...poll,
    participants: poll.participants.map((participant): StoredParticipant => {
      const slots = encodeAvailability(participant.availability ?? {});
      if (!slots) return participant;
      const { availability: _availability, ...rest } = participant;
      return { ...rest, slots };
    }),
  };
}

/**
 * Reads a stored record in either format. Anything that is not a poll with a
 * participants array is corruption and throws: every poll has had one since
 * the first version, and encodePoll relies on it.
 */
export function decodePoll(data: unknown): Poll {
  if (!data || typeof data !== 'object' || Array.isArray(data) || typeof (data as Poll).id !== 'string') {
    throw new Error('Record is not a poll.');
  }
  const record = data as Poll;
  if (!Array.isArray(record.participants)) throw new Error('Poll record has no participants array.');
  return {
    ...record,
    participants: (record.participants as unknown[]).map((raw) => {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new Error('Participant is not an object.');
      }
      const participant = raw as StoredParticipant;
      if (participant.slots === undefined) return participant as ParticipantResponse;
      const { slots, availability: _availability, ...rest } = participant;
      return { ...rest, availability: decodeSlots(slots) };
    }),
  };
}
