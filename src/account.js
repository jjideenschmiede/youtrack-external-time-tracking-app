const common = require('./common');
const jobs = require('./jobs');

function wantsEarly(ctx) {
  try {
    return !!common.requestBody(ctx).early;
  } catch {
    return false;
  }
}

exports.httpHandler = {
  endpoints: [
    {
      scope: 'global',
      method: 'GET',
      path: 'status',
      handle: (ctx) => {
        common.respond(ctx, (lang) => common.accountStatus(ctx.currentUser, lang));
      }
    },
    {
      scope: 'global',
      method: 'POST',
      path: 'connect',
      handle: (ctx) => {
        common.respond(ctx, (lang) => {
          const body = common.requestBody(ctx);
          return jobs.start(ctx, lang, 'connect', {
            provider: body.provider,
            credentials: body.credentials,
            oauth: body.oauth && typeof body.oauth === 'object' ? body.oauth : null
          });
        });
      }
    },
    {
      scope: 'global',
      method: 'POST',
      path: 'oauth/start',
      handle: (ctx) => {
        common.respond(ctx, (lang) => {
          const body = common.requestBody(ctx);
          return jobs.start(ctx, lang, 'oauthStart', {provider: body.provider, redirectUri: body.redirectUri});
        });
      }
    },
    {
      scope: 'global',
      method: 'POST',
      path: 'session',
      handle: (ctx) => {
        common.respond(ctx, (lang) => jobs.start(ctx, lang, 'session', {early: wantsEarly(ctx)}));
      }
    },
    {
      scope: 'global',
      method: 'POST',
      path: 'disconnect',
      handle: (ctx) => {
        common.respond(ctx, (lang) => {
          jobs.revoke(ctx);
          return common.disconnect(ctx.currentUser, lang);
        });
      }
    },
    {
      scope: 'global',
      method: 'POST',
      path: 'job',
      handle: (ctx) => {
        common.respond(ctx, () => jobs.jobState(ctx, ctx.request.getParameter('id')));
      }
    }
  ],
  asyncFunctions: jobs.asyncFunctions
};
