const entities = require('@jetbrains/youtrack-scripting-api/entities');
const common = require('./common');
const providers = require('./providers');
const tasks = require('./tasks');
const i18n = require('./i18n');

const HANDLER = 'onProviderResponse';
const PENDING_TTL = 10 * 60 * 1000;
const FINISHED_TTL = 10 * 60 * 1000;
const SLOTS = 16;
const REUSABLE_SLOTS = 8;
const MAX_PAGES = 8;
const REFRESH_MARGIN = 60 * 1000;
const REFRESH_REJECTED = [400, 401];
const HINT_REUSE_AFTER = 5 * 1000;
const UNREAD_REUSE_AFTER = 60 * 1000;

function slotName(index) {
  return 'timeTrackingJob' + index;
}

function slotOf(id) {
  const index = parseInt(String(id || '').split('-')[0], 36);
  return index >= 0 && index < SLOTS ? index : null;
}

function readSlot(user, index) {
  const raw = user.extensionProperties[slotName(index)];
  const split = raw ? raw.indexOf(';') : -1;
  if (split < 0) {
    return null;
  }
  return {expires: Number(raw.slice(0, split)) || 0, body: raw.slice(split + 1)};
}

function readJob(user, id) {
  const index = slotOf(id);
  const slot = index === null ? null : readSlot(user, index);
  const job = slot ? common.parseJson(slot.body, null) : null;
  return job && job.id === id ? job : null;
}

function writeJob(user, job) {
  const ttl = job.status === 'pending' ? PENDING_TTL : FINISHED_TTL;
  const expires = (job.finished || job.created) + ttl;
  user.extensionProperties[slotName(slotOf(job.id))] = expires + ';' + JSON.stringify(job);
}

function reusable(job, now) {
  if (!job) {
    return true;
  }
  if (!job.hinted || job.status === 'pending') {
    return false;
  }
  return now - (job.finished || 0) > (job.delivered ? HINT_REUSE_AFTER : UNREAD_REUSE_AFTER);
}

function hintIndex(hint) {
  const index = /^\d{1,2}$/.test(String(hint || '')) ? Number(hint) : -1;
  return index >= 0 && index < SLOTS ? index : null;
}

function hintedSlot(user, hint) {
  const index = hintIndex(hint);
  if (index === null) {
    return null;
  }
  const now = Date.now();
  const slot = readSlot(user, index);
  if (!slot || slot.expires <= now) {
    return index;
  }
  return reusable(common.parseJson(slot.body, null), now) ? index : null;
}

function requestedSlot(ctx) {
  try {
    return ctx.request && typeof ctx.request.getParameter === 'function' ? ctx.request.getParameter('slot') : null;
  } catch {
    return null;
  }
}

function pickSlot(user, hint) {
  const hinted = hintedSlot(user, hint);
  if (hinted !== null) {
    return hinted;
  }
  const now = Date.now();
  const free = [];
  const finished = [];
  const pending = [];
  for (let index = 0; index < SLOTS; index++) {
    const slot = readSlot(user, index);
    const job = slot && slot.expires > now ? common.parseJson(slot.body, null) : null;
    if (reusable(job, now)) {
      free.push(index);
    } else if (job.status === 'pending') {
      pending.push({index: index, expires: slot.expires});
    } else {
      finished.push({index: index, expires: slot.expires});
    }
  }
  if (free.length > 0) {
    const wanted = hintIndex(hint);
    if (wanted === null) {
      return free[Math.floor(Math.random() * free.length)];
    }
    return free.sort((a, b) => (a - wanted + SLOTS) % SLOTS - (b - wanted + SLOTS) % SLOTS)[0];
  }
  const taken = finished.length > 0 ? finished : pending;
  const oldest = taken.sort((a, b) => a.expires - b.expires).slice(0, REUSABLE_SLOTS);
  return oldest[Math.floor(Math.random() * oldest.length)].index;
}

function findIssue(id) {
  try {
    return id ? entities.Issue.findById(id) : null;
  } catch {
    return null;
  }
}

function environment(ctx, credentials, job) {
  const issue = ctx.issue || findIssue(job && job.issueId);
  return {
    user: ctx.currentUser,
    issue: issue || null,
    project: ctx.project || (issue ? issue.project : null),
    settings: ctx.settings || {},
    credentials: credentials
  };
}

function savedCredentials(user) {
  return common.parseJson(user.extensionProperties.timeTrackingCredentials, null);
}

function dispatch(ctx, job, request, credentials, pendingCredentials, renewing) {
  const provider = providers.find(job.provider);
  const connection = provider.connection(credentials, job.lang, request);
  const query = provider.pageQuery(request);
  job.request = request;
  if (!request.oauth) {
    job.token = pendingCredentials || !credentials ? null : credentials.expiresAt || null;
  }
  ctx.store('jobId', job.id);
  ctx.store('renewing', renewing && !pendingCredentials ? String(credentials.expiresAt) : '');
  if (pendingCredentials) {
    ctx.store('credentials', JSON.stringify(credentials));
  }
  if (request.method === 'POST') {
    connection.postAsync(request.path, query, common.requestPayload(request), HANDLER);
  } else if (request.method === 'PUT') {
    connection.putAsync(request.path, query, common.requestPayload(request), HANDLER);
  } else if (request.method === 'DELETE') {
    connection.deleteAsync(request.path, query, HANDLER);
  } else {
    connection.getAsync(request.path, query, HANDLER);
  }
}

function isFresh(credentials) {
  return credentials.expiresAt - REFRESH_MARGIN > Date.now();
}

function canRefresh(provider, request, credentials) {
  return !!provider.oauth && !request.oauth && !!credentials && !!credentials.refreshToken;
}

function renew(ctx, job, request, credentials, pendingCredentials) {
  job.resume = request;
  job.renewing = credentials.expiresAt;
  dispatch(ctx, job, providers.find(job.provider).oauth.refreshRequest(credentials), credentials, pendingCredentials, true);
}

function refresh(ctx, job, request, credentials, pendingCredentials) {
  if (pendingCredentials) {
    renew(ctx, job, request, credentials, true);
    return;
  }
  job.waiting = request;
  job.stale = credentials.expiresAt;
  job.claim = common.renewalRunning(ctx.currentUser) ? null : common.claimRenewal(ctx.currentUser);
}

function send(ctx, job, request, credentials, pendingCredentials) {
  if (canRefresh(providers.find(job.provider), request, credentials) && !isFresh(credentials)) {
    refresh(ctx, job, request, credentials, pendingCredentials);
    return;
  }
  dispatch(ctx, job, request, credentials, pendingCredentials);
}

function rejectionReason(response) {
  const body = common.parseJson(response.response, null);
  const error = body && body.error;
  if (!error) {
    return '';
  }
  const hint = error.details && error.details.oauth_hint;
  return typeof error === 'string' ? error : [error.type, error.message, hint].filter(Boolean).join(': ');
}

function storeRenewal(ctx, user) {
  const renewing = ctx.load('renewing');
  if (!renewing) {
    return;
  }
  common.releaseRenewal(user);
  const response = ctx.response;
  const body = response && response.isSuccess ? common.parseJson(response.response, null) : null;
  const saved = savedCredentials(user);
  const account = common.readAccount(user);
  if (!body || !body.access_token || !account || !account.provider.oauth || !saved ||
    String(saved.expiresAt) !== renewing) {
    return;
  }
  user.extensionProperties.timeTrackingCredentials = JSON.stringify(
    account.provider.oauth.parseToken(body, saved.clientId, saved)
  );
}

function renewedCredentials(user, provider, job, response, credentials, pendingCredentials) {
  const succeeded = !!response && response.isSuccess;
  if (pendingCredentials && succeeded) {
    return provider.oauth.parseToken(JSON.parse(response.response || '{}'), credentials.clientId, credentials);
  }
  const saved = pendingCredentials ? null : savedCredentials(user);
  if (saved && saved.accessToken && saved.expiresAt !== job.renewing && isFresh(saved)) {
    return saved;
  }
  if (succeeded) {
    return i18n.fail('providerNoToken', {provider: provider.name});
  }
  if (response && REFRESH_REJECTED.indexOf(response.code) !== -1) {
    const reason = rejectionReason(response);
    console.warn('external-time-tracking: token renewal rejected with ' + response.code + ' ' + reason);
    return reason
      ? i18n.fail('providerAuthorizationRejected', {provider: provider.name, reason: response.code + ' ' + reason})
      : i18n.fail('providerAuthorizationExpired', {provider: provider.name});
  }
  return provider.fail(response || {code: 0, response: null});
}

function revokeCredentials(ctx, provider, credentials) {
  if (!provider || !provider.oauth || !credentials || !credentials.refreshToken) {
    return;
  }
  try {
    const request = provider.oauth.revokeRequest(credentials);
    ctx.store('jobId', '');
    ctx.store('renewing', '');
    provider.connection(credentials, 'en', request)
      .postAsync(request.path, [], common.requestPayload(request), HANDLER);
  } catch (e) {
    console.warn('external-time-tracking: revoking the authorization failed: ' + (e && e.message));
  }
}

function revoke(ctx) {
  const account = common.readAccount(ctx.currentUser);
  revokeCredentials(ctx, account ? account.provider : null, savedCredentials(ctx.currentUser));
}

function revokeReplaced(ctx, user, previous) {
  const saved = savedCredentials(user);
  if (previous.credentials && previous.credentials.refreshToken &&
    (!saved || saved.refreshToken !== previous.credentials.refreshToken)) {
    revokeCredentials(ctx, previous.account ? previous.account.provider : null, previous.credentials);
  }
}

function start(ctx, lang, kind, params) {
  const user = ctx.currentUser;
  if (user.extensionProperties.timeTrackingJobs) {
    user.extensionProperties.timeTrackingJobs = null;
  }
  const hint = requestedSlot(ctx);
  const job = {
    id: pickSlot(user, hint).toString(36) + '-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8),
    hinted: hint !== null && hint !== undefined,
    kind: kind,
    lang: lang,
    params: params || {},
    state: {},
    buffer: [],
    status: 'pending',
    created: Date.now(),
    issueId: ctx.issue ? null : (params && params.issueId) || null
  };
  const task = tasks[kind];
  const cacheKey = task.cacheKey ? task.cacheKey(job) : null;
  const cached = cacheKey ? common.readCache(user, cacheKey) : null;
  let cachedData = cached ? cached.data : null;
  if (cached && task.fromCache) {
    cachedData = task.fromCache(cached.data);
  }
  if (cached && cached.fresh) {
    return cachedData;
  }
  job.cacheKey = cacheKey;
  const step = task.start(job, environment(ctx, null, job));
  if (!step.request) {
    return step.result;
  }
  const pendingCredentials = !!step.credentials;
  const credentials = step.credentials || savedCredentials(user);
  send(ctx, job, step.request, credentials, pendingCredentials);
  writeJob(user, job);
  return cached ? cachedData : {job: job.id};
}

function readBody(response) {
  if (!response.response) {
    return {};
  }
  return JSON.parse(response.response);
}

function slim(request, items) {
  if (!request.keep) {
    return items;
  }
  return items.map((item) => {
    const kept = {};
    request.keep.forEach((key) => {
      if (key in item) {
        kept[key] = item[key];
      }
    });
    return kept;
  });
}

function finish(job, result) {
  job.status = 'done';
  job.finished = Date.now();
  job.result = result;
  job.params = {};
  job.state = {};
  job.buffer = [];
  job.request = null;
  job.waiting = null;
}

function fail(job, e) {
  const message = i18n.errorMessage(job.lang, e);
  console.warn('external-time-tracking: ' + job.kind + ' failed: ' + message);
  job.status = 'error';
  job.finished = Date.now();
  job.error = message;
  job.params = {};
  job.state = {};
  job.buffer = [];
  job.request = null;
  job.resume = null;
  job.waiting = null;
}

function onProviderResponse(ctx) {
  const user = ctx.currentUser;
  const id = ctx.load('jobId');
  const job = readJob(user, id);
  storeRenewal(ctx, user);
  if (!job || job.status !== 'pending') {
    return;
  }
  const stored = ctx.load('credentials');
  const pendingCredentials = !!stored;
  const credentials = pendingCredentials ? common.parseJson(stored, null) : savedCredentials(user);
  try {
    const provider = providers.find(job.provider);
    const request = job.request;
    const response = ctx.response;
    if (job.resume) {
      const resume = job.resume;
      job.resume = null;
      const renewed = renewedCredentials(user, provider, job, response, credentials, pendingCredentials);
      dispatch(ctx, job, resume, renewed, pendingCredentials);
      writeJob(user, job);
      return;
    }
    if (response && response.code === 401 && !job.renewed && canRefresh(provider, request, credentials)) {
      if (!pendingCredentials && job.token && credentials.expiresAt !== job.token && isFresh(credentials)) {
        dispatch(ctx, job, request, credentials, false);
      } else {
        refresh(ctx, job, request, credentials, pendingCredentials);
      }
      job.renewed = true;
      writeJob(user, job);
      return;
    }
    let body = null;
    if (response && response.isSuccess) {
      body = readBody(response);
    } else if (!request.optional) {
      if (response && response.code === 401 && credentials && credentials.accessToken) {
        console.warn('external-time-tracking: access token rejected with 401 ' + rejectionReason(response) +
          (credentials.refreshToken ? '' : ' (no refresh token saved)'));
        i18n.fail('providerAuthorizationExpired', {provider: provider.name});
      }
      provider.fail(response || {code: 0, response: null});
    }
    let data = body;
    if (request.list) {
      job.buffer = job.buffer.concat(slim(request, body ? body[request.list] || [] : []));
      const more = body ? provider.nextPage(request, body) : null;
      if (more && more.page <= MAX_PAGES) {
        dispatch(ctx, job, more, credentials, pendingCredentials);
        writeJob(user, job);
        return;
      }
      data = job.buffer;
      job.buffer = [];
    }
    const previous = {account: common.readAccount(user), credentials: savedCredentials(user)};
    const step = tasks[job.kind].next(job, environment(ctx, credentials, job), request, data);
    if (step.request) {
      send(ctx, job, step.request, step.credentials || credentials, pendingCredentials || !!step.credentials);
    } else {
      finish(job, step.result);
      if (job.cacheKey) {
        common.writeCache(user, job.cacheKey, step.result);
      }
      revokeReplaced(ctx, user, previous);
    }
  } catch (e) {
    fail(job, e);
  }
  writeJob(user, job);
}

function resumeWaiting(ctx, user, job) {
  const request = job.waiting;
  const credentials = savedCredentials(user);
  const renewedElsewhere = !!credentials && credentials.expiresAt !== job.stale && isFresh(credentials);
  const granted = common.renewalGranted(user, job.claim);
  if (!renewedElsewhere && !granted && (common.renewalClaimed(user, job.claim) || common.renewalRunning(user))) {
    return;
  }
  job.waiting = null;
  try {
    if (renewedElsewhere) {
      if (common.renewalClaimed(user, job.claim)) {
        common.releaseRenewal(user);
      }
      dispatch(ctx, job, request, credentials, false);
    } else if (granted && canRefresh(providers.find(job.provider), request, credentials)) {
      common.startRenewal(user, job.claim);
      renew(ctx, job, request, credentials, false);
    } else {
      send(ctx, job, request, credentials, false);
    }
  } catch (e) {
    fail(job, e);
  }
  writeJob(user, job);
}

function jobState(ctx, id) {
  const user = ctx.currentUser;
  const job = readJob(user, id);
  if (!job) {
    return {status: 'lost'};
  }
  if (job.status === 'pending' && job.waiting) {
    resumeWaiting(ctx, user, job);
  }
  if (job.status === 'error') {
    i18n.failRaw(job.error);
  }
  if (job.status !== 'done') {
    return {status: 'pending'};
  }
  if (!job.delivered) {
    job.delivered = true;
    writeJob(user, job);
  }
  return {status: 'done', result: job.result};
}

exports.start = start;
exports.revoke = revoke;
exports.jobState = jobState;
exports.asyncFunctions = {
  onProviderResponse: onProviderResponse
};
