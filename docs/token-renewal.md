# Clockodo token renewal

What the code does not show about the OAuth connection to Clockodo and why the renewal is built the way it is.

## Facts about Clockodo

- The access token is short-lived, the refresh token is replaced on every renewal.
- A refresh token works once. When it is redeemed a second time, the account stays unusable until the user reconnects it. We saw this in production in December 2026. The public documentation (`https://docs.clockodo.com/openapi.yaml`) does not describe it and names no lifetime for refresh tokens, only that an authorization "remains valid until it is explicitly revoked".
- Clients from the dynamic registration are deleted after 90 days without token activity.
- The app logs of YouTrack (`console.warn`) are not in Loki, only stdout of the container is. That is why a rejected renewal shows the reason of Clockodo in the message to the user.

## Facts about YouTrack

- YouTrack runs requests of the same user in parallel, each in its own transaction on its own snapshot. Two handlers that start together both read the user as it was before, so "read the lease, then set it, then send" lets both send. Measured on 2027-01-01 on the local instance: eight parallel requests with an expired token ended with `Token has been revoked` from Clockodo, its answer to a refresh token that was redeemed twice.
- On commit the later transaction wins for a property both changed. There is one exception: when both set a property that was empty, the second one fails with `ConstraintsValidationException ... Index [declaration, container] must be unique` and the request ends with an error. That is why the lease is set to `0` and never to `null`.
- An asynchronous request (`postAsync`) leaves as soon as the handler calls it.

## Rules that follow from this

1. Never send a refresh token twice. A renewal takes two steps in two transactions. The request that needs a new token only writes a claim with a random value into `timeTrackingRenewal` and waits in its job (`job.waiting`, `job.claim`). A later poll of that job sends the token request, and only if the saved claim is still its own and at least `RENEWAL_SETTLE` (1 second) old. The settle time has to be longer than the commit of one claim plus the whole transaction of a second claim that started before it. Normal handlers take 10 to 40 milliseconds, but the first requests after a restart or an upload are much slower, so do not shorten it. Of several requests that claimed together one value remains, so one of them sends. All others wait and continue with the renewed token.
2. A claim that was never sent is given up after `RENEWAL_CLAIM` (10 seconds), a sent renewal holds the lease for `RENEWAL_LEASE` (3 minutes). The lease must be longer than the longest time a token request can take: the request has a timeout of 20 seconds (`OAUTH_TIMEOUT`) and YouTrack may repeat it after a network error.
3. A request that gets `401` although a newer token has been saved in the meantime is repeated with that token and does not renew again.
4. The widgets ask `account/session` before they call the time tracking system. The call renews the token if needed and answers how long it is valid. The answer is kept in the app storage of YouTrack (`host.storage`), which all widgets and tabs of a user share, and a widget that renews leaves a short claim there, so widgets that open at the same time wait for it. This only saves requests, the claim on the server is the protection.
5. The clock reminder rule has no poll, it takes the lease and sends in one step. It can only collide with a widget that claims in the same moment while Clockodo needs longer than a second to answer.

The price: a request that finds an expired token takes at least one second longer. The access token lives for one hour. To keep users from meeting an expired token while they work, a widget that sees less than 10 minutes left asks `account/session` with `early` in the background. The server then renews although the token is still valid, and other requests do not wait. Whether Clockodo ends the old access token at once is not measured; a request that gets a 401 for that reason is repeated once with the new token. Only the first request after a break of more than about 50 minutes waits for a renewal.

What cannot be prevented: if YouTrack stops between sending the renewal and saving the answer, the new refresh token is lost and the user must reconnect.

## Load times

- Requests to the time tracking system run as jobs, the widget polls the result. Jobs of one widget run in parallel, each in its own slot (`slot` parameter), since the session check above makes the former queue unnecessary.
- The widgets keep the last answer of read requests in the app storage of YouTrack (`host.storage`, IndexedDB of the YouTrack page, reset by YouTrack when another user signs in) under `ett:` and show it at once, then replace it with the fresh answer. Entries are removed after 7 days and when the account is connected or disconnected.
- YouTrack embeds widgets as `srcdoc` frames with `sandbox` and without `allow-same-origin`. `localStorage` and the Web Locks API are therefore not usable in a widget, only `host.storage` is. It is asynchronous, so every widget loads the cache once before the first render (`registerHost`).

## Rejections seen so far

| Date | Where | Answer of Clockodo | Meaning |
| --- | --- | --- | --- |
| 2027-01-01 | local test instance, after eight parallel requests with an expired token | `400 invalid_grant: The refresh token is invalid.: Token has been revoked` | Clockodo answers like this once a refresh token was redeemed twice and then revokes the whole authorization. We assume the logouts in production have the same cause, the answer of Clockodo there was not recorded before 1.14.0. |
| 2027-01-01 | local test instance | `400 invalid_grant: The refresh token is invalid.: Cannot decrypt the refresh token` | Clockodo could not decrypt the token at all. A refresh token that was redeemed twice is answered as revoked (row above), so this one was not caused by a double renewal. Either the key on the side of Clockodo changed or the saved token was damaged. |

The wording matches the PHP library `league/oauth2-server`, whose refresh tokens also expire on their own (one month by default) with the hint `Token has expired`. Add every new rejection here with its reason, the reason is shown to the user since 1.14.0.

## Renewal in the background

`src/token-keeper.js` is a scheduled rule that renews the token of every connected user before it expires, also when nobody uses the app. It exists for two reasons: no request has to wait for a renewal, and a connection does not die while a user is away, because the refresh token is used regularly and the registered client stays active (Clockodo deletes clients after 90 days without activity).

- The rule runs every minute and renews one user per run, the limit YouTrack sets: a script can start only one asynchronous call. A user is due when the token has less than 25 minutes left, so one installation keeps about 35 users fresh. Users beyond that are renewed by the widgets as before.
- A scheduled rule needs an issue to run on. The rule picks one of the 20 most recently updated issues as its anchor and does nothing with it. Anchor and user are chosen from the current minute, not at random: YouTrack may evaluate the search once per attached project, and all evaluations of one minute have to agree on one issue, otherwise two runs could redeem the same refresh token. If that issue belongs to a project the app is not attached to, the run is skipped and the next minute picks again. An installation without issues gets no renewal in the background.
- Users are found by the property `timeTrackingKeepAlive`. It is set when an account is connected and after every renewal a widget triggers, so users connected before this rule existed join with their first renewal. It is removed when Clockodo rejects the renewal (every 4xx except 408 and 429), so a dead connection is not asked again every minute. Banned users are skipped.
- The rule renews at 25 minutes, the widgets at about 11 minutes before the end, so both do not compete in normal operation. The rule runs at second 30 of each minute because the clock reminder runs at second 0 and also takes the lease in one step. The rule takes the lease in one step. If a widget writes its claim in the same few milliseconds while the rule failed for the 12 minutes before, both could redeem the same refresh token. This is accepted.
- The price: the refresh token is redeemed about 40 times a day per user instead of a few times on working days. Every renewal whose answer gets lost (YouTrack stops between request and answer, network failure) ends the connection, because Clockodo has already replaced the refresh token.
