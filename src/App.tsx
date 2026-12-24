import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent } from 'react';
import { AlertCircle, Award, CalendarPlus, Clock, Grid, MapPin, PenLine, Trash2, Users } from 'lucide-react';
import type { Poll, PollSummary, SlotStatus } from './types';
import { Header } from './components/Header';
import { HomePage } from './components/HomePage';
import { FinalizedBanner } from './components/FinalizedBanner';
import { HeatmapGrid } from './components/HeatmapGrid';
import { AvailabilityPainter, SaveAvailabilityError } from './components/AvailabilityPainter';
import { ConsensusPanel } from './components/ConsensusPanel';
import { CreatePollPage } from './components/CreatePollPage';
import { ShareModal } from './components/ShareModal';
import { ExtendPollModal } from './components/ExtendPollModal';
import { ConfirmDialog } from './components/ConfirmDialog';
import { Toast } from './components/Toast';
import {
  clearPendingEditCode,
  forgetPoll,
  getKnownPollIds,
  getOrganizerCode,
  getPendingEditCode,
  getStoredGridInterval,
  getStoredResponse,
  getStoredUser,
  removeOrganizerCode,
  removeStoredResponse,
  setOrganizerCode,
  setPendingEditCode,
  setStoredGridInterval,
  setStoredResponse,
  touchPoll,
} from './utils/storage';
import {
  clearOrganizerCodeFromUrl,
  OrganizerCodePanel,
  readOrganizerCodeFromUrl,
  UnlockOrganizerForm,
} from './components/OrganizerAccess';
import type { GridInterval } from './utils/grid';
import { TOAST_MS } from './utils/constants';
import { POLL_ID_RE } from './utils/limits';
import { pollShareUrl } from './utils/links';
import { decodePoll } from './utils/pollCodec';
import { toPollSummary } from './utils/pollSummary';

// ─── Constants ───

type ActiveTab = 'overview' | 'answer';
/** Organizer status of the open poll, as last verified by the server. */
type OrganizerState = 'unknown' | 'organizer' | 'visitor';
type AppScreen = 'home' | 'workspace' | 'create' | 'created';
/** Why the open poll could not be shown; published as data-poll-error. */
type PollErrorKind = 'not-found' | 'rate-limited' | 'other';
interface PollError {
  kind: PollErrorKind;
  message: string;
}
type AppRoute =
  | { kind: 'home' }
  | { kind: 'poll'; id: string }
  | { kind: 'create' }
  | { kind: 'created'; id: string };

const BROWSER_TIMEZONE = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
const EDULAB_CONFETTI = ['#FFD500', '#00A651', '#1E8FC2', '#F0C800', '#FFFFFF'];
const TABS: { id: ActiveTab; label: string; Icon: typeof Grid }[] = [
  { id: 'overview', label: 'Group overview', Icon: Grid },
  { id: 'answer', label: 'My answer', Icon: PenLine },
];

// ─── Helpers ───

function errorMessage(err: unknown, fallback: string): string {
  return err instanceof Error && err.message ? err.message : fallback;
}
/** An API failure that remembers its HTTP status. */
class ApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}
/** A deleted poll already shows its own error screen, so it is not toasted too. */
function isPollGoneError(err: unknown): boolean {
  return err instanceof ApiError && err.status === 404 && err.message === POLL_GONE_MESSAGE;
}
/**
 * Whether a failed response came from the API itself. A platform or proxy
 * answers with an HTML page; only the API's own JSON 404 means the poll is gone.
 */
function isApiJson(res: Response): boolean {
  return /\bapplication\/json\b/i.test(res.headers.get('content-type') ?? '');
}
/** A poll-level 404 from the API, as opposed to a missing participant or a page from a proxy. */
function isPollGone(res: Response, message: string): boolean {
  return res.status === 404 && isApiJson(res) && !/participant not found/i.test(message);
}
/** The API's error message, or `fallback`. A rate limit reads the same on every route. */
async function readError(res: Response, fallback: string): Promise<ApiError> {
  try {
    const body: unknown = await res.json();
    const message = (body as { error?: unknown } | null)?.error;
    if (typeof message === 'string' && message.trim()) return new ApiError(res.status, message);
  } catch {
    // Empty or non-JSON body: use the generic message.
  }
  return new ApiError(res.status, res.status === 429 ? RATE_LIMIT_MESSAGE : fallback);
}

/** Loaded on first use: only an organizer who locks a time ever needs it. */
async function celebrate(): Promise<void> {
  try {
    const { default: confetti } = await import('canvas-confetti');
    await confetti({ particleCount: 100, spread: 70, origin: { y: 0.6 }, colors: EDULAB_CONFETTI });
  } catch {
    // Decoration only: the time is locked either way.
  }
}

// ─── API requests ───

/** Asks the API for compact availability, which keeps large polls small on the wire. */
const COMPACT_AVAILABILITY = { 'X-Availability-Format': 'compact' };

/** Reads a poll (or `{ poll }`-shaped) response in either availability format. */
async function readPollBody<T>(res: Response): Promise<T> {
  const body = (await res.json()) as { poll?: unknown; participants?: unknown } | null;
  if (body && Array.isArray(body.participants)) return decodePoll(body) as T;
  if (body && body.poll && typeof body.poll === 'object') return { ...body, poll: decodePoll(body.poll) } as T;
  return body as T;
}

/** Retry timing for storage conflicts. Tests set baseDelayMs to 0. */
export const apiRetry = { attempts: 3, baseDelayMs: 150 };
const RATE_LIMIT_MESSAGE = 'Too many requests. Please wait a moment and try again.';
const POLL_GONE_MESSAGE = 'This poll no longer exists. It may have been deleted.';
const OFFLINE_MESSAGE = 'Check your connection and try again.';
const API_UNREACHABLE_MESSAGE = 'The poll service did not answer. Please try again in a moment.';

async function isRetryableConflict(res: Response): Promise<boolean> {
  if (res.status !== 409) return false;
  try {
    const body: unknown = await res.clone().json();
    return (body as { retryable?: unknown } | null)?.retryable === true;
  } catch {
    return false;
  }
}

/**
 * fetch for poll changes: a 409 the server marks `retryable` (a storage write
 * conflict) is sent again, up to apiRetry.attempts in total, with jittered backoff.
 */
export async function fetchWithRetry(input: string, init?: RequestInit): Promise<Response> {
  const withFormat = { ...init, headers: { ...COMPACT_AVAILABILITY, ...(init?.headers as Record<string, string>) } };
  for (let attempt = 1; ; attempt += 1) {
    const res = await fetch(input, withFormat);
    if (attempt >= apiRetry.attempts || !(await isRetryableConflict(res))) return res;
    const delay = apiRetry.baseDelayMs * attempt * (0.5 + Math.random());
    await new Promise((resolve) => setTimeout(resolve, delay));
  }
}

/**
 * The server's verdict on an organizer code. `organizer` is null when the code
 * could not be checked (network error, 429, 5xx, or the poll is gone);
 * `message` then says why.
 */
type AccessCheck =
  | { organizer: boolean }
  | { organizer: null; status: number | null; pollGone: boolean; message: string };

async function checkOrganizerCode(pollId: string, code: string, signal?: AbortSignal): Promise<AccessCheck> {
  try {
    const res = await fetch(pollPath(pollId, '/access'), { headers: { 'X-Organizer-Code': code }, signal });
    if (!res.ok) {
      const failure = await readError(res, 'Please try again.');
      return { organizer: null, status: res.status, pollGone: isPollGone(res, failure.message), message: failure.message };
    }
    const body: unknown = await res.json();
    return { organizer: (body as { organizer?: unknown } | null)?.organizer === true };
  } catch {
    return { organizer: null, status: null, pollGone: false, message: OFFLINE_MESSAGE };
  }
}

/** A 43-character base64url edit code (32 random bytes), made before the first save. */
function generateEditCode(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
/** API path for one poll; ids come from the URL, so they are always encoded. */
function pollPath(pollId: string, suffix = ''): string {
  return `/api/polls/${encodeURIComponent(pollId)}${suffix}`;
}
/** How many remembered polls the home page asks the API for. */
const HOME_POLL_LIMIT = 50;
/** Sends this browser's organizer code for a poll, when it has one. */
function organizerHeaders(pollId: string): Record<string, string> {
  const code = getOrganizerCode(pollId);
  return code ? { 'X-Organizer-Code': code } : {};
}
const JSON_HEADERS = { 'Content-Type': 'application/json' };
/** Just enough shape checking that rendering a response cannot throw. */
function isPollShape(value: unknown): value is Poll {
  const poll = value as Partial<Poll> | null;
  return (
    !!poll &&
    typeof poll === 'object' &&
    !Array.isArray(poll) &&
    typeof poll.id === 'string' &&
    Array.isArray(poll.dates) &&
    Array.isArray(poll.participants)
  );
}
/** Requests one poll's detail with this browser's organizer code, so organizer-only fields arrive. */
function fetchPollDetail(pollId: string, signal?: AbortSignal): Promise<Response> {
  return fetch(pollPath(pollId), { signal, headers: { ...COMPACT_AVAILABILITY, ...organizerHeaders(pollId) } });
}
/** The poll in a successful detail response, or null when the body is not that poll. */
async function readPollDetail(res: Response, pollId: string): Promise<Poll | null> {
  const data: unknown = await readPollBody(res).catch(() => null);
  return isPollShape(data) && data.id === pollId ? data : null;
}
// ─── Component ───

export default function App() {
  // ─── State ───
  const [pollsList, setPollsList] = useState<PollSummary[]>([]);
  const [activePoll, setActivePoll] = useState<Poll | null>(null);
  const [screen, setScreen] = useState<AppScreen>('home');
  const [activeTab, setActiveTab] = useState<ActiveTab>('overview');
  const [gridInterval, setGridInterval] = useState<GridInterval>(getStoredGridInterval);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<PollError | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  // False until the first list request answers, so home never shows "no meetings yet" while it is still loading.
  const [listLoaded, setListLoaded] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [createdPoll, setCreatedPoll] = useState<Poll | null>(null);
  const [isCreating, setIsCreating] = useState(false);
  const [shareReadyCopied, setShareReadyCopied] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<{
    pollId: string;
    id: string;
    name: string;
  } | null>(null);
  const [pendingPollDelete, setPendingPollDelete] = useState<PollSummary | null>(null);
  const [activeParticipantFilter, setActiveParticipantFilter] = useState<string | null>(null);
  const [isShareModalOpen, setIsShareModalOpen] = useState(false);
  const [isExtendModalOpen, setIsExtendModalOpen] = useState(false);
  // Bumped whenever a stored organizer or edit code changes, so the render
  // re-reads them from storage.
  const [, setAccessVersion] = useState(0);
  // Server verdict on the stored organizer code, per poll load. Until it
  // arrives a stored code counts as 'unknown' and organizer tools stay hidden.
  const [organizerCheck, setOrganizerCheck] = useState<{ pollId: string; state: OrganizerState } | null>(null);
  const [organizerNotice, setOrganizerNotice] = useState<string | null>(null);
  // An organizer link whose code could not be checked yet: its fragment stays in the URL.
  const [linkCheck, setLinkCheck] = useState<{ pollId: string; message: string } | null>(null);
  const [isFinalizing, setIsFinalizing] = useState(false);

  // ─── Refs ───
  const didInit = useRef(false);
  const toastTimer = useRef<number | null>(null);
  const tablistRef = useRef<HTMLDivElement | null>(null);
  const overviewTabRef = useRef<HTMLButtonElement | null>(null);
  const focusOverviewTabRef = useRef(false);
  const listRequestRef = useRef(0);
  const navigationRequestRef = useRef(0);
  const navigationAbortRef = useRef<AbortController | null>(null);
  const activePollIdRef = useRef<string | null>(null);
  const requestedPollIdRef = useRef<string | null>(null);
  const isCreatingRef = useRef(false);
  const createRouteRef = useRef<string | null>(null);
  const manageDisclosureRef = useRef<HTMLDetailsElement | null>(null);
  const finalizingRef = useRef(false);
  // Set when a 403 removed the control that had focus: focus moves to the unlock form.
  const focusUnlockRef = useRef(false);

  // ─── Async navigation ───

  const showToast = useCallback((message: string) => {
    setToast(message);
    if (toastTimer.current !== null) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(null), TOAST_MS);
  }, []);

  // A 404 from the poll itself means it was deleted: forget its codes and say so.
  const handlePollGone = useCallback((pollId: string) => {
    forgetPoll(pollId);
    setAccessVersion((version) => version + 1);
    if (activePollIdRef.current !== pollId) return;
    setIsExtendModalOpen(false);
    setIsShareModalOpen(false);
    setPendingDelete(null);
    setActivePoll(null);
    setError({ kind: 'not-found', message: POLL_GONE_MESSAGE });
  }, []);

  // A 403 from an organizer route means the stored code no longer unlocks the
  // poll: drop it and bring the unlock form back.
  const handleOrganizerForbidden = useCallback((pollId: string, message: string) => {
    removeOrganizerCode(pollId);
    setAccessVersion((version) => version + 1);
    if (activePollIdRef.current !== pollId) return;
    setOrganizerCheck({ pollId, state: 'visitor' });
    setOrganizerNotice(message);
    setIsExtendModalOpen(false);
    if (manageDisclosureRef.current) manageDisclosureRef.current.open = true;
    // The control that failed (e.g. Add dates) is gone now; do not let focus drop.
    focusUnlockRef.current = true;
  }, []);

  /** Reads a failed organizer action's error, handling a 403 or a deleted poll on the way. */
  const organizerFailure = useCallback(async (res: Response, pollId: string, fallback: string) => {
    const failure = await readError(res, fallback);
    if (res.status === 403) handleOrganizerForbidden(pollId, failure.message);
    if (isPollGone(res, failure.message)) {
      handlePollGone(pollId);
      return new ApiError(404, POLL_GONE_MESSAGE);
    }
    return failure;
  }, [handleOrganizerForbidden, handlePollGone]);

  useEffect(() => {
    return () => {
      if (toastTimer.current !== null) window.clearTimeout(toastTimer.current);
      navigationAbortRef.current?.abort();
      // The aborted load must start again if this component is mounted again,
      // as React StrictMode does in development.
      didInit.current = false;
    };
  }, []);

  // Every navigation gets a monotonically increasing request id. Aborting the
  // old fetch saves work while the id check remains safe with mocked responses.
  const beginNavigation = useCallback((pollId: string | null) => {
    navigationAbortRef.current?.abort();
    const controller = new AbortController();
    const requestId = ++navigationRequestRef.current;
    navigationAbortRef.current = controller;
    activePollIdRef.current = pollId;
    requestedPollIdRef.current = pollId;
    setPendingDelete(null);
    setPendingPollDelete(null);
    setIsShareModalOpen(false);
    setIsExtendModalOpen(false);
    return { requestId, controller };
  }, []);

  // Leaves whatever poll was open and shows a screen that has none.
  const showPlainScreen = useCallback((next: 'home' | 'create') => {
    beginNavigation(null);
    setActivePoll(null);
    setCreatedPoll(null);
    setError(null);
    setActiveTab('overview');
    setActiveParticipantFilter(null);
    setShareReadyCopied(false);
    setScreen(next);
    setLoading(false);
  }, [beginNavigation]);

  const commitActivePoll = useCallback((nextPoll: Poll) => {
    activePollIdRef.current = nextPoll.id;
    setActivePoll(nextPoll);
    setScreen('workspace');
  }, []);

  // Single place where application routes are written. Bare root is the home
  // list; details are addressed by ?poll= and the transient success route by
  // ?created=.
  const syncRoute = useCallback((route: AppRoute, mode: 'push' | 'replace') => {
    const url = new URL(window.location.href);
    const currentPoll = url.searchParams.get('poll');
    const currentCreate = url.searchParams.get('create');
    const currentCreated = url.searchParams.get('created');
    const nextPoll = route.kind === 'poll' ? route.id : null;
    const nextCreate = route.kind === 'create' ? '1' : null;
    const nextCreated = route.kind === 'created' ? route.id : null;
    if (currentPoll === nextPoll && currentCreate === nextCreate && currentCreated === nextCreated) {
      return;
    }
    // An organizer link's fragment belongs to its poll only.
    if (nextPoll !== currentPoll) url.hash = '';
    url.searchParams.delete('poll');
    url.searchParams.delete('create');
    url.searchParams.delete('created');
    if (nextPoll) url.searchParams.set('poll', nextPoll);
    if (nextCreate) url.searchParams.set('create', nextCreate);
    if (nextCreated) url.searchParams.set('created', nextCreated);
    const next = url.toString();
    if (mode === 'push') window.history.pushState({}, '', next);
    else window.history.replaceState({}, '', next);
  }, []);

  const fetchPollsList = useCallback(async (): Promise<PollSummary[]> => {
    const requestId = ++listRequestRef.current;
    try {
      // Only polls this browser created or answered: there is no public list.
      const ids = getKnownPollIds(HOME_POLL_LIMIT);
      let data: PollSummary[] = [];
      if (ids.length > 0) {
        const res = await fetch(`/api/polls?ids=${ids.map(encodeURIComponent).join(',')}`);
        if (!res.ok) throw await readError(res, 'Failed to fetch polls');
        const body: unknown = await res.json();
        if (!Array.isArray(body)) throw new Error('Failed to fetch polls');
        const byId = new Map((body as PollSummary[]).map((item) => [item.id, item]));
        // An id the server left out is simply not listed. Its codes are forgotten
        // only once the poll's own detail request answers 404.
        // Render in this device's recency order, newest first.
        data = ids.flatMap((id) => byId.get(id) ?? []);
      }
      if (requestId === listRequestRef.current) {
        setPollsList(data);
        setListError(null);
      }
      setListLoaded(true);
      return data;
    } catch (err) {
      setListLoaded(true);
      if (requestId === listRequestRef.current) {
        const message = errorMessage(err, 'Could not load the poll list');
        setListError(message);
        showToast(message);
      }
      return [];
    }
  }, [showToast]);

  const fetchPoll = useCallback(
    async (pollId: string, historyMode: 'push' | 'replace' = 'push', linkCode?: string) => {
      const { requestId, controller } = beginNavigation(pollId);
      setLoading(true);
      setError(null);
      setActiveParticipantFilter(null);
      setActivePoll(null);
      setOrganizerCheck(null);
      setOrganizerNotice(null);
      setLinkCheck(null);
      setScreen('workspace');
      try {
        // A malformed id (e.g. "?poll=.") would hit another route; treat it as missing.
        if (!POLL_ID_RE.test(pollId)) throw new ApiError(404, 'Poll not found');
        // A code from an organizer link is kept only once the server accepts it,
        // so a crafted link can never replace a working stored code. Its fragment
        // leaves the URL only after a definite answer, so a reload can retry.
        let linkVerified = false;
        let linkUnchecked: string | null = null;
        const linkIsStored = Boolean(linkCode) && linkCode === getOrganizerCode(pollId);
        if (linkCode && !linkIsStored) {
          const access = await checkOrganizerCode(pollId, linkCode, controller.signal);
          if (requestId !== navigationRequestRef.current) return;
          if (access.organizer === null) {
            // A deleted poll is answered by the poll request below.
            if (!access.pollGone) linkUnchecked = access.message;
          } else if (access.organizer) {
            setOrganizerCode(pollId, linkCode);
            touchPoll(pollId);
            setAccessVersion((version) => version + 1);
            clearOrganizerCodeFromUrl();
            linkVerified = true;
          } else {
            clearOrganizerCodeFromUrl();
            showToast('That organizer link does not match this poll.');
          }
        }
        // A stored code is verified once per load, alongside the poll itself.
        const storedCode = getOrganizerCode(pollId);
        const accessCheck: Promise<AccessCheck> = !storedCode
          ? Promise.resolve({ organizer: false })
          : linkVerified
            ? Promise.resolve({ organizer: true })
            : checkOrganizerCode(pollId, storedCode, controller.signal);
        const res = await fetchPollDetail(pollId, controller.signal);
        if (!res.ok) {
          // Only the API's own 404 means the poll is gone. Codes are shown once
          // at creation, so a proxy's HTML 404 (function missing, dev server
          // without the API) must never be a reason to forget them.
          if (res.status === 404 && isApiJson(res)) {
            forgetPoll(pollId);
            setAccessVersion((version) => version + 1);
            if (linkCode) clearOrganizerCodeFromUrl();
            throw new ApiError(404, POLL_GONE_MESSAGE);
          }
          if (res.status === 404) throw new Error(API_UNREACHABLE_MESSAGE);
          // 429 and 5xx are temporary: never "not found", never a reason to forget.
          throw await readError(res, 'Failed to load poll');
        }
        const data = await readPollDetail(res, pollId);
        if (!data) throw new Error('Poll not found');
        if (requestId !== navigationRequestRef.current) return;
        commitActivePoll(data);
        syncRoute({ kind: 'poll', id: pollId }, historyMode);
        if (linkUnchecked) setLinkCheck({ pollId, message: linkUnchecked });
        // Show the poll now; organizer tools appear once the check answers.
        setLoading(false);
        const storedAccess = await accessCheck;
        const organizer = storedAccess.organizer;
        if (requestId !== navigationRequestRef.current || !storedCode) return;
        if (linkIsStored) {
          if (storedAccess.organizer === null) setLinkCheck({ pollId, message: storedAccess.message });
          else clearOrganizerCodeFromUrl();
        }
        if (organizer === false) {
          // The server says this code does not unlock the poll: it is stale.
          removeOrganizerCode(pollId);
          setAccessVersion((version) => version + 1);
          setOrganizerCheck({ pollId, state: 'visitor' });
        } else {
          // Unchecked (offline) codes keep their tools; the server still guards every action.
          if (organizer) touchPoll(pollId);
          setOrganizerCheck({ pollId, state: 'organizer' });
        }
      } catch (err) {
        if (requestId !== navigationRequestRef.current || controller.signal.aborted) return;
        const status = err instanceof ApiError ? err.status : 0;
        setError({
          kind: status === 404 ? 'not-found' : status === 429 ? 'rate-limited' : 'other',
          message: errorMessage(err, 'Failed to load poll'),
        });
      } finally {
        if (requestId === navigationRequestRef.current) setLoading(false);
      }
    },
    [beginNavigation, commitActivePoll, showToast, syncRoute]
  );

  // Root never chooses an arbitrary poll. A shared poll link intentionally
  // opens the answer tab, while Back/Forward with no query returns to home.
  const resolveInitialRoute = useCallback(
    async (historyMode: 'push' | 'replace', isInitialLoad = false) => {
      const params = new URLSearchParams(window.location.search);
      const pollParam = params.get('poll');
      if (pollParam) {
        // An organizer link carries the code in the fragment. fetchPoll stores it
        // only after the server has verified it, and drops the fragment then.
        const linkCode = readOrganizerCodeFromUrl();
        // Only a freshly opened shared link lands on the answer tab; Back/Forward
        // leaves the current tab alone.
        if (isInitialLoad) setActiveTab('answer');
        await fetchPoll(pollParam, historyMode, linkCode);
        return;
      }
      if (params.get('create') === '1') {
        showPlainScreen('create');
        createRouteRef.current = `${window.location.pathname}${window.location.search}`;
        return;
      }
      const createdId = params.get('created');
      if (createdId && createdPoll?.id === createdId) {
        beginNavigation(null);
        setActivePoll(null);
        setScreen('created');
        setLoading(false);
        return;
      }
      if (createdId) syncRoute({ kind: 'home' }, 'replace');
      showPlainScreen('home');
    },
    [beginNavigation, createdPoll, fetchPoll, showPlainScreen, syncRoute]
  );

  useEffect(() => {
    if (didInit.current) return;
    didInit.current = true;
    // The list loads in the background, so a shared poll link does not wait for it.
    void fetchPollsList();
    void resolveInitialRoute('replace', true);
  }, [fetchPollsList, resolveInitialRoute]);

  useEffect(() => {
    const onPopState = () => {
      if (isCreatingRef.current) {
        const route = createRouteRef.current;
        if (route) window.history.pushState({}, '', route);
        showToast('Finish creating the poll before leaving this page');
        return;
      }
      void resolveInitialRoute('replace');
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [resolveInitialRoute, showToast]);

  const goHome = useCallback(
    async (historyMode: 'push' | 'replace' = 'push') => {
      if (isCreatingRef.current) {
        showToast('Finish creating the poll before leaving this page');
        return;
      }
      showPlainScreen('home');
      syncRoute({ kind: 'home' }, historyMode);
      await fetchPollsList();
    },
    [fetchPollsList, showPlainScreen, showToast, syncRoute]
  );

  // After a 403 the unlock form replaces the control that had focus.
  useEffect(() => {
    if (!focusUnlockRef.current) return;
    const input = document.getElementById('organizer-unlock-code');
    if (!input) return;
    focusUnlockRef.current = false;
    input.focus();
  }, [organizerCheck, isExtendModalOpen]);

  useEffect(() => {
    if (activeTab !== 'overview' || !focusOverviewTabRef.current) return;
    focusOverviewTabRef.current = false;
    overviewTabRef.current?.focus();
  }, [activeTab]);

  // ─── Poll operations ───

  const handleSaveAvailability = async (
    name: string,
    email: string,
    availability: Record<string, SlotStatus>,
    participantId?: string,
    options?: { asNew?: boolean }
  ) => {
    if (!activePoll) return;
    const pollId = activePoll.id;
    const navigationRequestId = navigationRequestRef.current;
    if (options?.asNew) {
      removeStoredResponse(pollId);
      setAccessVersion((version) => version + 1);
    }
    const own = participantId ? getStoredResponse(pollId) : undefined;
    // An update proves itself with the stored edit code. A first save sends a
    // code made here and kept until it succeeds, so a retry after a lost
    // response updates that answer instead of adding a duplicate.
    let editCode: string | undefined;
    if (participantId) {
      editCode = own?.participantId === participantId ? own.editCode : undefined;
    } else {
      editCode = getPendingEditCode(pollId) ?? generateEditCode();
      setPendingEditCode(pollId, editCode);
    }
    // The painter shows its own inline error, so a 429 is not toasted as well.
    const res = await fetchWithRetry(pollPath(pollId, '/respond'), {
      method: 'POST',
      headers: {
        ...JSON_HEADERS,
        ...organizerHeaders(pollId),
        ...(editCode ? { 'X-Edit-Code': editCode } : {}),
      },
      body: JSON.stringify({
        name,
        // Always sent: an absent field would keep whatever email the server
        // stored, which this browser cannot see.
        email,
        timezone: BROWSER_TIMEZONE,
        availability,
        participantId,
      }),
    });
    if (!res.ok) {
      const failure = await readError(res, 'Failed to save response');
      if (res.status === 404 && isApiJson(res) && /participant not found/i.test(failure.message)) {
        removeStoredResponse(pollId);
        setAccessVersion((version) => version + 1);
        throw new SaveAvailabilityError('participant-gone', failure.message);
      }
      if (isPollGone(res, failure.message)) {
        // The poll was deleted meanwhile: replace the workspace with the
        // not-found screen instead of leaving a dead grid to paint on.
        handlePollGone(pollId);
        throw new SaveAvailabilityError('other', POLL_GONE_MESSAGE);
      }
      if (res.status === 403 && participantId) {
        // This browser's edit code no longer matches: it is useless from now on.
        removeStoredResponse(pollId);
        setAccessVersion((version) => version + 1);
        throw new SaveAvailabilityError('forbidden', failure.message);
      }
      if (res.status === 409 && /voting is closed/i.test(failure.message)) {
        throw new SaveAvailabilityError('closed', failure.message);
      }
      if (res.status === 429) throw new SaveAvailabilityError('rate-limited', failure.message);
      if (res.status >= 400 && res.status < 500) throw new SaveAvailabilityError('other', failure.message);
      throw failure;
    }
    const { poll: updatedPoll, participant, editCode: issuedCode } = (await readPollBody(res)) as {
      poll: Poll;
      participant?: { id: string };
      editCode?: string;
    };
    if (participant && !participantId) {
      const codeInUse = issuedCode ?? editCode;
      if (codeInUse) setStoredResponse(pollId, { participantId: participant.id, editCode: codeInUse });
      clearPendingEditCode(pollId);
    } else if (participant && issuedCode) {
      setStoredResponse(pollId, { participantId: participant.id, editCode: issuedCode });
    }
    touchPoll(pollId);
    setAccessVersion((version) => version + 1);
    void fetchPollsList();
    if (navigationRequestId !== navigationRequestRef.current || activePollIdRef.current !== pollId) return;
    commitActivePoll(updatedPoll);
    setError(null);
    showToast('Availability saved');
    focusOverviewTabRef.current = true;
    setActiveTab('overview');
  };

  /**
   * Sends one organizer change and shows the poll the server answers with.
   * Rejects with the failure; resolves false when the user has since moved to
   * another screen, so the caller skips its own follow-up.
   */
  const organizerChange = async (
    pollId: string,
    suffix: string,
    method: 'POST' | 'DELETE',
    fallback: string,
    body?: unknown
  ): Promise<boolean> => {
    const navigationRequestId = navigationRequestRef.current;
    const res = await fetchWithRetry(pollPath(pollId, suffix), {
      method,
      headers: { ...(body === undefined ? {} : JSON_HEADERS), ...organizerHeaders(pollId) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!res.ok) throw await organizerFailure(res, pollId, fallback);
    const updated = await readPollBody<Poll>(res);
    void fetchPollsList();
    if (navigationRequestId !== navigationRequestRef.current || activePollIdRef.current !== pollId) return false;
    commitActivePoll(updated);
    return true;
  };

  const confirmDeleteParticipant = async () => {
    const target = pendingDelete;
    setPendingDelete(null);
    if (!activePoll || !target || target.pollId !== activePoll.id) return;
    try {
      const shown = await organizerChange(
        activePoll.id,
        `/respond/${encodeURIComponent(target.id)}`,
        'DELETE',
        'Failed to remove participant'
      );
      // This browser's own response is gone: its next save is a new response.
      if (getStoredResponse(activePoll.id)?.participantId === target.id) {
        removeStoredResponse(activePoll.id);
        setAccessVersion((version) => version + 1);
      }
      if (!shown) return;
      if (activeParticipantFilter === target.id) setActiveParticipantFilter(null);
      showToast(`Removed ${target.name}'s response`);
    } catch (err) {
      if (!isPollGoneError(err)) showToast(errorMessage(err, 'Error removing response'));
    }
  };

  const confirmDeletePoll = async () => {
    const target = pendingPollDelete;
    setPendingPollDelete(null);
    if (!target) return;
    try {
      const res = await fetchWithRetry(pollPath(target.id), { method: 'DELETE', headers: organizerHeaders(target.id) });
      // The API's own 404: someone already deleted it, which is the outcome asked
      // for. A proxy's 404 page says nothing about the poll.
      if (!res.ok && !(res.status === 404 && isApiJson(res))) throw await organizerFailure(res, target.id, 'Failed to delete poll');
      forgetPoll(target.id);
      setAccessVersion((version) => version + 1);
      showToast(`Deleted "${target.title}"`);
      // Going home reloads the list itself.
      if (activePollIdRef.current === target.id) await goHome('replace');
      else await fetchPollsList();
    } catch (err) {
      showToast(errorMessage(err, 'Error deleting poll'));
    }
  };

  const handleAddDates = async (dates: string[], proposedSlots: Record<string, string[]>) => {
    if (!activePoll) return;
    // The Add dates dialog shows failures inline, so nothing is toasted here.
    const shown = await organizerChange(activePoll.id, '/dates', 'POST', 'Failed to add dates', { dates, proposedSlots });
    if (shown) showToast(dates.length === 1 ? 'Added 1 date' : `Added ${dates.length} dates`);
  };

  const handleFinalizeSlot = async (date: string, startTime: string, endTime: string) => {
    if (!activePoll || activePoll.finalizedSlot || activePoll.participants.length === 0) return;
    // One lock request at a time: a double click must not send two.
    if (finalizingRef.current) return;
    finalizingRef.current = true;
    setIsFinalizing(true);
    try {
      const shown = await organizerChange(activePoll.id, '/finalize', 'POST', 'Failed to lock meeting time', {
        date,
        startTime,
        endTime,
        confirmedBy: getStoredUser().name || activePoll.creatorName || 'Organizer',
      });
      if (!shown) return;
      showToast('Meeting time locked');
      void celebrate();
    } catch (err) {
      if (!isPollGoneError(err)) showToast(errorMessage(err, 'Error locking time'));
    } finally {
      finalizingRef.current = false;
      setIsFinalizing(false);
    }
  };

  const handleResetFinalized = async (): Promise<void> => {
    if (!activePoll) return;
    try {
      if (await organizerChange(activePoll.id, '/reset', 'POST', 'Failed to reset finalized time')) {
        showToast('Voting re-opened');
      }
    } catch (err) {
      if (!isPollGoneError(err)) showToast(errorMessage(err, 'Error resetting time'));
    }
  };

  // ─── Creation and route controls ───

  const handleCreatePoll = async (pollData: Partial<Poll>) => {
    const navigationRequestId = navigationRequestRef.current;
    try {
      // The create page shows failures inline, so nothing is toasted here.
      const res = await fetchWithRetry('/api/polls', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify(pollData),
      });
      if (!res.ok) throw await readError(res, 'Failed to create poll');
      const { organizerCode, ...newPoll } = await readPollBody<Poll & { organizerCode?: string }>(res);
      // Stored before anything else, so a later navigation can never lose it.
      if (organizerCode) {
        setOrganizerCode(newPoll.id, organizerCode);
        setAccessVersion((version) => version + 1);
      }
      touchPoll(newPoll.id);
      void fetchPollsList();
      // A successful POST remains discoverable even if the user navigated away,
      // but stale detail must never replace the current screen.
      if (navigationRequestId !== navigationRequestRef.current) return;
      setCreatedPoll(newPoll);
      setActivePoll(null);
      setActiveParticipantFilter(null);
      setShareReadyCopied(false);
      setScreen('created');
      setLoading(false);
      syncRoute({ kind: 'created', id: newPoll.id }, 'replace');
    } finally {
      isCreatingRef.current = false;
      setIsCreating(false);
    }
  };

  const openCreatePoll = useCallback(() => {
    if (isCreatingRef.current) {
      showToast('Finish creating the poll before leaving this page');
      return;
    }
    showPlainScreen('create');
    syncRoute({ kind: 'create' }, 'push');
    createRouteRef.current = `${window.location.pathname}${window.location.search}`;
  }, [showPlainScreen, showToast, syncRoute]);

  const handleCreateBusyChange = useCallback((busy: boolean) => {
    isCreatingRef.current = busy;
    setIsCreating(busy);
    if (busy) createRouteRef.current = `${window.location.pathname}${window.location.search}`;
  }, []);

  const handleDeleteCurrentPoll = useCallback(() => {
    if (!activePoll) return;
    setPendingPollDelete(
      pollsList.find((item) => item.id === activePoll.id) ?? toPollSummary(activePoll)
    );
  }, [activePoll, pollsList]);

  const handleCopyShareReadyLink = useCallback(async () => {
    if (!createdPoll) return;
    try {
      await navigator.clipboard.writeText(pollShareUrl(createdPoll.id));
      setShareReadyCopied(true);
      showToast('Poll link copied');
    } catch {
      (document.getElementById('share-ready-link') as HTMLInputElement | null)?.select();
      showToast('Copy unavailable - the link is selected');
    }
  }, [createdPoll, showToast]);

  // Checks a typed organizer code with the server before keeping it.
  const handleUnlockOrganizer = useCallback(async (code: string): Promise<boolean> => {
    const pollId = activePollIdRef.current;
    if (!pollId) return false;
    const access = await checkOrganizerCode(pollId, code);
    if (access.organizer === null) {
      if (access.pollGone) {
        handlePollGone(pollId);
        throw new ApiError(404, POLL_GONE_MESSAGE);
      }
      // 429, 5xx or offline: the form says why and offers Try again.
      throw new Error(access.status === 429 ? access.message : `Could not check the code. ${access.message}`);
    }
    if (!access.organizer) return false;
    setOrganizerCode(pollId, code);
    touchPoll(pollId);
    setAccessVersion((version) => version + 1);
    // Another poll was opened meanwhile: its own verdict must not be replaced.
    if (activePollIdRef.current !== pollId) return true;
    setOrganizerCheck({ pollId, state: 'organizer' });
    setOrganizerNotice(null);
    showToast('Organizer tools unlocked');
    // Reload so organizer-only details (such as emails) arrive.
    const detail = await fetchPollDetail(pollId);
    if (detail.ok) {
      const data = await readPollDetail(detail, pollId);
      if (data && activePollIdRef.current === pollId) commitActivePoll(data);
    }
    void fetchPollsList();
    return true;
  }, [commitActivePoll, fetchPollsList, handlePollGone, showToast]);

  const openCreatedPoll = useCallback(() => {
    if (!createdPoll) return;
    const id = createdPoll.id;
    setShareReadyCopied(false);
    void fetchPoll(id, 'push');
  }, [createdPoll, fetchPoll]);

  const handleTabKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!['ArrowRight', 'ArrowLeft', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const current = TABS.findIndex((tab) => tab.id === activeTab);
    let next = current;
    if (event.key === 'ArrowRight') next = (current + 1) % TABS.length;
    else if (event.key === 'ArrowLeft') next = (current - 1 + TABS.length) % TABS.length;
    else if (event.key === 'Home') next = 0;
    else next = TABS.length - 1;
    const nextTab = TABS[next];
    setActiveTab(nextTab.id);
    tablistRef.current?.querySelector<HTMLButtonElement>(`#tab-${nextTab.id}-btn`)?.focus();
  };

  // ─── Render ───

  const poll = activePoll;
  // Counted once per poll version, not on every toast or tab change.
  const availableCounts = useMemo(
    () =>
      new Map(
        activePoll?.participants.map((participant) => [
          participant.id,
          Object.values(participant.availability).filter((status) => status === 'available' || status === 'preferred').length,
        ])
      ),
    [activePoll]
  );
  const organizerCode = poll ? getOrganizerCode(poll.id) : undefined;
  const organizerState: OrganizerState = !poll
    ? 'visitor'
    : !organizerCode
      ? 'visitor'
      : organizerCheck?.pollId === poll.id
        ? organizerCheck.state
        : 'unknown';
  const isOrganizer = organizerState === 'organizer';
  // Read from storage, so Back to ?created= after "Open poll" still shows it.
  const createdOrganizerCode = createdPoll ? getOrganizerCode(createdPoll.id) : undefined;
  const ownResponse = poll ? getStoredResponse(poll.id) : undefined;
  const canFinalize = isOrganizer && poll !== null && !poll.finalizedSlot && poll.participants.length > 0;
  const shareReadyUrl = createdPoll ? pollShareUrl(createdPoll.id) : '';

  const workspace = poll && (
    <section className="d-shell-workspace" data-screen="workspace" data-selection={activeTab} data-organizer-state={organizerState}>
      <FinalizedBanner poll={poll} onResetFinalized={isOrganizer ? handleResetFinalized : undefined} />

      {linkCheck?.pollId === poll.id && (
        <div role="status" className="d-shell-link-check" data-organizer-link-check="unchecked">
          <p>The organizer link could not be checked yet. {linkCheck.message}</p>
          <button
            type="button"
            className="edu-btn-secondary"
            onClick={() => void fetchPoll(poll.id, 'replace', readOrganizerCodeFromUrl())}
          >
            Try again
          </button>
        </div>
      )}

      <header className="d-shell-page-head">
        <div>
          <h1 className="app-title">{poll.title}</h1>
          {poll.description && <p className="edu-lead">{poll.description}</p>}
        </div>
        <div className="d-shell-poll-meta" aria-label="Meeting details">
          <span><Clock aria-hidden="true" />{poll.durationMinutes} min</span>
          {poll.location && <span><MapPin aria-hidden="true" />{poll.location}</span>}
          <span><Users aria-hidden="true" />{poll.participants.length} {poll.participants.length === 1 ? 'response' : 'responses'}</span>
          {isOrganizer && !poll.finalizedSlot && (
            <button
              type="button"
              id="add-dates-button"
              className="edu-btn-secondary d-shell-add-dates"
              onClick={() => setIsExtendModalOpen(true)}
            >
              <CalendarPlus aria-hidden="true" />
              Add dates
            </button>
          )}
        </div>
      </header>

      <div
        ref={tablistRef}
        role="tablist"
        aria-label="Workspace view"
        className="d-shell-tabs"
        onKeyDown={handleTabKeyDown}
      >
        {TABS.map(({ id, label, Icon }) => {
          const selected = activeTab === id;
          return (
            <button
              key={id}
              id={`tab-${id}-btn`}
              ref={id === 'overview' ? overviewTabRef : undefined}
              role="tab"
              type="button"
              aria-selected={selected}
              aria-controls={`tabpanel-${id}`}
              tabIndex={selected ? 0 : -1}
              onClick={() => setActiveTab(id)}
              className={selected ? 'is-selected' : ''}
            >
              <Icon aria-hidden="true" />
              {label}
            </button>
          );
        })}
      </div>

      <div className="d-shell-disclosure-stack">
        <details className="d-shell-disclosure">
          <summary>Calendar settings</summary>
          <div className="d-shell-disclosure-body">
            <fieldset className="d-shell-grid-settings" data-grid-interval={gridInterval}>
              <legend>Grid cells</legend>
              {([30, 60] as const).map((interval) => (
                <label key={interval}>
                  <input
                    type="radio"
                    name="grid-interval"
                    value={interval}
                    checked={gridInterval === interval}
                    onChange={() => {
                      setGridInterval(interval);
                      setStoredGridInterval(interval);
                    }}
                  />
                  <span>{interval === 30 ? '30 min' : '1 hour'}</span>
                </label>
              ))}
            </fieldset>
            <p role="status">
              {gridInterval === 60
                ? 'Hourly view. Mixed cells contain different answers.'
                : 'Half-hour view.'}{' '}
              Meeting duration is unchanged.
            </p>
          </div>
        </details>
      </div>

      {activeTab === 'overview' && (
        <div role="tabpanel" id="tabpanel-overview" aria-labelledby="tab-overview-btn">
          <HeatmapGrid
            poll={poll}
            gridInterval={gridInterval}
            onFinalizeSlot={canFinalize ? handleFinalizeSlot : undefined}
            isFinalizing={isFinalizing}
            activeParticipantFilter={activeParticipantFilter}
            onSelectParticipantFilter={setActiveParticipantFilter}
          />
          <details className="d-shell-disclosure d-shell-consensus-disclosure">
            <summary><Award aria-hidden="true" />Best meeting times</summary>
            <div className="d-shell-disclosure-body">
              <ConsensusPanel
                poll={poll}
                onFinalizeSlot={canFinalize ? handleFinalizeSlot : undefined}
                isFinalizing={isFinalizing}
              />
            </div>
          </details>
        </div>
      )}
      {/* Stays mounted while hidden, so an unsaved answer survives a look at the overview. */}
      <div role="tabpanel" id="tabpanel-answer" aria-labelledby="tab-answer-btn" hidden={activeTab !== 'answer'}>
        <AvailabilityPainter
          key={poll.id}
          poll={poll}
          gridInterval={gridInterval}
          onSaveAvailability={handleSaveAvailability}
          onCancel={() => setActiveTab('overview')}
          ownParticipantId={ownResponse?.participantId}
        />
      </div>

      <details ref={manageDisclosureRef} className="d-shell-disclosure d-shell-management">
        <summary>Manage poll</summary>
        <div className="d-shell-disclosure-body">
          <div className="d-shell-management-head">
            <div>
              <h2>Participant responses</h2>
              <p>{poll.participants.length} {poll.participants.length === 1 ? 'person has' : 'people have'} responded.</p>
            </div>
            <button type="button" className="edu-btn-secondary" onClick={() => setActiveTab('answer')}>
              Add or update your times
            </button>
          </div>
          {poll.participants.length > 0 ? (
            <div className="d-shell-participants">
              {poll.participants.map((participant) => {
                const availableSlotsCount = availableCounts.get(participant.id) ?? 0;
                return (
                  <div key={participant.id} className="d-shell-participant">
                    <div>
                      <strong>{participant.name}</strong>
                      <span>{availableSlotsCount} slots available</span>
                    </div>
                    {isOrganizer && (
                      <button
                        type="button"
                        aria-label={`Remove ${participant.name}'s response`}
                        onClick={() => setPendingDelete({ pollId: poll.id, id: participant.id, name: participant.name })}
                      >
                        <Trash2 aria-hidden="true" />
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          ) : (
            <p className="d-shell-muted">No responses yet. Share the poll to get started.</p>
          )}
          {isOrganizer && organizerCode ? (
            <>
              <OrganizerCodePanel pollId={poll.id} pollTitle={poll.title} code={organizerCode} onNotify={showToast} />
              <div className="d-shell-management-actions">
                {!poll.finalizedSlot && (
                  <button type="button" className="edu-btn-secondary" onClick={() => setIsExtendModalOpen(true)}>
                    <CalendarPlus aria-hidden="true" /> Add dates
                  </button>
                )}
                <button type="button" className="edu-btn-secondary d-shell-danger-action" onClick={handleDeleteCurrentPoll}>
                  <Trash2 aria-hidden="true" /> Delete this poll
                </button>
              </div>
            </>
          ) : (
            organizerState === 'unknown' ? (
              <p className="d-shell-muted" role="status" data-organizer-checking>Checking organizer access...</p>
            ) : (
              <UnlockOrganizerForm onUnlock={handleUnlockOrganizer} notice={organizerNotice} />
            )
          )}
        </div>
      </details>
    </section>
  );

  return (
    <div
      className="d-shell-app min-h-screen bg-white text-stone-900 flex flex-col font-sans"
      data-screen={screen}
      data-step={screen === 'create' ? '1' : '0'}
      data-selection-state={screen === 'workspace' ? activeTab : 'none'}
      data-save-state={screen === 'workspace' ? 'saved' : screen === 'create' ? (isCreating ? 'creating' : 'idle') : 'idle'}
      data-active-poll-id={poll?.id ?? ''}
      data-loading={loading ? 'true' : 'false'}
    >
      <Header
        poll={screen === 'workspace' ? poll : null}
        screen={screen}
        onOpenShare={() => setIsShareModalOpen(true)}
        onGoHome={() => void goHome()}
        isBusy={isCreating}
      />

      <main className="d-shell-main flex-1 w-full">
        {loading || (screen === 'home' && !listLoaded) ? (
          <div role="status" aria-labelledby="loading-caption" className="d-shell-loading">
            <div aria-hidden="true" />
            <p id="loading-caption">Loading meeting poll...</p>
          </div>
        ) : screen === 'home' ? (
          <HomePage
            polls={pollsList}
            listError={listError}
            onRetry={() => void fetchPollsList()}
            onCreatePoll={openCreatePoll}
            onOpenPoll={(id) => void fetchPoll(id)}
          />
        ) : screen === 'create' ? (
          <CreatePollPage
            onCancel={() => void goHome()}
            onCreatePoll={handleCreatePoll}
            defaultTimezone={BROWSER_TIMEZONE}
            onBusyChange={handleCreateBusyChange}
          />
        ) : screen === 'created' && createdPoll ? (
          <section className="d-shell-share-ready" data-share-ready="true" aria-labelledby="share-ready-title">
            <div className="d-shell-success-mark" aria-hidden="true">✓</div>
            <h1 id="share-ready-title">Your poll is ready to share.</h1>
            <p>Send the link to your group. The meeting is not booked until you choose a time.</p>
            <div className="d-shell-share-box">
              <label htmlFor="share-ready-link">Poll link</label>
              <div>
                <input id="share-ready-link" type="text" readOnly value={shareReadyUrl} />
                <button type="button" className="edu-btn-primary" onClick={() => void handleCopyShareReadyLink()}>
                  {shareReadyCopied ? 'Copied' : 'Copy link'}
                </button>
              </div>
            </div>
            {createdOrganizerCode && (
              <OrganizerCodePanel
                pollId={createdPoll.id}
                pollTitle={createdPoll.title}
                code={createdOrganizerCode}
                onNotify={showToast}
                emphasis="prompt"
              />
            )}
            <div className="d-shell-share-actions">
              <button type="button" className="edu-btn-primary" onClick={openCreatedPoll}>Open poll</button>
              <button type="button" className="edu-btn-secondary" onClick={() => void goHome()}>Back to meetings</button>
            </div>
          </section>
        ) : error ? (
          <div role="alert" className="d-shell-error-state" data-poll-error={error.kind}>
            <AlertCircle aria-hidden="true" />
            <h2>{error.kind === 'rate-limited' ? 'Too many requests' : 'Poll error'}</h2>
            <p>{error.message}</p>
            <button
              type="button"
              className="edu-btn-secondary"
              onClick={() => {
                setError(null);
                const id = requestedPollIdRef.current ?? new URLSearchParams(window.location.search).get('poll');
                // An organizer link that was not checked yet is still in the fragment.
                if (id) void fetchPoll(id, 'replace', readOrganizerCodeFromUrl());
                else void goHome('replace');
              }}
            >
              Try again
            </button>
          </div>
        ) : workspace}
      </main>

      {screen === 'workspace' && poll && (
        <ExtendPollModal
          isOpen={isExtendModalOpen}
          onClose={() => setIsExtendModalOpen(false)}
          poll={poll}
          onAddDates={handleAddDates}
        />
      )}

      {screen === 'workspace' && poll && (
        <ShareModal
          isOpen={isShareModalOpen}
          onClose={() => setIsShareModalOpen(false)}
          poll={poll}
        />
      )}

      <ConfirmDialog
        isOpen={pendingPollDelete !== null}
        title="Delete poll?"
        message={
          pendingPollDelete
            ? `"${pendingPollDelete.title}"${
                pendingPollDelete.participantsCount === 0
                  ? ''
                  : ` and its ${pendingPollDelete.participantsCount} ${pendingPollDelete.participantsCount === 1 ? 'response' : 'responses'}`
              } will be deleted for everyone. This cannot be undone.`
            : ''
        }
        confirmLabel="Delete poll"
        onConfirm={() => void confirmDeletePoll()}
        onCancel={() => setPendingPollDelete(null)}
      />

      <ConfirmDialog
        isOpen={pendingDelete !== null}
        title="Remove response?"
        message={pendingDelete ? `${pendingDelete.name}'s availability will be deleted from this poll. This cannot be undone.` : ''}
        confirmLabel="Remove"
        onConfirm={() => void confirmDeleteParticipant()}
        onCancel={() => setPendingDelete(null)}
      />

      <Toast message={toast} />
    </div>
  );
}
