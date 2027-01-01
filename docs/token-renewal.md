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

1. Never send a refresh token twice. A renewal takes two steps in two transactions. The request that needs a new token only writes a claim with a random value into `timeTrackingRenewal` and waits in its job (`job.waiting`, `job.claim`). A later poll of that job sends the token request, and only if the saved claim is still its own and at least `RENEWAL_SETTLE` (400 milliseconds) old. Handlers take 10 to 40 milliseconds, the settle time has to stay well above that. Of several requests that claimed together one value remains, so one of them sends. All others wait and continue with the renewed token.
2. A claim that was never sent is given up after `RENEWAL_CLAIM` (10 seconds), a sent renewal holds the lease for `RENEWAL_LEASE` (3 minutes). The lease must be longer than the longest time a token request can take: the request has a timeout of 20 seconds (`OAUTH_TIMEOUT`) and YouTrack may repeat it after a network error.
3. A request that gets `401` although a newer token has been saved in the meantime is repeated with that token and does not renew again.
4. The widgets ask `account/session` before they call the time tracking system. The call renews the token if needed and answers how long it is valid. The answer is kept in the app storage of YouTrack (`host.storage`), which all widgets and tabs of a user share, and a widget that renews leaves a short claim there, so widgets that open at the same time wait for it. This only saves requests, the claim on the server is the protection.
5. The clock reminder rule has no poll, it takes the lease and sends in one step. It can only collide with a widget that claims in the same moment while Clockodo needs longer than the settle time to answer.

The price: a request that finds an expired token takes about half a second longer. The access token lives for one hour. To keep users from meeting an expired token while they work, a widget that sees less than 10 minutes left asks `account/session` with `early` in the background. The server then renews although the token is still valid, and all other requests go on with the old token. Only the first request after a break of more than about 50 minutes waits for a renewal.

What cannot be prevented: if YouTrack stops between sending the renewal and saving the answer, the new refresh token is lost and the user must reconnect.

## Load times

- Requests to the time tracking system run as jobs, the widget polls the result. Jobs of one widget run in parallel, each in its own slot (`slot` parameter), since the session check above makes the former queue unnecessary.
- The widgets keep the last answer of read requests in the app storage of YouTrack (`host.storage`, IndexedDB of the YouTrack page, reset by YouTrack when another user signs in) under `ett:` and show it at once, then replace it with the fresh answer. Entries are removed after 7 days and when the account is connected or disconnected.
- YouTrack embeds widgets as `srcdoc` frames with `sandbox` and without `allow-same-origin`. `localStorage` and the Web Locks API are therefore not usable in a widget, only `host.storage` is. It is asynchronous, so every widget loads the cache once before the first render (`registerHost`).

## Rejections seen so far

| Date | Where | Answer of Clockodo | Meaning |
| --- | --- | --- | --- |
| 2027-01-01 | local test instance, after eight parallel requests with an expired token | `400 invalid_grant: The refresh token is invalid.: Token has been revoked` | Clockodo answers like this once a refresh token was redeemed twice and then revokes the whole authorization. We assume the logouts in production have the same cause, the answer of Clockodo there was not recorded before 1.13.1. |
| 2027-01-01 | local test instance | `400 invalid_grant: The refresh token is invalid.: Cannot decrypt the refresh token` | Clockodo could not decrypt the token at all. A refresh token that was redeemed twice is answered as revoked (row above), so this one was not caused by a double renewal. Either the key on the side of Clockodo changed or the saved token was damaged. |

The wording matches the PHP library `league/oauth2-server`, whose refresh tokens also expire on their own (one month by default) with the hint `Token has expired`. Add every new rejection here with its reason, the reason is shown to the user since 1.13.1.
