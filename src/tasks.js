const entities = require('@jetbrains/youtrack-scripting-api/entities');
const common = require('./common');
const providers = require('./providers');
const report = require('./report');
const i18n = require('./i18n');

const DAY = 24 * 3600 * 1000;
const ENTRIES_MAX_DAYS = 62;
const REFRESH_WINDOW_DAYS = 60;
const LOCK_MAX_AGE = 24 * 3600 * 1000;
const CUSTOMER_GROUPS_SOURCE = 'Customer groups';
const CALENDAR_CACHE = 'calendar:';
const MIN_YEAR = 2000;
const MAX_YEAR = 2100;
const SESSION_MARGIN = 60 * 1000;
const SESSION_EARLY = 12 * 60 * 1000;

function done(result) {
  return {result: result};
}

function send(request) {
  return {request: request};
}

function optionsKey(field, refs) {
  return 'options:' + field + ':' + (field === 'project' && refs && refs.customer ? refs.customer : '');
}

function cachedMatch(user, field, refs, value) {
  const cached = common.readCache(user, optionsKey(field, refs));
  if (!cached) {
    return null;
  }
  const wanted = value.trim().toLowerCase();
  return cached.data.options.find((option) => String(option.label).trim().toLowerCase() === wanted) || null;
}

function refKey(refs) {
  return ['customer', 'project', 'service']
    .map((key) => (refs && refs[key] ? refs[key].id : ''))
    .join('|');
}

function advanceForm(job, env) {
  const state = job.state;
  const provider = providers.find(job.provider);
  const fields = state.form.fields;
  const refs = state.form.defaults.refs;
  while (state.index < fields.length) {
    const field = fields[state.index];
    const configured = env.settings[field.key + 'Field'];
    const fieldValue = configured ? common.readFieldValue(env.issue, env.user, configured) : null;
    const groupValue = !fieldValue && field.key === 'customer' ? common.firstCustomerGroup(env.issue) : null;
    const sourceField = groupValue ? CUSTOMER_GROUPS_SOURCE : configured;
    const value = fieldValue || groupValue;
    if (!sourceField) {
      state.index++;
      continue;
    }
    if (!value) {
      if (refs[field.key]) {
        refs[field.key] = null;
        common.clearDependents(fields, refs, state.mapped, field.key);
      }
      state.index++;
      continue;
    }
    const parentRefs = {};
    if (field.dependsOn) {
      parentRefs[field.dependsOn] = refs[field.dependsOn] ? refs[field.dependsOn].id : null;
    }
    state.pending = {field: field.key, label: field.label, value: value, source: sourceField, silent: !fieldValue};
    const cached = cachedMatch(env.user, field.key, parentRefs, value);
    if (cached) {
      applyMatch(job, cached);
      continue;
    }
    const request = provider.findRequest(field.key, parentRefs, value);
    if (request) {
      return send(request);
    }
    applyMatch(job, null);
  }
  state.form.mappedFields = state.mapped;
  state.form.warnings = state.warnings;
  return done(state.form);
}

function applyMatch(job, option) {
  const state = job.state;
  const pending = state.pending;
  const refs = state.form.defaults.refs;
  state.pending = null;
  state.index++;
  if (!option) {
    if (pending.silent) {
      return;
    }
    state.warnings.push(i18n.translate(job.lang, 'mappingNotFound', {
      field: pending.label,
      value: pending.value,
      source: pending.source,
      provider: providers.find(job.provider).name
    }));
    return;
  }
  const changed = !refs[pending.field] || refs[pending.field].id !== option.id;
  refs[pending.field] = option;
  state.mapped[pending.field] = pending.source;
  if (changed) {
    common.clearDependents(state.form.fields, refs, state.mapped, pending.field);
  }
}

function refreshEntries(issue, user, provider, remote) {
  const oldest = Date.now() - REFRESH_WINDOW_DAYS * DAY;
  const remoteById = {};
  remote.forEach((entry) => {
    remoteById[entry.id] = entry;
  });
  let changed = false;
  const next = common.readIssueEntries(issue).map((entry) => {
    const own = entry.userLogin === user.login && entry.provider === provider.id &&
      new Date(entry.start).getTime() >= oldest;
    if (!own) {
      return entry;
    }
    const current = remoteById[entry.id];
    if (!current) {
      if (entry.deleted) {
        return entry;
      }
      changed = true;
      return Object.assign({}, entry, {deleted: true, deletedAt: Date.now()});
    }
    if (entry.deleted || current.durationSeconds !== entry.durationSeconds ||
      current.start !== entry.start || current.text !== entry.text ||
      current.billable !== entry.billable || refKey(current.refs) !== refKey(entry.refs)) {
      changed = true;
      return Object.assign({}, entry, {
        start: current.start,
        durationSeconds: current.durationSeconds,
        text: current.text,
        billable: current.billable,
        refs: current.refs,
        deleted: false,
        deletedAt: null
      });
    }
    return entry;
  });
  if (changed) {
    common.writeIssueEntries(issue, next);
  }
  return changed;
}

exports.oauthStart = {
  start: (job, env) => {
    const provider = common.oauthProvider(env.user, job.params.provider);
    const redirectUri = common.cleanRedirectUri(job.params.redirectUri);
    const client = common.readOAuthClient(env.user, provider, redirectUri);
    job.provider = provider.id;
    job.params = {};
    if (client) {
      return done(common.oauthAuthorization(provider, client));
    }
    job.state = {redirectUri: redirectUri};
    return send(provider.oauth.registerRequest(redirectUri));
  },
  next: (job, env, request, body) => {
    const provider = providers.find(job.provider);
    const clientId = provider.oauth.parseClient(body);
    const client = common.writeOAuthClient(env.user, provider, job.state.redirectUri, clientId);
    return done(common.oauthAuthorization(provider, client));
  }
};

function startOAuthConnect(job, env) {
  const provider = common.oauthProvider(env.user, job.params.provider);
  const input = job.params.oauth;
  const redirectUri = common.cleanRedirectUri(input.redirectUri);
  const client = common.readOAuthClient(env.user, provider, redirectUri);
  const code = typeof input.code === 'string' ? input.code.trim() : '';
  const verifier = typeof input.verifier === 'string' ? input.verifier.trim() : '';
  if (!client || !code || !verifier) {
    i18n.fail('oauthIncomplete');
  }
  job.provider = provider.id;
  job.params = {};
  job.state = {clientId: client.clientId};
  return send(provider.oauth.codeRequest(client.clientId, {code: code, verifier: verifier, redirectUri: redirectUri}));
}

exports.connect = {
  start: (job, env) => {
    if (job.params.oauth) {
      return startOAuthConnect(job, env);
    }
    const cleaned = common.cleanCredentials(env.user, job.params.provider, job.params.credentials);
    job.provider = cleaned.provider.id;
    job.params = {};
    return {request: cleaned.provider.verifyRequest(), credentials: cleaned.credentials};
  },
  next: (job, env, request, body) => {
    const provider = providers.find(job.provider);
    if (request.oauth) {
      return {
        request: provider.verifyRequest(),
        credentials: provider.oauth.parseToken(body, job.state.clientId, null)
      };
    }
    const profile = provider.parseVerify(body, env.credentials);
    return done(common.saveConnection(env.user, job.lang, provider, profile, env.credentials));
  }
};

exports.session = {
  start: (job, env) => {
    if (!common.readAccount(env.user)) {
      return done({connected: false, validFor: null});
    }
    const session = common.openSession(env.user, job.lang);
    job.provider = session.provider.id;
    const credentials = session.credentials;
    if (!credentials.refreshToken) {
      return done({connected: true, validFor: null});
    }
    const validFor = credentials.expiresAt - SESSION_MARGIN - Date.now();
    const early = !!job.params.early && validFor < SESSION_EARLY;
    if (validFor > 0 && (!early || common.renewalRunning(env.user))) {
      return done({connected: true, validFor: validFor});
    }
    const request = session.provider.verifyRequest();
    request.renew = early;
    return send(request);
  },
  next: (job, env, request, body) => {
    common.updateLock(env.user, providers.find(job.provider).parseVerify(body, env.credentials).lock);
    const validFor = env.credentials && env.credentials.expiresAt ? env.credentials.expiresAt - SESSION_MARGIN - Date.now() : null;
    return done({connected: true, validFor: validFor});
  }
};

exports.options = {
  cacheKey: (job) => optionsKey(job.params.field, job.params.refs),
  start: (job, env) => {
    const session = common.openSession(env.user, job.lang);
    job.provider = session.provider.id;
    const known = session.provider.entryFields.some((field) => field.key === job.params.field);
    if (!known) {
      i18n.fail('unknownField', {field: job.params.field});
    }
    const request = session.provider.optionsRequest(job.params.field, job.params.refs || {});
    return request ? send(request) : done({options: []});
  },
  next: (job, env, request, items) => done({options: providers.find(job.provider).parseOptions(job.lang, items)})
};

exports.issueForm = {
  start: (job, env) => {
    const session = common.openSession(env.user, job.lang);
    job.provider = session.provider.id;
    job.state = {
      form: common.entryForm(env.user, job.lang, env.issue.project.key),
      index: 0,
      mapped: {},
      warnings: [],
      pending: null
    };
    return advanceForm(job, env);
  },
  next: (job, env, request, items) => {
    applyMatch(job, providers.find(job.provider).matchOption(items, job.state.pending.value));
    return advanceForm(job, env);
  }
};

function lockIsStale(account) {
  return !account.lock || !account.lock.checkedAt || Date.now() - account.lock.checkedAt > LOCK_MAX_AGE;
}

function findIssue(id) {
  try {
    return entities.Issue.findById(id);
  } catch {
    return null;
  }
}

function patchStoredEntry(issue, user, entry, refs) {
  let changed = false;
  const entries = common.readIssueEntries(issue).map((stored) => {
    if (stored.id !== entry.id || stored.userLogin !== user.login) {
      return stored;
    }
    changed = true;
    return Object.assign({}, stored, {
      start: entry.start,
      durationSeconds: entry.durationSeconds,
      text: entry.text,
      billable: entry.billable,
      refs: refs,
      deleted: false,
      deletedAt: null
    });
  });
  if (changed) {
    common.writeIssueEntries(issue, entries);
  }
  return entries;
}

function markAssisted(entries, providerId) {
  const stored = {};
  entries.forEach((entry) => {
    entry.assisted = (entry.issues || []).some((ref) => {
      if (!(ref.id in stored)) {
        const issue = findIssue(ref.id);
        stored[ref.id] = issue ? common.readIssueEntries(issue) : [];
      }
      return stored[ref.id].some((item) => item.id === entry.id && item.provider === providerId && item.assisted === true);
    });
  });
  return entries;
}

exports.entries = {
  start: (job, env) => {
    const session = common.openSession(env.user, job.lang);
    job.provider = session.provider.id;
    const range = common.readRange(job.params.from, job.params.to, ENTRIES_MAX_DAYS, 'rangeTooLong');
    job.state = {range: range};
    if (lockIsStale(session.account)) {
      return send(session.provider.verifyRequest());
    }
    return send(session.provider.entriesRequest(session.account, range, true, false));
  },
  next: (job, env, request, data) => {
    const provider = providers.find(job.provider);
    if (!request.list) {
      common.updateLock(env.user, provider.parseVerify(data, env.credentials).lock);
      return send(provider.entriesRequest(common.readAccount(env.user).account, job.state.range, true, false));
    }
    return done({
      entries: markAssisted(common.linkIssues(provider.parseEntries(data), env.user), provider.id),
      account: common.publicAccount(env.user, job.lang)
    });
  }
};

exports.update = {
  start: (job, env) => {
    const session = common.openSession(env.user, job.lang);
    job.provider = session.provider.id;
    const id = String(job.params.id || '');
    if (!id) {
      i18n.fail('invalidBody');
    }
    if (env.issue && !common.readIssueEntries(env.issue).some((entry) => entry.id === id && entry.userLogin === env.user.login)) {
      i18n.fail('entryNotEditable');
    }
    const input = common.validateInput(session.provider, job.params.body);
    job.state = {id: id, input: input, labels: job.params.body.labels || {}, previousText: String(job.params.previousText || '')};
    job.params = {};
    return send(session.provider.updateRequest(id, input));
  },
  next: (job, env, request, body) => {
    const provider = providers.find(job.provider);
    const entry = provider.parseUpdate(body);
    const refs = common.labelRefs(job.state.input, job.state.labels);
    if (env.issue) {
      return done(common.issueSummary(env.user, job.lang, patchStoredEntry(env.issue, env.user, entry, refs), common.issueEstimate(env.issue, env.user, env.settings)));
    }
    const ids = {};
    ((entry.text + ' ' + job.state.previousText).match(common.ISSUE_ID_PATTERN) || []).forEach((issueId) => {
      ids[issueId] = true;
    });
    Object.keys(ids).slice(0, 20).forEach((issueId) => {
      const issue = findIssue(issueId);
      if (issue) {
        patchStoredEntry(issue, env.user, entry, refs);
      }
    });
    return done({entry: entry});
  }
};

exports.calendar = {
  cacheKey: (job) => CALENDAR_CACHE + job.params.fromDate + ':' + job.params.toDate,
  start: (job, env) => {
    const session = common.openSession(env.user, job.lang);
    job.provider = session.provider.id;
    const range = common.readDateRange(job.params.fromDate, job.params.toDate);
    if (typeof session.provider.calendarRequests !== 'function') {
      return done({absences: [], holidays: []});
    }
    job.state = {range: range, queue: session.provider.calendarRequests(session.account, range), results: []};
    return send(job.state.queue.shift());
  },
  next: (job, env, request, body) => {
    job.state.results.push({key: request.key, body: body});
    if (job.state.queue.length > 0) {
      return send(job.state.queue.shift());
    }
    return done(providers.find(job.provider).parseCalendar(job.lang, job.state.range, job.state.results));
  }
};

exports.absenceCreate = {
  start: (job, env) => {
    const session = common.openSession(env.user, job.lang);
    job.provider = session.provider.id;
    const input = common.validateAbsence(session.provider, job.lang, job.params.body);
    job.params = {};
    return send(session.provider.createAbsenceRequest(session.account, input));
  },
  next: (job, env, request, body) => {
    common.dropCache(env.user, CALENDAR_CACHE);
    return done(providers.find(job.provider).parseAbsence(body));
  }
};

exports.absenceBalance = {
  cacheKey: (job) => CALENDAR_CACHE + 'balance:' + job.params.year,
  start: (job, env) => {
    const session = common.openSession(env.user, job.lang);
    job.provider = session.provider.id;
    const year = Number(job.params.year);
    if (!Number.isInteger(year) || year < MIN_YEAR || year > MAX_YEAR) {
      i18n.fail('invalidBody');
    }
    if (typeof session.provider.balanceRequest !== 'function') {
      return done({year: year, balance: null});
    }
    job.state = {year: year};
    return send(session.provider.balanceRequest(session.account, year));
  },
  next: (job, env, request, body) => done({
    year: job.state.year,
    balance: providers.find(job.provider).parseBalance(body)
  })
};

exports.absenceCancel = {
  start: (job, env) => {
    const session = common.openSession(env.user, job.lang);
    job.provider = session.provider.id;
    const id = String(job.params.id || '');
    if (typeof session.provider.cancelAbsenceRequest !== 'function' || !/^\d+$/.test(id)) {
      i18n.fail('invalidBody');
    }
    return send(session.provider.cancelAbsenceRequest(id, job.params.requested === true));
  },
  next: (job, env) => {
    common.dropCache(env.user, CALENDAR_CACHE);
    return done({cancelled: true});
  }
};

exports.create = {
  start: (job, env) => {
    const session = common.openSession(env.user, job.lang);
    job.provider = session.provider.id;
    const input = common.validateInput(session.provider, job.params.body);
    job.state = {input: input, labels: job.params.body.labels || {}};
    job.params = {};
    return send(session.provider.createRequest(input));
  },
  next: (job, env, request, body) => {
    const provider = providers.find(job.provider);
    const entry = provider.parseCreate(body);
    const projectKey = env.issue ? env.issue.project.key : null;
    const refs = common.rememberCreated(env.user, projectKey, job.state.input, job.state.labels);
    if (!env.issue) {
      return done({entry: entry});
    }
    const entries = common.readIssueEntries(env.issue);
    entries.push(Object.assign({
      id: entry.id,
      provider: provider.id,
      start: entry.start,
      durationSeconds: entry.durationSeconds,
      text: entry.text,
      billable: entry.billable,
      refs: refs,
      userLogin: env.user.login,
      userName: env.user.visibleName
    }, job.assisted ? {assisted: true} : {}));
    common.writeIssueEntries(env.issue, entries);
    common.indexIssue(env.issue);
    return done(common.issueSummary(env.user, job.lang, entries, common.issueEstimate(env.issue, env.user, env.settings)));
  }
};

exports.refresh = {
  cacheKey: (job) => (job.params.issueId ? 'refresh:' + job.params.issueId : null),
  fromCache: () => ({changed: false}),
  start: (job, env) => {
    const connection = common.readAccount(env.user);
    if (!connection) {
      return done({changed: false});
    }
    const oldest = Date.now() - REFRESH_WINDOW_DAYS * DAY;
    const starts = common.readIssueEntries(env.issue)
      .filter((entry) => entry.userLogin === env.user.login && entry.provider === connection.provider.id &&
        new Date(entry.start).getTime() >= oldest)
      .map((entry) => new Date(entry.start).getTime());
    if (starts.length === 0) {
      return done({changed: false});
    }
    const session = common.openSession(env.user, job.lang);
    job.provider = session.provider.id;
    return send(session.provider.entriesRequest(session.account, {
      from: new Date(Math.min.apply(null, starts) - DAY).toISOString(),
      to: new Date(Math.max.apply(null, starts) + 2 * DAY).toISOString()
    }, true, false));
  },
  next: (job, env, request, items) => {
    const provider = providers.find(job.provider);
    return done({changed: refreshEntries(env.issue, env.user, provider, provider.parseEntries(items))});
  }
};

exports.backfill = {
  start: (job, env) => {
    if (!common.readAccount(env.user)) {
      return done({changed: false});
    }
    const session = common.openSession(env.user, job.lang);
    const range = report.readRange(job.params);
    let from = Infinity;
    let to = -Infinity;
    report.projectIssues(env.project, env.user).forEach((issue) => {
      common.readIssueEntries(issue).forEach((entry) => {
        if (entry.provider === session.provider.id && report.needsRefs(entry, range)) {
          const start = new Date(entry.start).getTime();
          from = Math.min(from, start);
          to = Math.max(to, start);
        }
      });
    });
    if (from === Infinity) {
      return done({changed: false});
    }
    job.provider = session.provider.id;
    job.state = {range: range};
    return send(session.provider.entriesRequest(session.account, {
      from: new Date(from - DAY).toISOString(),
      to: new Date(to + 2 * DAY).toISOString()
    }, true, true));
  },
  next: (job, env, request, items) => {
    const provider = providers.find(job.provider);
    const remote = {};
    provider.parseEntries(items).forEach((entry) => {
      remote[entry.id] = entry;
    });
    let changed = false;
    report.projectIssues(env.project, env.user).forEach((issue) => {
      let issueChanged = false;
      const entries = common.readIssueEntries(issue).map((entry) => {
        if (entry.provider !== provider.id || !report.needsRefs(entry, job.state.range)) {
          return entry;
        }
        issueChanged = true;
        const current = remote[entry.id];
        return current && report.hasRefs(current)
          ? Object.assign({}, entry, {refs: current.refs})
          : Object.assign({}, entry, {refsChecked: true});
      });
      if (issueChanged) {
        changed = true;
        common.writeIssueEntries(issue, entries);
      }
    });
    return done({changed: changed});
  }
};

const ROUNDING_STEPS = [5, 10, 15, 30, 60];

function readRounding(settings) {
  const minutes = parseInt(settings && settings.clockRounding, 10);
  if (ROUNDING_STEPS.indexOf(minutes) === -1) {
    return null;
  }
  return {minutes: minutes, mode: settings.clockRoundingMode === 'Round to nearest' ? 'nearest' : 'up'};
}

function roundedSeconds(seconds, rounding) {
  const block = rounding.minutes * 60;
  const blocks = rounding.mode === 'nearest' ? Math.round(seconds / block) : Math.ceil(seconds / block);
  return Math.max(1, blocks) * block;
}

function roundingRequest(provider, stopped, clock) {
  const rounding = clock && clock.rounding;
  if (!stopped || !rounding || clock.id !== stopped.id) {
    return null;
  }
  const seconds = roundedSeconds(stopped.durationSeconds, rounding);
  if (seconds === stopped.durationSeconds) {
    return null;
  }
  const refs = {};
  Object.keys(stopped.refs || {}).forEach((key) => {
    refs[key] = stopped.refs[key] ? stopped.refs[key].id : null;
  });
  return provider.updateRequest(stopped.id, {
    start: stopped.start,
    end: new Date(new Date(stopped.start).getTime() + seconds * 1000).toISOString(),
    text: stopped.text,
    billable: stopped.billable === null ? clock.billable : stopped.billable,
    refs: refs
  });
}

function stoppedEntry(provider, request, body) {
  return request.method === 'PUT' ? provider.parseUpdate(body) : provider.parseClock(body).stopped;
}

function attachStopped(user, provider, stopped, clock) {
  if (!stopped || !clock || clock.id !== stopped.id || !clock.issueId) {
    return null;
  }
  const issue = findIssue(clock.issueId);
  if (!issue) {
    return null;
  }
  const entries = common.readIssueEntries(issue);
  if (entries.some((entry) => entry.id === stopped.id && entry.provider === provider.id)) {
    patchStoredEntry(issue, user, stopped, clock.refs);
    return issue;
  }
  entries.push(Object.assign({
    id: stopped.id,
    provider: provider.id,
    start: stopped.start,
    durationSeconds: stopped.durationSeconds,
    text: stopped.text,
    billable: stopped.billable === null ? clock.billable : stopped.billable,
    refs: clock.refs,
    userLogin: user.login,
    userName: user.visibleName
  }, clock.assisted ? {assisted: true} : {}));
  common.writeIssueEntries(issue, entries);
  common.indexIssue(issue);
  return issue;
}

function clockResult(env, lang) {
  if (env.issue) {
    return common.issueSummary(env.user, lang, common.readIssueEntries(env.issue), common.issueEstimate(env.issue, env.user, env.settings));
  }
  return {clock: common.publicClock(env.user)};
}

exports.clockStatus = {
  start: (job, env) => {
    const session = common.openSession(env.user, job.lang);
    job.provider = session.provider.id;
    return send(session.provider.clockRequest());
  },
  next: (job, env, request, body) => {
    const provider = providers.find(job.provider);
    const clock = provider.parseClock(body);
    const stored = common.readClock(env.user);
    attachStopped(env.user, provider, clock.stopped, stored);
    if (!clock.running) {
      common.writeClock(env.user, null);
    } else if (!stored || stored.id !== clock.running.id) {
      common.writeClock(env.user, {id: clock.running.id, provider: provider.id, start: clock.running.start, text: clock.running.text, issueId: null});
    }
    return done(clockResult(env, job.lang));
  }
};

exports.clockStart = {
  start: (job, env) => {
    const session = common.openSession(env.user, job.lang);
    job.provider = session.provider.id;
    const input = common.validateDetails(session.provider, job.params.body);
    job.state = {input: input, labels: job.params.body.labels || {}};
    job.params = {};
    return send(session.provider.startClockRequest(input));
  },
  next: (job, env, request, body) => {
    const provider = providers.find(job.provider);
    const previous = common.readClock(env.user);
    if (request.method === 'PUT') {
      attachStopped(env.user, provider, provider.parseUpdate(body), previous);
      common.writeClock(env.user, job.state.next);
      return done(clockResult(env, job.lang));
    }
    const clock = provider.parseClock(body);
    const projectKey = env.issue ? env.issue.project.key : null;
    const refs = common.rememberCreated(env.user, projectKey, job.state.input, job.state.labels);
    const next = clock.running ? Object.assign({
      id: clock.running.id,
      provider: provider.id,
      start: clock.running.start,
      text: clock.running.text,
      issueId: env.issue ? env.issue.id : null,
      billable: job.state.input.billable,
      refs: refs,
      rounding: readRounding(env.settings)
    }, job.assisted ? {assisted: true} : {}) : null;
    const round = roundingRequest(provider, clock.stopped, previous);
    if (round) {
      job.state = {next: next};
      return send(round);
    }
    attachStopped(env.user, provider, clock.stopped, previous);
    common.writeClock(env.user, next);
    return done(clockResult(env, job.lang));
  }
};

exports.clockStop = {
  start: (job, env) => {
    const session = common.openSession(env.user, job.lang);
    job.provider = session.provider.id;
    const stored = common.readClock(env.user);
    const id = job.params.id ? String(job.params.id) : stored && stored.id;
    return send(id ? session.provider.stopClockRequest(id) : session.provider.clockRequest());
  },
  next: (job, env, request, body) => {
    const provider = providers.find(job.provider);
    if (request.method === 'GET') {
      const running = provider.parseClock(body).running;
      if (!running) {
        i18n.fail('clockNotRunning');
      }
      return send(provider.stopClockRequest(running.id));
    }
    const stored = common.readClock(env.user);
    const stopped = stoppedEntry(provider, request, body);
    if (request.method !== 'PUT') {
      const round = roundingRequest(provider, stopped, stored);
      if (round) {
        return send(round);
      }
    }
    attachStopped(env.user, provider, stopped, stored);
    if (stored && stopped && stored.id === stopped.id) {
      common.writeClock(env.user, null);
    } else if (request.method !== 'PUT' && !provider.parseClock(body).running) {
      common.writeClock(env.user, null);
    }
    return done(Object.assign(clockResult(env, job.lang), {stopped: stopped || null}));
  }
};

function advanceRefs(job, env) {
  const state = job.state;
  const provider = providers.find(job.provider);
  while (state.queue.length > 0) {
    const field = provider.entryFields.find((item) => item.key === state.queue[0].field);
    const parentRefs = {};
    if (field.dependsOn) {
      parentRefs[field.dependsOn] = state.refs[field.dependsOn] ? state.refs[field.dependsOn].id : null;
    }
    const cached = cachedMatch(env.user, field.key, parentRefs, state.queue[0].value);
    if (cached) {
      acceptRef(job, cached);
      continue;
    }
    const request = provider.findRequest(field.key, parentRefs, state.queue[0].value);
    if (!request) {
      i18n.fail('fieldRequired', {field: field.label});
    }
    return send(request);
  }
  const target = exports[state.then];
  const body = Object.assign({}, state.body, {refs: {}, labels: {}});
  Object.keys(state.refs).forEach((key) => {
    body.refs[key] = state.refs[key] ? state.refs[key].id : null;
    body.labels[key] = state.refs[key] ? state.refs[key].label : null;
  });
  job.params = {body: body};
  job.kind = state.then;
  job.assisted = true;
  return target.start(job, env);
}

function acceptRef(job, option) {
  const state = job.state;
  const pending = state.queue.shift();
  if (!option && pending.silent) {
    return;
  }
  if (!option) {
    const provider = providers.find(job.provider);
    const field = provider.entryFields.find((item) => item.key === pending.field);
    i18n.fail('optionNotFound', {field: field.label, value: pending.value, provider: provider.name});
  }
  const changed = !state.refs[pending.field] || state.refs[pending.field].id !== option.id;
  state.refs[pending.field] = option;
  if (changed && pending.field === 'customer' && !state.named.project) {
    state.refs.project = null;
  }
}

exports.assisted = {
  start: (job, env) => {
    const session = common.openSession(env.user, job.lang);
    job.provider = session.provider.id;
    if (!env.issue) {
      i18n.fail('issueNotFound', {issue: job.issueId || ''});
    }
    const form = common.entryForm(env.user, job.lang, env.issue.project.key);
    const names = Object.assign({}, job.params.names);
    const group = names.customer ? null : common.firstCustomerGroup(env.issue);
    if (group) {
      names.customer = group;
    }
    const refs = {};
    const named = {};
    session.provider.entryFields.forEach((field) => {
      const preset = form.defaults.refs[field.key];
      refs[field.key] = preset ? {id: preset.id, label: preset.label} : null;
      named[field.key] = !!names[field.key] && !(group && field.key === 'customer');
    });
    const body = Object.assign({}, job.params.body);
    if (typeof body.billable !== 'boolean') {
      body.billable = form.defaults.billable;
    }
    job.state = {
      then: job.params.then,
      body: body,
      refs: refs,
      named: named,
      queue: ['customer', 'project', 'service']
        .filter((key) => names[key])
        .map((key) => ({field: key, value: String(names[key]), silent: !!group && key === 'customer'}))
    };
    job.params = {};
    return advanceRefs(job, env);
  },
  next: (job, env, request, items) => {
    acceptRef(job, providers.find(job.provider).matchOption(items, job.state.queue[0].value));
    return advanceRefs(job, env);
  }
};

const OPTION_LIMIT = 200;

function optionField(job) {
  return providers.find(job.provider).entryFields.find((field) => field.key === job.state.field);
}

function namedOptions(job, options) {
  const search = job.state.search;
  const names = options
    .map((option) => String(option.label))
    .filter((name) => !search || name.toLowerCase().indexOf(search) !== -1);
  return done({field: job.state.field, names: names.slice(0, OPTION_LIMIT), count: names.length});
}

function listOptions(job, env, parentId) {
  const field = optionField(job);
  const refs = {};
  if (field.dependsOn) {
    refs[field.dependsOn] = parentId;
  }
  const cached = common.readCache(env.user, optionsKey(field.key, refs));
  if (cached && cached.fresh) {
    return namedOptions(job, cached.data.options);
  }
  const request = providers.find(job.provider).optionsRequest(field.key, refs);
  return request ? send(request) : namedOptions(job, []);
}

exports.optionNames = {
  start: (job, env) => {
    const session = common.openSession(env.user, job.lang);
    job.provider = session.provider.id;
    job.state = {
      field: String(job.params.field || ''),
      search: String(job.params.search || '').trim().toLowerCase(),
      parent: null
    };
    const field = optionField(job);
    if (!field) {
      i18n.fail('unknownField', {field: job.state.field});
    }
    const parent = field.dependsOn ? String((job.params.names || {})[field.dependsOn] || '').trim() : '';
    job.params = {};
    if (!field.dependsOn) {
      return listOptions(job, env, null);
    }
    const parentField = session.provider.entryFields.find((item) => item.key === field.dependsOn);
    if (!parent) {
      i18n.fail('fieldRequired', {field: parentField.label});
    }
    const known = cachedMatch(env.user, parentField.key, {}, parent);
    if (known) {
      return listOptions(job, env, known.id);
    }
    const request = session.provider.findRequest(parentField.key, {}, parent);
    if (!request) {
      i18n.fail('fieldRequired', {field: parentField.label});
    }
    job.state.parent = {label: parentField.label, value: parent};
    return send(request);
  },
  next: (job, env, request, items) => {
    const provider = providers.find(job.provider);
    const parent = job.state.parent;
    if (!parent) {
      return namedOptions(job, provider.parseOptions(job.lang, items));
    }
    const match = provider.matchOption(items, parent.value);
    if (!match) {
      i18n.fail('optionNotFound', {field: parent.label, value: parent.value, provider: provider.name});
    }
    job.state.parent = null;
    return listOptions(job, env, match.id);
  }
};
