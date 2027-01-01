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
4. The widgets ask `account/session` before they call the time tracking system. The call renews the token if needed and answers how long it is valid. The browser holds a Web Lock (`ett-session`) around it and keeps the answer in `localStorage`, so several widgets and tabs that open at the same time, for example after a browser restart, cause one renewal.

What cannot be prevented: if YouTrack stops between sending the renewal and saving the answer, the new refresh token is lost and the user must reconnect.

## Load times

- Requests to the time tracking system run as jobs, the widget polls the result. Jobs of one widget run in parallel, each in its own slot (`slot` parameter), since the session check above makes the former queue unnecessary.
- The widgets keep the last answer of read requests in `localStorage` under `ett:<login>:` and show it at once, then replace it with the fresh answer. Entries are removed after 7 days, when another user signs in and when the account is connected or disconnected.
