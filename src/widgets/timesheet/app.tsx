import React, {memo, useCallback, useEffect, useMemo, useRef, useState} from 'react';
import Button from '@jetbrains/ring-ui-built/components/button/button';
import Heading from '@jetbrains/ring-ui-built/components/heading/heading';
import Banner from '@jetbrains/ring-ui-built/components/banner/banner';
import LoaderInline from '@jetbrains/ring-ui-built/components/loader-inline/loader-inline';
import Link from '@jetbrains/ring-ui-built/components/link/link';
import Text from '@jetbrains/ring-ui-built/components/text/text';
import chevronLeftIcon from '@jetbrains/icons/chevron-left';
import chevronRightIcon from '@jetbrains/icons/chevron-right';
import newWindowIcon from '@jetbrains/icons/new-window';
import pencilIcon from '@jetbrains/icons/pencil';
import stopIcon from '@jetbrains/icons/stop';
import {Elapsed} from '../common/elapsed';
import {cacheKeys, createApi} from '../common/api';
import {readCached} from '../common/cache';
import {AiBadge} from '../common/ai-badge';
import {AccountForm} from '../common/account-form';
import {EntryForm} from '../common/entry-form';
import {TimeDialog} from '../common/time-dialog';
import {
  addDays,
  formatDay,
  formatDuration,
  formatShortDate,
  formatTime,
  isSameDay,
  isoWeek,
  startOfWeek
} from '../common/duration';
import {dateKey, parseDateKey} from '../common/duration';
import {daysFor} from '../common/calendar';
import {CalendarChips} from '../common/calendar-chips';
import {canEdit} from '../common/editable';
import {absenceLabel} from '../common/calendar';
import {AbsenceForm} from './absence-form';
import type {AbsenceBalance, AbsenceDay, AbsenceInput, AccountStatus, Calendar, EntryForm as EntryFormSchema, EntryInput, TimeEntry} from '../common/types';
import {t} from '../common/i18n';
import {registerHost} from '../common/host';

const host = await registerHost();

const DAYS_PER_WEEK = 7;
const WORKDAYS = 5;

interface DayGroup {
  date: Date;
  entries: TimeEntry[];
  totalSeconds: number;
}

function groupByDay(weekStart: Date, entries: TimeEntry[]): DayGroup[] {
  const days: DayGroup[] = [];
  for (let i = 0; i < DAYS_PER_WEEK; i++) {
    const date = addDays(weekStart, i);
    const dayEntries = entries.filter(entry => isSameDay(new Date(entry.start), date));
    const totalSeconds = dayEntries.reduce((sum, entry) => sum + entry.durationSeconds, 0);
    if (i < WORKDAYS || dayEntries.length > 0) {
      days.push({date, entries: dayEntries, totalSeconds});
    }
  }
  return days;
}

function refLine(entry: TimeEntry): string {
  return ['customer', 'project', 'service']
    .map(key => entry.refs[key]?.name)
    .filter(Boolean)
    .join(' · ');
}

function stripIssueIds(text: string, entry: TimeEntry): string {
  let result = text;
  entry.issues.forEach(issue => {
    result = result.replace(new RegExp(`^${issue.id}[:\\s-]*`), '');
  });
  return result.trim();
}

const EntryRow: React.FC<{
  entry: TimeEntry;
  onEdit: ((entry: TimeEntry) => void) | null;
  onStop: ((entry: TimeEntry) => void) | null;
  stopping: boolean;
}> = ({entry, onEdit, onStop, stopping}) => {
  const start = new Date(entry.start);
  const end = entry.end ? new Date(entry.end) : null;
  const description = stripIssueIds(entry.text, entry);
  return (
    <div className="entry">
      <span className="entry-time ett-muted">
        {end ? `${formatTime(start)} – ${formatTime(end)}` : `${formatTime(start)} – ${t('running')}`}
      </span>
      {end
        ? <span className="entry-duration ett-duration">{formatDuration(entry.durationSeconds)}</span>
        : <Elapsed start={entry.start} className="entry-duration entry-duration--running"/>}
      <div className="entry-main">
        <div className="entry-text">
          {entry.issues.map(issue => (
            <Link key={issue.id} href={issue.url} target="_blank" rel="noopener noreferrer" className="entry-issue" title={issue.summary}>
              {issue.id}
            </Link>
          ))}
          <span className="ett-ellipsis">{description || (entry.issues[0]?.summary ?? '—')}</span>
          {entry.assisted && <AiBadge/>}
        </div>
        <div className="entry-refs ett-muted ett-small ett-ellipsis">
          {refLine(entry)}
          {entry.billable === false && <span className="entry-flag">{t('notBillable')}</span>}
        </div>
      </div>
      <span className="entry-edit">
        {onEdit && (
          <Button inline icon={pencilIcon} aria-label={t('editEntry')} title={t('editEntry')} onClick={() => onEdit(entry)}/>
        )}
        {onStop && (
          <Button
            inline
            icon={stopIcon}
            aria-label={t('stopClock')}
            title={t('stopClock')}
            loader={stopping}
            disabled={stopping}
            onClick={() => onStop(entry)}
          />
        )}
      </span>
    </div>
  );
};

const AppComponent: React.FunctionComponent = () => {
  const api = useMemo(() => createApi(host), []);
  const loadForm = useCallback(() => api.getEntryForm(), [api]);
  const [formSchema, setFormSchema] = useState<EntryFormSchema | null>(null);
  const loadRun = useRef(0);
  const [status, setStatus] = useState<AccountStatus | null>(() => readCached<AccountStatus>(cacheKeys.status));
  const [weekStart, setWeekStart] = useState<Date>(() => startOfWeek(new Date()));
  const [entries, setEntries] = useState<TimeEntry[] | null>(null);
  const [calendar, setCalendar] = useState<Calendar | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [editing, setEditing] = useState<TimeEntry | null>(null);
  const [stopping, setStopping] = useState(false);
  const [absenceOpen, setAbsenceOpen] = useState(false);
  const [cancelling, setCancelling] = useState<AbsenceDay | null>(null);
  const [cancelBusy, setCancelBusy] = useState(false);
  const [cancelError, setCancelError] = useState<string | null>(null);
  const [balances, setBalances] = useState<Record<number, AbsenceBalance>>({});

  useEffect(() => {
    api.warm();
    api.getAccount()
      .then(setStatus)
      .catch(e => setError(e instanceof Error ? e.message : t('statusLoadFailed')));
  }, [api]);

  const refreshForm = useCallback(() => {
    api.getEntryForm().then(setFormSchema).catch(() => undefined);
  }, [api]);

  const loadEntries = useCallback(async () => {
    const run = ++loadRun.current;
    setLoading(true);
    setError(null);
    const weekEndKey = dateKey(addDays(weekStart, DAYS_PER_WEEK - 1));
    const cachedWeek = readCached<{entries: TimeEntry[]}>(cacheKeys.entries(weekStart));
    if (cachedWeek) {
      setEntries(cachedWeek.entries);
      setCalendar(readCached<Calendar>(cacheKeys.calendar(dateKey(weekStart), weekEndKey)));
    }
    try {
      const [result, nextCalendar] = await Promise.all([
        api.getEntries(weekStart, addDays(weekStart, DAYS_PER_WEEK)),
        api.getCalendar(dateKey(weekStart), weekEndKey).catch(() => null)
      ]);
      if (run !== loadRun.current) {
        return;
      }
      setEntries(result.entries);
      setCalendar(nextCalendar);
      if (result.account) {
        const account = result.account;
        setStatus(prev => (prev ? {...prev, account} : prev));
      }
    } catch (e) {
      if (run === loadRun.current) {
        setError(e instanceof Error ? e.message : t('entriesLoadFailed'));
      }
    } finally {
      if (run === loadRun.current) {
        setLoading(false);
      }
    }
  }, [api, weekStart]);

  const openDialog = useCallback(() => {
    refreshForm();
    setDialogOpen(true);
  }, [refreshForm]);

  const connected = !!status?.account;
  const canAddAbsence = (status?.account?.absenceTypes?.length ?? 0) > 0;

  const loadBalance = useCallback(async (year: number) => {
    const result = await api.getAbsenceBalance(year);
    setBalances(prev => ({...prev, [year]: result}));
    return result;
  }, [api]);

  const reloadBalance = useCallback(() => {
    setBalances({});
    loadBalance(new Date().getFullYear()).catch(() => undefined);
  }, [loadBalance]);

  useEffect(() => {
    if (canAddAbsence) {
      reloadBalance();
    }
  }, [canAddAbsence, reloadBalance]);

  useEffect(() => {
    if (connected) {
      loadEntries();
    }
  }, [connected, loadEntries]);

  useEffect(() => {
    if (connected) {
      refreshForm();
    }
  }, [connected, refreshForm]);

  const submit = useCallback(async (input: EntryInput) => {
    await api.createEntry(input);
    setDialogOpen(false);
    host.alert(t('entrySaved'));
    refreshForm();
    const entryWeek = startOfWeek(new Date(input.start));
    if (entryWeek.getTime() === weekStart.getTime()) {
      await loadEntries();
    } else {
      setWeekStart(entryWeek);
    }
  }, [api, loadEntries, refreshForm, weekStart]);

  const submitEdit = useCallback(async (input: EntryInput) => {
    if (!editing) {
      return;
    }
    await api.updateEntry(editing.id, input, editing.text);
    setEditing(null);
    host.alert(t('entryUpdated'));
    await loadEntries();
  }, [api, editing, loadEntries]);

  const submitAbsence = useCallback(async (input: AbsenceInput) => {
    const result = await api.createAbsence(input);
    setAbsenceOpen(false);
    host.alert(result.requested ? t('absenceRequested') : t('absenceSaved'));
    reloadBalance();
    const absenceWeek = startOfWeek(parseDateKey(input.fromDate));
    if (absenceWeek.getTime() === weekStart.getTime()) {
      await loadEntries();
    } else {
      setWeekStart(absenceWeek);
    }
  }, [api, loadEntries, reloadBalance, weekStart]);

  const openCancel = useCallback((absence: AbsenceDay) => {
    setCancelError(null);
    setCancelling(absence);
  }, []);

  const confirmCancel = useCallback(async () => {
    if (!cancelling) {
      return;
    }
    setCancelBusy(true);
    setCancelError(null);
    try {
      await api.cancelAbsence(cancelling.id, cancelling.requested);
      setCancelling(null);
      host.alert(t('absenceCancelled'));
      reloadBalance();
      await loadEntries();
    } catch (e) {
      setCancelError(e instanceof Error ? e.message : t('absenceCancelFailed'));
    } finally {
      setCancelBusy(false);
    }
  }, [api, cancelling, loadEntries, reloadBalance]);

  const stopClock = useCallback(async (entry: TimeEntry) => {
    setStopping(true);
    try {
      await api.stopClock(entry.id);
      host.alert(t('clockStopped'));
    } catch (e) {
      host.alert(e instanceof Error ? e.message : t('saveFailed'));
    } finally {
      setStopping(false);
    }
    await loadEntries();
  }, [api, loadEntries]);

  const days = useMemo(() => groupByDay(weekStart, entries ?? []), [weekStart, entries]);
  const weekTotal = days.reduce((sum, day) => sum + day.totalSeconds, 0);
  const isCurrentWeek = weekStart.getTime() === startOfWeek(new Date()).getTime();
  const weekEnd = addDays(weekStart, DAYS_PER_WEEK - 1);
  const absenceTypes = status?.account?.absenceTypes ?? [];

  if (!status) {
    return (
      <div className="page">
        {error ? <Banner mode="error" withIcon inline>{error}</Banner> : <LoaderInline/>}
      </div>
    );
  }

  if (!status.account) {
    return (
      <div className="page">
        <div className="connect-card">
          <Heading level={Heading.Levels.H3}>{t('connectAccount')}</Heading>
          <Text info>
            {t('connectIntro')}
          </Text>
          <AccountForm api={api} status={status} onChange={setStatus} compact/>
        </div>
      </div>
    );
  }

  return (
    <div className="page">
      <div className="toolbar">
        <div className="week-nav">
          <Button icon={chevronLeftIcon} aria-label={t('previousWeek')} onClick={() => setWeekStart(addDays(weekStart, -DAYS_PER_WEEK))}/>
          <Button icon={chevronRightIcon} aria-label={t('nextWeek')} onClick={() => setWeekStart(addDays(weekStart, DAYS_PER_WEEK))}/>
          <Button disabled={isCurrentWeek} onClick={() => setWeekStart(startOfWeek(new Date()))}>{t('thisWeek')}</Button>
          <span className="week-label">
            {t('weekLabel', {week: isoWeek(weekStart), from: formatShortDate(weekStart), to: formatShortDate(weekEnd)})}
          </span>
          {loading && <LoaderInline/>}
        </div>
        <div className="toolbar-actions">
          <span className="week-total">
            <span className="ett-muted">{t('weekTotal')}</span>
            <span className="ett-duration">{formatDuration(weekTotal)}</span>
          </span>
          {status.account.links.map(link => (
            <Button key={link.url} href={link.url} target="_blank" rel="noopener noreferrer" icon={newWindowIcon}>
              {link.label}
            </Button>
          ))}
          {absenceTypes.length > 0 && (
            <Button onClick={() => setAbsenceOpen(true)}>{t('addAbsence')}</Button>
          )}
          <Button primary onClick={openDialog}>{t('logTime')}</Button>
        </div>
      </div>

      <div className="account-hint ett-muted ett-small">
        {`${status.account.providerName} · ${status.account.name}`}
      </div>

      {error && (
        <Banner mode="error" withIcon inline>
          {error}
          {' '}
          <Button inline onClick={loadEntries}>{t('retry')}</Button>
        </Banner>
      )}

      {entries && (
        <div className="days">
          {days.map(day => (
            <section key={day.date.toISOString()} className={`day ${isSameDay(day.date, new Date()) ? 'day--today' : ''}`}>
              <header className="day-header">
                <span className="day-heading">
                  <span className="day-title">{formatDay(day.date)}</span>
                  <CalendarChips
                    {...daysFor(calendar, dateKey(day.date))}
                    onCancel={absenceTypes.length > 0 ? openCancel : undefined}
                  />
                </span>
                <span className="ett-duration day-total">{day.totalSeconds > 0 ? formatDuration(day.totalSeconds) : '—'}</span>
              </header>
              {day.entries.length === 0
                ? <div className="day-empty ett-muted ett-small">{t('noEntries')}</div>
                : day.entries.map(entry => (
                  <EntryRow
                    key={entry.id}
                    entry={entry}
                    onEdit={entry.end && canEdit(entry.start, status.account) ? setEditing : null}
                    onStop={entry.end ? null : stopClock}
                    stopping={stopping}
                  />
                ))}
            </section>
          ))}
        </div>
      )}

      {editing && (
        <TimeDialog title={t('editTime')} overlay onClose={() => setEditing(null)}>
          <EntryForm
            key={editing.id}
            api={api}
            defaultText=""
            projectKey={null}
            loadForm={loadForm}
            initialSchema={formSchema}
            editEntry={editing}
            submitLabel={t('save')}
            onSubmit={submitEdit}
            onCancel={() => setEditing(null)}
          />
        </TimeDialog>
      )}

      {absenceOpen && (
        <TimeDialog title={t('addAbsence')} overlay onClose={() => setAbsenceOpen(false)}>
          <AbsenceForm
            types={absenceTypes}
            providerName={status.account.providerName}
            balances={balances}
            loadBalance={loadBalance}
            onSubmit={submitAbsence}
            onCancel={() => setAbsenceOpen(false)}
          />
        </TimeDialog>
      )}

      {cancelling && (
        <TimeDialog title={t('cancelAbsence')} overlay onClose={() => setCancelling(null)}>
          <div className="ett-form">
            <Text>
              {cancelling.from === cancelling.to
                ? t('cancelAbsenceDay', {
                  label: absenceLabel(cancelling),
                  date: formatShortDate(parseDateKey(cancelling.from)),
                  provider: status.account.providerName
                })
                : t('cancelAbsenceRange', {
                  label: absenceLabel(cancelling),
                  from: formatShortDate(parseDateKey(cancelling.from)),
                  to: formatShortDate(parseDateKey(cancelling.to)),
                  provider: status.account.providerName
                })}
            </Text>
            {cancelError && <Banner mode="error" withIcon inline>{cancelError}</Banner>}
            <div className="ett-actions">
              <Button danger onClick={confirmCancel} loader={cancelBusy} disabled={cancelBusy}>
                {t('cancelAbsence')}
              </Button>
              <Button onClick={() => setCancelling(null)} disabled={cancelBusy}>{t('keepAbsence')}</Button>
            </div>
          </div>
        </TimeDialog>
      )}

      {dialogOpen && (
        <TimeDialog title={t('logTime')} overlay onClose={() => setDialogOpen(false)}>
          <EntryForm
            api={api}
            defaultText=""
            projectKey={null}
            loadForm={loadForm}
            initialSchema={formSchema}
            onSubmit={submit}
            onCancel={() => setDialogOpen(false)}
          />
        </TimeDialog>
      )}
    </div>
  );
};

export const App = memo(AppComponent);
