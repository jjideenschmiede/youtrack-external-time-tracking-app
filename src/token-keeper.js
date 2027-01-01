const entities = require('@jetbrains/youtrack-scripting-api/entities');
const search = require('@jetbrains/youtrack-scripting-api/search');
const common = require('./common');
const i18n = require('./i18n');

const HANDLER = 'onTokenRenewed';
const RENEW_BEFORE = 25 * 60 * 1000;
const MINUTE = 60 * 1000;
const RETRYABLE = [408, 429];
const NO_ISSUES = 'created: 1970-01-01';
const RECENT_ISSUES = 'sort by: updated desc';
const ANCHOR_POOL = 20;

function renewable(user) {
  const connection = common.readAccount(user);
  const credentials = common.parseJson(user.extensionProperties.timeTrackingCredentials, null);
  if (!connection || !connection.provider.oauth || !credentials || !credentials.refreshToken) {
    return null;
  }
  return {provider: connection.provider, credentials: credentials};
}

function turn() {
  return Math.floor(Date.now() / MINUTE);
}

function rejected(response) {
  return !!response && response.code >= 400 && response.code < 500 && RETRYABLE.indexOf(response.code) === -1;
}

function dueUser() {
  const due = [];
  const now = Date.now();
  entities.User.findByExtensionProperties({timeTrackingKeepAlive: true}).forEach((user) => {
    const session = user.isBanned ? null : renewable(user);
    if (session && session.credentials.expiresAt - RENEW_BEFORE <= now && !common.renewalRunning(user)) {
      due.push(user);
    }
  });
  due.sort((a, b) => (a.login < b.login ? -1 : 1));
  return due.length > 0 ? due[turn() % due.length] : null;
}

function anchorQuery() {
  try {
    if (!dueUser()) {
      return NO_ISSUES;
    }
    const issues = search.search(null, RECENT_ISSUES);
    if (issues.isEmpty()) {
      return NO_ISSUES;
    }
    const anchor = issues.get(turn() % ANCHOR_POOL) || issues.first();
    return 'issue id: ' + anchor.id;
  } catch (error) {
    console.warn('token keeper found no issue to run on: ' + error);
    return NO_ISSUES;
  }
}

exports.rule = entities.Issue.onSchedule({
  title: 'Keep the connections to the time tracking system alive',
  cron: '30 * * * * ?',
  search: anchorQuery,
  muteUpdateNotifications: true,
  modifyUpdatedProperties: false,
  action: (ctx) => {
    const user = dueUser();
    if (!user) {
      return;
    }
    const session = renewable(user);
    const request = session.provider.oauth.refreshRequest(session.credentials);
    common.startRenewal(user);
    ctx.store('login', user.login);
    ctx.store('renewing', String(session.credentials.expiresAt));
    session.provider.connection(session.credentials, i18n.userLanguage(user), request)
      .postAsync(request.path, [], common.requestPayload(request), HANDLER);
  },
  asyncFunctions: {
    onTokenRenewed: (ctx) => {
      const user = entities.User.findByLogin(ctx.load('login'));
      if (!user) {
        return;
      }
      common.releaseRenewal(user);
      const session = renewable(user);
      if (!session || ctx.load('renewing') !== String(session.credentials.expiresAt)) {
        return;
      }
      const response = ctx.response;
      const body = response && response.isSuccess ? common.parseJson(response.response, null) : null;
      if (body && body.access_token) {
        user.extensionProperties.timeTrackingCredentials = JSON.stringify(
          session.provider.oauth.parseToken(body, session.credentials.clientId, session.credentials)
        );
      } else if (rejected(response)) {
        console.warn('token keeper stops for ' + user.login + ', the renewal was rejected with ' + response.code);
        common.keepAlive(user, false);
      }
    }
  },
  requirements: {}
});
