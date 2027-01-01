# Clockodo token renewal

What the code does not show about the OAuth connection to Clockodo and why the renewal is built the way it is.

## Facts about Clockodo

- The access token is short-lived, the refresh token is replaced on every renewal.
- A refresh token works once. When it is redeemed a second time, the account stays unusable until the user reconnects it. We saw this in production in December 2026. The public documentation (`https://docs.clockodo.com/openapi.yaml`) does not describe it and names no lifetime for refresh tokens, only that an authorization "remains valid until it is explicitly revoked".
- Clients from the dynamic registration are deleted after 90 days without token activity.
- The app logs of YouTrack (`console.warn`) are not in Loki, only stdout of the container is. That is why a rejected renewal shows the reason of Clockodo in the message to the user.

## Rules that follow from this

1. Never send a refresh token twice. Every renewal takes the lease `timeTrackingRenewal` on the user first, other requests wait in their job (`job.waiting`) and continue with the renewed token.
2. The lease (`RENEWAL_LEASE`, 3 minutes) must be longer than the longest time a token request can take. The token request has a timeout of 20 seconds (`OAUTH_TIMEOUT`) and YouTrack may repeat it after a network error. The old lease of 20 seconds could end while the request was still running, and the next request then redeemed the same refresh token.
3. A request that gets `401` although a newer token has been saved in the meantime is repeated with that token and does not renew again.
4. The widgets ask `account/session` before they call the time tracking system. The call renews the token if needed and answers how long it is valid. The answer is kept in the app storage of YouTrack (`host.storage`), which all widgets and tabs of a user share, and a widget that renews leaves a short claim there, so widgets that open at the same time wait for it. The claim is not atomic, the lease on the server stays the real protection.

What cannot be prevented: if YouTrack stops between sending the renewal and saving the answer, the new refresh token is lost and the user must reconnect.

## Load times

- Requests to the time tracking system run as jobs, the widget polls the result. Jobs of one widget run in parallel, each in its own slot (`slot` parameter), since the session check above makes the former queue unnecessary.
- The widgets keep the last answer of read requests in the app storage of YouTrack (`host.storage`, IndexedDB of the YouTrack page, reset by YouTrack when another user signs in) under `ett:` and show it at once, then replace it with the fresh answer. Entries are removed after 7 days and when the account is connected or disconnected.
- YouTrack embeds widgets as `srcdoc` frames with `sandbox` and without `allow-same-origin`. `localStorage` and the Web Locks API are therefore not usable in a widget, only `host.storage` is. It is asynchronous, so every widget loads the cache once before the first render (`registerHost`).

## Rejections seen so far

| Date | Where | Answer of Clockodo | Meaning |
| --- | --- | --- | --- |
| 2027-01-01 | local test instance | `400 invalid_grant: The refresh token is invalid.: Cannot decrypt the refresh token` | Clockodo could not decrypt the token at all. A refresh token that was redeemed twice would be answered as revoked, so this one was not caused by a double renewal. Either the key on the side of Clockodo changed or the saved token was damaged. |

The wording matches the PHP library `league/oauth2-server`, whose refresh tokens also expire on their own (one month by default) with the hint `Token has expired`. Add every new rejection here with its reason, the reason is shown to the user since 1.13.1.
