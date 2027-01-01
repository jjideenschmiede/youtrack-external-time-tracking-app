import type {HostAPI} from '../../../@types/globals';
import {dropCached, readCached, readShared, removeCached, writeCached} from './cache';
import {lang, t} from './i18n';
import type {AbsenceBalance, AbsenceInput, Account, AccountStatus, Calendar, EntryForm, EntryInput, IssueSummary, OAuthAuthorization, OAuthGrant, Option, ProjectReport, RunningClock, TimeEntry} from './types';

type Result<T> = T & {error?: string};
type Params = {method?: string; query?: Record<string, string>; body?: unknown; scope?: boolean};

interface JobTicket {
  job: string;
}

interface JobState<T> {
  status: 'pending' | 'done' | 'lost';
  result?: T;
}

interface SessionState {
  connected: boolean;
  validFor: number | null;
}

const POLL_DELAYS = [60, 90, 130, 200, 300, 450, 700, 1000];
const POLL_TIMEOUT = 45000;
const LOST_RETRIES = 2;
const SLOTS = 16;
const SESSION_KEY = 'session';
const SESSION_CLAIM = 'session-claim';
const CLAIM_WAIT = 3000;
const CLAIM_POLL = 150;
const CLAIM_MAX_AGE = 5000;
const SESSION_SLACK = 5000;
const SESSION_EARLY = 10 * 60 * 1000;
const EARLY_PAUSE = 60 * 1000;
const SESSION_UNBOUND = 3600000;
const SESSION_DISCONNECTED = 60000;

export const cacheKeys = {
  status: 'status',
  clock: 'clock',
  entries: (from: Date) => `entries:${from.toISOString()}`,
  calendar: (fromDate: string, toDate: string) => `calendar:${fromDate}:${toDate}`,
  options: (field: string, parent: string) => `options:${field}:${parent}`,
  issue: () => `issue:${YTApp.entity?.id ?? ''}`,
  issueContext: () => `issue-context:${YTApp.entity?.id ?? ''}`,
  report: (from: Date, to: Date) => `report:${YTApp.entity?.id ?? ''}:${from.toISOString()}:${to.toISOString()}`
};

export class ApiError extends Error {}

class JobLostError extends Error {}

let slotCursor = Math.floor(Math.random() * SLOTS);
let sessionUntil = 0;
let pendingSession: Promise<void> | null = null;
let earlyTried = 0;
const claimId = Math.random().toString(36).slice(2);

function wait(ms: number): Promise<void> {
  return new Promise(resolve => window.setTimeout(resolve, ms));
}

async function request<T>(host: HostAPI, path: string, params: Params = {}): Promise<T> {
  let response: Result<T>;
  try {
    response = await host.fetchApp<Result<T>>(path, {scope: false, ...params, query: {...params.query, lang}});
  } catch (e) {
    throw new ApiError(e instanceof Error && e.message ? e.message : t('requestFailed'));
  }
  if (response && response.error) {
    throw new ApiError(response.error);
  }
  return response;
}

function isTicket(value: unknown): value is JobTicket {
  return !!value && typeof value === 'object' && typeof (value as JobTicket).job === 'string';
}

async function poll<T>(host: HostAPI, id: string): Promise<T> {
  const started = Date.now();
  for (let attempt = 0; Date.now() - started < POLL_TIMEOUT; attempt++) {
    await wait(POLL_DELAYS[Math.min(attempt, POLL_DELAYS.length - 1)]);
    const state = await request<JobState<T>>(host, 'account/job', {method: 'POST', body: {}, query: {id}});
    if (state.status === 'done') {
      return state.result as T;
    }
    if (state.status === 'lost') {
      throw new JobLostError();
    }
  }
  throw new ApiError(t('requestTimeout'));
}

async function runJob<T>(host: HostAPI, path: string, params: Params, retries: number): Promise<T> {
  slotCursor = (slotCursor + 1) % SLOTS;
  const query = {...params.query, slot: String(slotCursor)};
  const response = await request<T | JobTicket>(host, path, {method: 'POST', body: {}, ...params, query});
  if (!isTicket(response)) {
    return response as T;
  }
  try {
    return await poll<T>(host, response.job);
  } catch (e) {
    if (!(e instanceof JobLostError)) {
      throw e;
    }
    if (retries <= 0) {
      throw new ApiError(t('requestExpired'));
    }
    return runJob<T>(host, path, params, retries - 1);
  }
}

function sessionValid(): boolean {
  const until = Math.max(sessionUntil, readCached<number>(SESSION_KEY) ?? 0);
  return until - SESSION_SLACK > Date.now();
}

function rememberSession(state: SessionState): void {
  let validFor = SESSION_UNBOUND;
  if (!state.connected) {
    validFor = SESSION_DISCONNECTED;
  } else if (typeof state.validFor === 'number') {
    validFor = state.validFor;
  }
  sessionUntil = Date.now() + validFor;
  writeCached(SESSION_KEY, sessionUntil);
}

function forgetSession(): void {
  sessionUntil = 0;
  removeCached(SESSION_KEY);
  removeCached(SESSION_CLAIM);
}

async function sharedSessionValid(): Promise<boolean> {
  await readShared<number>(SESSION_KEY);
  return sessionValid();
}

async function claimedElsewhere(): Promise<boolean> {
  const claim = await readShared<{id: string; at: number}>(SESSION_CLAIM);
  return !!claim && claim.id !== claimId && Date.now() - claim.at < CLAIM_MAX_AGE;
}

async function renewSession(host: HostAPI): Promise<void> {
  const started = Date.now();
  while (await claimedElsewhere() && Date.now() - started < CLAIM_WAIT) {
    await wait(CLAIM_POLL);
    if (await sharedSessionValid()) {
      return;
    }
  }
  if (await sharedSessionValid()) {
    return;
  }
  writeCached(SESSION_CLAIM, {id: claimId, at: Date.now()});
  try {
    rememberSession(await runJob<SessionState>(host, 'account/session', {}, LOST_RETRIES));
  } finally {
    removeCached(SESSION_CLAIM);
  }
}

function renewEarly(host: HostAPI): void {
  const until = Math.max(sessionUntil, readCached<number>(SESSION_KEY) ?? 0);
  if (until - Date.now() > SESSION_EARLY || Date.now() - earlyTried < EARLY_PAUSE) {
    return;
  }
  earlyTried = Date.now();
  readShared<number>(SESSION_KEY)
    .then((shared) => {
      if (shared && shared - Date.now() > SESSION_EARLY) {
        sessionUntil = shared;
        return undefined;
      }
      return runJob<SessionState>(host, 'account/session', {body: {early: true}}, 0).then(rememberSession);
    })
    .catch(() => undefined);
}

function ensureSession(host: HostAPI): Promise<void> {
  if (sessionValid()) {
    renewEarly(host);
    return Promise.resolve();
  }
  if (!pendingSession) {
    pendingSession = renewSession(host).finally(() => {
      pendingSession = null;
    });
  }
  return pendingSession;
}

async function job<T>(host: HostAPI, path: string, params: Params, repeatable = false, session = true): Promise<T> {
  if (session) {
    await ensureSession(host);
  }
  return runJob<T>(host, path, params, repeatable ? LOST_RETRIES : 0);
}

export function optionsCacheKey(field: string, refs: Record<string, string | null>): string {
  const parent = Object.keys(refs).sort().map(key => refs[key]).filter(Boolean).join(',');
  return cacheKeys.options(field, parent);
}

function keep<T>(key: string, result: Promise<T>): Promise<T> {
  result.then(data => writeCached(key, data)).catch(() => undefined);
  return result;
}

function reconnected(result: Promise<AccountStatus>): Promise<AccountStatus> {
  return result.then(status => {
    dropCached();
    forgetSession();
    writeCached(cacheKeys.status, status);
    return status;
  });
}

export function createApi(host: HostAPI) {
  return {
    warm: () => {
      ensureSession(host).catch(() => undefined);
    },
    getAccount: () => keep(cacheKeys.status, request<AccountStatus>(host, 'account/status')),
    connect: (provider: string, credentials: Record<string, string>) =>
      reconnected(job<AccountStatus>(host, 'account/connect', {body: {provider, credentials}}, false, false)),
    startOAuth: (provider: string, redirectUri: string) =>
      job<OAuthAuthorization>(host, 'account/oauth/start', {body: {provider, redirectUri}}, false, false),
    connectOAuth: (provider: string, oauth: OAuthGrant) =>
      reconnected(job<AccountStatus>(host, 'account/connect', {body: {provider, oauth}}, false, false)),
    disconnect: () => reconnected(request<AccountStatus>(host, 'account/disconnect', {method: 'POST', body: {}})),

    getEntryForm: () => request<EntryForm>(host, 'timesheet/form'),
    getIssueEntryForm: () => job<EntryForm>(host, 'issue/form', {scope: true}, true),
    getOptions: (field: string, refs: Record<string, string | null>) => {
      const selected: Record<string, string> = {};
      Object.keys(refs).forEach(key => {
        const value = refs[key];
        if (value) {
          selected[key] = value;
        }
      });
      return keep(optionsCacheKey(field, selected), job<{options: Option[]}>(host, 'timesheet/options', {body: {field, refs: selected}}, true));
    },
    getEntries: (from: Date, to: Date) => keep(
      cacheKeys.entries(from),
      job<{entries: TimeEntry[]; account?: Account | null}>(host, 'timesheet/list', {body: {from: from.toISOString(), to: to.toISOString()}}, true)
    ),
    getCalendar: (fromDate: string, toDate: string) => {
      const result = job<Calendar>(host, 'timesheet/calendar', {body: {fromDate, toDate}}, true);
      return fromDate === toDate ? result : keep(cacheKeys.calendar(fromDate, toDate), result);
    },
    createAbsence: (input: AbsenceInput) =>
      job<{requested: boolean}>(host, 'timesheet/absences', {body: input}),
    getAbsenceBalance: (year: number) =>
      job<AbsenceBalance>(host, 'timesheet/absences/balance', {body: {year}}, true),
    cancelAbsence: (id: string, requested: boolean) =>
      job<{cancelled: boolean}>(host, 'timesheet/absences/cancel', {body: {id, requested}}),
    createEntry: (input: EntryInput) =>
      job<{entry: TimeEntry}>(host, 'timesheet/entries', {body: input}),
    updateEntry: (id: string, input: EntryInput, previousText: string) =>
      job<{entry: TimeEntry}>(host, 'timesheet/update', {body: {id, entry: input, previousText}}),

    syncClock: () => keep(cacheKeys.clock, job<{clock: RunningClock | null}>(host, 'timesheet/clock', {}, true)),
    stopClock: (id: string) => job<{clock: RunningClock | null}>(host, 'timesheet/clock/stop', {body: {id}}).then(result => {
      writeCached(cacheKeys.clock, {clock: result.clock ?? null});
      return result;
    }),
    startIssueClock: (input: EntryInput) =>
      keep(cacheKeys.issue(), job<IssueSummary>(host, 'issue/clock/start', {body: input, scope: true})),
    stopIssueClock: () => keep(cacheKeys.issue(), job<IssueSummary>(host, 'issue/clock/stop', {scope: true})),

    getIssueSummary: () => keep(cacheKeys.issue(), request<IssueSummary>(host, 'issue/summary', {scope: true})),
    setEstimationField: (name: string | null) =>
      keep(cacheKeys.issue(), request<IssueSummary>(host, 'issue/estimation-field', {method: 'POST', body: {name}, scope: true})),
    refreshIssue: () => job<{changed: boolean}>(host, 'issue/refresh', {scope: true}, true),
    createIssueEntry: (input: EntryInput) =>
      keep(cacheKeys.issue(), job<IssueSummary>(host, 'issue/entries', {body: input, scope: true})),
    updateIssueEntry: (id: string, input: EntryInput) =>
      keep(cacheKeys.issue(), job<IssueSummary>(host, 'issue/update', {body: {id, entry: input}, scope: true})),

    getProjectReport: (from: Date, to: Date) => keep(
      cacheKeys.report(from, to),
      request<ProjectReport>(host, 'project/report', {method: 'POST', body: {from: from.toISOString(), to: to.toISOString()}, scope: true})
    ),
    backfillProject: (from: Date, to: Date) =>
      job<{changed: boolean}>(host, 'project/backfill', {body: {from: from.toISOString(), to: to.toISOString()}, scope: true}, true)
  };
}

export type Api = ReturnType<typeof createApi>;
