# I-One API Documentation

## Table of Contents
1. [Base URL & Authentication](#base-url--authentication)
2. [Real-time Updates (SSE) — Frontend Guide](#real-time-updates-sse--frontend-guide)
3. [Paying — Frontend Guide](#paying--frontend-guide)
4. [Health Check](#health-check)
5. [Authentication](#authentication)
6. [Users](#users)
7. [Email Verification](#email-verification)
8. [Verification (KYC)](#verification-kyc)
9. [Locations](#locations)
10. [Owner Dashboard](#owner-dashboard) — includes `/revenue` and `/users-chart`
11. [Sessions](#sessions)
12. [Sets](#sets)
13. [Matches](#matches) — rotation, recording safely on a bad network
14. [Referees](#referees)
15. [Tournaments](#tournaments)
16. [Teams](#teams) — teams that live on across tournaments
17. [Stats](#stats) — includes the player rating
18. [Voting — Player of the Session](#voting--player-of-the-session)
19. [Badges](#badges)
20. [Captains](#captains)
21. [Wallet & Payments](#wallet--payments) — includes refund flow
21a. [Monthly Passes](#monthly-passes) — 30-day pass for a monthly pitch
22. [Banks](#banks)
23. [Settings](#settings) — platform commission rate, minimum pool contribution
24. [Location Billing](#location-billing) — owner transaction history & team payment validator
25. [Notifications](#notifications)
26. [Admin](#admin) — includes commission summary
27. [Webhooks](#webhooks) — includes refund.* events
28. [Universal / App Links](#universal--app-links)
29. [Error Handling](#error-handling)
30. [Types & Interfaces](#types--interfaces)

---

## Base URL & Authentication

**Base URL**: `https://i-one-server-v1.onrender.com/i-one`

### How Authentication Works
- Login returns an **HTTP-only cookie** (`Authentication=<jwt>`)
- The browser sends the cookie automatically on every subsequent request
- No manual `Authorization` header is required for cookie-based flows
- All protected endpoints require this cookie to be present

### Guards
| Guard | Description |
|---|---|
| `JwtAuthGuard` | Requires a valid JWT cookie |
| `IsOwnerGuard` | Requires `JwtAuthGuard` + `user.isOwner === true` |
| `RolesGuard + @Roles(SUPER_ADMIN)` | Requires `JwtAuthGuard` + `user.role === 'SUPER_ADMIN'` |
| `@GuestReadable()` | Read-only route open to signed-out users. With a valid cookie it behaves like `JwtAuthGuard`; with no cookie (or an invalid/expired one) the request goes through as a guest and gets the guest view |

### Guest access (signed out)
Signed-out users can browse (App Store guideline 5.1.1(v)). Only these `GET` routes work without a cookie; **every other route still returns `401`**.

| Area | Routes |
|---|---|
| Pitches | `GET /location/nearby`, `GET /location/:locationId`, `GET /location/:locationId/availability` |
| Tournaments | `GET /tournaments`, `GET /tournaments/:id`, `GET /tournaments/:id/stream` |
| Sessions & schedules | `GET /sessions/nearby-sessions`, `GET /sessions/all`, `GET /sessions/by-location/:locationId`, `GET /sessions/:sessionId` |
| Live scores | `GET /matches/matchups/:sessionId`, `GET /matches/details/:matchId`, SSE `GET /matches/stream/:matchId`, SSE `GET /matches/stream/session/:sessionId` |

A guest gets a **different, smaller response** from the same route. It never contains a person: no names, nicknames, avatars, emails, phone numbers, addresses, dates of birth, user ids, payment state, owner or organiser details. Same route, signed in → the usual full response.

| Guest view | Fields |
|---|---|
| Pitch | `_id, name, address, coordinates, pitchPhoto, pitchCondition, pitchSize, pitchMax, openingHour, closingHour, tier, pricingOption, pricePerHour, paymentPerPersonMonthly, tournamentHirePerHour, city, friendly, tournament` (prices in kobo; `tournamentHirePerHour` is display only) |
| Session | `_id, location` (pitch view, or its id), `startTime, stopTime, timeDuration, playersPerTeam, matchType, status, phase, inProgress, finished, isFull, maxNumber, memberCount, spotsLeft, paymentRequired, paymentMode, paymentTarget, paymentAmount, requiresPass` (monthly pitch: a pass is needed to join). No member list |
| Match | `_id, session, sequence, status, isStarted, matchType, teamOne/teamTwo { _id, name, playerCount }, teamOneScore, teamTwoScore, startedAt, endedAt, winner` (team id), `decidedBy, penaltyWinner, goals[{ team, at }]` (which team scored, never who) |
| Tournament | The public snapshot (see [Tournaments](#tournaments)) — no organiser or owners |
| Stream events | `score` (scores, and `latestScorer: { team }` only), `match_started`, `match_finished` (no referee), `heartbeat`. `referee_changed` and `lent_changed` are not sent to guests. The `connected` message has `userId: null` |

List routes keep their shape: `GET /sessions/all` → `{ sessions: [guest sessions], pagination }`; `GET /tournaments` → `{ tournaments: [snapshots], pagination }`; the others return arrays of guest views.

Guest stream connections share a server-wide cap; when it's full the stream returns `429` ("Too many viewers right now — sign in or try again shortly").

**About other players, signed in:** wherever a response includes other users (session members and captain, team players, goal scorers, referees), it has only `firstName, lastName, nickname, avatar, position`.

---

## Real-time Updates (SSE) — Frontend Guide

The app gets live updates over **Server-Sent Events (SSE)**: a long-lived HTTP `GET` the server keeps open and writes messages to. It's one-way (server → app); everything the app *does* still goes through the normal REST endpoints. This section is the how-to; each stream's own section lists its exact events.

### The streams

| Stream | Open it when | It carries | First message |
|---|---|---|---|
| `GET /notifications/stream` | The user is logged in and the app is in the foreground — **one per app**, always on | Every in-app notification for this user (`type`, `title`, `body`, `payload`) — see the table under [Notifications](#notifications) | `{"type":"connected"}` |
| `GET /matches/stream/:matchId` | A live match screen is open | That match: score changes, start, full time (with the next game), referee changes | `{"type":"connected"}` |
| `GET /matches/stream/session/:sessionId` | A session screen showing its games is open | The same, for every match in the session | `{"type":"connected"}` |
| `GET /matches/stream` | Admin / owner dashboards only — **not** for player screens | The same, for every match | `{"type":"connected"}` |
| `GET /sessions/:sessionId/stream` | A session screen (lobby / waiting to pay) is open | Who's in and where each member is with paying (`PAID` / `PENDING` / `COVERED` / refunds), plus the pool for pool sessions. The whole snapshot on connect, then a fresh one on every join, leave, payment, refund, cancel and when teams are made | `{"type":"session_snapshot"}` |
| `GET /wallet/session/:sessionId/payment-stream` | Older pool payment screens only — new screens use the session stream above, which carries the same pool snapshot | The whole pool snapshot on connect, then a fresh snapshot on every change | `{"type":"pool_snapshot"}` |
| `GET /tournaments/:id/stream` | A tournament screen is open | Every change to the tournament (status, pitch approvals, details; later teams, payments, matches), each with the whole snapshot | `{"type":"connected"}` |

All of them send `{"type":"heartbeat"}` every **30 seconds**.

### Connecting

- **URL**: base URL + path, e.g. `https://i-one-server-v1.onrender.com/i-one/notifications/stream`.
- **Auth**: the same `Authentication` cookie as every other request. There's no token in the URL.
  - **Browser / web view**: `new EventSource(url, { withCredentials: true })` sends the cookie.
  - **Mobile**: phones have no built-in `EventSource`. Use an SSE client library for your framework that lets you **set request headers**, and send `Cookie: Authentication=<jwt>` and `Accept: text/event-stream` yourself.
- **Errors before the stream starts** come back as a normal JSON error (see [Error Handling](#error-handling)), not as stream messages:
  - `401` — not logged in / session expired → send the user to log in; **don't retry**.
  - `403` / `404` — not allowed to watch this, or it doesn't exist → **don't retry**.
  - `429` — too many open streams (10 per user on match streams, 500 viewers per match). If you see this, the app is **not closing streams it no longer needs** — fix that rather than retrying.

### Reading messages

Every message is one `data:` line holding JSON. The server never sends a named `event:` field, so listen to the default message handler (`onmessage`) and branch on the JSON:

```ts
function handle(stream: 'notifications' | 'match' | 'session' | 'payment' | 'tournament', raw: string) {
  const msg = JSON.parse(raw);

  if (msg.type === 'heartbeat') return markAlive();          // every 30s, all streams
  if (msg.type === 'connected') return onConnected(stream);   // resync from REST here (see below)
  if (msg.type === 'error') return reconnectSoon();          // the server hit a problem with this stream

  switch (stream) {
    case 'notifications': return onNotification(msg);        // msg.type is the notification type
    case 'match':         return onMatch(msg);               // msg.type: score | match_started | match_finished | referee_changed | lent_changed
    case 'session':       return onSession(msg);             // msg.type: session_snapshot | session_update
    case 'payment':       return onPool(msg.snapshot);       // msg.type: pool_snapshot | pool_update
    case 'tournament':    return onTournament(msg.snapshot); // msg.event: status.changed | pitch.updated | details.updated | …
  }
}
```

### Keeping it alive

```ts
// Framework-neutral sketch. `openSse` is your SSE library's connect call.
const BACKOFF_MS = [1000, 2000, 5000, 10000, 30000];

function keepStreaming(url: string, stream: StreamKind) {
  let attempt = 0;
  let lastSeen = Date.now();
  let conn: SseConnection | null = null;
  let stopped = false;

  const connect = () => {
    conn = openSse(url, {
      headers: { Cookie: `Authentication=${jwt()}`, Accept: 'text/event-stream' },
      onOpen: () => { attempt = 0; lastSeen = Date.now(); },
      onMessage: (raw) => { lastSeen = Date.now(); handle(stream, raw); },
      onError: (status?: number) => {
        conn?.close();
        if (stopped || status === 401 || status === 403 || status === 404) return; // don't retry these
        const wait = BACKOFF_MS[Math.min(attempt++, BACKOFF_MS.length - 1)];
        setTimeout(connect, wait + Math.random() * 500);
      },
    });
  };

  // Heartbeats come every 30s. Nothing for 75s means the connection died
  // without telling us (common on mobile networks): reconnect.
  const watchdog = setInterval(() => {
    if (Date.now() - lastSeen > 75_000) { conn?.close(); connect(); }
  }, 15_000);

  connect();
  return () => { stopped = true; clearInterval(watchdog); conn?.close(); };   // call when leaving the screen
}
```

**Rules:**
1. **Close a stream when its screen closes**, and close all of them when the app goes to the background. Reopen on foreground. Streams left open count against the limits above.
2. **Reconnect with backoff**: 1s, 2s, 5s, 10s, then every 30s, plus a little random delay so every phone doesn't reconnect at the same instant after a server restart. Deploys and restarts drop every connection; this is normal.
3. **Use the heartbeat as a watchdog**: no message at all for 75 seconds means the connection is dead even if the library hasn't noticed — close it and reconnect.

### Match stream events

```ts
function onMatch(msg) {
  switch (msg.type) {
    case 'score':           // replace the score on screen (it's the full score)
      return setScore(msg.matchId, msg.teamOneScore, msg.teamTwoScore, msg.scoreVersion, msg.latestScorer);
    case 'match_started':   // show the match as live
      return setLive(msg.matchId, msg.startedAt);
    case 'match_finished':  // show the result; if msg.next, show the next game (it's SCHEDULED)
      showResult(msg);
      if (msg.next) showNextGame(msg.next);
      return;
    case 'referee_changed': // msg.referee is the new referee's roster entry, or null (no referee)
      return setReferee(msg.matchId, msg.referee);
    case 'lent_changed':    // players lent to a short team for this game
      return setLent(msg.matchId, msg.lent, msg.short);
  }
}
```

### Session stream events

Every message carries the **whole** session state in `snapshot`, so just replace the screen with it. `reason` says what changed, for a toast or an animation.

```ts
function onSession(msg) {
  render(msg.snapshot);                       // members, who has paid, counts, pool
  switch (msg.reason) {                       // absent on the first message (session_snapshot)
    case 'joined':        return toast('A player joined');
    case 'member_left':   return toast('A player left');
    case 'paid':          return toast('A player paid');
    case 'checked_in':    return refreshCheckIns(); // session view's checkedIn
    case 'teams_ready':   return openTeams(); // GET /sets/:sessionId
    case 'teams_changed': return openTeams(); // a late arrival joined the short team
    case 'team_added':    return openTeams(); // a late arrival started a new team
    case 'cancelled':     return showCancelled();
  }
}
```

### Missed events: always resync from REST

**SSE doesn't replay anything.** Whatever happened while the phone was offline, backgrounded or reconnecting is gone. So every time a stream (re)connects — when `{"type":"connected"}` arrives — reload the screen's state from REST, then apply live messages on top:

| Stream | Reload with |
|---|---|
| `/notifications/stream` | `GET /badges/me` (show any with `seenAt: null`), and whatever the open screen shows (e.g. `GET /votes/:sessionId`) |
| `/matches/stream/:matchId` | `GET /matches/details/:matchId` |
| `/matches/stream/session/:sessionId` | `GET /matches/matchups/:sessionId` |
| `/sessions/:sessionId/stream` | Nothing — it sends the full snapshot when it connects |
| `/wallet/session/:sessionId/payment-stream` | Nothing — it sends the full snapshot when it connects |
| `/tournaments/:id/stream` | `GET /tournaments/:id` (events also carry the whole snapshot) |

Treat REST as the truth and SSE as "something changed". Score events carry the **whole score**, so replace what's on screen — never add to it. Then a duplicated or out-of-order message can't make the screen wrong.

### Notifications arrive twice — on purpose

Most notifications are sent **both** on `/notifications/stream` and as a **phone push**, so the user hears about them whether or not the app is open. When the app is in the foreground you'll get both; show one. Use the notification `type` plus its `payload` ids (e.g. `BADGE_UNLOCKED` + `badge`, `SESSION_VOTE_OPEN` + `sessionId`) as the key to ignore the second copy.

What to do with each notification type:

| `type` | Do this |
|---|---|
| `REFEREE_INVITE` | Show the invite; accept or decline with `payload.refereeId` (`POST /referees/:refereeId/accept` / `decline`) |
| `MATCH_RESULT_REVIEW` | Open the result review: `GET /matches/details/:matchId` (`payload.matchId`), then confirm or dispute before `reviewUntil` |
| `SESSION_VOTE_OPEN` | Open the vote screen: `GET /votes/:sessionId` |
| `SESSION_VOTE_RESULT` | Reload `GET /votes/:sessionId` — `result` is now filled in |
| `BADGE_UNLOCKED` | Show the badge pop-up, then `POST /badges/:badgeId/seen` with `payload.badgeId` |
| `TOURNAMENT_BOOKING_REQUEST` | Pitch owner: open the request (`payload.tournamentId`, `payload.bookingId`) and answer each day (`POST /pitch-owner/tournament-bookings/:bookingId/decide`, or `/approve` / `/decline` for all). Also sent by email |
| `TOURNAMENT_BOOKING_DECIDED` | Organiser: an owner answered. Reload `GET /tournaments/:tournamentId` and check `approval`: answer suggested hours (`POST /tournaments/:id/suggestions`), ask another pitch for declined days (`POST /tournaments/:id/pitches`), or withdraw. Also sent by email |
| `TOURNAMENT_BOOKING_UPDATE` | Pitch owner: the organiser accepted or turned down their suggested hours, or withdrew the request; reload their tournament bookings. Also sent by email |
| `TOURNAMENT_OPEN` | Organiser: entries are open; reload `GET /tournaments/:tournamentId`. Also sent by email |
| `TOURNAMENT_CANCELLED` | Pitch owner: the slot is free again; reload their tournament bookings. Also sent by email |
| `SESSION_REMINDER`, `SESSION_BROADCAST`, `SESSION_CREATED`, `SESSION_CONFIGURED`, `SESSION_RESCHEDULED`, `ADMIN_BROADCAST`, verification types | Show as a banner / in the notification list; refresh the related screen if it's open |

### Recording a match (referee / scoreboard phone)

The phone that **records** the score must not rely on SSE for its own taps:
- Each goal / undo / end request returns the updated match with its new `scoreVersion` — use **that** for the next tap (see *Recording safely on a bad network* under [Matches](#matches)).
- Score events carry the match's new `scoreVersion` too. If one arrives that this phone didn't cause (another phone recorded — possible when a match has no referee), take its `scoreVersion` for the next tap. If a tap is answered `409` anyway, the body's `details` has the current score and version.
- **`referee_changed`**: if this phone was recording and `msg.referee` isn't its referee entry any more (handed off or removed), switch the screen out of recording mode — the server now refuses its taps (`403`).

---

## Paying — Frontend Guide

How the pay screens should talk to the server. The rule behind all of it: **a player has at most one open checkout per session**, so the server stops a double charge as long as the app reuses what it's given and never builds its own second checkout.

### Paying
1. The player taps **Pay** → `POST /wallet/session/:sessionId/pay`. For a pool session, send `{ "amount": <kobo> }`.
2. Open the returned `authorizationUrl` (Paystack's page).
3. When the player comes back from Paystack, **don't treat that as paid.** Payment is only confirmed by Paystack's webhook to the server. Show "confirming…" and wait for the server:
   - keep the session stream (`GET /sessions/:sessionId/stream`) open: when the money lands it sends a `session_update` with `reason: "paid"`, the player's `payment` is now `PAID`, and for a pool session `snapshot.pool` shows the new paid / remaining. Everyone else on the screen sees it at the same moment;
   - if nothing has arrived after about a minute, show "we'll update this when Paystack confirms" and leave the stream open. **Don't poll** `GET /wallet/session/:sessionId/my-payment` while the stream is open.

### Tapping again, retries and reopening the app
- **A repeat tap returns the same page.** If the player taps Pay again, the network retries, or they reopen the app, `POST /pay` gives back the **same** `authorizationUrl` and `reference`. Open that one. Never start a second checkout yourself.
- **On `409` with `code: "CHECKOUT_IN_PROGRESS"`**, the first tap is still waiting on Paystack. Keep the spinner up and **retry after about a second**. Stop after about 5 tries and show "couldn't start the payment — try again".

### Changing the amount (pool sessions)
While a checkout is open, `POST /pay` returns **that** checkout even if you send a different `amount`. To change the amount:
1. `DELETE /wallet/session/:sessionId/checkout` (cancel);
2. on `{ "cancelled": true }`, call `POST /pay` again with the new amount.

If the player pays the cancelled page later anyway (an old tab, another phone), that money is **refunded automatically** and doesn't count, so they can't end up paying both.

### What each response means for the screen

**`POST /wallet/session/:sessionId/pay`**
| Response | Show |
|---|---|
| `201` with `authorizationUrl` | Open the page. Pool: show the held amount, and `expiresAt` as "held for 15 min". |
| `201` with `alreadyPaid: true` | "Paid ✓". Pool: the pot is full (includes `pool`). Don't open anything. |
| `409` with `code: "CHECKOUT_IN_PROGRESS"` | Spinner; retry after ~1s (above). |
| `409` with `details.pool` (pool) | That much isn't available right now (others are paying). Update the numbers from `details.pool` and let them pick a smaller amount. |
| `400` | Show `message`: below the minimum contribution (pool: `details.pool` has what's left), not a whole number, or payment isn't open yet (session not full). |
| `403` | They aren't a member of this session. |
| `404` (fixed share) | Nothing to pay for this player in this session. Reload the session. |

**`DELETE /wallet/session/:sessionId/checkout`**
| Response | Show |
|---|---|
| `200` `{ "cancelled": true }` | The old checkout is gone (pool: the hold is released). Let them enter a new amount. |
| `200` `{ "cancelled": false, "alreadyPaid": true }` | Their old page **was** paid. Show "Paid ✓" and don't start a new checkout. |
| `404` | Nothing was open. Just call `POST /pay`. |
| `409` with `code: "CHECKOUT_IN_PROGRESS"` | Still being prepared; retry after ~1s. |
| `503` | Paystack couldn't be reached to confirm the old page wasn't paid. Nothing changed; ask them to try again shortly. |

### In code (sketch)
```ts
type PayResult = { authorizationUrl?: string; reference?: string; alreadyPaid?: boolean; expiresAt?: string };

async function startPayment(sessionId: string, amount?: number): Promise<PayResult> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const res = await api.post(`/wallet/session/${sessionId}/pay`, amount ? { amount } : {});
    if (res.status === 409 && res.body.code === 'CHECKOUT_IN_PROGRESS') {
      await sleep(1000); // the first tap is still talking to Paystack
      continue;
    }
    if (res.ok) return res.body; // same page on every repeat: open res.body.authorizationUrl
    throw new PaymentError(res.status, res.body.message);
  }
  throw new PaymentError(409, "Couldn't start the payment — try again");
}

async function changePoolAmount(sessionId: string, newAmount: number): Promise<PayResult> {
  const cancel = await api.delete(`/wallet/session/${sessionId}/checkout`);
  if (cancel.ok && cancel.body.alreadyPaid) return cancel.body;                  // the old page was paid
  if (!cancel.ok && cancel.status !== 404) throw new PaymentError(cancel.status, cancel.body.message);
  return startPayment(sessionId, newAmount);
}
```

---

## Health Check

`GET /` also answers (a plain hello string, no auth) — use `/healthcheck` for monitoring.

### GET /healthcheck
Check if the server is running.

**Auth required**: No

**Response**:
```
200 OK
"I-one server is up and running!"
```
The process only: it stays `200` while the database is down (restarting the server doesn't help then).

### GET /healthcheck/db
Can the server use the database right now? For checking an outage (or an uptime monitor), **not** for container restarts.

**Auth required**: No

**Response** (answers within about 5 seconds):
- `200` `{ "status": "ok", "database": "up", "primary": true, "latencyMs": 42 }`
- `503` `{ "status": "down", "database": "down", "primary": false, "latencyMs": 5003 }`: no writable primary, so writes and normal reads fail.

### Database down: `503 DATABASE_UNAVAILABLE` on any endpoint
When the database can't be reached (e.g. no primary during an outage), any request answers within about 10 seconds with:
```json
{ "statusCode": 503, "code": "DATABASE_UNAVAILABLE", "message": "We can't reach our database right now. Please try again in a minute.", "path": "…", "timestamp": "…" }
```
**App:** show the message with a "Try again" button. Don't retry automatically in a loop: during an outage every attempt waits up to 10 seconds.

---

## Authentication

### POST /auth/user/login
Authenticate a user. Sets an HTTP-only JWT cookie on success. Login is allowed
before email verification so the client can show a signed-in verification state,
but protected app actions are blocked until `emailVerified` is `true`.

**Auth required**: No

**Request Body**:
```json
{
  "email": "john@example.com",
  "password": "securePassword123"
}
```

**Success Response** `200 OK`:
```json
{
  "message": "Login successful",
  "user": { ...userObject }
}
```
**Headers**: `Set-Cookie: Authentication=<jwt>; HttpOnly; Secure; SameSite=None`

**Error Responses**:
- `404` — user with email not found
- `401` — incorrect password

---

### GET /auth/user/logout
Clear the authentication cookie.

**Auth required**: No

**Success Response** `200 OK`: Clears the `Authentication` cookie.

---

## Users

### POST /user/register
Register a new user account.

**Auth required**: No

**Request Body**:
```json
{
  "firstName": "John",
  "lastName": "Doe",
  "email": "john@example.com",
  "nickname": "johndoe",
  "password": "securePassword123",
  "address": "123 Main St, Lagos",
  "phoneNumber": "+2348012345678",
  "position": "ST",
  "location": { "type": "Point", "coordinates": [3.3792, 6.5244] },
  "isOwner": false,
  "height": 180,
  "dateOfBirth": "1990-01-01T00:00:00.000Z",
  "avatar": "https://s3.amazonaws.com/..."
}
```

**Field Notes**:
- `position`: `"GK"` | `"DF"` | `"MF"` | `"FW"` | `"ST"` (one per player; `GK` and `FW` added for tournaments — forwards/wingers are `FW`, the striker `ST`)
- `phoneNumber`: Nigerian format (`+234...`)
- `avatar`: optional — upload first with `POST /user/avatar`, then include URL here
- `location`: optional. The app asks for location permission after sign-up instead. If sent, it must be `{ "type": "Point", "coordinates": [lng, lat] }` (`type` may be left out). When it's left out or `null`, the account is stored with `coordinates: [0, 0]`, so **treat `[0, 0]` as "no saved location"**. Save one later with `PATCH /user/profile`. The server never reads a player's saved location: nearby pitches and sessions use the `lng`/`lat` sent with each request.
- Registration automatically queues an email verification OTP. The OTP expires
  in 10 minutes and can be resent with `POST /user/verify-email/send`.

**Success Response** `201 Created`: Full user document.

**Error Responses**:
- `400` — validation failed, including a malformed `location` (e.g. `{}`, empty or out-of-range coordinates)
- `409` — email, phone number, or nickname already registered

---

### POST /user/register-owner
Register a pitch owner together with their pitch and payout details in one call.

**Auth required**: No

**Request Body** (top level): `user`, `location`, `payout`, `termsAccepted`, optional `newsletterOptIn`. The full shape is `RegisterOwnerRequest` in `src/users/dto/user.dto.ts`. Pricing fields on `location`:

```json
{
  "location": {
    "name": "Lagos Sports Complex",
    "address": "123 Sports Ave, Victoria Island, Lagos",
    "openingHour": "08:00",
    "closingHour": "22:00",
    "tier": "paid",
    "pricingOption": "hourly",
    "pricePerHour": 2000000
  }
}
```

- `pricePerHour`: **total** price of the pitch per hour, in kobo — required when `tier` is `"paid"` and `pricingOption` is `"hourly"`. Players in a session split it between themselves (pooled payment).
- `paymentPerPersonMonthly`: price of a 30-day monthly pass, in kobo — required when `pricingOption` is `"monthly"`. See [Monthly Passes](#monthly-passes).
- `paymentPerPersonHourly` is no longer accepted — sending it returns `400` (`property paymentPerPersonHourly should not exist`).

---

### POST /user/avatar
Upload a user avatar before registration. Returns a URL to include in the register request.

**Auth required**: No

**Content-Type**: `multipart/form-data`

**Form Data**:
- `file` — image file (JPG, PNG, etc.)

**Success Response** `201 Created`:
```json
{ "avatar": "https://s3.amazonaws.com/avatars/123.jpg" }
```

---

### GET /user
Get the currently authenticated user's basic record.

**Auth required**: Yes (JWT cookie)

**Success Response** `200 OK`: Full user document.

---

### GET /user/profile
Get the authenticated user's profile (password field is cleared from response).

**Auth required**: Yes (JWT cookie)

**Success Response** `200 OK`:
```json
{
  "_id": "507f1f77bcf86cd799439011",
  "firstName": "John",
  "lastName": "Doe",
  "email": "john@example.com",
  "nickname": "johndoe",
  "phoneNumber": "+2348012345678",
  "position": "ST",
  "isOwner": false,
  "emailVerified": false,
  "height": 180,
  "location": { "type": "Point", "coordinates": [3.3792, 6.5244] },
  "createdAt": "2024-01-01T00:00:00.000Z"
}
```

---

### PATCH /user/profile
Update the authenticated user's profile.

**Auth required**: Yes (JWT cookie)

**Request Body** (all fields optional):
```json
{
  "firstName": "John",
  "lastName": "Doe",
  "nickname": "johndoe2",
  "avatar": "https://s3.amazonaws.com/...",
  "address": "New Address",
  "phoneNumber": "+2348099999999",
  "position": "MF",
  "location": { "type": "Point", "coordinates": [3.4, 6.5] },
  "height": 182,
  "dateOfBirth": "1990-06-15T00:00:00.000Z"
}
```

**Success Response** `200 OK`: Updated user document (password cleared).

**Field Notes**:
- `location`: same shape and check as at sign-up. This is how the app saves the player's location after "Use my location".

**Error Responses**:
- `400` — validation failed, including a malformed `location`
- `409` — nickname already taken

---

### PATCH /user/device-token
Register or update the authenticated user's FCM device token, used to deliver push notifications (see [Notifications](#notifications)). One token per user — registering a new one overwrites the previous.

**Auth required**: Yes (JWT cookie)

**Request Body**:
```json
{
  "fcmToken": "e3f8a1b2c4d5..."
}
```

**Success Response** `200 OK`:
```json
{ "success": true }
```

---

### PATCH /user/change-password
Change the authenticated user's password. Requires the current password for verification.

**Auth required**: Yes (JWT cookie)

**Request Body**:
```json
{
  "oldPassword": "currentPassword123",
  "newPassword": "newSecurePassword123",
  "confirmNewPassword": "newSecurePassword123"
}
```

**Field Notes**:
- `newPassword`: minimum 6 characters

**Success Response** `200 OK`:
```json
{ "message": "Password changed successfully" }
```

**Error Responses**:
- `401` — old password is incorrect
- `409` — new passwords do not match

---

### DELETE /user/account
Delete the signed-in user's account (App Store 5.1.1(v)). Clears the auth cookie on success.

Full URL: `DELETE {baseUrl}/user/account` (e.g. `https://…/i-one/user/account`). No body.

**Auth required**: Yes (JWT cookie). Works **before** email verification and for owners still pending KYC, so anyone who signs up can delete.

**What happens**: the account is anonymised, not erased — payments, the ledger, matches and stats still point at it, shown as "Deleted player".
- Wiped: name, nickname, email, phone, address, date of birth, avatar (the link and the image file in storage), height, position, push token, OTPs. The password is replaced, so nobody can sign in.
- The email is freed: the same address can sign up again as a new account.
- **A player's wallet balance goes back to their card first**: the most recent top-ups are refunded through Paystack (newest first, up to what each put in; the processing fee isn't returned), the wallet is debited, then deletion continues. Paystack takes a few days to land the refund. If Paystack can't take the refund right now: `503` `WALLET_REFUND_FAILED` — nothing changed, try again later. A player balance that didn't come from card top-ups: `400` asking them to contact support.
- Saved bank accounts are deleted. The wallet (balance ₦0) is closed. A top-up paid on an old checkout page after deletion is refunded automatically, never credited. An owner's pitches are unlisted (`status: "inactive"`).
- They leave every [team](#teams) they're in; a team they captain alone is archived.
- Kept: wallet transactions, payments, match records and stats.
- Any cookie issued before deletion stops working (`401`).
- A confirmation email ("Your i-One account has been deleted") goes to the address the account had, saying what's kept. Deletion is immediate: Apple accepts that, and asks the app to tell people what's kept, so the confirm screen should say: "Your account and personal details will be deleted. Records of payments and games you played are kept without your name."

**Blockers** — `400` with a message to show the user as-is, and `details.code` to branch on. Checked in this order; only the first problem is returned:

| `details.code` | When | Message |
|---|---|---|
| `IN_SESSION` | In a session that's still open and hasn't ended (a game that's over no longer counts) | "You must leave your current session before deleting your account" |
| `IN_TOURNAMENT` | On a team in a tournament from submit until it ends (`PENDING_PITCH_APPROVAL` … `LIVE`) | "You are part of an active tournament ({name}). Leave or finish it before deleting your account" |
| `CAPTAIN_OF_TEAM` | Captain of a [team](#teams) that has other players | "You're the captain of {team}. Hand the captaincy to another player before deleting your account." |
| `ORGANISING_TOURNAMENT` | Organiser of a tournament from submit until it ends (`PENDING_PITCH_APPROVAL` … `LIVE`) | "You're running {name}. Finish or cancel it before deleting your account." |
| `WALLET_BALANCE` | Owner: wallet balance above ₦0 (owners withdraw it; players' balances are refunded automatically, see above) | "You have ₦12,500 in your wallet. Withdraw it before deleting your account." |
| `WITHDRAWAL_PENDING` | A withdrawal from the last 7 days that Paystack hasn't confirmed yet | "Your withdrawal of ₦5,000 is still being processed. Try again once it has arrived." |
| `PITCH_HAS_BOOKINGS` | Owner: one of their pitches has an upcoming or ongoing session | "{pitch} has upcoming sessions. Cancel them before deleting your account." |
| `PITCH_HAS_TOURNAMENT` | Owner: a tournament holds one of their pitches (requested or approved, from submit until it ends) | "{pitch} has a tournament in progress ({name}). Wait until it has finished before deleting your account." |

Example:
```json
{
  "statusCode": 400,
  "message": "You have ₦12,500 in your wallet. Withdraw it before deleting your account.",
  "timestamp": "2026-11-20T19:00:00.000Z",
  "details": { "code": "WALLET_BALANCE" }
}
```

**Success Response** `200 OK`:
```json
{ "message": "Account deleted successfully" }
```

**Other errors**: `404` — user not found or already deleted.

---

### POST /user/forget-password
Send a password reset OTP to the user's email. OTP is stored in the database and is valid for 15 minutes.

**Auth required**: No

**Request Body**:
```json
{ "email": "john@example.com" }
```

**Success Response** `200 OK`: OTP sent to email.

---

### POST /user/verify-otp
Verify the OTP received for password reset.

**Auth required**: No

**Request Body**:
```json
{
  "email": "john@example.com",
  "otp": 123456
}
```

> **Note**: `otp` is a **number**, not a string.

**Success Response** `200 OK`:
```json
{ "message": "OTP verified, proceed to reset password" }
```

**Error Responses**:
- `401` — invalid or expired OTP

---

### PUT /user/reset-password
Reset the user's password after OTP has been verified.

**Auth required**: No

**Request Body**:
```json
{
  "email": "john@example.com",
  "newPassword": "newSecurePassword123",
  "confirmPassword": "newSecurePassword123"
}
```

**Success Response** `200 OK`:
```json
{ "message": "Password reset successful" }
```

**Error Responses**:
- `401` — OTP not verified yet
- `409` — passwords do not match

---

### PATCH /user/promote/:userId
Give a user an admin role.

**Auth required**: Yes (JWT cookie, `SUPER_ADMIN` only)

**Request Body**:
```json
{ "role": "admin" }
```
- `role` — `admin` or `super_admin`.

**Success Response** `200 OK`:
```json
{ "message": "User role set to admin", "user": { "...": "updated user" } }
```

**Error Responses**:
- `400` — `role` isn't `admin` or `super_admin`
- `403` — caller isn't a super admin
- `404` — user not found

---

## Email Verification

Email verification applies to normal users and owner/admin accounts. A user can
log in before verifying their email, but protected app actions return
`EMAIL_VERIFICATION_REQUIRED` until the OTP is confirmed. Super admin accounts
are exempt from this guard.

**Allowed while unverified**:
- `GET /user`
- `GET /user/profile`
- `POST /user/verify-email/send`
- `POST /user/verify-email/confirm`
- `GET /auth/user/logout`

**Blocked protected action response** `403 Forbidden`:
```json
{
  "message": "Email verification is required before continuing",
  "code": "EMAIL_VERIFICATION_REQUIRED",
  "nextStep": "VERIFY_EMAIL"
}
```

### POST /user/verify-email/send
Send an email verification OTP to the user. OTP is stored in Redis and expires in 10 minutes.

**Auth required**: No

**Request Body**:
```json
{ "email": "john@example.com" }
```

**Success Response** `201 Created`:
```json
{ "message": "Verification OTP sent to your email" }
```

**Error Responses**:
- `404` — user not found
- `409` — email already verified

---

### POST /user/verify-email/confirm
Verify the email OTP and mark the user's email as verified.

**Auth required**: No

**Request Body**:
```json
{
  "email": "john@example.com",
  "otp": 123456
}
```

> **Note**: `otp` is a **number**, not a string.

**Success Response** `201 Created`:
```json
{ "message": "Email verified successfully" }
```

**Error Responses**:
- `401` — invalid or expired OTP

---

## Verification (KYC)

Owner accounts must submit identity verification documents before they can list pitches or receive payments. The admin reviews and approves or rejects submissions. **Players do not go through KYC** — email/phone verification is sufficient to join and start sessions.

**Flow**:
1. Owner submits documents → status: `PENDING`
2. Super admin approves → status: `APPROVED`, wallet created
3. Or super admin rejects → status: `REJECTED` with reason

Pending/rejected owners are blocked from normal protected app actions until
documents are approved, but they can still access:
- `GET /user`
- `GET /user/profile`
- `POST /verification/submit`
- `GET /verification/me`
- `GET /auth/user/logout`

### POST /verification/submit
Submit identity verification documents. Accepts multipart form data.

**Auth required**: Yes (JWT cookie)

**Role required**: `ADMIN` (owner accounts) — any other role receives `403`.

**Content-Type**: `multipart/form-data`

**Form Fields**:
| Field | Type | Description |
|---|---|---|
| `idType` | string | `"BVN"` \| `"NIN"` \| `"DRIVERS_LICENSE"` \| `"PASSPORT"` |
| `idNumber` | string | Number printed on the ID |
| `address` | string | Current residential address |
| `frontPage` | file | Front image of the ID (max 5MB) |
| `backPage` | file | Back image of the ID (max 5MB) |
| `locationPictures` | file[] | 1–5 location pictures (house frontage, street view, user holding ID) |

**Success Response** `201 Created`:
```json
{
  "message": "Verification documents submitted successfully",
  "verification": {
    "_id": "507f...",
    "userId": "507f...",
    "idType": "NIN",
    "idNumber": "12345678901",
    "address": "123 Main St, Lagos",
    "frontUrl": "https://s3.amazonaws.com/docs/front.jpg",
    "backUrl": "https://s3.amazonaws.com/docs/back.jpg",
    "locationPictures": ["https://s3.amazonaws.com/loc/1.jpg"],
    "status": "PENDING"
  }
}
```

**Notes**:
- If a previous submission exists (any status), this **updates** it and resets status to `PENDING`
- A re-submission after rejection is allowed

---

### GET /verification/me
Get the authenticated user's own verification document.

**Auth required**: Yes (JWT cookie)

**Role required**: `ADMIN` (owner accounts) — any other role receives `403`.

**Success Response** `200 OK`: Verification document or `null` if none submitted.

---

### GET /verification/all
Get all verification documents. Paginated. **Admin use.**

**Auth required**: Yes (JWT cookie)

**Query Parameters**:
- `page` (number, default: 1)
- `limit` (number, default: 20)

**Success Response** `200 OK`:
```json
{
  "verifications": [ ...verificationDocuments ],
  "pagination": {
    "page": 1,
    "limit": 20,
    "total": 45,
    "totalPages": 3
  }
}
```

---

### PATCH /verification/:id/approve
Approve a verification submission. Creates the user's owner wallet, or turns the player wallet they already have into their owner wallet, balance kept (no Paystack calls).

**Auth required**: Yes (JWT cookie + `SUPER_ADMIN` role)

**Path Parameters**:
- `id` — verification document ID

**Success Response** `200 OK`:
```json
{
  "message": "Verification approved and wallet created successfully",
  "verification": { ...verificationDocument, "status": "APPROVED" },
  "wallet": { "_id": "...", "balance": 0, "currency": "NGN", "status": "ACTIVE" }
}
```

**Error Responses**:
- `404` — verification not found
- `400` — already approved

---

### PATCH /verification/:id/reject
Reject a verification submission with a reason.

**Auth required**: Yes (JWT cookie + `SUPER_ADMIN` role)

**Path Parameters**:
- `id` — verification document ID

**Request Body**:
```json
{ "rejectionReason": "ID image is blurry, please resubmit" }
```

**Success Response** `200 OK`:
```json
{
  "message": "Verification rejected successfully",
  "verification": { ...verificationDocument, "status": "REJECTED", "rejectionReason": "..." }
}
```

**Error Responses**:
- `404` — verification not found
- `400` — already rejected

---

## Locations

### POST /location/register
Register a new sports location. Owner only.

**Auth required**: Yes (JWT cookie + `IsOwnerGuard`)

**Request Body**:
```json
{
  "name": "Lagos Sports Complex",
  "address": "123 Sports Ave, Victoria Island, Lagos",
  "location": { "type": "Point", "coordinates": [3.42158, 6.45306] },
  "pitchPhoto": "https://s3.amazonaws.com/pitches/photo.jpg",
  "friendly": true,
  "tournament": true,
  "tournamentHirePerHour": 800000,
  "city": "Lagos",
  "tier": "paid",
  "pricingOption": "hourly",
  "pricePerHour": 2000000,
  "paymentPerPersonMonthly": 2000000,
  "openingHour": "08:00",
  "closingHour": "22:00"
}
```

**Field Notes**:
- `tier`: `"free"` | `"paid"` (required)
- `pricingOption`: `"hourly"` | `"monthly"` — required when `tier` is `"paid"`
- `pricePerHour`: **total** price of the pitch per hour, in **kobo** — required when `pricingOption` is `"hourly"` (e.g. `2000000` = ₦20,000/hr). The players in a session split it between themselves however they like (pooled payment — see [Wallet & Payments](#wallet--payments)). Replaces the old per-player `paymentPerPersonHourly`, which is no longer accepted.
- `paymentPerPersonMonthly`: price of a 30-day monthly pass, in **kobo** — required when `pricingOption` is `"monthly"` (see [Monthly Passes](#monthly-passes))
- `openingHour` / `closingHour`: operating hours in `HH:mm` 24-hour format (e.g. `"08:00"`, `"22:00"`). Sessions cannot be booked outside these hours. All times are **Lagos time** (WAT, UTC+1), whatever timezone the server runs in. `closingHour` earlier than `openingHour` means open overnight (e.g. `23:00`–`05:00`, and a game from 23:30 to 01:00 is fine). The same time for both (e.g. `00:00`–`00:00`) means open 24 hours.

**Success Response** `201 Created`: Full location document.

**Error Responses**:
- `409` — a location already exists at those coordinates

---

### POST /location/pitch/:locationId
Upload or replace a pitch photo for a location.

**Auth required**: Yes (JWT cookie + `IsOwnerGuard`)

**Important**: this route is for approved owners only. Pending owners who have
not completed KYC/document approval should not call this during signup; they
will receive `OWNER_VERIFICATION_REQUIRED` from `JwtAuthGuard`.

**Content-Type**: `multipart/form-data`

**Path Parameters**:
- `locationId` — location ID

**Form Data**:
- `file` — image file

**Success Response** `200 OK`:
```json
{ "pitchPhoto": "https://s3.amazonaws.com/pitches/123.jpg" }
```

**Error Responses**:
- `400` — missing `file` form field
- `403` — owner verification required, not an owner, or not the location owner
- `404` — location not found
- `502` — S3 upload failed

---

### GET /location/all
Get all registered locations.

**Auth required**: Yes (JWT cookie)

**Success Response** `200 OK`: Array of location documents.

---

### GET /location/nearby
Get the listed pitches for the home screen.

**Auth required**: Optional — signed out gets the guest view (see [Guest access](#guest-access-signed-out)); signed in gets the full response below.

**Query Parameters**:
- `lng` (number) — longitude (not used yet; keep sending it)
- `lat` (number) — latitude (not used yet; keep sending it)

**Example**: `GET /location/nearby?lng=3.42158&lat=6.45306`

**Notes**:
- The distance filter is **switched off for now**: this returns every listed pitch (`status` `active`), not only nearby ones, and not sorted by distance. `lng`/`lat` are accepted but not used yet. Unlisted pitches (pending verification, rejected, inactive) are never returned.

**Success Response** `200 OK`: Array of location documents (signed in) or guest pitch views (signed out).

---

### GET /location/:locationId
One pitch's details.

**Auth required**: Optional — signed out gets the guest pitch view (see [Guest access](#guest-access-signed-out)).

**Success Response** `200 OK`: the location document (signed in) or the guest pitch view.

**Errors**: `404` "Pitch not found" — unknown id, malformed id, or a pitch that isn't listed (pending verification, rejected).

---

### GET /location/search
Search registered locations by name.

**Auth required**: Yes (JWT cookie)

**Query Parameters**:
- `name` (string, required) — full or partial location name, case-insensitive

**Example**: `GET /location/search?name=lekki`

**Notes**:
- Exact name matches (case/whitespace-insensitive) are served from a Redis cache — O(1), and consistent across all horizontally-scaled server instances since the cache is Redis, not per-process memory. Cache entries are written on location create and invalidated on any update to that location (pitch condition, opening hours, pricing); a 1-hour TTL is a safety net on top of that.
- If there's no exact cache/DB hit, falls back to a prefix search against an indexed, lowercased copy of `name` (`nameLower`) — index-backed, not a full collection scan, but not O(1). Capped to 10 results.
- Only `ACTIVE` locations (or locations with no `status` set) are returned.

**Success Response** `200 OK`:
```json
{
  "exact": true,
  "cached": true,
  "results": [ { ...locationDocument } ]
}
```
- `exact: false` means the results (if any) came from the partial/prefix fallback rather than an exact match.

**Error Responses**:
- `400` — `name` query parameter missing or blank

---

### GET /location
Get the current user's own location record.

**Auth required**: Yes (JWT cookie)

**Success Response** `200 OK`:
```json
{
  "locationInfo": { ...locationDocument },
  "address": "123 Sports Ave",
  "coordinates": [3.42158, 6.45306]
}
```

---

### GET /location/matches/:locationId
Get all matches played at a specific location. Owner only.

**Auth required**: Yes (JWT cookie + `IsOwnerGuard`)

**Path Parameters**:
- `locationId` — location ID

**Success Response** `200 OK`: Array of match documents for that location, each with `teamOne`, `teamTwo`, scores, `status`, `sequence`, `winner`, `isStarted` (deprecated) and `session`.

---

### GET /location/:locationId/availability?month=YYYY-MM
A month of the pitch's **busy times**, for booking calendars (e.g. Create Tournament → Pitches). One call per month. Guest-readable: times only, no people.

**Query:** `month` — `YYYY-MM`, from last month up to 12 months ahead.

**Success Response** `200 OK`:
```json
{
  "locationId": "…", "month": "2026-12", "timeZone": "Africa/Lagos",
  "openingHour": "06:00", "closingHour": "23:00",
  "busy": [
    { "start": "2026-12-19T08:00:00.000Z", "end": "2026-12-19T10:00:00.000Z", "kind": "SESSION" },
    { "start": "2026-12-25T16:00:00.000Z", "end": "2026-12-25T21:00:00.000Z", "kind": "TOURNAMENT" },
    { "start": "2026-12-27T13:00:00.000Z", "end": "2026-12-27T15:00:00.000Z", "kind": "SESSION" }
  ]
}
```
- `busy` — everything holding the pitch at some point in the month, sorted by `start`. Times are UTC. `kind` is `SESSION` (any session not cancelled/refunded) or `TOURNAMENT` (a tournament that asked for or was given the pitch; one entry per held day). These are the same rules the server uses to refuse a clashing booking.
- `openingHour` / `closingHour` — the pitch's hours (`null` if not set). A closing hour earlier than the opening hour means open overnight; the same for both means open 24 hours.
- The server doesn't decide colours or clashes — **the app does**, from `busy`:
  1. **Put each busy time on its day in `timeZone` (Africa/Lagos), not the phone's time zone.** `2026-12-19T08:00:00.000Z` is 19 Dec, 9:00–… in Lagos. A busy time that crosses midnight (e.g. 22:00–01:00) belongs to both days.
  2. **Free:** no busy time that day. **Partly booked:** some busy time that day, but none overlapping the organiser's hours. **Clash:** a busy time overlaps the organiser's hours that day (`busyStart < theirEnd && busyEnd > theirStart`). Past days: before today in Lagos.
     Example: the organiser wants 9 AM–6 PM. 27 Dec has a session 2–4 PM → **clash** ("Sun 27 Dec clashes with a session 2–4 PM"). 19 Dec has 9–11 AM; with hours 12–6 PM → **partly booked**.
  3. The calendar is a preview: submitting still checks in the database and returns `409` naming any clash.
- Up to date within seconds of any change (a session booked, rescheduled, cancelled or deleted; a tournament submitted, declined, cancelled or finished; new opening hours). Cached for speed, so call it freely — e.g. on every month swipe.

**Organiser's own holds:** `&excludeTournament=<tournamentId>` leaves that tournament's holds out, so its approved days don't show as clashes while the organiser picks a replacement pitch. Only that tournament's organiser can use it (signed in; `403` otherwise). This call isn't cached.

**Error Responses**: `400` invalid pitch id, `month` or tournament id · `403` `excludeTournament` by someone other than its organiser · `404` unknown pitch.

---

## Owner Dashboard

All dashboard endpoints require `IsOwnerGuard`.

### GET /location/:locationId/dashboard
Get the full owner dashboard for a location (summary + recent data).

**Auth required**: Yes (JWT cookie + `IsOwnerGuard`)

**Path Parameters**:
- `locationId` — location ID

**Success Response** `200 OK`: Combined dashboard data.

---

### GET /location/:locationId/dashboard/summary
Get a brief summary of the location (photo, address, condition, hours).

**Auth required**: Yes (JWT cookie + `IsOwnerGuard`)

**Success Response** `200 OK`:
```json
{
  "pitchCondition": "Good",
  "pitchPhoto": "https://s3.amazonaws.com/...",
  "address": "123 Sports Ave",
  "openingHour": "08:00",
  "closingHour": "22:00"
}
```

---

### GET /location/:locationId/dashboard/last-matches
Get the most recent matches at this location.

**Auth required**: Yes (JWT cookie + `IsOwnerGuard`)

**Query Parameters**:
- `limit` (number, default: 5)
- `skip` (number, default: 0)

**Success Response** `200 OK`: Array of match documents.

---

### GET /location/:locationId/dashboard/visitors
Get the count of unique players who have visited this location.

**Auth required**: Yes (JWT cookie + `IsOwnerGuard`)

**Success Response** `200 OK`:
```json
{ "visitorCount": 152 }
```

---

### GET /location/:locationId/dashboard/upcoming-sessions
Get upcoming sessions scheduled at this location.

**Auth required**: Yes (JWT cookie + `IsOwnerGuard`)

**Query Parameters**:
- `limit` (number, default: 20)
- `skip` (number, default: 0)

**Success Response** `200 OK`: Array of session documents.

---

### GET /location/:locationId/dashboard/revenue
Get revenue earned at this location for all time periods in a single call. Only counts session payments with status `PAID`. Returns totals for this week, this month, and this year so the frontend can switch between them without refetching.

**Auth required**: Yes (JWT cookie + `IsOwnerGuard`)

**Path Parameters**:
- `locationId` — location ID

**Example**: `GET /location/507f.../dashboard/revenue`

**Success Response** `200 OK`:
```json
{
  "this_week":  { "total": 5000000,  "count": 3  },
  "this_month": { "total": 20000000, "count": 12 },
  "this_year":  { "total": 95000000, "count": 58 }
}
```

**Field Notes**:
- `total` — sum of paid session payments for the period, in **kobo** (the owner's `baseAmount`, i.e. what they actually received — commission, if any, is excluded)
- `count` — number of individual payments in that period
- Periods (Lagos time): `this_week` starts Sunday 00:00, `this_month` starts the 1st, `this_year` starts Jan 1st

---

### GET /location/:locationId/dashboard/users-chart
Get the number of unique users (members + captains) who played at this location, grouped by month and year. Used to render the bar chart on the owner dashboard.

**Auth required**: Yes (JWT cookie + `IsOwnerGuard`)

**Path Parameters**:
- `locationId` — location ID

**Success Response** `200 OK`:
```json
{
  "total": 25000,
  "data": [
    { "month": 1, "year": 2025, "count": 18 },
    { "month": 2, "year": 2025, "count": 65 },
    { "month": 3, "year": 2025, "count": 20 },
    { "month": 4, "year": 2025, "count": 20 },
    { "month": 5, "year": 2025, "count": 10 },
    { "month": 6, "year": 2025, "count": 22 }
  ]
}
```

**Field Notes**:
- `total` — sum of all `count` values across all months
- `month` — integer 1–12 (January = 1)
- `count` — unique users who participated in sessions at this location that month

---

### PATCH /location/:locationId/pitch-condition
Update the pitch condition for a location. Owner only.

**Auth required**: Yes (JWT cookie + `IsOwnerGuard`)

**Path Parameters**:
- `locationId` — location ID

**Request Body**:
```json
{ "pitchCondition": "good" }
```

**Field Notes**:
- `pitchCondition`: `"excellent"` | `"good"` | `"fair"` | `"poor"` | `"wet"` | `"under_maintenance"`

**Success Response** `200 OK`:
```json
{
  "message": "Pitch condition updated",
  "location": { "_id": "507f...", "name": "Arena Lagos", "pitchCondition": "good", ... }
}
```

**Error Responses**:
- `403` — not the owner of this location
- `404` — location not found

---

## Sessions

All session endpoints require authentication, except the guest-readable `GET`s marked below.

### Lock, shares and deputies
**Joining closes 20 minutes before kick-off** (the session *locks*), for every session, free or paid. The price is split between everyone who joined by then. Teams come later: **at kick-off, from the players who checked in** (see [Check-in and teams at kick-off](#check-in-and-teams-at-kick-off)).

- **A session can't be booked or moved to start less than 20 minutes from now** (`400 START_TOO_SOON`), since nobody could join it.
- **Lock time** = `startTime − 20 min`. Session views return `locked` (boolean) and `lockAt` (ISO time, `null` with no `startTime`). A join after it gets `400` with `details.code: "SESSION_LOCKED"`.
- **Too few for two teams** at lock (fewer than `2 × playersPerTeam`, e.g. 7 at 4-a-side) → the session is cancelled with `cancelReason: "NOT_ENOUGH_PLAYERS"`, anything paid is refunded, and every member gets a push + email (`SESSION_AUTO_CANCELLED`, `payload.reason: "NOT_ENOUGH_PLAYERS"`). This applies to free and monthly-pass sessions too.
- **Paid pot (POOL) not full at lock**: the pot opens as if it had filled up, and every member gets a push (`SESSION_LOCKED_SHARE`, `payload: { sessionId, share, startTime }`) with their **share** = the price ÷ the players in, rounded up to a whole naira, and the no-show rule. Example: ₦40,000 pitch, 15 joined → ₦2,667 each. The pot works as before: anyone can pay more or less; the share is a guide, shown as `pool.share`.
- **Paid no-shows don't play and aren't refunded.** Show `pool.noShowPolicy` as an agreement the player accepts before paying; the share push repeats it.
- **Deputies** are the first two players to join after the captain, in join order. They're never stored: if one leaves, the next joiner moves up. Session views return `deputies: [deputy1Id, deputy2Id]` (fewer if the session has fewer players).

**Who can do what**

| Action | Captain | Deputies | Pitch owner | Other members |
|---|---|---|---|---|
| Send a broadcast (`POST /sessions/notify`), end (`POST /sessions/end`), pick and change referees | ✓ | ✓ | ✓ | — |
| Tick a player in or out (`PUT`/`DELETE /sessions/:id/check-in/:userId`) | ✓ | ✓ | ✓ | — |
| Make teams early (`POST /sets/create`, from the lock until kick-off) | ✓ | ✓ | — | — |
| Make teams from kick-off (the retry button) | ✓ | ✓ | — | ✓ |
| Delete, cancel, reschedule | ✓ | — | ✓ | — |

**Covering the gap.** If the pot still isn't full near kick-off (someone didn't pay their share), people are asked to cover what's left, in order. Covering it is an ordinary pot payment (`POST /wallet/session/:sessionId/pay`). Each person is asked once per step, and nobody is asked once the pot fills.

| When (kick-off T) | Who is asked |
|---|---|
| T−20 | Everyone: "your share is ₦2,667" (`SESSION_LOCKED_SHARE`) |
| T−5 | The **captain** (`SESSION_GAP_CAPTAIN`) |
| T | **Deputy 1** (`SESSION_GAP_DEPUTY`); the captain is reminded |
| T+5 | **Deputy 2** (`SESSION_GAP_DEPUTY`) |
| T+7 / T+10 | The existing at-risk warning, then cancel and refund everyone (below) |

All of these are push only, with `payload: { sessionId, startTime }`. The amount short is in the message.

**For the app**: show a countdown to `lockAt` while joining is open, then "Joining closed" when `locked` is true. Show the share from `pool.share`. Show a "Deputy" badge on the members in `deputies`, and the End / Broadcast / Referee buttons to them too.

### Check-in and teams at kick-off
**Only players who checked in get a team**, and teams are made **at kick-off** (Session Testing, Fix 2). A paid session must be paid in full first (the pot is full); once it is, everyone in the session counts as paid, including anyone the captain covered.

| When (kick-off T) | What happens |
|---|---|
| T−30 to the end | Check-in is open: a player taps "I'm here" within 300 m of the pitch, or the captain or a deputy ticks them |
| T−20 to T | The captain or a deputy can tap "Make teams" early, from whoever has checked in |
| T | Teams are made automatically from the checked-in players, if there are at least 2 teams' worth (and the pot is full). Otherwise they're made the moment enough check in, or the pot fills |
| After teams are made | A late check-in joins the last team while it's short. Once it's full, the next late arrival starts a new team at the back of the queue (winner-stays only; in round-robin the fixtures are fixed, so late arrivals only fill the short team) |

- Teams: as many full teams as there are checked-in players for (players ÷ `playersPerTeam`, rounded down; an older session with a `setNumber` makes at most that many). The players left over are **a team too**, still short (14 at 4-a-side → Teams 1–3 of 4 and Team 4 of 2), at the back of the queue. Full teams are dealt in check-in order; the last to arrive make up the short team. **Sessions have no subs or bench**: when the short team's game comes up, players from teams not in that game are [lent](#put-matchesmatchidlend) to it for that game.
- **Nobody checked in** (an app version without check-in): teams are made from everyone who joined, as before.
- **Too few checked in** at kick-off: nothing is cancelled. Teams wait until enough check in.
- A paid player who never checks in doesn't play and isn't refunded (`pool.noShowPolicy`).
- Session views return `checkedIn: [userId]`, in check-in order. Every change sends `session_update` with `reason: "checked_in"`; a late arrival joining the short team sends `reason: "teams_changed"`, and one starting a new team sends `reason: "team_added"`.

#### POST /sessions/:sessionId/check-in
"I'm here". **Auth**: a member of the session.

```json
{ "location": { "type": "Point", "coordinates": [3.4746, 6.4398] } }
```
- `location` — the phone's position, `[lng, lat]`. Must be within 300 m of the pitch (not checked for a pitch saved without a position).

**Success** `201`: `{ "message": "Checked in" | "Already checked in", "checkedIn": ["507f…", …] }`. Checking in twice is harmless.

**Errors**: `400 CHECK_IN_NOT_OPEN` (more than 30 min before kick-off, or the session has ended) · `400 TOO_FAR` (`details: { distanceMeters, radiusMeters: 300 }`) · `400` session no longer open · `403` not a member.

#### PUT /sessions/:sessionId/check-in/:userId · DELETE /sessions/:sessionId/check-in/:userId
The captain, a deputy or the pitch owner ticks a member in (`PUT`, same window as above) or takes a check-in back (`DELETE`). Taking it back doesn't move a player who is already in a team. **Success**: `{ "message", "checkedIn": [...] }`. **Errors**: `403` not the captain, a deputy or the owner · `400` that player isn't in the session · `400 CHECK_IN_NOT_OPEN`.

### How sessions end on their own
A job runs every minute so no session is left hanging. **Players are never removed from a session by it**; only the session's state changes.

| When | What happens |
|---|---|
| **20 min before kick-off** (the lock) | Too few for two teams → cancelled (`cancelReason: "NOT_ENOUGH_PLAYERS"`) and refunded. Otherwise a paid pot opens and everyone gets their share. See [Lock, shares and deputies](#lock-shares-and-deputies) |
| **Kick-off** | Teams are made from the checked-in players, once the session is paid (or free) and at least 2 teams' worth have checked in. See [Check-in and teams at kick-off](#check-in-and-teams-at-kick-off) |
| A **paid** session isn't ready **7 min after kick-off** (never filled, or not fully paid) | Every member gets a push + email: "…will be cancelled in 3 minutes because it isn't fully paid. Pay now to keep it." (`SESSION_AT_RISK`) |
| Still not ready **10 min after kick-off** | Cancelled: `status: "CANCELLED"`, `cancelReason: "NOT_READY"`. Every payment is refunded (same as a manual cancel; a payment landing afterwards is refunded too). Every member gets a push + email (`SESSION_AUTO_CANCELLED`). A payment that completes in the same instant wins: the session isn't cancelled |
| **30 min after the end time** (`stopTime`) and nobody tapped End | Marked over, exactly as `POST /sessions/end` does (`status: "COMPLETED"`, `finished: true`) |
| A session **started but never given a date** for **24 hours** | Cancelled: `cancelReason: "NEVER_CONFIGURED"` (no money is ever involved) |

**Free and monthly-pass sessions are only auto-cancelled at the lock**, when there are too few for two teams; otherwise they're just closed out after the end time. The session stream sends `cancelled` for automatic cancels too, so open screens update.

### Upcoming, live and past sessions (`?when=` and `phase`)
The session lists (`GET /sessions/all`, `GET /sessions/nearby-sessions`, `GET /sessions/by-location/:locationId`) take an optional `when` query parameter. **Leaving it out means `upcoming`**, so these lists never show sessions that have ended or been cancelled.

| `when` | Returns |
|---|---|
| `upcoming` *(default)* | Still open (not completed, cancelled or refunded) and `startTime` is in the future. These are the only sessions a player can join |
| `live` | Still open, `startTime` has passed and `stopTime` hasn't |
| `past` | `stopTime` has passed, or the session is completed, cancelled or refunded |
| `all` | Everything, any status or time |

Any other value returns `400`. It's worked out from the server clock, not from `finished`, so a session leaves `upcoming` at kick-off and leaves `live` at `stopTime`, without waiting for the 30-minute close-out above. A captain tapping End, or an auto-cancel, moves it to `past` straight away. Drafts with no `startTime` are in none of `upcoming`, `live` or `past`.

Every session in these lists, and `GET /sessions/:sessionId`, has a **`phase`** field: `"upcoming"`, `"live"`, `"ended"`, or `null` for a draft with no `startTime`. It uses the same rules at the moment of the response. Use it for badges ("Live now") instead of comparing times on the phone, whose clock may be wrong. On `nearby-sessions` it's on each match's `session`.

### GET /sessions/nearby-sessions
Find active sessions near a coordinate.

**Auth required**: Optional — signed out gets the guest view (see [Guest access](#guest-access-signed-out)); signed in gets the full response below.

**Query Parameters**:
- `lng` (number) — longitude
- `lat` (number) — latitude
- `when` (optional, default `upcoming`) — `upcoming`, `live`, `past` or `all`. See [Upcoming, live and past sessions](#upcoming-live-and-past-sessions-when-and-phase)

**Success Response** `200 OK`: Array of match objects with populated session and location data. Each `session` has a `phase`.

---

### GET /sessions/by-location/:locationId?date=YYYY-MM-DD
Get all sessions at a specific location on a given date, sorted by start time ascending. Used to power the match schedule calendar (frontend sends the selected date, gets back that day's sessions).

**Auth required**: Optional — signed out gets the guest view (see [Guest access](#guest-access-signed-out)); signed in gets the full response below.

**Path Parameters**:
- `locationId` — the location ID

**Query Parameters**:
- `date` *(required)* — date in `YYYY-MM-DD` format (e.g. `2026-04-08`). This is a **Lagos calendar day**: sessions starting 00:00–23:59 Lagos time. A session is listed under the day it starts, so a 01:00 game in an overnight window shows under the next day.
- `when` (optional, default `upcoming`) — `upcoming`, `live`, `past` or `all`. See [Upcoming, live and past sessions](#upcoming-live-and-past-sessions-when-and-phase). For the whole day's schedule, including games already played, pass `when=all`.

**Success Response** `200 OK`:
```json
[
  {
    "_id": "507f...",
    "location": { "_id": "507f...", "name": "Arena Lagos", "address": "..." },
    "captain": { "_id": "507f...", "firstName": "Emeka", "nickname": "Striker9" },
    "members": [ ... ],
    "startTime": "2026-04-08T10:00:00.000Z",
    "stopTime": "2026-04-08T12:00:00.000Z",
    "matchType": "friendly",
    "isFull": false,
    "finished": false,
    "phase": "upcoming"
  }
]
```

**Notes**:
- Returns an empty array `[]` if no sessions match for that location on that date

---

### GET /sessions/all
Get sessions, newest first, paginated. By default only upcoming sessions (still open, not kicked off yet).

**Auth required**: Optional — signed out gets the guest view (see [Guest access](#guest-access-signed-out)); signed in gets the full response below.

**Query Parameters**:
- `page` (number, default: 1)
- `limit` (number, default: 6)
- `when` (optional, default `upcoming`) — `upcoming`, `live`, `past` or `all`. See [Upcoming, live and past sessions](#upcoming-live-and-past-sessions-when-and-phase). `pagination.total` counts the same set

**Success Response** `200 OK`:
```json
{
  "sessions": [ ...sessionDocuments ],   // each with "phase"
  "pagination": { "page": 1, "limit": 6, "total": 30, "totalPages": 5 }
}
```

---

### POST /sessions/start
Start a new session at a location. The calling user becomes the captain. Requires the user's email to be verified — **KYC/document verification is not required for players**.

**Auth required**: Yes (JWT cookie)

**Request Body**:
```json
{ "locationId": "507f1f77bcf86cd799439013" }
```

**Success Response** `201 Created`: The created session document.

**Error Responses**:
- `403` — email not verified
- `404` — user or location not found

---

### POST /sessions/create/:sessionId
Configure a session that was started. Only the session captain can call this.

**Auth required**: Yes (JWT cookie)

**Path Parameters**:
- `sessionId` — session ID returned from `POST /sessions/start`

**Request Body**:
```json
{
  "maxPlayers": 24,
  "playersPerTeam": 4,
  "timeDuration": 120,
  "minsPerSet": 30,
  "startTime": "2025-11-10T14:00:00.000Z",
  "winningDecider": "penalties",
  "rotationFormat": "winner_stays"
}
```

**Notes**:
- **No number of teams** (Session Testing, Fix 1). The captain sets `playersPerTeam` and `maxPlayers`, the most players allowed (e.g. 24, so the pitch isn't overrun). People join until the lock, and at kick-off the app makes as many full teams as the checked-in players fill: 15 at 4-a-side = 3 full teams + a short Team 4 of 3, 23 = 5 full teams + a short Team 6 of 3.
- `maxPlayers` (required) — whole number, at least 2 teams' worth (`2 × playersPerTeam`). `maxNumber` = `maxPlayers`. Missing → `400 MAX_PLAYERS_REQUIRED`; too small → `400 MAX_PLAYERS_TOO_FEW` (`details.minPlayers`, e.g. 8 at 4-a-side).
- `setNumber` (older apps only, optional) — a fixed number of teams. Sent without `maxPlayers`, the limit is `setNumber × playersPerTeam` as before, and teams are made up to `setNumber`. New apps should drop it. Saved as `0` when not sent.
- `minsPerSet` is the length of **one game**.
- `rotationFormat` (optional, default `winner_stays`) — who plays next once a game ends:
  - `winner_stays` — played **in team order**: Team 1 vs Team 2, the winner plays Team 3, that winner plays Team 4, and so on. The winner stays on and the loser goes to the back of the queue. Never shuffled.
  - `round_robin` — every team plays every other team in a fixed order, repeating until `stopTime`.
- `winningDecider` (required) — how a **drawn** game is settled under `winner_stays`. Ignored for `round_robin`, where draws stay draws:
  - `penalties` — the end-match request must say who won the shootout.
  - `both_off` — both teams leave and the next two in the queue come on. With 3 teams, the team that stayed on leaves and the team that just came on plays the waiting team. With 2 teams they play again.
- Any other value for either field returns `400`.
- Returns `409` if the time slot overlaps another session at the same pitch. Sessions at other pitches, and cancelled or refunded sessions, don't block the slot. Back-to-back sessions (one ends at 11:00, the next starts at 11:00) are fine. The check and the save happen as one atomic step per pitch, so if two captains book the same slot at the same moment, exactly one succeeds and the other gets this `409`.
- Also `409` ("This pitch is booked for a tournament (…) at that time") if a tournament holds the pitch then — from the organiser's submit until the tournament ends, approved or still waiting for the owner. A draft or cancelled tournament doesn't block. Same atomic step, so a session and a tournament booking the same slot at once can't both win.
- Returns `400` with `details.code: "START_TOO_SOON"` if `startTime` is less than 20 minutes from now (or in the past). Joining closes 20 minutes before kick-off (the [lock](#lock-shares-and-deputies)), so a sooner game could never be joined.
- Returns `400` if the session doesn't fit inside the location's `openingHour`–`closingHour` window (Lagos time). Sessions can cross midnight when the pitch is open overnight or 24 hours.
- `paymentRequired`, `paymentMode`, `paymentTarget` and `paymentAmount` are automatically derived from the location's `tier` and `pricingOption` — no need to pass them manually
- For `hourly` pricing, `timeDuration` must be in full-hour blocks only (`60`, `120`, `180`, ...)
- Hourly sessions are **pooled** (`paymentMode: "POOL"`): `paymentTarget = pricePerHour × (timeDuration / 60)` is the total the whole session pays; `paymentAmount` is `0`
- **Monthly** pitches: there's **no session bill** (`paymentRequired: false`, `paymentStatus: "COMPLETED"`). The session gets `requiresPass: true` and `pricingOption: "monthly"`, a snapshot that never changes even if the pitch's pricing does later. The captain plays too, so they need a [monthly pass](#monthly-passes) covering `startTime`. Otherwise `402` `PASS_REQUIRED` (same body as join, below), and the session isn't configured. Their pass is recorded in `passHolders`
- Returns `400` for a paid hourly location whose owner hasn't set `pricePerHour` yet

**Success Response** `200 OK`: Updated session document.

---

### POST /sessions/join/:sessionId
Join an existing session as a member.

**Auth required**: Yes (JWT cookie)

**Path Parameters**:
- `sessionId` — session ID

**Success Response** `200 OK`:
```json
{
  "message": "User successfully joined session",
  "session": { ...sessionDocument }
}
```

**Notes**:
- **Only until 20 minutes before kick-off** (the [lock](#lock-shares-and-deputies)). A session can be joined only while it's still open (not completed, cancelled or refunded) and its `startTime` is more than 20 minutes away. This is checked in the same database write as the free spot, so a cancel or the lock landing at the same moment can't let a player in.
- **Players racing for the last spot are safe.** A player is only added if there's still room, checked in the same database write. If several tap Join at once, exactly enough get in and the rest get `400 Session is full`. Only the join that takes the last spot sets `isFull` and starts what happens next (below), so it runs once.
- **Monthly pitch** (`requiresPass: true`): the player needs a [monthly pass](#monthly-passes) for this pitch covering the session's `startTime`. The pass used is recorded on the session (`passHolders: [{ userId, passId }]`) and never recomputed. Without one:
  ```json
  {
    "statusCode": 402,
    "message": "You need a monthly pass for this pitch to join",
    "details": {
      "code": "PASS_REQUIRED",
      "sessionId": "…",
      "pass": {
        "locationId": "…",
        "salesPaused": false,
        "price": { "baseAmount": 2000000, "commissionPercentage": 15, "commissionAmount": 300000, "processingFee": 10000, "amount": 2310000 },
        "walletPrice": { "baseAmount": 2000000, "commissionPercentage": 15, "commissionAmount": 300000, "processingFee": 0, "amount": 2300000 },
        "provider": "paystack"
      }
    }
  }
  ```
  `price` (through Paystack) and `walletPrice` are `null` (and the message says so) when the pitch isn't selling passes right now. To offer "Buy pass & join", call `POST /location/:locationId/monthly-pass/checkout` with `{ "holdSessionId": "<this session>", "method": "WALLET" | "PROVIDER" }`. From the wallet they're added at once; by card their spot is held while they pay (30 min) and they're added automatically once the payment is confirmed.
- **Held spots count as taken.** Spots held for players buying a pass to join (`passHolds`) count toward `maxNumber` until they expire, so another player can be told `Session is full` while there are still fewer members than `maxNumber`.
- Filling a session doesn't make its teams: they're made at kick-off from the players who check in. See [Check-in and teams at kick-off](#check-in-and-teams-at-kick-off).
- If this join fills the session (`members.length === maxNumber`) **and** `paymentRequired` is true, payment opens:
  - **POOL** (hourly): the pot opens (`paymentStatus: "PENDING"`). No per-player payment records are created — members contribute through `POST /wallet/session/:sessionId/pay` with an `amount`. A pot that's already open or full is not reopened if the session fills again after someone leaves.
  - **PER_PERSON** (sessions created before pooling): a payment record is created for every member at the session's own `paymentAmount`

**Error Responses**:
- `400` `Session is full` — including when another player took the last spot at the same moment, or the remaining spots are held for players buying a pass
- `400` `details.code: "SESSION_LOCKED"` — joining closed 20 minutes before kick-off
- `400` `Session has already started` — kick-off has passed
- `400` `Session is no longer open` — completed, cancelled or refunded
- `400` `Session has not been configured yet` — no `maxNumber` or `startTime` yet
- `402` `details.code: "PASS_REQUIRED"` — monthly pitch and no pass covering this session (see above)
- `409` — user is already in this session

---

### GET /sessions/my-current
The calling user's current or next session: the earliest session they're a member of that is still open and hasn't ended (`stopTime` in the future), or a draft they started and haven't given a date yet. Returns the full session document (same shape as `GET /sessions/:sessionId`) or `null`.

This is worked out from the sessions themselves, so it's right when a player is in several sessions and never points at a game that's over. The `currentSession` field on the user profile is still filled in, but don't rely on it.

**Auth required**: Yes (JWT cookie)

**Success Response** `200 OK`: Full session document (see `GET /sessions/:sessionId`) or `null`.

---

### GET /sessions/:sessionId
Get a session with its members populated. If the session requires payment, each member includes a `paymentStatus` field for the paid/unpaid badge. Also has `phase` (`upcoming`, `live`, `ended` or `null`; see [Upcoming, live and past sessions](#upcoming-live-and-past-sessions-when-and-phase)), and `locked`, `lockAt` and `deputies` (see [Lock, shares and deputies](#lock-shares-and-deputies)). `GET /sessions/all` and `GET /sessions/by-location/:locationId` return the same three fields.

**Auth required**: Optional — signed out gets the guest view (see [Guest access](#guest-access-signed-out)); signed in gets the full response below.

**Success Response** `200 OK`:
```json
{
  "_id": "507f...",
  "paymentRequired": true,
  "members": [
    {
      "_id": "507f...",
      "firstName": "Emeka",
      "lastName": "Obi",
      "nickname": "Striker9",
      "avatar": "https://...",
      "paymentStatus": "PAID"
    },
    {
      "_id": "507f...",
      "firstName": "Tunde",
      "lastName": "Adewale",
      "nickname": "TundeDF",
      "avatar": null,
      "paymentStatus": "PENDING"
    }
  ]
}
```

**`paymentStatus` values per member**:
| Value | Meaning |
|---|---|
| `PAID` | Member has paid |
| `PENDING` | Payment initialized but not yet completed |
| `FAILED` | Payment attempt failed |
| `REFUNDED` | Payment was refunded |
| `EXPIRED` | POOL only: the member started a checkout but didn't finish it in time; nothing was charged |
| `NOT_REQUIRED` | Session is free — no payment needed |

**POOL sessions**: members don't each owe a fixed amount, so this badge means "has this member contributed". `PAID` = they have at least one confirmed contribution (top-ups don't change it). A member who hasn't contributed shows `PENDING`, which in a pool does **not** mean they owe anything — the pot can be covered by others. For amounts and progress, use the `pool` block from `GET /wallet/session/:sessionId/payment-status` or the payment stream.

---

### GET /sessions/:sessionId/stream (SSE)
Live session screen: who's in, and where each member is with paying. Use this instead of refreshing — see the [SSE guide](#real-time-updates-sse--frontend-guide) for connecting, reconnecting and closing.

**Auth required**: Yes (JWT cookie). Only the session's members, the pitch owner or a super-admin — anyone else gets `403` (`404` if the session doesn't exist) before the stream opens.

**Headers**: `Accept: text/event-stream`

**Messages**:
- On connect: `{ "type": "session_snapshot", "snapshot": { ... }, "timestamp": ... }`
- On every change: `{ "type": "session_update", "reason": "...", "snapshot": { ... }, "timestamp": ... }`
- Every 30s: `{ "type": "heartbeat", "timestamp": ... }`

`snapshot` is always the **whole** state, never just the change:
```json
{
  "sessionId": "6ae5260316e150bb90f48164",
  "maxNumber": 10,
  "isFull": true,
  "status": "OPEN",
  "paymentRequired": true,
  "paymentMode": "PER_PERSON",
  "paymentStatus": "PENDING",
  "paymentDeadline": "2026-10-31T23:25:56.100Z",
  "members": [
    { "userId": "6a872d0906211ff934181a3e", "name": "test_player_6", "payment": "PAID" },
    { "userId": "6a872d0806211ff934181a36", "name": "test_player_2", "payment": "COVERED" },
    { "userId": "6a872d0906211ff934181a40", "name": "test_player_7", "payment": "PENDING" }
  ],
  "paidCount": 1,
  "owingCount": 1,
  "coveredCount": 1,
  "pool": null
}
```

Each member's `payment`:
| Value | Meaning |
|---|---|
| `PAID` | Their bill is paid. In a pool session: they've put money in the pot. |
| `PENDING` | They still owe their bill (per-person sessions only). |
| `COVERED` | Joined with a monthly pass (from the session's `passHolders`, recorded at join). Every member of a monthly-pitch session shows this. |
| `REFUND_PENDING` | Their money is on its way back. |
| `REFUNDED` | Their money has been returned. |
| `null` | Nothing to pay: a free session, the session isn't full yet (bills go out when it fills), or a pool member who hasn't put money in. |

`paidCount` / `owingCount` / `coveredCount` count members with `PAID` / `PENDING` / `COVERED`. `pool` is the pool snapshot (target, paid, remaining, contributors — same as the payment stream) for pool sessions with payment, otherwise `null`.

`reason` is one of:
| Reason | When |
|---|---|
| `joined` | A player joined |
| `member_left` | A player left |
| `billing_opened` | The session filled and bills went out (never sent for monthly-pitch sessions, which have no bill) |
| `paid` | A payment was confirmed by Paystack |
| `refund_requested` / `refunded` | A refund was started / returned the money |
| `checked_in` | A player checked in, was ticked in, or had a check-in taken back (`checkedIn` on the session view) |
| `teams_ready` | The teams were made — load them with `GET /sets/:sessionId` |
| `teams_changed` | A late arrival joined the short team — reload `GET /sets/:sessionId` |
| `team_added` | A late arrival started a new team at the back of the queue — reload `GET /sets/:sessionId` |
| `cancelled` | The session was cancelled |
| `pool_opened`, `reserved`, `reservation_released`, `recomputed` | Pool sessions: the pot opened, a checkout is holding part of it, a hold ran out, or the pot was recounted |

---

### GET /sessions/members/:sessionId
Get the member list for a session (nickname only).

**Auth required**: Yes (JWT cookie)

**Success Response** `200 OK`: Session with members array.

---

### DELETE /sessions/leave/:sessionId
Leave a session. If you've already paid for this session (and it hasn't started yet), a Paystack refund is requested automatically before you're removed — you can't leave with an outstanding paid-and-not-refunded session. If the refund can't even be requested (Paystack call fails), the leave is blocked entirely so you don't lose your spot and your money at the same time.

**POOL sessions** (hourly):
- **Pot not yet full**: all of the leaving player's contributions are refunded (same blocking rule — if a refund can't be requested, the leave fails with `500`), and `remaining` goes back up for everyone. Any checkout they had in progress is settled first.
- **Pot already full**: the player can leave, but gets **no refund** — their contribution stays in the pot. Show this clearly in the leave confirmation.

Note: a successful leave only means the refund was *requested* — Paystack refunds are asynchronous and can take up to 10 business days to settle (see `POST /sessions/cancel/:sessionId` and the Webhooks section for how refund completion is tracked).

**Auth required**: Yes (JWT cookie)

**Success Response** `200 OK`:
```json
{
  "message": "User successfully left session",
  "session": { ...updatedSessionDocument }
}
```

**Error Responses**:
- `500` — refund could not be requested; you remain in the session

---

### POST /sessions/end/:sessionId
End a session. Clears all member `currentSession` references and marks location as available.

**Auth required**: Yes (JWT cookie)

**Authorization**: The session captain, their [deputies](#lock-shares-and-deputies) or the location owner.

**Success Response** `200 OK`:
```json
{ "message": "Session ended successfully", "session": { ...sessionDocument } }
```

**Error Responses**:
- `403` — caller is not the captain, a deputy or the location owner

---

### DELETE /sessions/delete/:sessionId
Delete a session entirely.

**Auth required**: Yes (JWT cookie)

**Authorization**: Only the session captain or the location owner can delete a session (not the deputies).

**Success Response** `200 OK`:
```json
{ "message": "Session deleted successfully" }
```

**Error Responses**:
- `403` — caller is neither the captain nor the location owner
- `400` — session has paid members whose refunds have not cleared; cancel first and wait for refunds to settle

---

### POST /sessions/cancel/:sessionId
Cancel a session and automatically request Paystack refunds for every member who has paid. The session moves to `CANCELLED` immediately; it only moves to `REFUNDED` once every refund's `refund.processed` webhook arrives from Paystack (this can take up to 10 business days).

**Auth required**: Yes (JWT cookie)

**Authorization**: Only the session captain or the location owner can cancel a session (not the deputies).

**Success Response** `200 OK`:
```json
{
  "message": "Session cancelled — refunds have been requested and will settle over the next few days",
  "session": { ...sessionDocument },
  "refunds": {
    "allInitiated": true,
    "totalPaid": 3,
    "results": [
      { "paymentId": "...", "userId": "...", "success": true }
    ]
  }
}
```

**Notes**:
- If no members have paid (`totalPaid: 0`), message is `"Session cancelled"` with no refund info.
- If some refund requests fail (`allInitiated: false`), those members need manual follow-up — the session is still marked `CANCELLED`.
- A session already in `CANCELLED` or `REFUNDED` status returns `400`.
- Completed sessions (`finished: true`) cannot be cancelled.

**Error Responses**:
- `403` — caller is neither the captain nor the location owner
- `400` — session is already cancelled, refunded, or completed

---

### PATCH /sessions/reschedule/:sessionId
Reschedule a session to a new time.

**Auth required**: Yes (JWT cookie)

**Authorization**: Only the session captain or the location owner can reschedule a session (not the deputies).

**Path Parameters**:
- `sessionId` — session ID

**Request Body**:
```json
{
  "startTime": "2025-11-12T16:00:00.000Z",
  "timeDuration": 120
}
```

**Success Response** `200 OK`:
```json
{ "message": "Session rescheduled successfully", "session": { ...sessionDocument } }
```

The pitch owner is told: a `SESSION_RESCHEDULED` push / in-app notification, and an email showing the old and new time (Lagos), who moved it, and the session's details. Sending them never fails the reschedule.

**Error Responses**:
- `403` — caller is neither the captain nor the location owner
- `409` — overlaps with another session, or a tournament holding the pitch, at the same pitch (same rules as configuring a session: other pitches and cancelled/refunded sessions don't count, and the session's own current slot doesn't block it). Concurrent reschedules into the same slot are atomic: one wins, the rest get `409`.
- `409` — payment has already started for this session and the new duration would change the price (or would switch an older per-player session to pooled). Payment terms are frozen once payment opens: reschedule to the same duration, or cancel and create a new session. Rescheduling to the same duration keeps all payment state untouched.
- `400` `details.code: "START_TOO_SOON"` — the new `startTime` is less than 20 minutes from now (or in the past)
- `400` — new time doesn't fit inside the location's operating hours (Lagos time; crossing midnight is fine for overnight or 24-hour pitches)

---

### POST /sessions/notify/:sessionId
Send a free-text push notification to every member of a session (e.g. "pitch closed today due to rain").

**Auth required**: Yes (JWT cookie)

**Authorization**: The session captain, their [deputies](#lock-shares-and-deputies) or the location owner.

**Path Parameters**:
- `sessionId` — session ID

**Request Body**:
```json
{
  "title": "Pitch closed today",
  "body": "Due to heavy rain, today's session is cancelled. Sorry for the inconvenience!"
}
```

**Success Response** `200 OK`:
```json
{ "message": "Broadcast sent to all session members" }
```

**Notes**:
- Push only — not sent by email (same-day logistics messages are time-sensitive; email is too slow).
- Rate-limited to one broadcast per session every 5 minutes.

**Error Responses**:
- `403` — caller is not the captain, a deputy or the location owner
- `404` — session not found
- `429` — a broadcast was already sent for this session recently

---

## Sets

Sets (teams) are made **automatically at kick-off from the players who checked in**, for every kind of session (free, paid once the pot is full, monthly-pitch). See [Check-in and teams at kick-off](#check-in-and-teams-at-kick-off). The job runs every minute, and a check-in or a payment after kick-off also makes them straight away. The captain or a deputy can make them early with `POST /sets/create/:sessionId`, from the lock (T−20) on.

**Waiting for the teams** at kick-off:
1. Show a brief "Finalizing teams..." state while the session stream (`GET /sessions/:sessionId/stream`) is open.
2. When a `session_update` with `reason: "teams_ready"` arrives, load `GET /sets/:sessionId` and show the teams. No polling.
3. If it hasn't arrived after **~5 seconds**, call `GET /sets/:sessionId` once (the event may have been missed during a reconnect). Still empty → show a "Taking longer than expected" state with a **manual retry** button that calls `POST /sets/create/:sessionId` — this is the same endpoint auto-allocation uses internally, so retrying is safe and won't create duplicates (see error responses below).

### POST /sets/create/:sessionId
"Make teams". Teams come from the checked-in players (everyone who joined, if nobody checked in): as many full teams as there are players for — players ÷ `playersPerTeam`, rounded down (at most `setNumber` for an older session that has one), at least 2 — dealt in check-in order. The players left over are one more team, still short, at the back of the queue (no bench). Example: 15 checked in at 4-a-side → 3 teams of 4 and Team 4 of 3. At least 2 **full** teams are needed.

**Auth required**: Yes (JWT cookie). From the lock (T−20) until kick-off: the captain or a deputy. From kick-off: any member (the retry button).

**Path Parameters**:
- `sessionId` — session ID

**Success Response** `201 Created`:
```json
{
  "message": "Sets created successfully",
  "sets": [ { "_id": "507f...", "session": "507f...", "name": "Team 1", "players": [...] }, ... ],
  "bench": []
}
```
- `bench` — kept for older apps; normally empty. Only an older session at its `setNumber` limit can leave players without a team.

**Error Responses**:
- `403` — caller is not a member of this session, or it's before kick-off and the caller isn't the captain or a deputy
- `402` — the session requires payment and isn't fully paid yet. Teams are made once it is (the pot is full, or every member has paid), the same as the automatic path
- `400` — sets already exist for this session (safe to ignore when retrying — just call `GET /sets/:sessionId` instead), or the session has no team size
- `400` `details.code: "TEAMS_NOT_YET"` — before the lock (20 min before kick-off)
- `400` `details.code: "NOT_ENOUGH_PLAYERS"` — fewer than two full teams' worth of checked-in players
- `404` — session not found

---

### GET /sets/:sessionId
Get all sets for a session. Returns `[]` if sets haven't been allocated yet — this is the response to poll on (see the pattern above), not an error.

**Auth required**: Yes (JWT cookie)

**Success Response** `200 OK`: Array of set documents for that session.

---

### GET /sets/team/:setId
Get a single team (set) by ID with its `players` fully populated. Use this when the user clicks on a team to see its members.

**Auth required**: Yes (JWT cookie)

**Path Parameters**:
- `setId` — the set/team ID

**Success Response** `200 OK`:
```json
{
  "_id": "507f...",
  "session": "507f...",
  "name": "Team 1",
  "players": [
    { "_id": "507f...", "firstName": "John", "lastName": "Doe", "nickname": "johndoe", "avatar": "https://..." },
    { "_id": "507f...", "firstName": "Jane", "lastName": "Smith", "nickname": "janesmith", "avatar": "https://..." }
  ]
}
```

**Error Responses**:
- `404` — set not found

---

### GET /sets
Get all sets in the system.

**Auth required**: Yes (JWT cookie)

**Success Response** `200 OK`: Array of all set documents.

---

## Matches

### Who can record a match
Start, end, score changes and goal scorers are recorded by:
- **The match's referee**, when it has one (`referee` on the match). On their own phone, that's the referee's own login. In Referee mode on a captain's phone, it's that captain's login (`deviceOwner`).
- **Either playing team**, when it has no referee. The score is kept so rotation knows the winner, but goal scorers are rejected and the result is `UNOFFICIAL` — it never counts toward stats.

The pitch owner has no recording power of their own. They can assign referees, and can be put on the referee list like anyone else. See the **Referees** section for the roster and assignment endpoints.

### Recording safely on a bad network
Pitch-side network is unreliable, so every score change is built to be retried without counting twice.

**`scoreVersion`** — a number on the match that goes up by 1 on every goal and every undo, and on nothing else. Every goal, undo and end request sends `expectedScoreVersion`: the version the recorder's screen showed when they tapped. If the match has moved on since then, the server refuses with **`409`** and puts the current score in `details`:
```json
{
  "statusCode": 409,
  "message": "The score changed since your screen loaded — showing the latest score",
  "details": { "scoreVersion": 3, "teamOneScore": 2, "teamTwoScore": 1 }
}
```
This catches a duplicate whatever caused it: a retry after a lost response, a new tap after the app was refreshed on an old screen, or two phones recording the same goal (possible when a match has no referee and both teams run the scoreboard).

**`eventId`** — a random id (8–64 characters, a UUID is ideal) the app creates **once per tap**. If a request arrives with an `eventId` the match has already applied, the server answers **`200`** with the current match and changes nothing — so a plain retry gets a clean success instead of a `409`.

**What the app must do:**
1. When the recorder taps, create the `eventId` and save the tap (with its `eventId` and `expectedScoreVersion`) to the phone's storage **before** sending. Keep it until the server answers `200`, `400` or `409`, and resend it on app restart.
2. Send queued taps **one at a time, in order**. Each `200` returns the match with its new `scoreVersion`; the next tap uses that.
3. Show queued taps on screen straight away ("Goal — Ada · sending…") so nobody taps again thinking it didn't register.
4. Send `end` only once the queue is empty.
5. On `409`, or after reconnecting, reload `GET /matches/details/:matchId` and show the current score and `events`. The SSE stream may have missed updates while offline.

`start` and `end` are safe to repeat too: starting a live match returns it unchanged, and ending a match that already ended at the same `scoreVersion` returns the same result and the same next game.

The one thing this can't catch is a recorder who sees a goal already on screen and taps again on purpose — that is a real second goal as far as the server can tell. `events` (who recorded what, when), undo, and the review step for Referee-mode results cover it.

### POST /matches/matchup/:sessionId
Create **game 1** of a session. For `winner_stays` that's always Team 1 vs Team 2, with Team 3, Team 4, ... queued in order. Every later game is created automatically by `POST /matches/end/:matchId`, because who plays next depends on the result (see `rotationFormat` on session create). If the session requires payment, it must be fully paid first: every member has paid (PER_PERSON), or the pot is full (POOL — regardless of how many members contributed).

Any number of teams from 2 up works, including odd counts.

**Auth required**: Yes (JWT cookie). Only the session's members, the pitch owner or a super-admin.

**Success Response** `201 Created`: An array containing the one created match (an array so older app builds keep working). The match has `sequence: 1`, `status: "SCHEDULED"` and `waiting` (the queue of team ids not playing this game, front first).

**Error Responses**:
- `402 Payment Required` — session requires payment and isn't fully paid yet (some members unpaid, pot not full, or payment hasn't opened because the session never filled)
- `400 Bad Request` — teams already matched, or fewer than 2 teams
- `403 Forbidden` — caller isn't a member of the session, its pitch owner or a super-admin
- `404 Not Found` — session doesn't exist

---

### GET /matches/matchups/:sessionId
View every game of a session so far, ordered by `sequence`.

**Auth required**: Optional — signed out gets the guest view (see [Guest access](#guest-access-signed-out)); signed in gets the full response below.

**Success Response** `200 OK`: Array of match documents.

---

### POST /matches/start/:matchId
Start a match: `status` goes from `SCHEDULED` to `LIVE` and `startedAt` is set. If the match has a referee, they are re-checked for eligibility at kick-off. Only the person **recording this match** may call this — see *Who can record a match* above.

**Auth required**: Yes (JWT cookie, see *Who can record a match*)

**Success Response** `200 OK`: `{ "message": "Team 1 vs Team 2 is underway", "match": { ...updated match } }`. Starting a match that is already live returns it unchanged, so a retry is safe.

**Error Responses**:
- `400` — match has already finished, or the assigned referee is no longer eligible
- `403` — caller isn't allowed to record this match (see *Who can record a match*)
- `404` — match or session not found

---

### GET /matches/details/:matchId
Get full details of a match, including both teams with their players populated and all goal scorers.

**Auth required**: Optional — signed out gets the guest view (see [Guest access](#guest-access-signed-out)); signed in gets the full response below.

**Success Response** `200 OK`:
```json
{
  "_id": "507f1f77bcf86cd799439011",
  "teamOne": {
    "_id": "507f...",
    "name": "Team 1",
    "players": [
      { "_id": "507f...", "firstName": "John", "lastName": "Doe", "nickname": "johndoe", "position": "ST" }
    ]
  },
  "teamTwo": {
    "_id": "507f...",
    "name": "Team 2",
    "players": [
      { "_id": "507f...", "firstName": "Jane", "lastName": "Smith", "nickname": "janesmith", "position": "MF" }
    ]
  },
  "teamOneScore": 1,
  "teamTwoScore": 4,
  "isStarted": false,
  "status": "FINISHED",
  "sequence": 3,
  "waiting": ["507f..."],
  "startedAt": "2026-10-23T18:00:00.000Z",
  "endedAt": "2026-10-23T18:10:00.000Z",
  "winner": "507f...",
  "decidedBy": "NORMAL_TIME",
  "matchType": "friendly",
  "goalScorers": [
    { "player": { "_id": "507f...", "firstName": "John", "nickname": "johndoe" }, "team": "teamOne" },
    { "player": { "_id": "507f...", "firstName": "Jane", "nickname": "janesmith" }, "team": "teamTwo" }
  ]
}
```

**Match fields**:
- `status` — `SCHEDULED` → `LIVE` → `FINISHED`. Use this, not `isStarted`.
- `isStarted` — **deprecated**, kept equal to `status === "LIVE"` for older app builds. Note it can't tell a finished match from one that hasn't started.
- `sequence` — game number within the session (1, 2, 3…).
- `waiting` — team ids not playing this game, front of the queue first. Under `winner_stays`, `teamOne` is the team that stayed on and `teamTwo` the team that came on. Missing on matches created before rotation existed.
- `winner` — team id, or `null` for a draw that stayed a draw.
- `decidedBy` — `NORMAL_TIME`, `PENALTIES` or `DRAW`.
- `penaltyWinner` — `teamOne` / `teamTwo`, only when a draw was settled on penalties. Shootout goals never change the score or `goalScorers`.
- `referee` — the current referee's roster entry id (see **Referees**), or `null`.
- `refereeHistory` — every referee change: `{ referee, at, by }`. `referee: null` means it was removed.
- `resultStatus` — set at full time: `UNOFFICIAL`, `PENDING_CONFIRMATION`, `CONFIRMED` or `DISPUTED`. `CONFIRMED` and `PENDING_CONFIRMATION` count toward stats; a dispute takes a result back out.
- `reviewUntil` — `PENDING_CONFIRMATION` only: the end of the dispute window.
- `statsPostedAt` — when players' stats were written for this match.
- `scoreVersion` — see *Recording safely on a bad network*.
- `events` — every score change in order: `{ eventId, type: "GOAL" | "UNDO", team, scorer?, assistedBy?, undoes?, recordedByUser, referee, at }`. `undoes` is the `eventId` of the goal an undo cancelled.
- `confirmedBy` / `confirmedAt` — who confirmed or disputed a `PENDING_CONFIRMATION` result.
- `goalScorers[].assistedBy` — the assisting player, if any.
- `goalScorers[].eventId` — the `GOAL` event this came from.
- `goalScorers[].recordedBy` / `recordedAt` — the referee roster entry that recorded the goal.

**Error Responses**:
- `404` — match not found

---

### POST /matches/goal-scorer/:matchId
Record a goal **with its scorer** (one call per goal — it also adds 1 to the score, so don't call `increment-score` for the same goal). Only the match's **referee** may call this — a match with no referee never records goal scorers. See *Recording safely on a bad network* for `eventId` and `expectedScoreVersion`.

**Auth required**: Yes (JWT cookie, see *Who can record a match*)

**Request Body**:
```json
{
  "playerId": "507f1f77bcf86cd799439011",
  "team": "teamOne",
  "assistedBy": "507f1f77bcf86cd799439012",
  "eventId": "6f1c2a9e-1b7d-4c55-9a4e-2f0b8a3c7d11",
  "expectedScoreVersion": 2
}
```

**Field Notes**:
- `playerId` — the player who scored. Must be on `team`.
- `team` — `"teamOne"` or `"teamTwo"`.
- `assistedBy` (optional) — the player who assisted. Must be a teammate of the scorer, and not the scorer.
- `eventId`, `expectedScoreVersion` — required, see *Recording safely on a bad network*.

The `goalScorers` entry stores `assistedBy`, `eventId`, `recordedBy` (the referee roster entry) and `recordedAt`.

**Success Response** `200 OK`: Updated match document with full population (same structure as `GET /matches/details/:matchId`). Also `200`, with nothing changed, when this `eventId` was already applied.

**Error Responses**:
- `400` — match is not live; the match has no referee; the player isn't on the team named; or the assist isn't from a teammate
- `403` — caller isn't this match's referee
- `404` — match not found
- `409` — `expectedScoreVersion` is out of date; `details` has the current score

---

### POST /matches/end/:matchId
End a live match, record the result, and create the next game. Only the person **recording this match** may call this — see *Who can record a match* above.

The finished match gets a `resultStatus` from whoever was refereeing at full time: no referee → `UNOFFICIAL`; referee on their own phone → `CONFIRMED`; Referee mode on a captain's phone → `PENDING_CONFIRMATION` (see `POST /matches/:matchId/confirm`). The referee carries over to the next game if still eligible (their own team isn't coming on); otherwise the next game starts with no referee.

The next game follows the session's `rotationFormat` (see `POST /sessions/create/:sessionId`). It is created with `status: "SCHEDULED"` and the next `sequence`. No next game is created once the session's `stopTime` has passed, or for matches created before rotation existed.

**Auth required**: Yes (JWT cookie, see *Who can record a match*)

**Stats:** when the result counts (`CONFIRMED`, or `PENDING_CONFIRMATION`), every player's stats are written straight away — see **Stats**. For `PENDING_CONFIRMATION`, `reviewUntil` is set 24 hours after the end and the players allowed to dispute get a `MATCH_RESULT_REVIEW` push.

**Request Body**:
```json
{ "expectedScoreVersion": 5, "penaltyWinner": "teamTwo" }
```
- `expectedScoreVersion` — **required**: the `scoreVersion` the recorder saw when they pressed end. If a goal landed after that, the end is refused (`409`) so they see it first.
- `penaltyWinner` — **required** when the score is level, the session is `winner_stays` and its `winningDecider` is `penalties`. Rejected in every other case.

Ending a match that already ended at the same `scoreVersion` (a retry, or two taps at once) returns `200` with the same result and the same `next` game — nothing is created twice.

**Success Response** `200 OK`:
```json
{
  "message": "Final Score- Team 1:2 vs Team 2:1",
  "match": { "...": "finished match, with winner and decidedBy" },
  "next": { "...": "the next game (SCHEDULED), or null when time is up" }
}
```

**Error Responses**:
- `400` — match is not live; draw without `penaltyWinner` when penalties are required; or `penaltyWinner` sent when it isn't allowed
- `403` — caller isn't allowed to record this match (see *Who can record a match*)
- `404` — match or session not found
- `409` — the score changed since the recorder's screen loaded (`details` has the current score), the referee was handed off at the same moment, or the match already ended at a different `scoreVersion`. Nothing was changed.

---

### PUT /matches/increment-score/:matchId
Add a goal **without a scorer**: the scoreboard for a match with no referee, or a referee who didn't see who scored. Only the person **recording this match** may call this — see *Who can record a match* above.

**Auth required**: Yes (JWT cookie, see *Who can record a match*)

**Query Parameters**:
- `team`: `"teamOne"` | `"teamTwo"`

**Request Body**:
```json
{ "eventId": "6f1c2a9e-1b7d-4c55-9a4e-2f0b8a3c7d11", "expectedScoreVersion": 2 }
```
See *Recording safely on a bad network*.

**Example**: `PUT /matches/increment-score/507f...?team=teamOne`

**Success Response** `200 OK`: Updated match document (full population). Also `200`, with nothing changed, when this `eventId` was already applied.

**Error Responses**:
- `400` — match is not live, or `team` is invalid
- `403` — caller isn't allowed to record this match (see *Who can record a match*)
- `404` — match or session not found
- `409` — `expectedScoreVersion` is out of date; `details` has the current score

---

### PUT /matches/decrement-score/:matchId
**Undo** the most recent goal for a team. Its `goalScorers` entry (scorer and assist) is removed too, so an undone goal never reaches stats. Only the person **recording this match** may call this — see *Who can record a match* above.

**Auth required**: Yes (JWT cookie, see *Who can record a match*)

**Query Parameters**:
- `team`: `"teamOne"` | `"teamTwo"`

**Request Body**:
```json
{ "eventId": "0b7e…", "expectedScoreVersion": 3 }
```
See *Recording safely on a bad network*. Because `scoreVersion` moves on every undo, a delayed retry of the goal that was undone can't bring it back.

**Success Response** `200 OK`: Updated match document (full population). Also `200`, with nothing changed, when this `eventId` was already applied.

**Error Responses**:
- `400` — match is not live, the team has no goal to undo, or `team` is invalid
- `403` — caller isn't allowed to record this match (see *Who can record a match*)
- `404` — match or session not found
- `409` — `expectedScoreVersion` is out of date; `details` has the current score

---

### GET /matches/stream/:matchId (SSE)
Real-time score stream for a single match.

**Auth required**: Optional — signed out gets the guest view (see [Guest access](#guest-access-signed-out)); signed in gets the full response below.

**Headers**: `Accept: text/event-stream`, `Cache-Control: no-cache`

**Events**:
```
// On connect
data: {"type":"connected","message":"Connection established","matchId":"...","userId":"...","timestamp":1234567890}

// Match started (POST /matches/start)
data: {"type":"match_started","matchId":"...","sessionId":"...","sequence":2,"teamOne":{"id":"...","name":"Team A"},"teamTwo":{"id":"...","name":"Team C"},"referee":"507f..." | null,"startedAt":"2026-10-26T18:00:00.000Z"}

// Score changed (a goal via increment-score, or an undo via decrement-score)
data: {"type":"score","matchId":"...","sessionId":"...","teamOne":{"id":"...","name":"Team A"},"teamTwo":{"id":"...","name":"Team C"},"teamOneScore":3,"teamTwoScore":1,"scoreVersion":4}

// Goal with a scorer (POST /matches/goal-scorer)
data: {"type":"score", ...same as above..., "latestScorer":{"player":"507f...","team":"teamOne"}}

// Full time (POST /matches/end) — with the game created to follow it
data: {
  "type": "match_finished", "matchId": "...", "sessionId": "...", "sequence": 2,
  "teamOne": {"id":"...","name":"Team A"}, "teamTwo": {"id":"...","name":"Team C"},
  "teamOneScore": 3, "teamTwoScore": 1, "scoreVersion": 4,
  "winner": "<team id>" | null, "decidedBy": "NORMAL_TIME" | "PENALTIES" | "DRAW", "penaltyWinner": "teamTwo",
  "resultStatus": "CONFIRMED" | "PENDING_CONFIRMATION" | "UNOFFICIAL",
  "next": {"matchId":"...","sequence":3,"teamOne":{"id":"...","name":"Team A"},"teamTwo":{"id":"...","name":"Team B"},"referee":"507f..." | null} | null
}

// Referee assigned, handed off or removed (PUT / DELETE /matches/:matchId/referee)
data: {"type":"referee_changed","matchId":"...","sessionId":"...","referee":"507f..." | null,"by":"<user id>"}

// A player lent to a short team for this game, or the loan undone (PUT / DELETE /matches/:matchId/lend)
data: {"type":"lent_changed","matchId":"...","sessionId":"...","lent":[{"userId":"...","team":"teamTwo","from":"<team id>" | null}],"short":{"teamOne":0,"teamTwo":1},"by":"<user id>"}

// Heartbeat (every 30s)
data: {"type":"heartbeat","timestamp":1234567890}
```

- `score` events carry the **full current score** — replace what's on screen, never add to it — and the match's new `scoreVersion`.
- `match_finished.next` is the game created to follow it (`null` when the session's time is up). Each event is sent once: retried start/end requests don't repeat them.
- `referee` values are referee roster entry ids (see [Referees](#referees)).

**Error Responses**:
- `429` — this user already has 10 open match streams, or 500 people are watching this match

---

### GET /matches/stream/session/:sessionId (SSE)
Real-time score stream for all matches in a session.

**Auth required**: Optional — signed out gets the guest view (see [Guest access](#guest-access-signed-out)); signed in gets the full response below.

**Headers**: `Accept: text/event-stream`, `Cache-Control: no-cache`

**Events**: Same shape as single match stream, filtered to the given session.

---

### GET /matches/stream (SSE)
Real-time score stream for all matches globally.

**Auth required**: Yes (JWT cookie)

**Headers**: `Accept: text/event-stream`, `Cache-Control: no-cache`

**Events**: Same shape as single match stream, all matches included.

---

### GET /matches/connections/stats
Get current SSE connection statistics.

**Auth required**: Yes (JWT cookie)

**Success Response** `200 OK`: Connection stats object.

---

### PUT /matches/:matchId/referee
Assign a referee to a match before kick-off, or hand off to someone else mid-match. The new referee takes over recording straight away; the old one loses it.

**Auth required**: Yes (JWT cookie). Any **session captain** (including the session captain's two [deputies](#lock-shares-and-deputies)), the **pitch owner**, or the **current referee** handing over.

**Request Body**:
```json
{ "refereeId": "507f..." }
```
- `refereeId` — a roster entry id from `GET /referees/:sessionId`.

The referee must be eligible: `ACCEPTED`, on this session's list, **not a player on either team in this match**, and not refereeing another live match.

**Success Response** `200 OK`: Updated match document.

**Error Responses**:
- `400` — referee not eligible (see above), or the match has finished
- `403` — caller can't change this match's referee
- `404` — match or referee not found
- `409` — someone else changed the referee at the same moment. Refresh and try again.

---

### DELETE /matches/:matchId/referee
Remove the referee. The match carries on **unofficiated**: either playing team can run the scoreboard, goal scorers are rejected, and the result is `UNOFFICIAL`.

**Auth required**: Same as `PUT /matches/:matchId/referee`.

**Success Response** `200 OK`: Updated match document.

**Error Responses**: same as `PUT /matches/:matchId/referee`.

---

### PUT /matches/:matchId/lend
Lend a player to a **short team** for this one game. Sessions have no subs: the players left over after full teams are a team too, and when its game comes up, players whose team isn't in that game fill it. After the game they're back on their own team (the next game has no loans).

Example: 4-a-side, Team 4 has 2. Team 1 has just beaten Team 3; Team 4 is up against Team 1. The referee lends Ada and Bola from Team 2 to Team 4. Ada scores: the goal and that game's stats are Ada's, for Team 4.

**Auth required**: Yes. The game's referee, the session captain or a deputy.

**Request Body**: `{ "userId": "<player>", "team": "teamOne" | "teamTwo" }` (the side to lend them to).

- Only while the game is `SCHEDULED`. It can still start short; nothing makes lending required.
- The player must be checked in (or, if nobody has checked in, a member), must not already be playing in this game (their own team isn't one of the two sides, and they aren't lent already) and must not be its referee.
- A lent player counts for that side in this game: goals, assists, the no-referee scoreboard, and a stats row for that side. Their own team gets nothing from this game.

**Success Response** `200 OK`:
```json
{
  "match": { "...": "the match, with lent" },
  "lent": [ { "userId": "...", "team": "teamTwo", "from": "<their own team id, or null>" } ],
  "short": { "teamOne": 0, "teamTwo": 1 }
}
```
- `short` — how many each side still needs to be full (`playersPerTeam` − its players − lent to it).
- Every change sends a match stream event `lent_changed` with the same `lent` and `short` (not sent to guests).

**Error Responses**:
- `400` `details.code`: `TEAM_FULL` · `PLAYER_IN_THIS_GAME` · `ALREADY_LENT` · `NOT_CHECKED_IN` · `PLAYER_IS_REFEREE` · `GAME_STARTED`
- `403` — not the game's referee, the captain or a deputy
- `404` — match or session not found
- `409` — the game changed at the same moment (another loan filled the spot, or it started). Refresh and try again.

### DELETE /matches/:matchId/lend/:userId
Undo a loan before the game starts. Same people as above. **Success**: same body as `PUT`. **Errors**: `400 GAME_STARTED`, `403`, `404`.

**For the app (referee screen):** before each game, if `short` on a side is above 0, show "Team 4 needs 2" and a picker of players not in this game (checked in, own team shown). Show lent players on that side with a "lent" tag, and let them be picked as scorers.

---

### POST /matches/:matchId/confirm
### POST /matches/:matchId/dispute
Review a result recorded in Referee mode on a captain's phone (`resultStatus: PENDING_CONFIRMATION`). Those requests arrive with the captain's login, so the server can't tell the referee's taps from the captain's. The result **counts toward stats straight away**; the other side can dispute it until `reviewUntil` (24 hours after the end). The players allowed to respond get a `MATCH_RESULT_REVIEW` push when the match ends.

- **Confirm** → `CONFIRMED`. Stats don't change; it already counts.
- **Dispute** → `DISPUTED`. Every player's stats from this match are taken back out (marked void) until it's reviewed.
- Nobody responds → the result becomes `CONFIRMED` when the window closes.

**Auth required**: Yes (JWT cookie). A **player on the team opposing the captain whose phone was used**. If that captain's team wasn't in the match, a player from either team. Never that captain.

**Success Response** `200 OK`: Updated match document with `resultStatus` `CONFIRMED` or `DISPUTED`.

**Error Responses**:
- `400` — the result isn't waiting for review, or the review window has closed
- `403` — caller can't confirm this result
- `404` — match not found
- `409` — already confirmed or disputed by someone else

---

## Referees

A session has a **referee list** (roster). People agree once per session, then a captain, the owner or the outgoing referee assigns them to individual matches with `PUT /matches/:matchId/referee`. Someone can only referee a match their own team isn't playing in, so the role moves between people as teams rotate.

Two ways to referee:
- **`OWN_PHONE`** — an i-One user, invited by a captain, who accepts on their own phone.
- **`CAPTAIN_DEVICE`** (Referee mode) — the captain enters the referee's name and phone number and hands over their phone. Accepted straight away. If the number belongs to an i-One account, the matches count toward that person's referee history. Results count straight away, and the other side has 24 hours to dispute them (`POST /matches/:matchId/dispute`).

**Roster entry**:
```json
{
  "_id": "507f...",
  "session": "507f...",
  "user": { "_id": "507f...", "firstName": "Tola", "lastName": "Adebayo", "nickname": "tolaref" },
  "guestName": "Kunle",
  "mode": "OWN_PHONE",
  "deviceOwner": "507f...",
  "status": "ACCEPTED",
  "invitedBy": "507f...",
  "respondedAt": "2026-10-23T17:55:00.000Z"
}
```
- `user` — populated in `GET /referees/:sessionId`; an id elsewhere. Missing for a Referee-mode guest with no account.
- `guestName`, `deviceOwner` — `CAPTAIN_DEVICE` only.
- `status` — `INVITED`, `ACCEPTED` or `DECLINED`.
- A guest's phone number is stored but **never returned**.

---

### POST /referees/:sessionId/invite
Invite an i-One user to referee this session on their own phone. Sends them a `REFEREE_INVITE` push with `payload: { sessionId, refereeId }`. Someone who declined can be invited again.

**Auth required**: Yes (JWT cookie, session captain or a [deputy](#lock-shares-and-deputies))

**Request Body**:
```json
{ "userId": "507f..." }
```

**Success Response** `201 Created`: Roster entry (`INVITED`).

**Error Responses**:
- `400` — session is closed (cancelled, completed or refunded), or this person already has an open invite or is on the list
- `403` — caller isn't a captain of this session
- `404` — session or user not found

---

### POST /referees/:refereeId/accept
### POST /referees/:refereeId/decline
Answer a referee invite. The "you're at the pitch" check on the invite screen is done in the app; the server doesn't verify location.

**Auth required**: Yes (JWT cookie, the invited user)

**Success Response** `201 Created`: Roster entry (`ACCEPTED` or `DECLINED`).

**Error Responses**:
- `400` — invite already answered, or session is closed
- `404` — invite not found (or it isn't yours)

---

### POST /referees/:sessionId/device
Start Referee mode on the captain's phone: add the referee by name and phone number. Accepted straight away, with `deviceOwner` set to the caller. Adding the same person again updates their entry instead of creating a second one.

**Auth required**: Yes (JWT cookie, session captain or a [deputy](#lock-shares-and-deputies))

**Request Body**:
```json
{ "guestName": "Kunle Bello", "guestPhone": "+234 803 412 7788" }
```
- `guestPhone` — a Nigerian number. Spaces and dashes are allowed.

**Success Response** `201 Created`: Roster entry (`CAPTAIN_DEVICE`, `ACCEPTED`), without the phone number.

**Error Responses**:
- `400` — invalid phone number, session closed, or this person is already refereeing this session on their own phone
- `403` — caller isn't a captain of this session
- `404` — session not found

---

### GET /referees/:sessionId
The session's referee list, oldest first.

**Auth required**: Yes (JWT cookie). Session members, captains, the pitch owner, and anyone on the list.

**Success Response** `200 OK`: Array of roster entries with `user` populated.

**Error Responses**:
- `403` — caller isn't part of this session
- `404` — session not found

---

### GET /referees/history/:userId
How many sessions this person has refereed: distinct sessions with a finished match they refereed, including matches they handed off part-way through. Feeds "refereed 4 sessions" on the referee picker.

**Auth required**: Yes (JWT cookie)

**Success Response** `200 OK`:
```json
{ "userId": "507f...", "refereedSessions": 4 }
```

**Error Responses**:
- `400` — invalid user id

---

## Tournaments

An organiser (any player) runs a tournament across one or more listed pitches, over **one or more days** (not necessarily consecutive). The organiser picks the format and pitches, **each pitch with its own days**; each pitch owner approves the booking, then entries open.

**Deploying per-pitch days:** run `npm run migrate:tournament-pitch-days` **before** the new code goes live. It gives every existing booking its tournament's days, each with the booking's status, so existing tournaments behave as before. It is safe to re-run.

**What money the app handles.** Only the **team entry fee**: each team pays it as a pool (any teammate pays any part, from their wallet or through Paystack — card, bank transfer and the other Paystack options). It is credited to the organiser **held** until they confirm teams, then it's theirs to spend or withdraw. See [Team entries](#team-entries). **Pitch hire and prizes are display-only**: each owner sets a tournament price per hour on their pitch, the app shows the total, and the organiser pays the owner directly. Prizes are whatever the organiser promises, handed out offline.

All amounts are kobo. All times in requests are **Lagos wall clock**; responses also give each day as UTC instants.

### Status flow

```
DRAFT ──submit──▶ PENDING_PITCH_APPROVAL ──nothing waiting + every match fits──▶ OPEN
  ▲                        │ organiser withdraws (POST /tournaments/:id/withdraw)
  └────────────────────────┘ (back to DRAFT: every hold released)
OPEN ──entries close──▶ TEAMS_LOCKED | AWAITING_DECISION ─▶ SCHEDULED ─▶ LIVE ─▶ COMPLETED
any state before LIVE ──organiser cancels──▶ CANCELLED
```

- A submit where every pitch is the organiser's own goes straight to `OPEN` (nothing to approve).
- **While waiting for approval**, owners answer each day of their booking: approve, decline, or suggest other hours. A decline or a suggestion **doesn't** send the tournament back to draft. The organiser accepts or turns down suggested hours, asks another pitch for uncovered days, or withdraws to draft. Entries open by themselves once no day is waiting and every match fits on the approved days. See [Per-day approvals](#per-day-approvals).
- From submit until the tournament ends, each pitch is **held** on its own `PENDING`, `APPROVED` and `SUGGESTED` days (a suggestion holds only the suggested hours). Sessions can't be booked into those windows (`409`) and vice versa. A `DRAFT` or `CANCELLED` tournament holds nothing.
- Entries close at `entry.closesAt` (or earlier with `POST /tournaments/:id/close-entries` once every spot has a ready team). Teams that aren't ready are dropped and refunded. Every spot ready → `TEAMS_LOCKED`; fewer → `AWAITING_DECISION`: the organiser has 24 h to extend (`POST /tournaments/:id/extend`, back to `OPEN`) or cancel; no answer → cancelled and refunded automatically.
- `TEAMS_LOCKED` → `SCHEDULED`: the organiser generates the fixtures and publishes the schedule once every pitch has a referee (see [Fixtures and referees](#fixtures-and-referees)). The first match started → `LIVE`; every match finished and none disputed → `COMPLETED` (see [Live results](#live-results)).
- Who can see it: a `DRAFT` only its organiser; `PENDING_PITCH_APPROVAL` the organiser and the owners asked; everything else everyone, guests included.

### Formats

| `format` | Rules |
|---|---|
| `KNOCKOUT` | 2–32 teams. Draws go to penalties. Sizes that aren't a power of 2 give the top seeds a bye. Optional `thirdPlaceMatch`. |
| `LEAGUE` | 3–32 teams, single round robin. Odd counts give one team a bye each round. |
| `GROUPS_KNOCKOUT` | `groups: { count, advancePerGroup }`. `count` must be **even** (2, 4, 6 or 8; odd → `400`). Groups are as even as possible and must have 3–6 teams; `advancePerGroup` must be less than the smallest group. The groups' top teams play a knockout. |

### Prize (display only)

| `prize.type` | Needs |
|---|---|
| `WINNER_TAKES_ALL` | `places: [{ place: 1, amount }]` |
| `TOP_THREE` | `places` for 1st, 2nd and 3rd, amounts not going up (e.g. ₦1,500,000 / ₦1,000,000 / ₦500,000) |
| `OTHER` | `description` (e.g. "Trophy and jerseys"), no `places` |

### The tournament object (snapshot)

`GET /tournaments`, `GET /tournaments/:id` (guests) and every stream event carry this. It contains no people.

```json
{
  "_id": "665f…",
  "name": "Lekki Super Cup",
  "description": "",
  "rules": "Rolling subs. 2 yellows = 1 match ban.",
  "status": "OPEN",
  "city": "Lagos",
  "format": "KNOCKOUT",
  "teamCount": 8,
  "squadSize": null,
  "playersPerSide": 5,
  "matchLengthMin": 30,
  "changeoverMin": 10,
  "groups": null,
  "thirdPlaceMatch": false,
  "days": [
    { "date": "2026-11-21", "startTime": "14:00", "mustFinishBy": "17:00",
      "startsAt": "2026-11-21T13:00:00.000Z", "endsAt": "2026-11-21T16:00:00.000Z" }
  ],
  "startsAt": "2026-11-21T13:00:00.000Z",
  "endsAt": "2026-11-21T16:00:00.000Z",
  "pitches": [
    { "bookingId": "…", "locationId": "…", "name": "Lakowe Turf", "hirePerHour": 800000, "hireTotal": 2400000, "status": "APPROVED",
      "days": [
        { "date": "2026-11-21", "startTime": "14:00", "mustFinishBy": "17:00",
          "startsAt": "2026-11-21T13:00:00.000Z", "endsAt": "2026-11-21T16:00:00.000Z",
          "status": "APPROVED", "askedStartTime": null, "askedMustFinishBy": null, "declineReason": null }
      ] },
    { "bookingId": "…", "locationId": "…", "name": "Tiger Sports", "hirePerHour": 800000, "hireTotal": 2400000, "status": "APPROVED", "days": [ … ] }
  ],
  "pitchHireTotal": 4800000,
  "pitchHireComplete": true,
  "entry": { "mode": "PER_TEAM", "amount": 1400000, "closesAt": "2026-11-19T20:00:00.000Z" },
  "prize": { "type": "TOP_THREE", "places": [{ "place": 1, "amount": 150000000 }, { "place": 2, "amount": 100000000 }, { "place": 3, "amount": 50000000 }], "description": null },
  "teamsRegistered": 0,
  "spotsLeft": 8,
  "decisionDeadline": null,
  "cancelledReason": null,
  "fundsReleased": false,
  "approval": null,
  "teams": [
    { "_id": "…", "teamId": "…", "name": "Lions", "status": "READY", "players": 3, "minPlayers": 2, "maxPlayers": 3, "pool": { "target": 600000, "paid": 600000 } }
  ]
}
```

- **Each pitch has its own days** (`pitches[].days`): the days the organiser asked at that pitch, each decided on its own.
  - `startTime`/`mustFinishBy`/`startsAt`/`endsAt` are the hours held now.
  - `status` is `PENDING`, `APPROVED`, `DECLINED`, `SUGGESTED` (the owner offered other hours; `askedStartTime`/`askedMustFinishBy` then hold what was asked) or `RELEASED` (was approved, but every match on it was [postponed](#post-tournamentsidpostpone) to another day, so the pitch is free for sessions again).
  - A pitch is held only on its `PENDING`, `APPROVED` and `SUGGESTED` days, and matches are only scheduled on its `APPROVED` days.
- The top-level `days` are worked out from the pitches: per date, the earliest start to the latest finish across pitches. Use them for "when" labels; use `pitches[].days` for what each pitch does.
- `hireTotal` = held hours of that pitch × `hirePerHour` (e.g. Sat 9–6 + Sun 12–6 at ₦8,000/h = 15 h = ₦120,000); `null` when the owner has no price. `pitchHireTotal` adds up the known ones, leaving out declined pitches. `pitchHireComplete` is `false` when any pitch has no price, so T04 can say "plus pitches without a price". All display only; the app never charges them.
- `pitches[].status` sums up its days: `DECLINED` when no day is held, `PENDING` while any day is waiting for an answer, otherwise `APPROVED`.
- Signed-in `GET /tournaments/:id` adds `organizer` (public fields, `null` if their account was deleted) and `isOrganiser`.
- `teams`: the teams still in, in registration order — names, player counts and how much of the fee is paid, no people. `_id` is the entry (use it under `…/entries/:entryId`); `teamId` is the [team](#teams) that lives on (`null` only for entries not yet migrated). On `GET /tournaments/:id` and every stream event; **not** on lists (`GET /tournaments`, `/mine`).
- `fundsReleased`: the organiser confirmed teams and the entry money was released to them.
- `approval` (only while `PENDING_PITCH_APPROVAL`, otherwise `null`): `{ "pendingDays", "suggestedDays", "declinedDays", "fits" }`.
  - `pendingDays`: days still waiting for an owner.
  - `suggestedDays`: other hours waiting for the organiser's answer.
  - `fits`: every match fits on the days not declined. Once nothing is waiting, that means the approved days. With `fits: false` and nothing waiting, show "Not enough pitch time: ask another pitch or day, or move back to draft".
- `fixturesPublished`: the schedule is out (`SCHEDULED` or later). Then `fixtures` (on the detail page and every stream event) lists every match in play order, in the fixture shape below — no people — and `standings` the league table or group tables (see `GET /tournaments/:id/standings`; empty for a straight knockout).

---

### POST /tournaments/estimate
How many pitches the settings need to finish on time (T03). Stateless and cheap (≈0.1 ms even for 32 teams over 14 days). Call it as the form changes, **debounced** (~300 ms after the organiser stops typing) rather than on every keystroke.

```json
{
  "format": "KNOCKOUT",
  "teamCount": 8,
  "matchLengthMin": 30,
  "changeoverMin": 10,
  "days": [{ "date": "2026-11-21", "startTime": "14:00", "mustFinishBy": "17:00" }],
  "pitchCount": 2
}
```

`groups` and `thirdPlaceMatch` as in create. `changeoverMin` defaults to 10. `pitchCount` (optional) is how many pitches are picked so far.

Once pitches are picked with their own days, send `pitches` (same shape as create) instead of, or as well as, `days`. `pickedFits` then says whether every match fits on **exactly those pitches and their own days**, using the same scheduler as submit:
```json
{ "format": "KNOCKOUT", "teamCount": 8, "matchLengthMin": 30, "changeoverMin": 10,
  "pitches": [
    { "locationId": "<lakowe>", "days": [{ "date": "2026-12-19", "startTime": "14:00", "mustFinishBy": "17:00" }] },
    { "locationId": "<tiger>",  "days": [{ "date": "2026-12-20", "startTime": "14:00", "mustFinishBy": "17:00" }] }
  ] }
```

**Response `201`**
```json
{
  "totalMatches": 7,
  "slotMin": 40,
  "rounds": [4, 2, 1],
  "minPitches": 2,
  "pickedFits": true,
  "options": [
    { "pitches": 1, "fits": false, "finishAt": "2026-11-21T17:40:00.000Z",
      "days": [{ "date": "2026-11-21", "matches": 4, "finishAt": "2026-11-21T16:40:00.000Z" }] },
    { "pitches": 2, "fits": true, "finishAt": "2026-11-21T15:40:00.000Z",
      "days": [{ "date": "2026-11-21", "matches": 7, "finishAt": "2026-11-21T15:40:00.000Z" }] }
  ]
}
```
- A slot is the match plus changeover. Rounds fill the days in order, and a round can carry into the next day.
- `options` lists 1 to max(8, `pitchCount`) pitches (at most 16). When an option doesn't fit, `finishAt` is when the last day would end if play ran over. T03's "With 1 pitch you'd finish at 6:40 PM" comes from this.
- `minPitches` is `null` when nothing up to the cap fits.
- `options` assume every pitch plays every day, and leave out rest between a team's matches, so show them as "at least". They never say "fits" when submit would refuse.
- `400`: bad days (impossible date, the same date twice at a pitch, overlapping days) or format settings.

### Picking pitches
Pitches are picked exactly as for a session, from the normal pitch list (`GET /location/nearby`, `GET /location/search`, `GET /location/:locationId`). **Any listed pitch** can be picked; nothing extra is needed from the owner. On a pitch, `tournamentHirePerHour` (if the owner set one) is the price to show; `city` (if set) must match the tournament's city.

### POST /tournaments
Create a `DRAFT` (T02–T04). Nothing is held and no owner is asked yet.

```json
{
  "name": "Lekki Super Cup",
  "description": "optional",
  "rules": "optional — the organiser's own rules, free text, up to 5,000 characters ('' = none)",
  "format": "KNOCKOUT",
  "teamCount": 8,
  "playersPerSide": 5,
  "matchLengthMin": 30,
  "changeoverMin": 10,
  "thirdPlaceMatch": false,
  "city": "Lagos",
  "pitches": [
    { "locationId": "<lakowe>", "days": [
      { "date": "2026-11-21", "startTime": "14:00", "mustFinishBy": "17:00" },
      { "date": "2026-11-22", "startTime": "14:00", "mustFinishBy": "17:00" } ] },
    { "locationId": "<tiger>", "days": [
      { "date": "2026-11-21", "startTime": "14:00", "mustFinishBy": "17:00" } ] }
  ],
  "entry": { "mode": "PER_TEAM", "amount": 1400000, "closesAt": "2026-11-19T20:00:00.000Z" },
  "prize": { "type": "WINNER_TAKES_ALL", "places": [{ "place": 1, "amount": 150000000 }] }
}
```
- **Pitches and their days** ("your playing days at Lakowe Turf"): each pitch lists its own days (1–14 each, any order). Pitches can share a date at different hours, or play on different dates. A `mustFinishBy` at or before `startTime` runs past midnight. Each day must fit at least one slot and sit inside **that** pitch's opening hours. At most 14 different dates in all.
- **Older shape, still accepted for one release:** `pitchIds` + `days` means every pitch on every day. Send one shape or the other, not both (`400`).
- **Entry:** `mode` is `FREE` (amount `0`) or `PER_TEAM`, where `amount` is per team and at least ₦100. When entries open, i-One's commission and the processing fee are added on top of each contribution, as for sessions. `closesAt` must be at least **2 hours** before the first day starts.
- **Squad size:** there's none. Squads have no fixed size: at least `playersPerSide` to enter, up to a team's 30 players, and the captain can add players during the tournament ([Team entries](#team-entries)). Ask only for **players on the pitch** (`playersPerSide`). `squadSize` is deprecated: older apps may still send it (it must be ≥ `playersPerSide`); it's stored, never enforced, and the snapshot shows `null` when it wasn't sent.
- **City:** one of the list below. It's where the tournament is listed (T01's chip). A picked pitch that has a city must be in this one (`400` "Wuse Arena is in Abuja, not Lagos"); pitches without a city are fine. The city can't change after submit.
- **Pitches:** 1–16 listed pitches, each listed once with all its days, picked like a session's. Pitches with no owner, and the organiser's own, are approved straight away (there's nobody else to ask). If the owner hasn't set a tournament price, that pitch's `hirePerHour`/`hireTotal` are `null`. Show "Price not set — agree it with the owner".

**Response `201`**: the snapshot plus `organizer` and `isOrganiser`.
**Errors:** `400` with the first problem as `message` (e.g. "Entries must close at least 2 hours before the first day starts", "Lakowe Turf isn't open 22:00–02:00 on 2026-11-21 (hours 06:00–23:00)", "A pitch is picked twice — list each pitch once with all its days", "Some of these pitches are not listed on i-One", "Wuse Arena is in Abuja, not Lagos").

### PATCH /tournaments/:id
Organiser only. Any field from create.
- In `DRAFT` everything can change. `pitches` replaces every pitch and its days; `pitchIds` and/or `days` alone (older shape) put every pitch on every day.
- Decisions already given are kept **per day**: a day stays `APPROVED` (or `DECLINED`) if the same pitch is asked for the same date and hours. Remove or change a declined day before sending again.
- After submit, until play starts, **only `name`, `description`, `rules` and `prize` can change**; anything else gives `400`. Subscribers get `details.updated`.
- `403` not the organiser; `409` the tournament changed meanwhile (e.g. it was just submitted). Refresh and retry.

### POST /tournaments/:id/submit
T04 "Send for approval". Organiser only, `DRAFT` only. This step:
1. Re-checks everything against now: the deadline and the first day are still ahead, and the pitches are still bookable at their current price (prices are fixed from here).
2. Requires every match to fit on the pitches and **their own days**: a dry run of the real fixture scheduler. Prices are re-read from the pitches here and then fixed.
3. Holds each pitch on its own days only, in one transaction, the same way session booking works, so two bookings of the same pitch at the same moment can't both win. Sessions can still book a pitch on a day the tournament doesn't use it.
4. Moves to `PENDING_PITCH_APPROVAL` (or straight to `OPEN`) and sends each owner a `TOURNAMENT_BOOKING_REQUEST` (in-app, push and email).

**Errors:**
- `400`: deadline passed / first day started / "This needs at least 2 pitches to finish on time …" (every pitch on the same days) or "Every match doesn't fit on these pitches and days — add a pitch or a day, …" / declined days still listed.
- `409`: "Tiger Sports already has a session booked on 2026-11-21 between 14:00 and 17:00", or the pitch is held for another tournament.

### POST /tournaments/:id/cancel
```json
{ "reason": "optional" }
```
Organiser only, any state before `LIVE`. Releases every hold and tells the owners (`TOURNAMENT_CANCELLED`). Every team still in is refunded in full: **entry + i-One's commission**, back the way each player paid (wallet instantly, card in 3–10 working days); the card processing fee isn't refundable. Players get a `TOURNAMENT_ENTRY_UPDATE` notification. `400` if already cancelled or completed.

**After teams were confirmed** (`fundsReleased: true`) the released money has to come back first. If the organiser's wallet no longer holds all of it (they withdrew or spent some), nothing changes and they get:

**`402`** `{ "message": "Every team gets its entry fee back. Top up ₦5,000 to your wallet, then cancel again.", "details": { "code": "TOP_UP_TO_CANCEL", "shortfall": 500000 } }`

They top up (`POST /wallet/fund`) and cancel again.

### GET /tournaments
Guest-readable. Tournaments that are `OPEN` or later, soonest first.

| Query | |
|---|---|
| `format` | `KNOCKOUT` / `LEAGUE` / `GROUPS_KNOCKOUT` |
| `date` | `YYYY-MM-DD`: plays that day |
| `q` | tournament or pitch name |
| `city` | the tournament's city, one of `Lagos`, `Abuja`, `Port Harcourt`, `Ibadan`, `Benin City`, `Kano` (T01's chip); `400` for anything else |
| `page`, `limit` | default 1 / 20, `limit` ≤ 50 |

**Response `200`:** `{ "tournaments": [snapshot], "pagination": { "page", "limit", "total" } }`

### GET /tournaments/mine
The organiser's own tournaments, drafts included, newest first: `[snapshot]`.

### GET /tournaments/:id
Guest-readable. Guests get the snapshot; signed-in users also get `organizer` and `isOrganiser`. `404` for a draft (unless you're its organiser), or for a tournament waiting for approval (unless you're its organiser or one of the owners asked).

### GET /tournaments/:id/stream (SSE)
Guest-readable; same visibility as `GET /tournaments/:id`. It sends `{"type":"connected","tournamentId","timestamp"}`, then on every change:

```json
{ "tournamentId": "…", "event": "status.changed", "status": "OPEN", "snapshot": { …the snapshot… }, "at": "2026-11-12T09:30:00.000Z" }
```
| `event` | When |
|---|---|
| `status.changed` | every status move (submitted, opened, back to draft, cancelled …) |
| `pitch.updated` | an owner approved while others are still pending |
| `details.updated` | name / description / prize edited after submit |
| `registration.updated` | a team registered, someone joined / left, a team withdrew or was dropped |
| `pool.updated` | a payment toward a team's fee (or a Paystack checkout expired) |
| `team.confirmed` | a team became ready (fee paid, enough players) |
| `details.updated` | also: the organiser confirmed teams (`fundsReleased` flips) |
| `fixtures.published` | the schedule was published (status `SCHEDULED`, `fixtures` filled in) |
| `match.updated` | a match started, a score changed, full time, a result confirmed / disputed / settled |
| `bracket.updated` | a team moved on in the knockout |
| `standings.updated` | a group or league result counted (or was disputed) |
| `schedule.shifted` | the organiser pushed a pitch's matches back |
| `schedule.postponed` | the organiser moved matches to another day (`postponed` on each fixture) |
| `lineup.updated` | a captain submitted or changed a [team sheet](#team-sheets) |
| `lineups.locked` | team sheets locked at their deadline (or at an early kick-off), missing ones filled in |
| `status.changed` | also: `LIVE` (first match started), `COMPLETED` |
| `awards.updated` | award voting opened (champions, runners-up, Golden Boot decided) or closed (results in) |
| `result.corrected` | the organiser corrected a finished match (score or goals) — standings, bracket and `awards` (champion, runner-up, Golden Boot) already follow it |

- Every event carries the **whole** snapshot. Replace what's on screen; never merge.
- A result (full time, walkover, settled dispute) sends **one** event, the biggest change: `bracket.updated` if a team moved on, else `standings.updated` (group or league match), else `match.updated`. The snapshot has all of it.
- Once `COMPLETED`, the snapshot (and `GET /tournaments/:id`) has `awards`: `null` until voting opens, then `{ "status": "OPEN" | "CLOSED", "opensAt", "closesAt", "champion": "<teamId>", "runnerUp": "<teamId>", "goldenBoot": "<userId>" | null, "voted": [{ "award": "PLAYER_OF_TOURNAMENT", "winner": "<userId>" | null, "method": "VOTE" | "STATS" | "NOT_AWARDED" | null }] }`. `winner`/`method` stay `null` until voting closes. Before `COMPLETED` the field isn't there.
- If you can't watch it (not found or not visible to you) or the stream is full, the response is still `200 text/event-stream`, with a single `event: error` (e.g. `Tournament not found`) and then the stream closes.
- Guests share a cap of 1,000 connections across tournaments; each tournament allows 500.

---

### Team entries

Only a [team](#teams)'s **captain** can enter it: they pick the squad from the team's players (themselves included, at least `playersPerSide`, up to 30), and the entry takes one of the `teamCount` spots. Other players who open the tournament **ask their captain** ([Asking the captain](#asking-the-captain)); a player with no team creates one and becomes its captain. Each team pays the entry fee as a **pool**: any teammate pays any part of it, from their **wallet** or by **card**, until it's covered. A team is **ready** when the fee is fully paid **and** it has at least `playersPerSide` players. **Squads grow:** there's no fixed squad size (a team holds 30 players at most), and the captain can add the team's players to the squad until the last match. A player can be in only one team per tournament.

**What a share costs** (entry ₦6,000 per team, a ₦2,000 share, 15% commission):

| | From wallet | Through Paystack |
|---|---|---|
| Toward the team's fee | ₦2,000 | ₦2,000 |
| i-One commission | ₦300 | ₦300 |
| Processing fee | — | ₦44.55 |
| **Player pays** | **₦2,300** | **₦2,344.55** |

The ₦2,000 goes to the organiser **held**: shown in their wallet as `heldBalance`, not spendable or withdrawable until they confirm teams.

**Refunds** (back the way it was paid — wallet instantly, through Paystack in 3–10 working days; the Paystack processing fee is never refunded):

| What happened | Back to the player for a ₦2,000 share |
|---|---|
| Tournament cancelled (by the organiser or automatically), or the team wasn't ready when entries closed | ₦2,300 (entry + commission) |
| The captain withdrew the team | ₦2,000 (entry only) |
| A card payment arrived after the team left / its checkout expired | everything charged |

A player who leaves a team doesn't get their share back: it stays in the team's pool.

**For the app (tournament page, signed in):**
- No team yet → "Create a team" (`POST /teams`), then enter it as its captain.
- Captain of a team not entered → "Enter with my team": pick the team, tick the squad ("Pick at least 5 · add subs any time": min `playersPerSide`), `POST …/entries`, then pay.
- Player (not captain) of a team not entered → "Only captains can enter" + "Ask {captain} to enter {team}" (`POST …/entry-requests`).
- The captain sees requests in their notifications and on `GET /teams/:teamId/entry-requests`: "Enter team" (the enter flow) or "Not this time" (`…/decline`).

**Paths:** the entry endpoints are under `/tournaments/:id/entries`. The old `/tournaments/:id/teams/…` paths still work for one release (same behaviour, `:teamId` = the entry id) and will be removed.

#### POST /tournaments/:id/entries
Captain of the team: `{ "teamId": "…", "playerIds": ["…", "…"] }` → **`201`** my entry (see `GET …/entries/mine`). Closes the team's open [request](#asking-the-captain).
- `403 CAPTAIN_ONLY` · `400 CAPTAIN_NOT_IN_SQUAD` · `400 NOT_A_PLAYER` (someone isn't in the team) · `400 SQUAD_TOO_SMALL` (fewer than `playersPerSide`)
- `409 TEAM_ALREADY_ENTERED` · `409 PLAYER_IN_OTHER_ENTRY` `{ players: [ids] }` — someone picked is already in another team in this tournament; the message names them
- `409 TOURNAMENT_FULL` (two captains racing for the last spot: one wins) · `400 ENTRIES_CLOSED` · `404` unknown or archived team.
- The entry is `FORMING` until the fee is paid (free tournaments: `READY` straight away). A squad holds at most 30 (`409 TEAM_FULL` when adding past that).

#### PATCH /tournaments/:id/entries/:entryId/squad
Captain, from entry until the last match (`OPEN`, `AWAITING_DECISION`, `TEAMS_LOCKED`, `SCHEDULED`, `LIVE`): `{ "add": ["…"], "remove": ["…"] }` → **`200`** my entry. Afterwards: `400 TOURNAMENT_OVER`.
- `add`: players of the team (`400 NOT_A_PLAYER`), not in another team in this tournament (`409 PLAYER_IN_OTHER_ENTRY`), up to 30 in the squad (`409 TEAM_FULL`). New people join the team first (invite link); the captain then adds them here. Each added player is told ("You're in the Lekki Lions squad").
- `remove`: anyone but the captain (`400 CAPTAIN_CANNOT_LEAVE`). What they paid stays in the pool.
- **While entries are open:** removes first, then adds. Short of `playersPerSide` → back to `FORMING`; enough again (and paid) → `READY`.
- **After entries close:** adds first, then removes; the squad can never drop below `playersPerSide` (`400 SQUAD_TOO_SMALL`, nothing changes) and the entry's status doesn't change.
- A player on a **locked** [team sheet](#team-sheets) of a match that hasn't finished can't be removed (`409 ON_A_TEAM_SHEET`); once that match is over they can.
- `403 CAPTAIN_ONLY` for anyone else. Adding players never changes the fee (it's per team).
- When someone joins a team that's in a running tournament, its captain gets "Seun joined Lekki Lions — add them to your Island Christmas Cup squad?" (`TOURNAMENT_ENTRY_UPDATE`, payload `{ tournamentId, entryId, teamId, userId }`), once per player per tournament. Joining a team never puts anyone in a squad by itself.

#### POST /tournaments/:id/teams · POST /tournaments/:id/teams/join (deprecated)
For older apps only. `POST …/teams` `{ "name": "Lions" }` registers a new team inside the tournament: it creates a [team](#teams) (city = the tournament's) with the caller as captain and enters it with just them. `POST …/teams/join` `{ "code": "K7PQ2M" }` joins an entry's squad (and its team) with the entry's code. Errors as before: `409 TOURNAMENT_FULL` · `409 ALREADY_IN_TEAM` · `409 TEAM_FULL` · `404` wrong code · `400 ENTRIES_CLOSED`.

#### GET /tournaments/:id/entries
Guest-readable. `[{ "_id", "teamId", "name", "status", "players", "minPlayers", "maxPlayers", "pool": { "target", "paid" } }]` — no people.

#### GET /tournaments/:id/entries/mine
The entry whose squad you're in, or that you captain. `404` if neither.
```json
{
  "_id": "…", "teamId": "…", "name": "Lions", "status": "FORMING", "players": 3, "minPlayers": 2, "maxPlayers": 3,
  "pool": { "target": 600000, "paid": 400000 },
  "code": "K7PQ2M", "isCaptain": true,
  "left": 200000,
  "inProgress": 0,
  "squad": [
    { "_id": "…", "firstName": "Ada", "lastName": "…", "nickname": "…", "avatar": "…", "position": "MF", "isCaptain": true, "paid": 200000 }
  ]
}
```
`left` = still to pay; `inProgress` = in card checkouts right now (others can't pay that part until it's paid or expires after 15 min). `code` is only for older apps. `404` if you're not in a squad in this tournament.

#### DELETE /tournaments/:id/entries/:entryId/players/:userId
Leave the squad (your own id) or, as captain, remove a player. Same times and rules as `PATCH …/squad` (after entries close, never below `playersPerSide`: `400 SQUAD_TOO_SMALL`; not while on a locked team sheet: `409 ON_A_TEAM_SHEET`). The captain can't leave (`400 CAPTAIN_CANNOT_LEAVE`) — they withdraw the team.

#### DELETE /tournaments/:id/entries/:entryId
Captain only (`403` otherwise), before entries close. The team itself stays. The team's spot frees up; every payment gets its **entry** back (commission kept). → `200 { "withdrawn": true }`.

#### GET /tournaments/:id/entries/:entryId/pay/quote?amount=200000
Squad members only. `amount` defaults to what's left (and is capped at it).
```json
{
  "left": 200000,
  "wallet": { "amount": 200000, "commission": 30000, "processingFee": 0, "total": 230000 },
  "card":   { "amount": 200000, "commission": 30000, "processingFee": 4455, "total": 234455 },
  "provider": "paystack"
}
```
`card` is the price paid through the provider named in `provider` (any Paystack option: card, bank transfer…); the key keeps its name so current builds keep working. Show it as "Pay with Paystack".
`wallet`/`card` are `null` when nothing is left.

#### POST /tournaments/:id/entries/:entryId/pay
`{ "method": "WALLET" | "PROVIDER", "amount": 200000 }` — `amount` (kobo toward the fee) defaults to what's left.

- **Wallet** → **`201`** `{ "status": "PAID", "reference", "quote": { … } }`, done at once.
- **Card** → **`201`** `{ "status": "PENDING", "reference", "checkoutUrl", "accessCode", "quote": { … } }`. Open `checkoutUrl`; the payment counts when Paystack confirms it (the stream sends `pool.updated` / `team.confirmed`). A double tap returns the same checkout. Unpaid checkouts expire after 15 minutes and their share is freed.

Errors: `402 INSUFFICIENT_BALANCE` `{ shortfall }` (wallet short — top up or pay with Paystack; nothing is taken) · `409 MORE_THAN_LEFT` `{ left }` · `409 POOL_COVERED` (paid, or the rest is in a teammate's checkout) · `409 CHECKOUT_IN_PROGRESS` · `400 CONTRIBUTION_TOO_SMALL` (under ₦100 unless that's all that's left) · `400 ENTRIES_CLOSED` · `400 NOTHING_TO_PAY` (free tournament) · `403` not in the team.

#### Asking the captain
A player of a team asks its captain to enter it. One open request per team per tournament: anyone else who asks is added to it. The captain is notified (`TOURNAMENT_ENTRY_REQUEST`, push + in-app + email; at most once an hour per request). Entering the team (`POST …/entries`) closes the request.

##### POST /tournaments/:id/entry-requests
Player of the team: `{ "teamId": "…", "note": "We go win this one" }` (note optional, up to 200 characters; the first asker's is kept) → **`201`** the request:
```json
{
  "_id": "…", "tournamentId": "…", "tournamentName": "Island Christmas Cup", "teamId": "…", "teamName": "Lekki Lions",
  "askedBy": [ { "_id": "…", "firstName": "Seun", "lastName": "…", "nickname": "…", "avatar": "…" } ],
  "note": "We go win this one", "status": "OPEN", "createdAt": "…"
}
```
- `400 CAPTAIN_CAN_ENTER` (you're the captain) · `403 NOT_A_PLAYER` · `409 TEAM_ALREADY_ENTERED` · `400 ENTRIES_CLOSED` · `404` unknown or archived team.

##### GET /teams/:teamId/entry-requests
Captain (`403 CAPTAIN_ONLY` otherwise): open requests, for tournaments still taking entries → `[request]`.

##### POST /tournaments/:id/entry-requests/:requestId/decline
Captain: "Not this time" → **`201`** the request with `status: "DECLINED"`. Everyone who asked is told (`TOURNAMENT_ENTRY_REQUEST_DECLINED`). `409 REQUEST_CLOSED` if it was already answered; `403 CAPTAIN_ONLY`. Asking again later opens a new request.

#### POST /tournaments/:id/close-entries
Organiser. Every spot has a ready team → `TEAMS_LOCKED` now instead of waiting for `closesAt`. `400 TEAMS_NOT_READY` otherwise.

#### POST /tournaments/:id/extend
Organiser, `AWAITING_DECISION` only. `{ "closesAt": "2026-11-20T09:00:00.000Z" }` — in the future and at least 2 hours before the first match → back to `OPEN`.

#### POST /tournaments/:id/entries/confirm
Organiser, `TEAMS_LOCKED`, once. Releases the held entry money to them → **`201`** `{ "released": 4800000 }`. Their wallet: `heldBalance` → `balance`, and it becomes `withdrawable`. `409` if already confirmed.

---

### Fixtures and referees

Once teams are confirmed (`TEAMS_LOCKED`, `fundsReleased: true`) the organiser **generates the fixtures**: teams are seeded by their players' **average rating** (a player with no rating yet counts as 5.0; ties → registered first), drawn for the format, and put on the pitches and days. They can be generated again until the schedule is **published**, which needs an accepted referee on every pitch that has matches; publishing moves the tournament to `SCHEDULED` and tells every player their first match (`TOURNAMENT_SCHEDULE` notification).

**How matches are drawn**
- **Knockout:** standard bracket — 8 teams: 1v8, 4v5, 2v7, 3v6 (seeds 1 and 2 can only meet in the final). Not a power of 2 → the top seeds get byes and start in round 2 (no bye matches). Optional third-place match between the losing semi-finalists.
- **League:** everyone plays everyone once (an odd count gives one team a rest each matchday).
- **Groups → knockout:** groups filled in a snake (seeds 1..g into A..g, then back), round robin in each group.
  - **Top 2 go through:** groups meet in twos, both ways: A1 v B2 and A2 v B1, C1 v D2 and C2 v D1, and so on. The A1 v B2 games are in one half of the draw and the A2 v B1 games in the other, so two teams from the same group can only meet again in the final. With 6 groups, the winners of A1 v B2 and A2 v B1 go straight to the semi-finals.
  - Other `advancePerGroup`: the knockout is seeded winners first, then runners-up, …, keeping teams from the same group apart in round 1.
  - A tournament created with an odd number of groups before this rule keeps the older draw.

**How matches are timed:** each day is cut into slots of match length + changeover (30 + 10 → 14:00, 14:40, 15:20, 16:00 …), one per pitch. A match is never before the matches feeding it (a semi-final after both its quarter-finals; a knockout after all of its groups' matches) and, where the day allows, no team plays two slots in a row. Example — 8 teams, 2 pitches, 14:00–17:00: quarter-finals 14:00 and 14:40, semi-finals 15:20, final 16:00.

**Fixture** (in `fixtures`, `GET …/fixtures`, `GET …/bracket`):
```json
{
  "_id": "…", "stage": "QF", "round": 1, "order": 1, "label": "Quarter-final 1 · 1 v 8", "groupKey": null,
  "teamOne": { "_id": "…", "name": "Lions", "seed": 1 }, "teamTwo": { "_id": "…", "name": "Hawks", "seed": 8 },
  "teamOneFrom": null, "teamTwoFrom": null,
  "pitch": { "bookingId": "…", "name": "Lakowe Turf" },
  "slotStart": "2026-12-12T13:00:00.000Z", "slotEnd": "2026-12-12T13:30:00.000Z",
  "postponed": null,
  "status": "SCHEDULED", "score": { "teamOne": 0, "teamTwo": 0 }, "winner": null, "hasReferee": true,
  "lineupDueAt": "2026-12-12T12:30:00.000Z", "lineupStatus": { "teamOne": "IN", "teamTwo": "MISSING" }
}
```
`stage`: `GROUP`, `LEAGUE`, `R32`, `R16`, `QF`, `SF`, `THIRD`, `FINAL`. A side not known yet is `null` with `…From` saying where it comes from: `{ "matchId", "result": "WINNER" | "LOSER" }` or `{ "groupKey": "A", "place": 1 }`. `lineupDueAt` is kick-off − 30 minutes; `lineupStatus` per side is `MISSING` (no sheet yet), `IN` (submitted, still changeable) or `FINAL` (locked) — see [Team sheets](#team-sheets). `postponed` is `null`, or — once the organiser [postponed](#post-tournamentsidpostpone) the match to another day — `{ "from": "<first kick-off, ISO>", "at": "<when it was postponed>", "reason": "Rain" | null }`: show a red **Postponed** tag and `from` → `slotStart` (`slotStart` is always the new time; `from` stays the original kick-off if it's postponed again).

#### POST /tournaments/:id/fixtures/generate
Organiser, `TEAMS_LOCKED`. → **`201`** `{ "seeds": [{ "teamId", "name", "seed", "avgRating" }], "fixtures": [fixture] }`. Again = replaced. `400 TEAMS_NOT_CONFIRMED` (confirm teams first) · `409 SCHEDULE_DOES_NOT_FIT` (add a pitch, a day or more time).

#### POST /tournaments/:id/schedule/publish
Organiser. → **`201`** `{ "status": "SCHEDULED", "fixtures": [fixture] }`. Each match gets its pitch's first accepted referee. `400 NO_FIXTURES` · `400 REFEREES_MISSING { pitches: [bookingId] }`.

#### GET /tournaments/:id/fixtures
Guest-readable. `{ "published": true, "fixtures": [fixture] }`. Before publishing, everyone but the organiser gets `{ "published": false, "fixtures": [] }`; the organiser sees the draft.

#### GET /tournaments/:id/bracket
Guest-readable. Knockout matches by round: `{ "published", "rounds": [{ "round": 1, "stage": "QF", "matches": [fixture] }] }`.

#### GET /tournament-matches/:matchId
Guest-readable once published. One fixture; signed-in viewers also get `referee: { _id, mode, user, guestName }`.

**Referees — as for sessions.** Each pitch has its referees; a pitch's referee covers its matches. Two ways, the same as session referees:
- **On their own phone:** the organiser invites an i-One user → push `REFEREE_INVITE` (`payload.tournamentId`, `refereeId`) → they accept or decline.
- **On someone's phone (`CAPTAIN_DEVICE`):** the **organiser or a captain** adds a guest by name and phone; accepted at once, and the guest records on that phone. A phone number that belongs to an i-One account links to it. The number is never returned and is deleted 30 days after the tournament ends.
- Nobody playing in the tournament can referee it. Several referees per pitch are fine (backups).

#### POST /tournaments/:id/referees/invite
Organiser. `{ "bookingId": "…", "userId": "…" }` → **`201`** referee entry (`mode: "OWN_PHONE"`, `status: "INVITED"`). `400` a player in the tournament / already on the list.

#### POST /tournaments/:id/referees/device
Organiser or a captain. `{ "bookingId": "…", "guestName": "Musa", "guestPhone": "+234 803 999 1234" }` → **`201`** entry (`mode: "CAPTAIN_DEVICE"`, `status: "ACCEPTED"`, `deviceOwner`). `403` anyone else.

#### POST /tournament-referees/:refereeId/accept · /decline
The invited user. `409` if already answered.

#### GET /tournaments/:id/referees
The organiser, captains and referees. Entries: `{ _id, bookingId, pitchName, mode, status, user, guestName, deviceOwner, respondedAt }` (`user`/`deviceOwner` with public fields).

#### DELETE /tournaments/:id/referees/:refereeId
Organiser, until the schedule is published (afterwards swap the match's referee).

#### PUT /tournament-matches/:matchId/referee · DELETE …/referee
`{ "refereeId": "…" }` — as `PUT /matches/:matchId/referee` for sessions: the organiser or the match's current referee swaps in another accepted referee of the same pitch (or removes it). Each change is kept in the match's referee history.

#### GET /tournament-referees/mine
Everything you referee (own phone, or guests on your phone), with the tournament's name and status. Each entry also has:
- `active`: accepted, the tournament is on (`TEAMS_LOCKED`, `SCHEDULED`, `LIVE`) and one of its matches isn't over. Show the "You're refereeing" status only while it's `true` — it turns `false` once its last match ends.
- `liveMatch`: `{ "matchId", "label" }` of the match it's refereeing right now, else `null` (between matches, or not active).

---

### Team sheets

Before every match each captain picks their **team sheet** from the squad: exactly `playersPerSide` **starters** and any number of **subs** (zero is fine). The sheet is due **30 minutes before kick-off** (`lineupDueAt`); until then the captain can change it as often as they like. Moving a match moves its deadline.

- **Reminders** to a captain whose sheet isn't in (`TOURNAMENT_LINEUP_REMINDER`, payload `{ matchId, entryId }`): when the schedule is published (or when a knockout team becomes known), 24 hours before (also by email), 2 hours before, and 45 minutes before ("15 minutes left"). Each is sent once; only the latest one due is sent.
- **When a sheet is in or changes:** SSE `lineup.updated`, and every player of **both** squads gets "Lekki Lions' team sheet is in" / "…changed their team sheet" (`TOURNAMENT_LINEUP`, payload `{ matchId }`, push + in-app), at most once per team per 10 minutes. Sheets aren't hidden from the other team.
- **At the deadline** the sheets lock (SSE `lineups.locked`). A missing sheet is **filled in**: the team's last sheet in this tournament (`source: "AUTO_LAST"`, keeping only players still in the squad and topping up the starters from its subs, then squad order), or for its first match the squad in order — captain first, then the order players were added (`"AUTO_SQUAD"`: the first `playersPerSide` start, the rest are subs). The captain and the organiser are told when a sheet was filled in. Every player on a locked sheet hears "You're starting vs Ajah Juniors" or "You're on the bench vs Ajah Juniors" (`TOURNAMENT_LINEUP`).
- **Kicking off early** (`POST /tournament-matches/start/:matchId`) locks both sheets first, the same way.
- **Rescheduled** (`reschedule-from` or `postpone`) to a deadline that's still ahead: locked sheets open again (`lineupStatus: "IN"`), and lock again at the new deadline.
- **After the deadline only the referee changes who plays** (see [Substitutions](#substitutions-and-no-show-swaps)): a no-show swap before kick-off, and rolling subs during the match.
- **What the sheet decides:** a player **appears** if they started or came on. Only they can be recorded as scorer or assist (`400` otherwise), and only they get the match in their stats (appearance, result, clean sheet). A sub who never came on gets nothing. Team awards (champions, runners-up) still go to **everyone in the squad**. Matches played before team sheets existed keep counting the whole squad.
- A player on a locked sheet stays in the squad until that match is over (`409 ON_A_TEAM_SHEET`).

A player in a sheet (`starters[]`, `subs[]`, `squad[]`): `{ "_id", "firstName", "lastName", "nickname", "avatar", "position" }`.

#### GET /tournaments/:id/matches/:matchId/lineup
Captain of a team in the match (`403 CAPTAIN_ONLY` otherwise). Their own sheet and the squad to pick from:
```json
{
  "matchId": "…", "label": "Semi-final 1 · 1 v 4", "side": "teamOne", "entryId": "…",
  "slotStart": "2026-12-12T13:00:00.000Z", "dueAt": "2026-12-12T12:30:00.000Z",
  "status": "IN", "playersPerSide": 5,
  "lineup": { "starters": [player], "subs": [player], "source": "CAPTAIN", "submittedAt": "…", "locked": false },
  "squad": [player]
}
```
`lineup` is `null` until a sheet is in. `squad` is in squad order (captain first).

#### PUT /tournaments/:id/matches/:matchId/lineup
Captain: `{ "starters": ["<userId>", …], "subs": ["<userId>", …] }` (`subs` optional) → **`200`** the same body as `GET …/lineup`.
- `400 SCHEDULE_NOT_PUBLISHED` (tournament not `SCHEDULED`/`LIVE`) · `400 TEAMS_NOT_DECIDED` (both teams not known yet) · `403 CAPTAIN_ONLY`
- `400 WRONG_STARTER_COUNT` (not exactly `playersPerSide`) · `400 NOT_IN_SQUAD` · `400 DUPLICATE_PLAYER` (listed twice, or as starter and sub)
- `409 LINEUP_LOCKED` — less than 30 minutes to kick-off, the match has started, or the sheet is locked.

#### GET /tournaments/:id/matches/:matchId/lineups
Signed in. Both sheets as soon as each is in:
```json
{
  "matchId": "…", "label": "…", "slotStart": "…", "dueAt": "…",
  "teamOne": { "entryId": "…", "name": "Lekki Lions", "status": "FINAL", "starters": [player], "subs": [player], "source": "CAPTAIN", "submittedAt": "…", "locked": true },
  "teamTwo": { "entryId": "…", "name": "Ajah Juniors", "status": "MISSING" }
}
```
A side whose team isn't known yet is `null`; a side with no sheet has only `entryId`, `name`, `status`.

#### GET /tournaments/:id/lineups/pending
Organiser (`403 ORGANISER_ONLY` otherwise). Upcoming matches still missing a sheet: `[{ "matchId", "label", "slotStart", "dueAt", "missing": [{ "entryId", "name" }] }]`, by kick-off.

**For the app:**
- Match page (captain, before `dueAt`): "Pick your team" → `GET …/lineup`, tick exactly `playersPerSide` starters, the rest optional as subs, `PUT …/lineup`. Show a countdown to `dueAt`; after it (or `status: "FINAL"`), read-only.
- Match page (everyone signed in): both sheets from `GET …/lineups`; refresh on `lineup.updated` / `lineups.locked`.
- Fixture lists: a "sheet in / missing" badge from `lineupStatus`.
- Organiser: "Team sheets missing" from `GET …/lineups/pending`.

---

### Live results

Matches are recorded **exactly like session matches**: the same paths after `/tournament-matches`, the same request bodies and the same answers as `/matches/...`, so the session referee screen works for both. Who may record: the match's referee (on their own login, or the phone owner's login for a guest on someone's phone) — or the organiser taking over, if they aren't playing.

| Session | Tournament |
|---|---|
| `POST /matches/start/:matchId` | `POST /tournament-matches/start/:matchId` |
| `POST /matches/goal-scorer/:matchId` | `POST /tournament-matches/goal-scorer/:matchId` |
| `PUT /matches/increment-score/:matchId?team=` | `PUT /tournament-matches/increment-score/:matchId?team=` |
| `PUT /matches/decrement-score/:matchId?team=` (undo) | `PUT /tournament-matches/decrement-score/:matchId?team=` |
| `POST /matches/end/:matchId` | `POST /tournament-matches/end/:matchId` |
| `POST /matches/:matchId/confirm` · `/dispute` | `POST /tournament-matches/:matchId/confirm` · `/dispute` |
| `GET /matches/stream/:matchId` (SSE) | `GET /tournament-matches/stream/:matchId` (SSE, guest OK) |

- Every score change sends `eventId` (one per tap, reused on retries) and `expectedScoreVersion`; a retry returns the current match, a phone that missed a change gets **`409`** with `{ scoreVersion, teamOneScore, teamTwoScore }` — see "Recording safely on a bad network". Undo takes back the latest goal and its scorer.
- Answers are the match with `teamOne` / `teamTwo` (name, captain, players' public fields), `goalScorers` (named), scores, `scoreVersion`, `status`, `resultStatus`.
- **Start:** both teams known (`400 TEAMS_NOT_DECIDED`), and no result feeding it disputed (`409 FEEDER_DISPUTED`). Starting locks both [team sheets](#team-sheets) (filling in a missing one). The first match started makes the tournament `LIVE`.
- **Scorers:** only players who have appeared for that side so far (started, or came on — even if since subbed off) can be the scorer or the assist; for a match with no sheet (played before team sheets), anyone in the squad.
- **Full time:** a **knockout** draw needs `penaltyWinner` (`400 PENALTY_WINNER_REQUIRED`; penalty goals never touch the score); a group or league draw stands; `penaltyWinner` on a non-draw → `400 PENALTIES_NOT_NEEDED`.
- Match stream events (same shapes as sessions, with `tournamentId`): `score`, `match_started`, `match_finished`, `referee_changed`, and (tournaments only) `substitution` and `result_corrected` — see below.
- `score` names the scorer (tournaments): `"latestScorer": { "player": "<userId>", "team": "teamOne", "name": "ada9", "assist"?: { "player": "<userId>", "name": "Bola Tinubu" } }` — `name` is the nickname, else first and last name. Show it on the live match ("⚽ ada9 (assist Bola Tinubu)").
- **Guests** on the tournament match stream get no people, as for sessions: `latestScorer: { "team" }` only, `match_started` with `referee: null`, and no `referee_changed` or `substitution` events.
- Answers also carry `onPitch: { "teamOne": [userId], "teamTwo": [userId] }` (who's on the pitch now, from the team sheet and substitutions) and `substitutions` (see below).

#### Substitutions and no-show swaps
Recorded by the match's referee (or the organiser taking over) — the same people who record goals. One change is always **one player off and one on, same team**, so a side keeps `playersPerSide` on the pitch. Players come from the side's **locked** [team sheet](#team-sheets); the squad's other players can't come on.

- **Rolling subs (during the match):** a player who went off can come back on, any number of times.
- **No-show swap (before kick-off, after the 30-minute deadline):** a starter who hasn't turned up goes to the bench and one of the sheet's subs starts instead. The sheet itself changes, so it shows who actually started.
- Example, 5-a-side: Ada, Bola, Chi, Dayo, Ese start; Femi, Gbenga on the bench. Ese doesn't come → swap Ese for Femi. 12': Bola off, Gbenga on. 20': Chi off, Bola back on. **Appearances:** Ada, Bola, Chi, Dayo, Femi, Gbenga (not Ese).
- Every change sends a new `eventId` (one per tap, reused on retries): a retry returns the match unchanged. Two phones changing the same match at once: one wins, the other gets `409 SUBS_CHANGED` with `{ onPitch }`.
- **Reason (optional):** each change can say why the player went off, `"reason": "INJURY"` or `"TACTICAL"`. Leave it out if the referee doesn't say. Example: 12', Bola off injured → `{ "off": "<Bola>", "on": "<Gbenga>", "reason": "INJURY" }`.
- Each change → match stream `{ "type": "substitution", "matchId", "tournamentId", "kind": "SUB" | "SWAP", "team", "off", "on", "reason": "INJURY" | "TACTICAL" | null, "undone": false, "onPitch": { "teamOne": [...], "teamTwo": [...] } }` and tournament SSE `match.updated`.
- The match's `substitutions`: `[{ "eventId", "kind", "team", "off", "on", "reason"?: "INJURY" | "TACTICAL", "undoneBy"?: "<eventId>", "recordedByUser", "referee", "at" }]`, in order (player ids; names are in `teamOne.players` / `teamTwo.players`).

##### POST /tournament-matches/:matchId/substitutions
Match `LIVE`: `{ "eventId": "sub-7f3a9c2e", "team": "teamOne", "off": "<userId>", "on": "<userId>", "reason": "INJURY" }` (`reason` optional: `INJURY` | `TACTICAL`) → **`201`** the match.
- `400` invalid `reason` · `400 MATCH_NOT_LIVE` · `400 NO_TEAM_SHEET` · `400 NOT_ON_PITCH` (`off` isn't on now) · `400 NOT_ON_BENCH` (`on` isn't on this sheet, or is already on) · `400 SAME_PLAYER` · `403` not the referee/organiser · `409 SUBS_CHANGED`.

##### PUT /tournament-matches/:matchId/substitutions/undo
Match `LIVE`: `{ "eventId": "undo-1b2c3d4e", "team": "teamOne" }` → **`200`** the match. Takes back that team's latest substitution (it stays in the list with `undoneBy`; the player who came on doesn't count as having appeared through it). `400 NOTHING_TO_UNDO` · `400 MATCH_NOT_LIVE`.

##### POST /tournament-matches/:matchId/swaps
Match `SCHEDULED`, sheet locked: `{ "eventId": "swap-9e8d7c6b", "team": "teamOne", "off": "<starter>", "on": "<sub on the sheet>", "reason"?: "INJURY" | "TACTICAL" }` → **`201`** the match. `409 LINEUP_NOT_LOCKED` (before the deadline the captain changes the sheet) · `400 MATCH_STARTED` (record a substitution instead) · `400 NOT_ON_PITCH` (`off` isn't a starter) · `400 NOT_ON_BENCH` (`on` isn't one of the sheet's subs) · `400 SAME_PLAYER` · `403`.

**For the app (referee screen):** show each side's `onPitch` and its bench (the sheet's other players). Before kick-off, a "Didn't turn up?" swap on each starter; while live, tap a player on the pitch then one on the bench to sub; "Undo last sub" per team. Refresh on the `substitution` stream event.

**Moving on.** A knockout winner (the loser, for third place) is written into the next match as soon as the result is in. A group's places fill the knockout once every match of the group is finished and none is disputed. Every match finished and none disputed → `COMPLETED`.

**Review — 10 minutes after full time.**
- A referee on their own phone (or the organiser) → `resultStatus: "CONFIRMED"`. A guest on a **captain's** phone → `"PENDING_CONFIRMATION"`: the **other** team's captain confirms (`POST …/confirm`); with no answer it's confirmed after 10 minutes.
- Either captain can **dispute** within the 10 minutes (`POST …/dispute`) → `"DISPUTED"`, the organiser is notified. A disputed knockout result holds back the match it feeds; disputed group/league results don't count in the table until settled.

#### POST /tournaments/:id/matches/:matchId/resolve
Organiser, **any time** after full time (even once the tournament is `COMPLETED`). `{ "confirm": true }` or a correction `{ "teamOneScore": 2, "teamTwoScore": 1, "penaltyWinner"?: "teamOne", "expectedScoreVersion"?: 4 }` → **`200`** `{ matchId, resultStatus: "CONFIRMED", teamOneScore, teamTwoScore, scoreVersion }`. To change **who** scored, use the goal endpoints below; this one is for the score alone (goals with no named scorer).
- `400 SCORE_BELOW_SCORERS`: the score is lower than that side's named scorers (remove a goal instead).
- A knockout correction left drawn needs `penaltyWinner` (`400 PENALTY_WINNER_REQUIRED`), unless it was already a draw (the shoot-out winner stays).
- `expectedScoreVersion` (optional here): the match's `scoreVersion` the screen showed; `409 SCORE_VERSION_STALE` if it moved.

**Corrections carry through** (this endpoint and the three below), in one go:
- **Who goes through:** a changed knockout winner replaces the team in the next match; a group correction that changes its places re-seeds the knockout matches fed by them. `409 NEXT_MATCH_STARTED` (nothing saved) if such a match has already kicked off.
- **Stats** are rebuilt for that match. Who played doesn't change: a match without a team sheet keeps the players it first counted.
- **Podium:** once award voting has opened, the champion, runner-up and Golden Boot are worked out again; their awards move to the right players and the new champions (and the organiser) get a push. Voted awards (Player of the Tournament…) keep their shortlists and votes.
- The match's `scoreVersion` goes up by one; `corrections` keeps a log: `[{ "kind": "SCORE" | "GOAL_ADDED" | "GOAL_CHANGED" | "GOAL_REMOVED", "eventId"?, "before": { teamOneScore, teamTwoScore, winner, goal? }, "after": {…}, "by": "<userId>", "at" }]`.
- Tournament SSE `result.corrected` (full snapshot) · match stream `{ "type": "result_corrected", "matchId", "tournamentId", "teamOneScore", "teamTwoScore", "scoreVersion", "winner": "<teamId>" | null, "decidedBy", "penaltyWinner"? }` (no names: reload the match for scorers).

#### POST /tournaments/:id/matches/:matchId/goals
Organiser, match finished (not a walkover), any time: a goal the referee missed. `{ "team": "teamTwo", "playerId"?: "<userId>", "assistedBy"?: "<userId>", "expectedScoreVersion": 4, "penaltyWinner"?: "teamOne" }` → **`201`** `{ eventId, matchId, teamOneScore, teamTwoScore, winner, decidedBy, penaltyWinner, scoreVersion, resultStatus }`. That side +1.

#### PUT /tournaments/:id/matches/:matchId/goals/:eventId
Change a goal: its scorer, its assist, or the side it counts for. `{ "team"?: "teamTwo", "playerId"?: "<userId>" | null, "assistedBy"?: "<userId>" | null, "expectedScoreVersion": 4, "penaltyWinner"?: … }` → **`200`** same shape. Left out: unchanged; `null`: cleared. Moving a goal to the other side (−1 / +1) clears its scorer and assist unless you send new ones from that side.
- Example — the final: 1–0 recorded for A (Ada), but it was B's goal by Chidi → `PUT …/goals/<eventId>` `{ "team": "teamTwo", "playerId": "<Chidi>", "expectedScoreVersion": 5 }` → 0–1, B are champions.
- `eventId`: a goal's, from the match's `goalScorers` (named) or `events` (`type: "GOAL"`, not undone).

#### DELETE /tournaments/:id/matches/:matchId/goals/:eventId?expectedScoreVersion=4&penaltyWinner=teamOne
A goal that shouldn't count: that side −1 → **`200`** same shape. The match log keeps the goal with an `UNDO` after it (`recordedByUser`: the organiser, `referee: null`).

Errors (the three goal endpoints): `400 NOT_IN_MATCH` (the scorer or assist didn't play for that side: the team sheet's players who appeared, or for a match without a sheet, the players it counted) · `400` the assist is the scorer, or an assist without a scorer · `400 WALKOVER` · `400 PENALTY_WINNER_REQUIRED` / `PENALTIES_NOT_NEEDED` · `400` match not finished · `403` not the organiser · `404` unknown tournament, match or goal · `409 SCORE_VERSION_STALE` · `409 NEXT_MATCH_STARTED`.

**For the app (organiser, finished match):** list the goals with "Change" / "Remove", and "Add goal". Send the `scoreVersion` you showed; on `409 SCORE_VERSION_STALE` reload the match and ask again. On `PENALTY_WINNER_REQUIRED`, ask who won the shoot-out and resend with `penaltyWinner`.

#### POST /tournaments/:id/matches/:matchId/walkover
Organiser, 10 minutes after kick-off time, match not started: `{ "winner": "teamOne" }` → finished 3–0 (`walkover: true`, confirmed, not disputable). `400 TOO_EARLY`.

#### POST /tournaments/:id/reschedule-from/:matchId
Organiser, when a match overruns: `{ "delayMin": 15 }` (1–240) pushes that match (if not started) and every later match on that pitch that day back. → `{ "moved": [{ "matchId", "label", "slotStart", "slotEnd" }] }`; their teams get a push. Team sheets locked at the old deadline open again if the new deadline is still ahead. `409 RESCHEDULE_TOO_LATE` (would end more than an hour after the day's finish) · `409 RESCHEDULE_CLASH` (a match would start before one feeding it ends — move that pitch too).

#### POST /tournaments/:id/postpone
Organiser, tournament `SCHEDULED` or `LIVE`. Moves unplayed matches to another day — a **whole day** or **picked matches** (send exactly one of `fromDate` / `matchIds`):
```json
{
  "fromDate": "2026-12-18",
  "matchIds": ["…"],
  "toDate": "2026-12-19",
  "startTime": "18:00",
  "mustFinishBy": "21:00",
  "reason": "Rain"
}
```
- `fromDate`: every `SCHEDULED` match whose kick-off is that day (Lagos time). `matchIds` (1–200): each must be `SCHEDULED`.
- Each match keeps its pitch. Per pitch, the moved matches keep their order and each takes the earliest free slot (match length + changeover) from `startTime`, skipping the slots of matches already on that day.
- `toDate` already one of the pitch's days: its booked hours apply (`startTime` must be inside them; `mustFinishBy` is ignored). **Not one of its days:** `mustFinishBy` is required; the day is added to the booking (`APPROVED` — no owner approval, the pitch only has to be free of sessions and other tournaments, and inside its opening hours) and to the tournament's `days`.
- `reason` (≤ 200 chars) is shown on the fixtures; a later postponement without one clears it.
- Matches, the new day and everyone's notices are saved together (all or nothing). Team sheets locked at the old deadline open again if the new deadline is still ahead.

→
```json
{
  "moved": [{ "matchId": "…", "label": "Semi-final 1 · A1 v B2", "from": "2026-12-18T19:00:00.000Z", "slotStart": "2026-12-19T18:36:00.000Z", "slotEnd": "2026-12-19T18:50:00.000Z" }],
  "newDay": { "bookingId": "…", "pitchName": "Discovery Park", "date": "2026-12-19", "startTime": "18:00", "mustFinishBy": "21:00" } | null,
  "releasedDays": [{ "bookingId": "…", "pitchName": "Discovery Park", "date": "2026-12-18" }],
  "callReferees": [{ "name": "Tunde", "phone": "0803…", "pitchName": "Discovery Park", "relayedTo": { "userId": "…", "name": "Ada" } | null }]
}
```
- `releasedDays`: days the moved matches left with **no** match of the tournament on that pitch any more (played, live or to come). Each becomes `RELEASED`: the pitch is free for sessions again, the day leaves the tournament's `days`, and the owner is told. A day with a played match stays booked. Postponing onto a released day later adds it again (pitch checked free first).
- `callReferees`: guest referees of moved matches. They have no account, so whoever's phone they referee on (`relayedTo`: the captain, or the organiser) gets a line asking them to pass it on. They're listed here too.

**Notices** — one per person, whatever their roles (a captain who also lends their phone to a guest referee gets both lines in one message): every player on a moved team (`TOURNAMENT_SCHEDULE`, all their moved matches), referees with an account (`TOURNAMENT_SCHEDULE`), whoever's phone a guest referee uses, the pitch owner (`TOURNAMENT_BOOKING_UPDATE`, `payload.bookingId`, with any released day; not when the organiser owns the pitch) and the organiser (in-app + push only). Push, in-app and email are all outbox rows saved with the change and delivered/retried in the background (see [Notification delivery tracking](#notification-delivery-tracking-super-admin)). SSE: `schedule.postponed` with the full snapshot.

Errors: `400` both or neither of `fromDate`/`matchIds` · no unplayed matches that day · `MATCH_NOT_SCHEDULED` (a picked match has started or finished) · new day without `mustFinishBy`, shorter than one slot, outside the pitch's opening hours, overlapping its other hours, or over 14 days · `startTime` outside an existing day's hours · `403` not the organiser · `404` unknown tournament or match · `409 RESCHEDULE_TOO_LATE` (a match would end after the day's finish) · `409 RESCHEDULE_CLASH` (a match would start before one feeding it ends, e.g. semis after the final — the message says which to move too) · `409 RESCHEDULE_TEAM_CLASH` (a team would play two matches at once) · `409 RESCHEDULE_IN_PAST` · `409` the pitch is booked that day (session or another tournament) · `409` a match changed meanwhile — refresh and retry.

#### GET /tournaments/:id/standings
Guest-readable once published. `{ "tables": [{ "groupKey": "A" | null, "rows": [{ "teamId", "name", "position", "played", "won", "drawn", "lost", "goalsFor", "goalsAgainst", "goalDifference", "points", "seed" }] }] }` — the league table (`groupKey: null`) or one per group; empty for a straight knockout. Win 3, draw 1; order: points → goal difference → goals scored → head-to-head among the teams still level → seed. Disputed results wait until settled.

#### GET /tournaments/:id/stats
Signed in (it names players). The tournament's player leaderboard — the Golden Boot race.
```json
{ "players": [{ "position": 1, "user": { "_id": "…", "firstName": "Ada", "lastName": "…", "nickname": "ada9", "avatar": "…", "position": "ST" }, "team": "<entryId>", "leftTeam": false, "matches": 3, "goals": 4, "assists": 1, "cleanSheets": 0, "wins": 2 }] }
```
`team`: the entry they played for. `leftTeam: true`: they're no longer in its squad — their goals and matches still count (show e.g. "left the team").
Order: goals → assists → fewer matches. Counted results only (same rules as player stats below: a disputed match drops out until settled; a walkover adds nothing). Players with no counted match aren't listed. `400` invalid id · `401` signed out · `404` unknown tournament.

#### Awards
When a tournament is `COMPLETED` and no result can still be disputed (the final's 10 minutes are over), award voting opens for **24 hours** (within a minute of the window ending).

| Award | How |
|---|---|
| Champions (`TOURNAMENT_WINNER`) / runners-up (`TOURNAMENT_RUNNER_UP`) | Automatic: the final's winner and loser (penalties count); in a league, 1st and 2nd. Every player of the team gets it. |
| Golden Boot (`GOLDEN_BOOT`) | Stats: most goals → most assists → fewer matches. Nobody scored → none. |
| Player of the Tournament (`PLAYER_OF_TOURNAMENT`) | Vote. Shortlist: top 5 by goals + assists + clean sheets (then goals, assists, fewer matches). |
| Best Goalkeeper (`BEST_GK`) | Vote. Shortlist: top 3 `GK`s by clean sheets, then fewest goals conceded per match. |
| Best Defender (`BEST_DF`) | Vote. Shortlist: top 3 `DF`s by clean sheets, then goals + assists. |
| Best Midfielder (`BEST_MF`) | Vote. Shortlist: top 3 `MF`s by goals + assists, then team wins. |

- Positions are the players' profile positions when voting opens (then frozen). Shortlisted players must have played at least half their team's matches. A shortlist can be empty (e.g. no keeper) → that award is `NOT_AWARDED`.
- **Voters:** every player of the tournament's teams, plus referees who refereed on their own account (a guest on someone's phone can't vote). One vote per award, never for yourself (teammates are fine), anonymous, final.
- **Close:** if fewer than 40% of voters voted in an award, the shortlist's first (the stats leader) wins it — `method: "STATS"`. A tie in votes goes to the higher stats rank. Every award has at most one winner.
- Pushes (in-app + push): `TOURNAMENT_AWARDS_OPEN` to every voter, `TOURNAMENT_AWARDS_REMINDER` 4 hours before close to voters with awards left, `TOURNAMENT_AWARDS_RESULT` when it closes. `payload: { tournamentId }`.
- Every award won is on the winner's profile (`tournamentAccolades` on `GET /stats/:userId`).

#### GET /tournaments/:id/awards
Signed in. `404` until voting opens.
```json
{
  "tournamentId": "…", "status": "OPEN", "opensAt": "…", "closesAt": "…",
  "eligibleCount": 16, "minTurnout": 0.4, "isVoter": true,
  "champion": { "teamId": "…", "name": "Lekki Lions" },
  "runnerUp": { "teamId": "…", "name": "Ajah FC" },
  "goldenBoot": { "user": { "_id": "…", "firstName": "Ada", "nickname": "ada9", "avatar": "…", "position": "ST" } },
  "awards": [{
    "award": "PLAYER_OF_TOURNAMENT", "name": "Player of the Tournament",
    "votesCast": 9, "myVote": "<userId>" | null, "canVote": false,
    "shortlist": [{ "user": { …public profile… }, "team": "Lekki Lions", "position": "ST", "matches": 3, "goals": 4, "assists": 1, "cleanSheets": 0, "conceded": 2, "wins": 3 }],
    "result": null
  }]
}
```
- `awards` is always the four voted awards, in this order: `PLAYER_OF_TOURNAMENT`, `BEST_GK`, `BEST_DF`, `BEST_MF`. `shortlist` is in stats order. `champion`/`runnerUp`/`goldenBoot` can be `null`.
- While open you see turnout (`votesCast`) and your own vote, never the tally. `canVote`: open, you're a voter, you haven't voted in that award, and someone other than you is on its shortlist.
- After close (`status: "CLOSED"`), `result` is `{ "method": "VOTE" | "STATS" | "NOT_AWARDED", "winner": { …public profile… } | null, "votesCast": 9, "tallies": [{ "nominee": "<userId>", "votes": 5, "percent": 56 }] }`.

#### POST /tournaments/:id/awards/vote
Signed in. `{ "award": "BEST_GK", "nomineeId": "<userId>" }` → `201` with the same body as `GET /tournaments/:id/awards`.
- Sending the same vote again (a retry) answers as the first time.
- `400` voting closed (`VOTING_CLOSED`), voting for yourself, or the player isn't on that award's shortlist (also for an unknown `award`) · `403` not a voter · `404` voting hasn't opened · `409` you already voted differently in this award.

---

### Pitch owners: tournament bookings (T05)

Each booking is one pitch for every day of the tournament. The price shown is the owner's own tournament price, and the organiser pays it to them directly.

#### Cities
Tournaments are listed by city (the organiser picks it); a pitch can say which city it's in, from the same fixed list: `Lagos`, `Abuja`, `Port Harcourt`, `Ibadan`, `Benin City`, `Kano`. Show it as a picker, and send the value exactly as listed.

#### PATCH /location/:locationId/city
Owner of that pitch only.
```json
{ "city": "Lagos" }
```
**Response `200`:** `{ "message": "City updated", "city": "Lagos" }`. `400` for a city not on the list; `403` if the pitch isn't yours. `POST /location/register` also takes an optional `city`. A pitch without one can still be picked for any tournament; with one, only for tournaments in that city. Existing pitches were filled from their address where it named exactly one city.

#### PATCH /location/:locationId/tournament-pricing
Owner of that pitch only. The price organisers see for hiring this pitch for a tournament (kobo per hour), separate from the session price. It's optional, because the pitch can be picked either way, and display only, because the organiser pays the owner directly.
```json
{ "tournamentHirePerHour": 800000 }
```
Send `null` to clear it. The value must be ≥ 100. Bookings already sent keep the price they were made at. `403` if the pitch isn't yours or has no owner.

**Response `200`:** `{ "message": "Tournament price updated", "tournamentHirePerHour": 800000 }`

#### GET /pitch-owner/tournament-bookings?status=PENDING|APPROVED|DECLINED
Owner only. Requests that were actually sent (a draft never sent doesn't show). `status=PENDING` shows only requests you can still act on.
```json
[{
  "bookingId": "…", "status": "PENDING",
  "pitch": { "locationId": "…", "name": "Lakowe Turf" },
  "hirePerHour": 800000, "hireTotal": 2400000, "decidedAt": null,
  "days": [
    { "date": "2026-11-21", "startTime": "14:00", "mustFinishBy": "17:00", "startsAt": "…", "endsAt": "…",
      "status": "PENDING", "askedStartTime": null, "askedMustFinishBy": null, "declineReason": null }
  ],
  "tournament": { "_id": "…", "name": "Lekki Super Cup", "status": "PENDING_PITCH_APPROVAL", "organizer": "<userId>", "days": [ … ] }
}]
```
`days` are the days asked **at this pitch** (what the Tournament Request screen lists); `tournament.days` covers every pitch.

<a id="per-day-approvals"></a>
#### POST /pitch-owner/tournament-bookings/:bookingId/decide
The Tournament Request screen: answer **every day still waiting** on the booking in one call ("5 ✓ · 1 ✕ · 1 ⟲").
```json
{ "days": [
  { "date": "2026-12-19", "decision": "APPROVE" },
  { "date": "2026-12-20", "decision": "SUGGEST", "startTime": "12:00", "mustFinishBy": "18:00" },
  { "date": "2026-12-25", "decision": "DECLINE", "reason": "Christmas Day" }
] }
```
- `APPROVE`: the day is agreed at the asked hours.
- `DECLINE`: the day is freed; `reason` (optional, ≤ 300 chars) is shown to the organiser.
- `SUGGEST`: other hours for that day (Lagos time). Only those hours stay held, and the rest of the day is free for sessions straight away. The organiser then accepts or turns them down. Suggested hours must:
  - differ from what was asked;
  - be inside the pitch's opening hours;
  - fit at least one match slot;
  - start at least 2 hours after entries close;
  - not clash with a session or another tournament (`409` naming it).

**Response `201`:**
```json
{ "bookingId": "…", "status": "PENDING", "tournamentStatus": "PENDING_PITCH_APPROVAL",
  "days": [
    { "date": "2026-12-19", "startTime": "09:00", "mustFinishBy": "18:00", "status": "APPROVED", "askedStartTime": null, … },
    { "date": "2026-12-20", "startTime": "12:00", "mustFinishBy": "18:00", "status": "SUGGESTED", "askedStartTime": "09:00", "askedMustFinishBy": "18:00", … }
  ] }
```
- `status` is the booking's summary, so it stays `PENDING` while a suggestion waits.
- `hireTotal` follows the held hours. In the example, 9 h + 6 h at ₦8,000/h is ₦120,000 instead of ₦144,000.
- The organiser gets one `TOURNAMENT_BOOKING_DECIDED`, e.g. "Lakowe Turf: 1 day approved, new hours suggested for 1".
- When this answer leaves nothing waiting and every match fits, entries open (`tournamentStatus: "OPEN"`, plus `TOURNAMENT_OPEN` to the organiser).
- Two owners answering at the same moment are safe: neither overwrites the other, and the tournament opens exactly once.

**Errors:**
- `400`: a waiting day is missing ("Answer every day still waiting: 2026-12-20"), a day isn't waiting, or the suggested hours break a rule above.
- `403`: not your pitch.
- `404`: unknown booking.
- `409`: already answered, the tournament isn't waiting for approval, or the suggested hours clash.

#### POST /pitch-owner/tournament-bookings/:bookingId/approve · /decline
"Approve all" and "Decline all": the same as `decide` with every waiting day approved, or declined with one optional `{ "reason" }`. The response is the same as `decide`. **A decline no longer sends the tournament back to draft**: the declined days are freed and the organiser decides what to do.

#### POST /tournaments/:id/suggestions
Organiser only, while `PENDING_PITCH_APPROVAL`. Answers owners' suggested hours.
```json
{ "responses": [{ "bookingId": "…", "date": "2026-12-20", "accept": true }] }
```
- `accept: true`: the day is agreed at the owner's hours. It stays `APPROVED` with `askedStartTime`/`askedMustFinishBy` showing what was asked.
- `accept: false`: the day becomes `DECLINED` and is freed.
- The owner gets `TOURNAMENT_BOOKING_UPDATE`. Entries open if nothing is left waiting and every match fits.

**Response `201`:** the tournament (detail).

**Errors:**
- `400`: no suggestion waiting for that booking and date, or the same day answered twice.
- `403`: not the organiser.

#### POST /tournaments/:id/pitches
Organiser only, while `PENDING_PITCH_APPROVAL`. Asks a pitch for more days, e.g. to cover a day another owner declined.
```json
{ "locationId": "<ajah>", "days": [{ "date": "2026-12-20", "startTime": "14:00", "mustFinishBy": "17:00" }] }
```
- A new pitch becomes a new booking.
- A pitch already in the tournament gets the days added. A day it declined can be asked again.
- It uses the same checks as submit:
  - listed pitch, same city;
  - inside opening hours;
  - at least one slot long;
  - at least 2 hours after entries close;
  - no clash (`409`);
  - at most 16 pitches and 14 dates.
- The owner gets a `TOURNAMENT_BOOKING_REQUEST` for just those days. The organiser's own pitches are approved at once.
- Use `GET /location/:id/availability?…&excludeTournament=<id>` to pick free days.

**Response `201`:** the tournament (detail).

**Errors:** `400` (e.g. "Lakowe Turf is already asked for 2026-12-19"), `403` not the organiser.

#### POST /tournaments/:id/withdraw
Organiser only, while `PENDING_PITCH_APPROVAL`. Back to `DRAFT`: every hold is released, and owners with held days get `TOURNAMENT_BOOKING_UPDATE` ("request withdrawn"). Edit and submit again; each day's approval or decline is kept if the same pitch, date and hours are sent again.

**Response `201`:** the tournament (detail).

**Errors:** `400` not waiting for approval; `403` not the organiser.

## Teams

A **team** lives on across tournaments: the same friends keep one team (name, badge, city, players, captain) and enter it in any tournament. Each time it enters a tournament, that tournament gets a **team entry** (see [Team entries](#team-entries)) with the squad, status and entry-fee pool for that tournament. A player can be in several teams.

- Players join with the team's **invite code**, shared as `https://<link-domain>/teams/join/:code` (opens the app; see [Universal / App Links](#universal--app-links)). The code works for every tournament.
- The **captain** edits the team, removes players, resets the code, hands over the captaincy and archives the team. The captain is always one of the players and can't leave (hand over first).
- At most **30** players. Positions come from each player's profile.
- Removing a player from the team doesn't take them out of a squad already entered in a tournament.

`404` for an unknown or archived team. Captain-only actions by anyone else: `403` `details.code: "CAPTAIN_ONLY"`.

### The team object
```json
{
  "_id": "…", "name": "Lekki Lions", "logo": "", "colour": "#1E88E5", "city": "Lagos", "description": "Sunday ballers",
  "captainId": "…", "isCaptain": true, "isPlayer": true,
  "playerCount": 3, "maxPlayers": 30,
  "players": [
    { "_id": "…", "firstName": "Ada", "lastName": "…", "nickname": "…", "avatar": "…", "position": "MF", "isCaptain": true }
  ],
  "inviteCode": "K7PQ2M",
  "tournaments": [
    { "tournamentId": "…", "name": "Island Christmas Cup", "status": "OPEN", "entryId": "…", "entryStatus": "FORMING" }
  ]
}
```
- `inviteCode` only for the team's players.
- `tournaments`: tournaments the team is entered in right now (active entries); `entryId` is the team entry's id under `/tournaments/:id/entries`.

### POST /teams
`{ "name": "Lekki Lions", "city": "Lagos", "colour": "#1E88E5", "logo": "https://…", "description": "…" }` → **`201`** the team. The caller is the captain and its first player.
- `name` 2–40 characters; `city` one of the tournament cities (`Lagos`, `Abuja`, `Port Harcourt`, `Ibadan`, `Benin City`, `Kano`); `colour` a hex colour like `#1E88E5`; `description` up to 280 characters; `logo` a URL. Only `name` and `city` are required.

### GET /teams/mine
Teams I captain or play in, newest first: `[team]`.

### GET /teams/:teamId
The team. Signed-in users only (it lists players).

### PATCH /teams/:teamId
Captain: any of `name`, `city`, `logo`, `colour`, `description` → **`200`** the team.

### GET /teams/invite/:code
**Guest-readable** (the invite link opens this first). Any case.
```json
{ "_id": "…", "name": "Lekki Lions", "logo": "", "colour": "#1E88E5", "city": "Lagos", "playerCount": 3, "full": false }
```
Signed in, also `"captain": { "firstName", "lastName", "nickname", "avatar" }` and `"alreadyIn": false`. `404` if the code is wrong, was reset, or the team was archived.

### POST /teams/join
`{ "code": "K7PQ2M" }` (any case) → **`201`** the team. Joining a team you're already in returns it.
- `404` wrong/reset code · `409 TEAM_FULL` (30 players).

### DELETE /teams/:teamId/players/:userId
A player leaves (their own id), or the captain removes someone →
```json
{ "removed": true,
  "leftSquads": [{ "tournamentId": "…", "name": "Island Cup", "entryId": "…" }],
  "stillInSquads": [{ "tournamentId": "…", "name": "Discovery Park Tournament", "entryId": "…", "reason": "ON_A_TEAM_SHEET" | "SQUAD_TOO_SMALL" }] }
```
Leaving the team also takes them out of its squads in running tournaments (entry until the last match), under the squad rules:
- `leftSquads`: squads they've left. While entries are open there's no minimum (a `READY` team short of players goes back to `FORMING`); after that a squad keeps at least `playersPerSide`. What they paid stays in the team's pool.
- `stillInSquads`: squads they're still in, with why: `ON_A_TEAM_SHEET` (on a locked sheet of a match not over yet — they can be removed once it's over) or `SQUAD_TOO_SMALL` (the squad would drop below the players on the pitch). **App:** show it, e.g. "Still in the Discovery Park squad until their match is over", and remove later with [`PATCH /tournaments/:id/entries/:entryId/squad`](#tournaments).
- Finished tournaments keep the squad as it played. Their stats stay either way (the leaderboard marks them `leftTeam`).
- `400 CAPTAIN_CANNOT_LEAVE` · `403 CAPTAIN_ONLY` (removing someone else) · `404` not a player.

### POST /teams/:teamId/captain
Captain: `{ "userId": "…" }` → **`201`** the team. The new captain must be one of the players (`400 NOT_A_PLAYER`). They also become captain of the team's current tournament entries, and join those squads if they aren't in them yet (so they see the entry, its team sheets, and can manage or withdraw it). If a squad can't take them, nothing changes:
- `409 CAPTAIN_IN_OTHER_ENTRY` they're already in another team in that tournament · `409 SQUAD_FULL` that squad has 30 players (remove someone first).

### POST /teams/:teamId/invite/reset
Captain → **`201`** `{ "inviteCode": "Q3MZ8T" }`. The old code and link stop working.

### DELETE /teams/:teamId
Captain: archive the team → `{ "archived": true }`. `409 TEAM_IN_TOURNAMENT` while it's entered in a tournament (withdraw first).

---

## Stats

### GET /stats/season
The signed-in user's own stats. Same response as `GET /stats/:userId`.

**Auth required**: Yes (JWT cookie)

**Query Parameters**:
- `season` (optional) — a year, e.g. `2026`. Leave out for all-time totals.

---

### GET /stats/:userId
Any user's stats — public profile lookup, not scoped to the caller.

**Auth required**: Yes (JWT cookie — just needs to be logged in, viewing someone else's stats is allowed)

**Path Parameters**:
- `userId` — the user whose stats to fetch

**Query Parameters**:
- `season` (optional) — a year, e.g. `2026` (the match's end date, Lagos time). Leave out for all-time totals.

**Success Response** `200 OK`:
```json
{
  "userId": "507f...",
  "season": 2026,
  "totalMatches": 14,
  "goals": 9,
  "assists": 4,
  "wins": 8,
  "draws": 2,
  "losses": 4,
  "cleanSheets": 3,
  "tournaments": { "totalMatches": 3, "goals": 2, "assists": 1, "cleanSheets": 0, "wins": 2, "draws": 0, "losses": 1 },
  "playerOfSessionAwards": 2,
  "tournamentAccolades": { "TOURNAMENT_WINNER": 1, "TOURNAMENT_RUNNER_UP": 0, "GOLDEN_BOOT": 1, "PLAYER_OF_TOURNAMENT": 0, "BEST_GK": 0, "BEST_DF": 0, "BEST_MF": 0 }
}
```
- Every top-level number is **sessions + tournament matches** together. `tournaments` is the tournament part on its own (included in the top-level numbers, not on top of them).
- `season` — `null` for all-time totals.
- A penalty-shootout win counts in `wins`; shootout goals never count in `goals`.
- `tournamentAccolades` — tournament awards won, every key always present (see **Awards** under tournaments). With `season`, counts awards from tournaments whose voting opened in that year.
- `playerOfSessionAwards` — Player of the Session wins (see **Voting**). A shared award counts for each winner. With `season`, counts awards from votes that opened in that year.
- `cleanSheets` — **goalkeepers and defenders only**: counted matches where the player's team conceded nothing while the player's profile position was Goalkeeper (`GK`) or Defender (`DF`). The position is saved with each match when it's counted, so changing position later never changes past clean sheets. Matches counted before positions were saved have no clean sheets.

**Error Responses**:
- `400` — invalid user id, or `season` isn't a year

---

### GET /stats/:userId/rating
The profile rating (out of 10) and how it's made. Public like stats.

**Auth required**: Yes (JWT cookie)

**Success Response** `200 OK`:
```json
{
  "userId": "507f...",
  "rating": 5.7,
  "window": { "sessions": 12, "of": 20, "tournamentMatches": 2 },
  "totals": {
    "goals": 14, "assists": 8, "cleanSheets": 0,
    "gamesPlayed": 20, "gamesWon": 12, "setWinPct": 60,
    "sessionsWon": 5, "sessionWinPct": 41.7,
    "voteSharePct": 18, "votesCounted": 9,
    "contributionsPerSession": 1.8
  },
  "components": [
    { "key": "contribution", "score": 2.1, "max": 3.5 },
    { "key": "setWin", "score": 1.2, "max": 2 },
    { "key": "sessionWin", "score": 0.6, "max": 1.5 },
    { "key": "votes", "score": 1.2, "max": 2 },
    { "key": "experience", "score": 0.6, "max": 1 }
  ],
  "playerOfSessionAwards": 3
}
```

**How it's made** — over the player's **last 20 sessions** with a counted match (refereed, not disputed), the one that just finished included. **A counted tournament match is one "session" here**: the window is the newest 20 of sessions and tournament matches together, and a tournament match adds 1 game played (1 won if won — on penalties too), its goals, assists and clean sheet, and counts as a session won if won. `window.sessions` is the total in the window, `window.tournamentMatches` how many of those are tournament matches. Votes: each tournament with a match in the window adds one share — the player's share of its Player of the Tournament votes (closed, at least one vote cast; position awards don't count). A player who has never played a tournament gets exactly the rating they had before. Each part is how far the player is toward that part's cap, times its weight:

| Part | Max | Calculation |
|---|---|---|
| `contribution` | 3.5 | (goals + assists + clean sheets) per session ÷ 3, capped. Clean sheets only exist for goalkeepers and defenders, so for everyone else this is goals + assists. |
| `setWin` | 2 | games won ÷ games played. A penalty-shootout win is a win. |
| `sessionWin` | 1.5 | sessions where the player's team won **more games than every other team** ÷ sessions. A tie for most wins counts for nobody. |
| `votes` | 2 | average share of Player of the Session votes (and Player of the Tournament votes, one per tournament) ÷ 30%, capped. Every closed vote counts whatever the turnout; sessions with no vote, or nobody voting, are left out. |
| `experience` | 1 | sessions played ÷ 20, capped. |

- `rating` is the sum, rounded to one decimal; `null` until the player has a counted session. There's no minimum number of sessions — a new player can score high on a small sample.
- `totals` and `window` are for the same 20 sessions (the all-time numbers are on `GET /stats/:userId`). Percentages are 0–100.
- Worked out on every request, so it's always current.

**Error Responses**:
- `400` — invalid user id

---

**Where the numbers come from.** Stats are never self-reported and there is no endpoint to edit them. When a match result counts (see `resultStatus` under `GET /matches/details/:matchId`), one record per player is written: goals and assists from `goalScorers`, goals conceded, and won/drawn/lost. Records are never edited; the totals above are added up from them every time. A disputed result's records are marked void and drop out of the totals. A background job checks every minute for counted matches whose records weren't written (e.g. a crash mid-request) and writes them, and closes review windows that have run out.

Not counted: matches with no referee (`UNOFFICIAL`) and matches from before referees existed. The old stored stats counters are no longer read.

**Tournament matches** are counted the same way, in their own records: when a result is recorded (referee or organiser: counts at once; a captain's phone: counts at once, as sessions, while it waits for the other captain), one record per player who **appeared** — started or came on, from each team's locked [team sheet](#team-sheets) and the referee's substitutions (subs who never came on get none; the whole squad for matches played before team sheets). Goals and assists from `goalScorers` (shootout goals never count), conceded = the other team's score, won/drawn/lost from the winner (a knockout won on penalties is a win). A dispute voids them until the organiser settles it; a correction updates them; a walkover writes none (nobody played). They count in totals and rating as above, but not in session awards, badges or Player of the Session votes. The same every-minute job catches any result whose records weren't written.

---

## Voting — Player of the Session

After a session, the players vote for the best player.

- **Opens** when the session is over — the captain or owner ended it, or `stopTime` passed — and no match is still live. A background job checks every minute, so it opens within a minute of that.
- **Who votes, and who can be voted for:** every player on a team that played at least one finished match in the session. Fixed when voting opens. Referees and spectators don't vote.
- **Runs for 2 hours.** One vote each, never for yourself, and **final** — it can't be changed. There is no "skip" to send: a player who doesn't vote just doesn't count toward turnout.
- **Anonymous:** the server stores who voted (to stop double votes), but the API never returns it — only turnout, your own vote, and after closing the totals.
- **Result** is counted shortly after closing (within about a minute and a half): the most votes wins, **a tie shares the award**, and **no award if fewer than 40% of eligible players voted**.
- Pushes: `SESSION_VOTE_OPEN` when it opens, `SESSION_VOTE_RESULT` when the result is in, to every eligible player.

### GET /votes/:sessionId
The vote screens: candidates, turnout, your vote, and the result once counted.

**Auth required**: Yes (JWT cookie)

**Success Response** `200 OK`:
```json
{
  "sessionId": "507f...",
  "status": "OPEN",
  "opensAt": "2026-10-23T19:00:00.000Z",
  "closesAt": "2026-10-23T21:00:00.000Z",
  "eligibleCount": 10,
  "votesCast": 7,
  "myVote": "507f...",
  "canVote": false,
  "candidates": [
    {
      "user": { "_id": "507f...", "firstName": "Chidi", "lastName": "Okafor", "nickname": "chidi", "position": "ST" },
      "goals": 2,
      "assists": 1
    }
  ],
  "result": null
}
```
- `status` — `OPEN` until `closesAt`, then `CLOSED`.
- `myVote` — the candidate you voted for, or `null`. `canVote` — you're eligible, it's open, and you haven't voted.
- `candidates` — every eligible player, including you (the app greys you out). `goals`/`assists` are from this session's counted matches only (officiated, not disputed) — the same records as **Stats**.
- `result` — `null` until the result is counted, even just after `closesAt`. Then:
```json
{
  "outcome": "AWARDED",
  "winners": ["507f..."],
  "votesCast": 9,
  "eligibleCount": 10,
  "minTurnout": 0.4,
  "tallies": [
    { "candidate": "507f...", "votes": 5, "percent": 56 },
    { "candidate": "507f...", "votes": 3, "percent": 33 },
    { "candidate": "507f...", "votes": 1, "percent": 11 }
  ]
}
```
  - `outcome` — `AWARDED`, or `NO_AWARD` (turnout under `minTurnout`, or nobody voted). Tallies are still shown for `NO_AWARD`.
  - `winners` — more than one on a tie.
  - `tallies` — most votes first; `percent` is of votes cast.

**Error Responses**:
- `400` — invalid session id
- `404` — voting for this session hasn't opened (session not over, a match still live, or no finished matches)

---

### POST /votes/:sessionId
Cast your vote.

**Auth required**: Yes (JWT cookie, an eligible player)

**Request Body**:
```json
{ "candidateId": "507f..." }
```

**Success Response** `201 Created`: Same as `GET /votes/:sessionId`. Sending the **same** vote again (a retry after a lost response) also succeeds and changes nothing.

**Error Responses**:
- `400` — voting has closed, you voted for yourself, or that player didn't play in this session
- `403` — you didn't play in this session
- `404` — voting for this session hasn't opened
- `409` — you've already voted for someone else; votes can't be changed

---

## Badges

Badges a player unlocks. Each one is **once ever** and **private** to the player until they share it.

| Badge | How it's unlocked |
|---|---|
| `LICENCE_TO_MISS` ("007") | 7 sessions in a row with **no goal and no assist**. Only counted matches (refereed, not disputed) count; a session with no counted match doesn't extend or break the run. |

**When it's checked:** once per session, when the session is over (the same moment Player of the Session voting opens), and only for players who had no goal or assist in that session. Nothing runs between sessions.

**The pop-up:** on unlock the player gets a `BADGE_UNLOCKED` notification on the in-app stream (SSE) **and** as a push, with `payload: { badgeId, badge, sessions, goals, assists }`. If they missed it, `GET /badges/me` returns it with `seenAt: null`; show the pop-up, then call `POST /badges/:badgeId/seen`.

**Badge object**:
```json
{
  "_id": "507f...",
  "user": "507f...",
  "badge": "LICENCE_TO_MISS",
  "unlockedAt": "2026-10-26T20:01:00.000Z",
  "sessions": ["507f...", "..."],
  "seenAt": null,
  "shared": false
}
```
- `sessions` — the 7 sessions that earned it, newest first. Only returned to the owner.

---

### GET /badges/me
All of the caller's badges, private ones included, newest first.

**Auth required**: Yes (JWT cookie)

**Success Response** `200 OK`: Array of badge objects.

---

### GET /badges/user/:userId
Another player's badges, for their profile: **shared ones only** (without `sessions` or `seenAt`). Your own `userId` returns everything, like `/badges/me`.

**Auth required**: Yes (JWT cookie)

**Error Responses**:
- `400` — invalid user id

---

### POST /badges/:badgeId/seen
Record that the unlock pop-up was shown.

**Auth required**: Yes (JWT cookie, the badge's owner)

**Success Response** `201 Created`: The badge with `seenAt` set.

**Error Responses**:
- `404` — not found, or not your badge

---

### PATCH /badges/:badgeId/share
"Share am": make the badge visible on your public profile, or hide it again.

**Auth required**: Yes (JWT cookie, the badge's owner)

**Request Body**:
```json
{ "shared": true }
```

**Success Response** `200 OK`: The updated badge.

**Error Responses**:
- `404` — not found, or not your badge

---

## Captains

### GET /captains/:id
Get the captain for a team or set.

**Auth required**: Yes (JWT cookie)

**Path Parameters**:
- `id` — team ID or set ID

**Success Response** `200 OK`: Populated user object of the captain.

**Error Responses**:
- `404` — no captain found for this ID

---

## Wallet & Payments

**Currency units**: every amount in this API — request bodies, response bodies, and every money field on `Location`, `Session`, `SessionPayment`, `Tournament`, `Wallet`, `Transaction`, `LedgerEntry`, and `PlatformCommission` — is in **kobo** (naira × 100), matching Paystack's native unit exactly. The backend never converts to/from naira; it passes amounts straight through to Paystack unchanged. **The frontend is responsible for all naira↔kobo conversion** — divide by 100 to display, multiply by 100 before sending a naira value the user typed.

**Amounts sent to the API must be whole numbers of kobo** (e.g. `200000` for ₦2,000). Decimals (`2000.5`), strings (`"200000"`), zero and negatives are rejected with `400`. That applies to:
- wallet top-up (`POST /wallet/fund`), withdrawals, and admin wallet funding;
- pool checkout `amount`;
- pitch prices (`pricePerHour`, `paymentPerPersonMonthly`);
- the amount settings.

Sending naira by mistake (`2000` meaning ₦2,000) is read as **₦20**.

### What a player pays

Every session payment is three parts, all in kobo:

| Part | What it is | Goes to |
|---|---|---|
| `baseAmount` | the player's share of the pitch price | the pitch owner's wallet |
| `commissionAmount` | i-One's commission, a % of the share (default **15%**, `GET/PATCH /settings/commission`) | i-One's platform wallet |
| `processingFee` | covers the card processor's fee: **1.9% + ₦100** of the total, ₦100 waived under ₦2,500, capped at ₦2,000 (`GET/PATCH /settings/processing-fee`) | Paystack's actual fee is paid from it; the rest is i-One's |
| **`amount`** | **what the player is charged** = base + commission + processing fee | |

Example: a ₦2,000 share → ₦2,000 + ₦300 commission + ₦44.55 processing fee = **₦2,344.55**. Show the breakdown at checkout; `POST /wallet/session/:sessionId/pay` returns all four fields.

**Refunds return the share and the commission, never the processing fee** (Paystack doesn't return its fee either). For the example above, a refund is ₦2,300.00.

### Session Payment Flow (pooled — hourly sessions, `paymentMode: "POOL"`)

The owner's price is the **total** for the pitch (`Session.paymentTarget`). Members chip in any amount until it's covered — one player can pay it all, or everyone can pay an equal share, or anything in between.

Example: ₦20,000/hr, 1 hour, 10 players → `paymentTarget = 2000000`. `fairShare` suggests ₦2,000 each, but a player can pay ₦10,000 and the pool shows ₦10,000 remaining to everyone, live.

1. The session fills up → the pot opens (`paymentStatus: "PENDING"`). No per-player bills are created.
2. A member calls `POST /wallet/session/:sessionId/pay` with `{ "amount": <kobo> }`. The server atomically **reserves** that amount of the pot (so two players can't both pay the last ₦10k), creates a `SessionPayment` contribution row, and returns a Paystack checkout URL for `amount + commission`.
3. The reservation holds for 15 minutes. If Paystack never confirms payment, it's released back into the pot (checked against Paystack first — a payment that did go through is confirmed, not released).
4. `charge.success` webhook → the contribution is `PAID`, the owner's wallet is credited its `baseAmount`, commission is recorded, and everyone watching `GET /wallet/session/:sessionId/payment-stream` gets the new paid/remaining.
5. When paid ≥ target, the session's `paymentStatus` flips to `COMPLETED` and teams are allocated. Members who paid nothing are fine.

**Leaving a pool**: before the pot is full, the leaving player's contributions are refunded and `remaining` goes back up. Once the pot is full, a player can leave but gets **no refund** — their contribution stays in.

**Late payments**: if a payment lands after its reservation expired and the pot has since been covered (or the session was cancelled, or the payer has left), it's confirmed and then automatically refunded in full.

### Session Payment Flow (per-player — monthly sessions and sessions created before pooling, `paymentMode: "PER_PERSON"`)

1. A session fills up → server automatically creates a `PENDING` payment record for every member. Each record's `amount` (what's charged to the player) is the location's base price plus the current platform commission (see `GET /settings/commission`), added on top — `baseAmount` is the location's price, unchanged; `commissionAmount` is the platform's cut.
2. Each member calls `POST /wallet/session/:sessionId/pay` to get a Paystack checkout URL for `amount` (base + commission)
3. Member pays via Paystack
4. Paystack sends `charge.success` webhook → server confirms payment, credits the owner's wallet with `baseAmount` only, and posts i-One's side to the platform wallet: + commission, + processing fee collected, − Paystack's actual fee (`data.fees`). See `GET /admin/billing/platform`.
5. Once all members have paid, `canSessionStart()` returns `true`

**Rescheduling**: once payment has opened on a session (either mode), rescheduling to a different duration returns `409` — the payment terms are frozen. Cancel and create a new session instead.

### Refund Flow

Refunds happen via `POST /sessions/cancel/:sessionId` (owner/captain cancels — refunds every paid member) or `DELETE /sessions/leave/:sessionId` (a single paid member leaves before the session starts). Both only *request* a refund — Paystack refunds are asynchronous:

`PENDING/PAID` → refund requested → `REFUND_PENDING` → Paystack webhook confirms → `REFUNDED` (owner wallet debited `baseAmount`, session flips to `REFUNDED` once every payment on it clears) — or `REFUND_FAILED` / `REFUND_NEEDS_ATTENTION` if Paystack can't complete it (see Webhooks section).

- **Amount refunded:** `amount − processingFee` (the share + commission). The processing fee is never refunded.
- **Commission:** handed back out of i-One's platform wallet when the refund completes (`COMMISSION_REVERSAL`). The owner is only debited their `baseAmount`, since they were never credited the commission.

---

### Wallets for everyone
Every signed-in user has a wallet, created the first time they open it:
- **Players** top up through Paystack and spend in the app (paying from the wallet comes with tournament entries). They **can't withdraw**. If a player deletes their account, their balance goes back to the cards it came from (see `DELETE /user/account`).
- **Owners** get their wallet on KYC approval (a player wallet they already had becomes their owner wallet, balance kept) and can also withdraw.

### GET /wallet/me
The signed-in user's wallet (created on first call).

**Auth required**: Yes (any signed-in user)

**Success Response** `200 OK`:
```json
{ "_id": "...", "kind": "PLAYER", "balance": 1000000, "currency": "NGN", "status": "ACTIVE" }
```
`kind`: `PLAYER` (top up and spend) or `OWNER` (also withdraw).

---

### GET /wallet/fund/quote?amount=1000000
What a top-up costs before paying. **The processing fee is added on top**, so the wallet gets exactly `amount`. The same rule applies to owners and players. Show it on the top-up screen.

**Auth required**: Yes (any signed-in user)

**Success Response** `200 OK`:
```json
{ "amount": 1000000, "processingFee": 29562, "total": 1029562, "provider": "paystack" }
```
₦10,000 into the wallet costs ₦10,295.62, paid through `provider` (show "Pay with Paystack": card, bank transfer and the other Paystack options). The fee is the same as on other Paystack payments: 1.9% + ₦100, ₦100 waived under ₦2,500, capped at ₦2,000. So ₦100 costs ₦101.94, and ₦200,000 costs ₦202,000.

**Errors**: `400` `TOPUP_TOO_SMALL` under ₦100 (`10000`), `WALLET_INACTIVE` for a closed wallet.

---

### POST /wallet/fund
Top up your wallet through Paystack (card, bank transfer…). Goes through the payment orchestrator: returns the checkout, and the wallet is credited when Paystack confirms the payment (webhook).

**Auth required**: Yes (any signed-in user)

**Request Body**:
```json
{ "amount": 1000000 }
```
- `amount`: what the wallet should receive, whole kobo, ≥ `10000` (₦100). A JSON number; strings are rejected.

**Success Response** `201 Created`:
```json
{
  "status": "PENDING",
  "reference": "WALLET_TOPUP_<uuid>",
  "checkoutUrl": "https://checkout.paystack.com/...",
  "accessCode": "...",
  "quote": { "amount": 1000000, "commission": 0, "processingFee": 29562, "total": 1029562 },
  "authorizationUrl": "https://checkout.paystack.com/...",
  "amount": 1000000
}
```
- Open `checkoutUrl` (or use `accessCode` with Paystack's popup). The card is charged `quote.total`.
- `authorizationUrl` and `amount` are kept for app builds from before this release (same URL; `amount` = what the wallet receives).
- **Double taps are safe:** the same user asking for the same amount within 30 minutes gets the **same checkout** back.
- The balance updates when the webhook lands. Refresh `GET /wallet/balance` when the user returns from checkout.

**Errors**: `400` `TOPUP_TOO_SMALL` / `WALLET_INACTIVE`, or Paystack couldn't start the checkout; `409` `CHECKOUT_IN_PROGRESS` (a checkout for this amount is being opened right now — retry in a moment).

---

### GET /wallet/ledger
Get the paginated ledger entry history for the authenticated owner's wallet. Each entry is an immutable record of a balance movement (credit or debit).

**Auth required**: Yes (JWT cookie + `IsOwnerGuard`)

**Query Parameters**:
- `page` (number, default: 1)
- `limit` (number, default: 50)

**Success Response** `200 OK`:
```json
{
  "entries": [
    {
      "_id": "...",
      "walletId": "...",
      "transactionId": "...",
      "type": "CREDIT",
      "amount": 500000,
      "balanceAfter": 5500000,
      "reason": "SESSION_PAYMENT",
      "createdAt": "2026-07-07T14:00:00.000Z"
    }
  ],
  "pagination": { "page": 1, "limit": 50, "total": 120, "totalPages": 3 }
}
```

---

### GET /wallet/balance
The signed-in user's balance (any signed-in user; wallet created on first call).

**Success Response** `200 OK`:
```json
{ "balance": 1000000, "heldBalance": 0, "withdrawable": 0, "currency": "NGN", "kind": "PLAYER" }
```
- `balance`: spendable.
- `heldBalance`: tournament entry fees credited to an organiser but not released yet (released when they confirm teams).
- `withdrawable`: owners — their balance; anyone else — released tournament earnings not yet withdrawn (never money they topped up).

---

### GET /wallet/transactions
The signed-in user's wallet history, newest first (any signed-in user).

**Query Parameters**: `page` (default 1), `limit` (default 50).

**Success Response** `200 OK`:
```json
{
  "transactions": [
    { "_id": "...", "type": "CREDIT", "amount": 1000000, "status": "SUCCESS", "source": "WALLET_FUNDING",
      "reference": "WALLET_TOPUP_<uuid>", "paymentType": "WALLET_TOPUP", "method": "PROVIDER", "provider": "paystack", "channel": "bank_transfer",
      "balanceBefore": 0, "balanceAfter": 1000000, "description": "Credit: WALLET_FUNDING", "createdAt": "..." }
  ],
  "pagination": { "page": 1, "limit": 50, "total": 1, "totalPages": 1 }
}
```
`provider` = who took the money (`paystack`); `channel` = how the payer paid inside it (`card`, `bank_transfer`, `ussd`, `bank`…), set when the payment is confirmed (absent on wallet payments and older rows). A top-up shows as `PENDING` from checkout until the webhook confirms it, then `SUCCESS`. A charge for the wrong amount, or one paid after the wallet was closed, shows as `FAILED` and is refunded. Provider call records are stored on the transaction for support (see *Debugging payments*) but are not returned here.

---

### GET /wallet/session/:sessionId/payment-status
Get payment status summary for all members in a session.

**Auth required**: Yes (JWT cookie). Only session members, the pitch owner, or `SUPER_ADMIN` — anyone else gets `403` (`404` for an unknown session).

**Path Parameters**:
- `sessionId` — session ID

**Success Response** `200 OK`:
```json
{
  "totalPayments": 10,
  "paidPayments": 7,
  "pendingPayments": 3,
  "allCompleted": false,
  "payments": [ ...sessionPaymentDocuments ]
}
```

For a **POOL** session, the counts are of contribution rows, `allCompleted` means the pot is full, and a `pool` block is included (same shape as the payment stream's snapshot):
```json
{
  "totalPayments": 3,
  "paidPayments": 2,
  "pendingPayments": 1,
  "allCompleted": false,
  "payments": [ ...sessionPaymentDocuments ],
  "pool": {
    "sessionId": "507f...",
    "target": 2000000,
    "paid": 1200000,
    "reserved": 200000,
    "remaining": 800000,
    "available": 600000,
    "fairShare": 100000,
    "share": 200000,
    "noShowPolicy": "If you don't turn up and check in, you don't play and your share isn't refunded.",
    "minContribution": 50000,
    "fullyFunded": false,
    "contributors": [
      { "userId": "507f...", "name": "Ada", "amount": 1000000 },
      { "userId": "507f...", "name": "Tunde", "amount": 200000 }
    ]
  }
}
```

Pool fields (all **kobo**, base amounts before commission):
- `target` — the session total
- `paid` — sum of confirmed contributions (derived from the payment rows)
- `reserved` — held by checkouts in progress
- `remaining` — `target − paid`
- `available` — `remaining − reserved`, the most anyone can start paying right now
- `fairShare` — suggestion only: `remaining` split across members who haven't contributed yet
- `share` — each player's share once the session locks: `target` ÷ members, rounded up to a whole naira (₦40,000 ÷ 15 = ₦2,667). A guide, like `fairShare`
- `noShowPolicy` — the no-show rule to show as an agreement before paying: a paid player who doesn't check in doesn't play and isn't refunded
- `minContribution` — smallest allowed contribution, unless it exactly clears what's left
- `fullyFunded` — pot is covered

---

### GET /wallet/session/:sessionId/my-payment
Get the authenticated user's own payment record for a session.

**Auth required**: Yes (JWT cookie)

**Path Parameters**:
- `sessionId` — session ID

**Success Response** `200 OK`: Session payment document.

**Note**: in a POOL session a player can have several contribution rows (top-ups, expired checkouts); this returns one of them. Use the `pool.contributors` list from `payment-status` or the payment stream for a player's total.

**Error Responses**:
- `404` — no payment record found

---

### POST /wallet/session/:sessionId/pay
Initialize a Paystack checkout for the current user's session payment. Returns a URL to redirect the user to.

**Tapping twice, retries and second devices are safe.** A player has at most **one open checkout per session**. Calling this again while it's open returns **the same checkout** (same `authorizationUrl` and `reference`), and Paystack charges a reference only once. The app doesn't need to send any key; the server works it out from the session and the player.
- While the first call is still waiting on Paystack, a repeat gets **`409`** with `code: "CHECKOUT_IN_PROGRESS"`. Retry after about a second to get the checkout.
- An open checkout that hasn't been paid for **15 minutes** is treated as abandoned. The next call checks it with Paystack (a late payment on it still counts) and then starts a fresh checkout.
- Once it's paid, a repeat returns `{ "alreadyPaid": true, ... }` as before.
- If a player somehow pays **two** checkouts for the same thing (e.g. an abandoned page paid late, after a fresh one was issued), the extra charge is **refunded in full automatically**. It never counts as a payment and the owner is never credited for it.

**Auth required**: Yes (JWT cookie)

**Path Parameters**:
- `sessionId` — session ID

**Request Body** (POOL sessions — required):
```json
{ "amount": 1000000 }
```
- `amount`: whole number of **kobo**, base (commission is added on top). Must be ≥ `minContribution` and ≤ `available`, except that a smaller amount is allowed if it exactly clears what's left. Ignored for PER_PERSON sessions (their amount is fixed).

**Success Response — POOL** `201 Created`:
```json
{
  "authorizationUrl": "https://checkout.paystack.com/...",
  "accessCode": "0peioxfhpn...",
  "reference": "SESSION_507f..._USER_507f..._uuid",
  "amount": 1182467,
  "baseAmount": 1000000,
  "commissionAmount": 150000,
  "processingFee": 32467,
  "expiresAt": "2026-10-10T12:15:00.000Z"
}
```
- `amount` is what Paystack charges = `baseAmount` + `commissionAmount` + `processingFee` (see [What a player pays](#what-a-player-pays)); `baseAmount` is what counts toward the pot. The pot share is held until `expiresAt`.
- If the player already has an open checkout on this session, **that checkout is returned**, even if this call asks for a different `amount`. To pay a different amount, cancel it first with `DELETE /wallet/session/:sessionId/checkout`, then call this again. (Otherwise it expires on its own after 15 minutes, at `expiresAt`.) One open checkout per player is what stops a double charge.
- If the pot is already full, returns `{ "alreadyPaid": true, "status": "confirmed", "pool": { ... } }`.

**Error Responses — POOL**:
- `409` — amount is more than `available` right now; `details.pool` has the current pool so the app can update its numbers
- `409` with `code: "CHECKOUT_IN_PROGRESS"` — this player's checkout is still being prepared; retry shortly
- `400` — below `minContribution` (and not an exact clear; `details.pool` has what's left), not a whole number, or payment isn't open yet (session not full)
- `403` — caller is not a member of the session

**Success Response** `201 Created`:
```json
{
  "authorizationUrl": "https://checkout.paystack.com/...",
  "reference": "SESSION_507f..._USER_507f..._uuid",
  "amount": 250000
}
```

**Note**: `amount` here is the base session price plus platform commission (see `GET /settings/commission`) — it's what the player actually pays, not the location's listed price. The owner is credited only the base amount once payment is confirmed.

**Notes**:
- Redirect the user to `authorizationUrl` to complete payment
- After payment, Paystack fires `POST /webhooks/paystack` and the server confirms payment automatically

**Error Responses**:
- `404` — no pending payment found for this user in this session (PER_PERSON)
- `409` with `code: "CHECKOUT_IN_PROGRESS"` — this player's checkout is still being prepared; retry shortly

---

### DELETE /wallet/session/:sessionId/checkout
Cancel the caller's open checkout on this session, typically to pay a **different amount** in a POOL session, or to get a fresh page.

Paystack is asked first. **If the page was already paid, that payment is confirmed instead** and nothing is cancelled. Otherwise:
- **POOL:** the hold on the pot is released at once (`reservation_released` on the payment stream). If the player pays the cancelled page later anyway, that payment is **refunded in full and never counts**, so they can't end up paying both.
- **PER_PERSON:** the next `POST /pay` gives a fresh page. Paying the old page later still pays the same session share. If both get paid, the extra charge is refunded automatically.

**Auth required**: Yes (JWT cookie)

**Success Response** `200 OK`, one of:
```json
{ "cancelled": true }
```
```json
{ "cancelled": false, "alreadyPaid": true, "status": "confirmed" }
```

**Error Responses**:
- `404` — the player has no open checkout on this session
- `409` with `code: "CHECKOUT_IN_PROGRESS"` — the checkout is still being prepared; retry shortly
- `503` — Paystack couldn't be reached to confirm the page wasn't paid; nothing was changed, try again

---

### GET /wallet/session/:sessionId/payment-stream
Server-Sent Events stream of a POOL session's live paid / remaining.

> New screens should use [`GET /sessions/:sessionId/stream`](#get-sessionssessionidstream-sse) instead: it sends the same pool snapshot (as `snapshot.pool`) plus joins, leaves and every member's payment, for every kind of session. This stream keeps working unchanged.

**Auth required**: Yes (JWT cookie). Session members, the pitch owner, or `SUPER_ADMIN`.

**Events** (each `data:` is JSON):
- On connect: `{ "type": "pool_snapshot", "snapshot": { ...pool }, "timestamp": ... }`
- On every change: `{ "type": "pool_update", "reason": "...", "snapshot": { ...pool }, "timestamp": ... }`. `reason` is one of `pool_opened`, `reserved`, `reservation_released`, `paid`, `refund_requested`, `member_left`, `recomputed`.
- Every 30s: `{ "type": "heartbeat", "timestamp": ... }`

`snapshot` has the same shape as `pool` in `GET /wallet/session/:sessionId/payment-status`. Every event carries the **full** state, never a delta — just render the latest snapshot. On reconnect, the first event is a fresh snapshot from the database, so nothing missed while disconnected matters.

**Error Responses**:
- `403` — not a member / owner / super admin
- `400` — the session isn't a POOL session
- `404` — session not found

---

### Who can withdraw
**Pitch owners** (their balance, as before) and **tournament organisers** who have entry fees (held or released). Organisers only ever withdraw **released earnings** — `withdrawable` on `GET /wallet/balance` — never money they topped up; minimum ₦1,000 (setting), no daily cap. Everyone else gets `403` on the bank-account and withdraw routes.

### POST /wallet/bank-accounts
Add a bank account for withdrawals. Account is verified via Paystack before saving.

**Auth required**: Yes (JWT cookie; owner, or organiser with entry fees)

**Request Body**:
```json
{
  "accountNumber": "0123456789",
  "bankCode": "044",
  "bankName": "Access Bank"
}
```

**Success Response** `201 Created`: Bank account document. `accountNumber` comes back as the last 4 digits only (`"******3411"`): the full number goes to Paystack, which keeps it as the transfer recipient, and we don't store it.

**Frontend note:** show `accountNumber` as it is, with `bankName` and `accountName` (e.g. "Guaranty Trust Bank ••3411, MARVELLOUS EZEMBA"). Don't validate it as a 10-digit number.

---

### GET /wallet/bank-accounts
Get all active bank accounts for the authenticated user.

**Auth required**: Yes (JWT cookie; owner, or organiser with entry fees)

**Success Response** `200 OK`: Array of bank account documents.

---

### PATCH /wallet/bank-accounts/:bankAccountId/default
Set a bank account as the default for withdrawals.

**Auth required**: Yes (JWT cookie; owner, or organiser with entry fees)

**Path Parameters**:
- `bankAccountId` — bank account ID

**Success Response** `200 OK`: Updated bank account document.

---

### DELETE /wallet/bank-accounts/:bankAccountId
Soft-delete a bank account.

**Auth required**: Yes (JWT cookie; owner, or organiser with entry fees)

**Path Parameters**:
- `bankAccountId` — bank account ID

**Success Response** `200 OK`: Deletion confirmation.

---

### POST /wallet/withdraw
Withdraw funds to a bank account.

**Auth required**: Yes (JWT cookie; owner, or organiser with entry fees)

**Headers** (optional, recommended): `Idempotency-Key: <8–100 letters, digits, - or _>`. Make **one key per withdrawal the user confirms** (e.g. a UUID when they tap Confirm), and send the **same key** if that request is retried after a timeout or a double tap. The same key again returns the first withdrawal as it stands now, with `"replayed": true`: no second debit, no second transfer. Without the header every request is a new withdrawal, as before.

**Request Body**:
```json
{
  "amount": 1000000,
  "bankAccountId": "507f...",
  "reason": "Monthly payout"
}
```

**Field Notes**:
- `bankAccountId`: optional — if omitted, uses the default bank account
- Owners: amount must be ≤ wallet balance. Checked again inside the database write, so two withdrawals at the same moment can never take more than the balance: the second gets `402 INSUFFICIENT_BALANCE`
- Organisers: amount ≥ ₦1,000 and ≤ `withdrawable`

**What happens to the money:** it leaves the wallet as soon as the withdrawal starts and is sent to the bank by Paystack. If the transfer fails or Paystack reverses it, **the whole amount comes back to the wallet automatically** (once — a transaction `WITHDRAWAL_RETURNED_<reference>`), and for an organiser it can be withdrawn again. Each withdrawal's transaction carries `metadata.transferStatus`: `PENDING` (on its way) → `SUCCESS` | `FAILED` | `REVERSED` (the last two: money returned). A withdrawal Paystack hasn't settled after 15 minutes is checked with Paystack every 10 minutes.

**Success Response** `201 Created`:
```json
{ "message": "Withdrawal request submitted successfully", "reference": "WITHDRAWAL_…", "amount": 5000000, "status": "PENDING",
  "bankAccount": { "accountNumber": "******6789", "bankName": "GTB", "accountName": "…" }, "transferData": { … } }
```
If Paystack couldn't be reached to confirm the transfer started, `message` says it's being confirmed with the bank and `transferData` is absent; the money comes back by itself if it doesn't go through.

**Repeated request** (same `Idempotency-Key`) `201 Created`: the first withdrawal, with its current status:
```json
{ "message": "Withdrawal already submitted", "reference": "WITHDRAWAL_…", "amount": 5000000, "status": "SUCCESS",
  "bankAccount": { "accountNumber": "******6789", "bankName": "GTB" }, "replayed": true }
```
`status` is `PENDING` | `SUCCESS` | `FAILED` | `REVERSED`.

**Error Responses**:
- `400 WITHDRAWAL_FAILED` `{ reference }` — Paystack refused the transfer and nothing was sent: the money is **already back in the wallet**; try again later.
- `400` — insufficient balance (owners)
- `400 INVALID_IDEMPOTENCY_KEY` — the `Idempotency-Key` header isn't 8–100 letters, digits, `-` or `_`
- `402 INSUFFICIENT_BALANCE` `{ shortfall }` — another withdrawal or payment took the money at the same moment; nothing was taken for this one
- `409 IDEMPOTENCY_KEY_REUSED` `{ reference }` — that key was already used for a withdrawal with a different amount or bank account; make a new key for a new withdrawal
- `400 WITHDRAWAL_TOO_SMALL` `{ min }` / `400 MORE_THAN_WITHDRAWABLE` `{ available }` (organisers)
- `403` — not an owner or organiser with entry fees
- `404` — no default bank account found

---

## Monthly Passes

A **monthly pass** is one player's 30-day pass for one **monthly** pitch (`tier: "paid"`, `pricingOption: "monthly"`). The price is the pitch's `paymentPerPersonMonthly` (kobo), now described as **the price of a 30-day pass**.

> **Sessions:** a session at a monthly pitch has no bill. Configuring or joining it needs a pass covering its `startTime` (`402 PASS_REQUIRED` otherwise; see `POST /sessions/join/:sessionId`). **Leaving a session or a cancelled session never refunds a pass**: the pass is for the pitch, not one session. A player who leaves just stops being one of that session's `passHolders`.

**Rules**
- A pass covers `startsAt ≤ time < endsAt`, and `endsAt = startsAt + 30 days`.
- **Buying early never loses days:** a new pass starts when the player's current pass at that pitch ends (`state: "QUEUED"` until then).
- **Paying:** from the **wallet** (price + commission, active at once) or **through Paystack** (card, bank transfer…: price + commission + processing fee, active when the Paystack webhook confirms it). A ₦20,000 pass at 15%: **₦23,000** from the wallet, **₦23,547.41** by card. The owner is credited the price at once either way. Price changes only affect passes bought after the change.
- **One open checkout per player per pitch.** A Paystack checkout lapses after **30 minutes** unpaid. Starting a new purchase (e.g. switching from Paystack to the wallet) first checks the open card checkout with Paystack: paid after all → `alreadyPaid`; otherwise it's closed.
- **Refunds:** a payment that can't become a pass is refunded in full and never credited to anyone: a payment on a closed or lapsed checkout, or after the pitch stopped being monthly.
- **Paused sales:** if the owner has paused sales (`monthlyPassSalesPaused: true`), new checkouts are refused. Passes already sold stay valid.

**Moving existing data over (once, at deploy):** `npm run migrate:monthly-passes` (use `-- --dry-run` first). It:
- turns each paid monthly session payment from the last 30 days into a pass (several for one player at one pitch are chained, so nobody loses days);
- converts open, unplayed sessions at monthly pitches to pass sessions (no bill), recording members whose pass covers them;
- cancels unpaid monthly bills. Those players stay in the session and must buy a pass to be covered. If one of them pays the old bill's page anyway, it's refunded in full automatically.

It prints anything that needs a person: full sessions that now need teams (`POST /sets/create/:id`), and paid monthly bills too old to become a pass. It's safe to run again.

**Pass states** (`state` in responses)

| `state` | Meaning |
|---|---|
| `PENDING` | Checkout opened, not paid yet |
| `QUEUED` | Paid, starts later (bought before the current pass ends) |
| `ACTIVE` | Paid and covering now |
| `EXPIRED` | Paid, ended |
| `REFUND_PENDING` / `REFUNDED` / `REFUND_FAILED` | A payment being / been returned |
| `CANCELLED` | Checkout lapsed or closed unpaid (not listed) |

**Pass object**
```json
{
  "_id": "…", "locationId": "…",
  "pitch": { "_id": "…", "name": "Lekki Turf", "address": "…", "pitchPhoto": null },
  "state": "ACTIVE",
  "startsAt": "2026-12-01T13:00:00.000Z", "endsAt": "2026-12-31T13:00:00.000Z", "daysLeft": 30,
  "amount": 2310000, "baseAmount": 2000000, "commissionAmount": 300000, "processingFee": 10000,
  "paidAt": "2026-12-01T13:00:00.000Z",
  "method": "WALLET"
}
```
`method`: `WALLET` or `PROVIDER` (through Paystack); `null` for passes bought before wallet payments. `pitch` is filled in on `GET /user/monthly-passes`, and `null` elsewhere. `daysLeft` counts to `endsAt`, and is `null` unless the pass is paid and not over.

---

### POST /location/:locationId/monthly-pass/checkout
Buys a 30-day pass at this pitch, from the wallet or through Paystack. Tapping again returns the same Paystack checkout while it's open.

**Auth required**: Yes (JWT cookie)

**Body** (optional):
```json
{ "method": "WALLET", "holdSessionId": "…" }
```
`method`: `WALLET` or `PROVIDER` (through Paystack: card, bank transfer…). Default `PROVIDER`, so app builds that send no body keep working.
`holdSessionId` is buy-to-join (screen M06): it holds the player's spot in that session (at this pitch) while the checkout is open. When the payment is confirmed they're added to the session automatically, if it still has room. If it doesn't, they keep the pass, which is for the pitch, not that session.

**Success Response** `201`, wallet — paid at once (buy-to-join: already added to the session):
```json
{ "status": "PAID", "reference": "MONTHLY_PASS_…", "quote": { "amount": 2000000, "commission": 300000, "processingFee": 0, "total": 2300000 }, "pass": { …pass object } }
```

**Success Response** `201`, through Paystack:
```json
{
  "status": "PENDING",
  "checkoutUrl": "https://checkout.paystack.com/…",
  "passId": "…",
  "authorizationUrl": "https://checkout.paystack.com/…",
  "accessCode": "…",
  "reference": "MONTHLY_PASS_…",
  "amount": 2310000, "baseAmount": 2000000, "commissionAmount": 300000, "processingFee": 10000,
  "expiresAt": "2026-12-01T13:30:00.000Z"
}
```
`authorizationUrl` = `checkoutUrl` (kept for older app builds). If an earlier checkout was already paid but the webhook hasn't arrived, the server confirms it and returns `{ "alreadyPaid": true, "status": "confirmed", "pass": { …pass object } }`. Don't open Paystack in that case.

Payment is confirmed **only** by the Paystack webhook. After Paystack returns, poll `GET /location/:locationId/monthly-pass/me` until `current` (or `queued`) shows the pass.

**Errors**:
- `402` `details.code: "INSUFFICIENT_BALANCE"`, `details.shortfall` (kobo): wallet too low. Nothing was taken and no spot is held; top up or pay with Paystack.
- `400` `details.code: "NOT_A_MONTHLY_PITCH"`: the pitch doesn't sell passes.
- `409` `details.code: "PASS_SALES_PAUSED"`: the owner has paused pass sales.
- `409` `code: "CHECKOUT_IN_PROGRESS"`: another request is preparing this checkout; try again.
- `404`: pitch (or `holdSessionId` session) not found.
- With `holdSessionId`:
  - `409` `SESSION_FULL`: no spot left to hold.
  - `400` `SESSION_NOT_AT_PITCH` / `SESSION_DOES_NOT_NEED_PASS`.
  - `409` `SESSION_CLOSED`: started, finished or cancelled.
  - `409` `ALREADY_IN_SESSION`.
  - `409` `ALREADY_HAS_PASS`: they already have a pass covering it, so just join.
  - `409` `PASS_WOULD_NOT_COVER`: a pass bought now would end before the session starts.

---

### GET /location/:locationId/monthly-pass/me
This pitch's pass price, and the signed-in player's pass(es) here.

**Auth required**: Yes (JWT cookie)

```json
{
  "locationId": "…",
  "isMonthlyPitch": true,
  "salesPaused": false,
  "price": { "baseAmount": 2000000, "commissionPercentage": 15, "commissionAmount": 300000, "processingFee": 10000, "amount": 2310000 },
  "walletPrice": { "baseAmount": 2000000, "commissionPercentage": 15, "commissionAmount": 300000, "processingFee": 0, "amount": 2300000 },
  "provider": "paystack",
  "current": { …pass object, "state": "ACTIVE" } ,
  "queued": [ { …pass object, "state": "QUEUED" } ]
}
```
`price` (through Paystack) and `walletPrice` are `null` when the pitch isn't selling passes (not monthly, or paused). The `402 PASS_REQUIRED` from joining a session carries the same `price` and `walletPrice` in `details.pass`. `current` is `null` when no pass covers now.

---

### GET /user/monthly-passes
Every pass the signed-in player has, newest first: active, queued, expired, pending, and refunds. Each has `pitch` filled in.

**Auth required**: Yes (JWT cookie)

---

### GET /location/:locationId/monthly-passes
Owner view (screen M01): who holds a pass now or queued, and pass income.

**Auth required**: Yes (JWT cookie) + `IsOwnerGuard`, and you must own this pitch (`403` otherwise).

```json
{
  "locationId": "…",
  "activeCount": 12,
  "queuedCount": 3,
  "revenue": 30000000,
  "salesPaused": false,
  "passes": [ { …pass object, "player": { "_id": "…", "firstName": "Ada", "lastName": "Obi", "nickname": "ada9", "avatar": null, "position": "MF" } } ]
}
```
`revenue` is everything credited to the owner for passes at this pitch, all time (kobo).

---

## Banks

Reference list of supported banks, synced from Paystack via `npx ts-node -r tsconfig-paths/register scripts/seed-banks.ts`. Used to populate bank-selection dropdowns when adding a `POST /wallet/bank-accounts` entry.

### GET /banks
List all active banks (Nigeria, NGN by default).

**Auth required**: Yes (JWT cookie)

**Caching**: The result is cached **in-memory for 24 hours** per server instance — the first request after startup (or cache expiry) reads from MongoDB, every subsequent request across all users is served from memory with no DB hit.

**Success Response** `200 OK`:
```json
[
  {
    "_id": "...",
    "paystackId": 1,
    "name": "Access Bank",
    "slug": "access-bank",
    "code": "044",
    "longcode": "044150149",
    "gateway": "emandate",
    "payWithBank": false,
    "supportsTransfer": true,
    "availableForDirectDebit": true,
    "active": true,
    "country": "Nigeria",
    "currency": "NGN",
    "type": "nuban",
    "isDeleted": false
  }
]
```

---

## Settings

Platform-wide configuration — a singleton document, created on first read. Commission defaults to **15%**; the processing fee to **1.9% + ₦100** (₦100 waived under ₦2,500, capped at ₦2,000). Existing databases are moved to 15% by `npm run migrate:platform-wallets` only if no super admin has ever set the commission.

### GET /settings/commission
Get the current platform commission percentage.

**Auth required**: Yes (JWT cookie + `SUPER_ADMIN` role)

**Success Response** `200 OK`:
```json
{
  "commissionPercentage": 5,
  "commissionUpdatedBy": "507f...",
  "commissionUpdatedAt": "2026-07-16T10:00:00.000Z"
}
```

---

### PATCH /settings/commission
Update the platform commission percentage. Takes effect for payments created *after* this call — payments already in flight keep the rate they were created with (see `commissionPercentage` on `SessionPayment`).

**Auth required**: Yes (JWT cookie + `SUPER_ADMIN` role)

**Request Body**:
```json
{ "percentage": 5 }
```

**Field Notes**:
- `percentage`: number, `0`–`100`

**Success Response** `200 OK`: Updated settings document.

**Error Responses**:
- `400` — percentage outside 0–100

---

### GET /settings/min-contribution
Smallest contribution (kobo) a player can make into a POOL session. Super admin only.

**Success Response** `200 OK`:
```json
{ "minContributionAmount": 50000 }
```

Defaults to `50000` (₦500). A contribution smaller than this is still accepted if it exactly clears what's left in the pot.

### PATCH /settings/min-contribution
**Auth required**: Yes (JWT cookie + `SUPER_ADMIN` role)

**Request Body**:
```json
{ "amount": 50000 }
```
- `amount`: whole number of kobo, ≥ 0

### GET /settings/processing-fee
The processing fee players pay on top of price + commission. Super admin only.

**Success Response** `200 OK` (percent, then kobo):
```json
{ "percent": 1.9, "flat": 10000, "flatWaivedBelow": 250000, "cap": 200000 }
```

### PATCH /settings/processing-fee
Update any of the fields. Takes effect for payments created afterwards (each payment snapshots its fee).

**Auth required**: Yes (JWT cookie + `SUPER_ADMIN` role)

**Request Body** (all optional):
```json
{ "percent": 1.9, "flat": 10000, "flatWaivedBelow": 250000, "cap": 200000 }
```
- `percent`: 0–99. Set above Paystack's ≈1.5% on purpose — the difference is platform income.
- `flat`, `flatWaivedBelow`, `cap`: whole kobo, ≥ 0.

---

## Location Billing

Endpoints for location owners to view session payment history grouped by team and validate per-team payment completeness.

All endpoints under `/billing/location` require `IsOwnerGuard`.

---

### GET /billing/location/:locationId/transactions
Get paginated transaction history for a location, grouped by calendar date. Each entry represents one team (Set) within one session.

**Auth required**: Yes (JWT cookie + `IsOwnerGuard`)

**Path Parameters**:
- `locationId` — location ID

**Query Parameters**:
- `page` (number, default: 1)
- `limit` (number, default: 20)

**Success Response** `200 OK`:
```json
{
  "data": [
    {
      "date": "2026-03-20",
      "entries": [
        {
          "teamName": "Team 1",
          "sessionId": "507f...",
          "setId": "507f...",
          "sessionStartTime": "2026-03-20T17:00:00.000Z",
          "pricingOption": "hourly",
          "paymentAmount": 150000,
          "teamSize": 5,
          "membersPaid": 5,
          "totalPaid": 750000,
          "expectedTotal": 750000,
          "paymentStatus": "COMPLETE",
          "paidAt": "2026-03-20T17:05:00.000Z"
        },
        {
          "teamName": "Team 2",
          "sessionId": "507f...",
          "setId": "507f...",
          "sessionStartTime": "2026-03-20T17:00:00.000Z",
          "pricingOption": "hourly",
          "paymentAmount": 150000,
          "teamSize": 5,
          "membersPaid": 3,
          "totalPaid": 450000,
          "expectedTotal": 750000,
          "paymentStatus": "PARTIAL",
          "paidAt": "2026-03-20T17:10:00.000Z"
        }
      ]
    }
  ],
  "pagination": {
    "page": 1,
    "limit": 20,
    "total": 45,
    "totalPages": 3
  }
}
```

**Field Notes**:
- `paymentStatus`: `"COMPLETE"` (all team members paid) | `"PARTIAL"` (some paid) | `"UNPAID"` (none paid)
- `date` — ISO date string (`YYYY-MM-DD`), the **Lagos** calendar day of the latest payment in that group
- Only `PAID` payments are included — pending/failed records are excluded
- `paymentMode`: `"PER_PERSON"` | `"POOL"`
- **POOL sessions** (hourly, total price split between players) appear as **one entry per session**, not per team, since the total is owed by the session as a whole:
  - `teamName` is `"Whole session"`, `setId` is `null`
  - `teamSize` is the number of session members
  - `membersPaid` counts distinct players who contributed (a player who topped up is counted once)
  - `totalPaid` is the sum of all paid contributions
  - `expectedTotal` is the session's `paymentTarget`
  - `paymentStatus` is `"COMPLETE"` once `totalPaid >= expectedTotal`, otherwise `"PARTIAL"`
  - `paymentAmount` is `0` for these sessions

---

### GET /billing/location/:locationId/sessions/:sessionId/team-status
Validate payment completeness for every team in a single session. Shows each team's players, what was expected vs collected, and the shortfall.

**Auth required**: Yes (JWT cookie + `IsOwnerGuard`)

**Path Parameters**:
- `locationId` — location ID
- `sessionId` — session ID

**Success Response** `200 OK`:
```json
{
  "sessionId": "507f...",
  "sessionStartTime": "2026-03-20T17:00:00.000Z",
  "sessionStopTime": "2026-03-20T18:30:00.000Z",
  "paymentAmount": 150000,
  "pricingOption": "hourly",
  "sessionPaymentStatus": "PENDING",
  "grandExpected": 1500000,
  "grandPaid": 1050000,
  "shortfall": 450000,
  "allTeamsPaid": false,
  "teams": [
    {
      "setId": "507f...",
      "teamName": "Team 1",
      "totalPlayers": 5,
      "playersPaid": 5,
      "playersUnpaid": 0,
      "expectedTotal": 750000,
      "totalPaid": 750000,
      "shortfall": 0,
      "status": "COMPLETE",
      "playerDetails": [
        { "userId": "507f...", "status": "PAID", "amountPaid": 150000, "paidAt": "2026-03-20T17:05:00.000Z" }
      ]
    },
    {
      "setId": "507f...",
      "teamName": "Team 2",
      "totalPlayers": 5,
      "playersPaid": 3,
      "playersUnpaid": 2,
      "expectedTotal": 750000,
      "totalPaid": 450000,
      "shortfall": 300000,
      "status": "PARTIAL",
      "playerDetails": [
        { "userId": "507f...", "status": "PAID",     "amountPaid": 150000, "paidAt": "2026-03-20T17:08:00.000Z" },
        { "userId": "507f...", "status": "NOT_PAID", "amountPaid": 0,    "paidAt": null }
      ]
    }
  ]
}
```

**Field Notes**:
- `status` per team: `"COMPLETE"` | `"PARTIAL"` | `"UNPAID"`
- `playerDetails[].status`: `"PAID"` | `"PENDING"` | `"NOT_PAID"` (POOL sessions may also show `"EXPIRED"` for an abandoned checkout)
- `shortfall` — amount still outstanding (0 when complete)
- `allTeamsPaid` — `true` only when every team in the session has status `"COMPLETE"`
- `paymentMode`: `"PER_PERSON"` | `"POOL"`; `paymentTarget` is the session total for POOL, `null` otherwise

**POOL sessions** — the total is owed by the session, not per team:
- `grandExpected` = `paymentTarget`
- `grandPaid` = every paid contribution on the session, including from players no longer in a team (e.g. left after the pot was full)
- `shortfall` = `grandExpected − grandPaid`
- `allTeamsPaid` = pot is full
- Per team, `expectedTotal` and `shortfall` are `null`. `totalPaid` is what that team's players contributed. `status` is `"COMPLETE"` for every team once the pot is full, otherwise `"PARTIAL"` / `"UNPAID"` by whether the team's players have put anything in.
- `playerDetails[].amountPaid` sums all of a player's paid contributions

**Error Responses**:
- `404` — session not found
- `403` — session does not belong to this owner's location (checked against the location's owner, so this also applies before anyone has paid)

---

## Notifications

Real-time in-app notifications delivered over SSE. The server pushes events to the connected user — no polling needed.

**How it works:**
- The frontend opens `GET /notifications/stream` once on login and keeps it open
- When a relevant event occurs (e.g. a session is booked at the owner's location), the server pushes it down the open connection instantly
- Events are user-targeted — each user only receives their own notifications
- Built on Redis Pub/Sub so events are delivered correctly even when running multiple server instances
- Most events are also sent as an FCM push notification (if the target user has a registered device token via `PATCH /user/device-token`) — SSE for the live in-app feed, push for when the app isn't open. A push failure never affects SSE delivery or the action that triggered the notification.
- Some notification types (welcome, password reset, email verification, KYC submitted/approved/rejected, session created) are also sent by email — channel and template are decided per notification type internally, not per call site.

### GET /notifications/stream (SSE)
Open a persistent notification stream for the authenticated user.

**Auth required**: Yes (JWT cookie)

**Headers**: `Accept: text/event-stream`, `Cache-Control: no-cache`

**Events**:
```
// On connect
data: {"type":"connected","userId":"507f...","timestamp":1234567890}

// Session created at owner's location (sent to location owner)
data: {
  "targetUserId": "507f...",
  "type": "SESSION_CREATED",
  "title": "New Session Created",
  "body": "A session has been created at Lagos Sports Complex",
  "payload": { "sessionId": "507f...", "locationId": "507f..." },
  "timestamp": 1234567890
}

// Session configured at owner's location (sent to location owner)
data: {
  "targetUserId": "507f...",
  "type": "SESSION_CONFIGURED",
  "title": "Session Configured",
  "body": "A session at Lagos Sports Complex has been configured and is ready",
  "payload": { "sessionId": "507f...", "locationId": "507f..." },
  "timestamp": 1234567890
}

// Session moved to a new time (sent to location owner). Times are Lagos time.
data: {
  "targetUserId": "507f...",
  "type": "SESSION_RESCHEDULED",
  "title": "Session Rescheduled",
  "body": "A session at Lagos Sports Complex moved to Sunday 3 May 2026, 11:00 AM – 12:00 PM",
  "payload": { "sessionId": "507f...", "locationId": "507f..." },
  "timestamp": 1234567890
}

// Heartbeat (every 30s — keeps connection alive through proxies)
data: {"type":"heartbeat","timestamp":1234567890}
```

**Event Types**:
| Type | Trigger | Recipient |
|---|---|---|
| `SESSION_CREATED` | User calls `POST /sessions/start` at a location | Location owner |
| `SESSION_CONFIGURED` | Captain calls `POST /sessions/create/:sessionId`. The owner also gets a **"New session booked" email** with the pitch, date, time (Lagos), duration, format, rules, captain and payment | Location owner |
| `SESSION_RESCHEDULED` | Captain or owner calls `PATCH /sessions/reschedule/:sessionId`. The owner also gets a **"Session rescheduled" email** with the old time, the new time, who moved it, and the same details | Location owner |
| `SESSION_BROADCAST` | Captain/owner calls `POST /sessions/notify/:sessionId` | All session members |
| `ADMIN_BROADCAST` | Super admin calls `POST /notifications/broadcast` | Every user with a registered device token |
| `SESSION_REMINDER` | Automatic, 15 and 5 minutes before a session starts | Session members; plus the captain and pitch owner when it isn't fully paid |
| `REFEREE_INVITE` | Captain calls `POST /referees/:sessionId/invite`. `payload: { sessionId, refereeId }` | The invited user |
| `SESSION_VOTE_OPEN` | Player of the Session voting opens. `payload: { sessionId }`. Not delivered after voting closes | Every player eligible to vote |
| `SESSION_VOTE_RESULT` | Player of the Session result is counted. `payload: { sessionId }` | Every player eligible to vote |
| `BADGE_UNLOCKED` | A player unlocks a badge. `payload: { badgeId, badge, sessions, goals, assists }` | That player |
| `MATCH_RESULT_REVIEW` | A Referee-mode match ends (`PENDING_CONFIRMATION`). `payload: { matchId, sessionId }`. Not delivered after `reviewUntil` | Players allowed to confirm or dispute it |

**`SESSION_REMINDER`**: sent by a background job, so no endpoint triggers it. It goes out on this stream and as a phone push. Times in the text are Lagos time. Its `payload`:
```json
{
  "sessionId": "507f...",
  "minutesBefore": 15,
  "role": "member",
  "fullyPaid": false,
  "startTime": "2026-05-03T16:00:00.000Z"
}
```
- `minutesBefore`: `15` or `5`. If the server missed the 15-minute moment (e.g. it restarted), only the 5-minute one is sent. A session booked less than 15 minutes ahead gets a reminder with the real minutes left ("Kick-off in 12 min").
- `role`: `member` | `captain` | `owner`. A captain who is also playing gets two reminders: their player one and a captain one.
- `fullyPaid`: use it to choose the action button. `true` → "View game"; `false` → "Pay now" for members, "Manage game" (reschedule/cancel) for the captain and owner.
- The message depends on the situation:
  - **Fully paid or free:** members get "Kick-off in 14 min — Your game at Lekki Pitch starts at 5:00 PM — get ready!"
  - **Pool not covered:** members get "₦8,000 still needed for your 5:00 PM game… Pay now or it can't start."
  - **Per-player, not all paid:** players who owe get "You haven't paid…"; players who paid get "You're paid — waiting on 2 players…".
  - **Not full yet** (payment hasn't opened): members get "…still needs 3 more players before payment opens. Invite friends to join."
  - **Captain** (when not fully paid): "…Collect payment, reschedule or cancel." (or "Invite players, reschedule or cancel." when not full).
  - **Pitch owner:** only notified when the session isn't fully paid.
- A rescheduled session gets fresh reminders for its new time. Reminders for cancelled or moved sessions, and "please pay" reminders for sessions that have since been fully paid, are dropped before sending.

**Notes**:
- Reconnect automatically if the connection drops — browsers handle this natively with `EventSource`
- The heartbeat fires every 30 seconds to prevent proxy timeouts

---

### POST /notifications/broadcast
Send a free-text push notification to every user on the platform with a registered device token. Super admin only.

**Auth required**: Yes (JWT cookie + `SUPER_ADMIN` role)

**Request Body**:
```json
{
  "title": "New feature released",
  "body": "Check out the new pitch discovery map!"
}
```

**Success Response** `202 Accepted`:
```json
{ "message": "Broadcast started" }
```

**Notes**:
- Returns immediately — the actual sends happen in the background, in batches of 25, so the request doesn't stay open for however long a full platform-wide send takes.
- Push only, not email.
- If the server restarts mid-broadcast, that run is not resumed (no persistent queue backs this yet).

---

### POST /notifications/test-push
Send a push notification directly to a specific FCM device token. Super admin only. For testing the push pipeline against one device — does not look anything up in the database, so the token doesn't need to belong to a registered user.

**Auth required**: Yes (JWT cookie + `SUPER_ADMIN` role)

**Request Body**:
```json
{
  "fcmToken": "e3f8a1b2c4d5...",
  "title": "Test",
  "body": "Testing push notifications"
}
```

**Success Response** `200 OK`:
```json
{ "message": "Test push sent" }
```

**Notes**:
- Always returns `200` regardless of whether the push actually succeeded — delivery failures (e.g. an invalid/expired token) are caught internally and only logged server-side (`Notification sent successfully` / `Notification failed: ...`), never surfaced in the response. Check server logs to confirm a test actually landed.

---

### Notification delivery tracking (super admin)

Notifications sent through the **outbox** (currently `SESSION_REMINDER`, `REFEREE_INVITE`, `MATCH_RESULT_REVIEW`, `SESSION_VOTE_OPEN`, `SESSION_VOTE_RESULT`, `BADGE_UNLOCKED` and every tournament notification) are stored as rows that record exactly what happened. Delivery runs in the background with retries: the request that triggers a notification never waits on FCM or the email provider.

**Emails** (tournament notifications): a row can carry its email (`email: { type, to, status, attempts, lastError, sentAt }`), delivered separately from the push. Every 5 seconds a background job sends due emails in batches (one provider call per template, each address once per batch), marks each recipient `SENT`, and retries the ones that failed after 30s, 2 min and 10 min; after the third failed attempt the email is `FAILED`. Other emails (session at-risk/auto-cancel, account deleted) are still sent directly, without retries.

Each row has:
- `status`: `PENDING` → `SENDING` → one of:
  - `SENT`;
  - `FAILED`;
  - `SKIPPED` (no longer relevant or past its deadline, so deliberately not sent).
- `deliveredVia`: `["in_app","push"]` if the phone push was accepted by FCM, `["in_app"]` if not.
- `pushResult`: what happened, one of:

  | `pushResult` | Meaning |
  |---|---|
  | `PUSHED` | FCM accepted the push |
  | `NO_DEVICE` | the user has no device registered |
  | `INVALID_TOKEN` | the device token is dead; it's cleared from the user |
  | `PUSH_DISABLED` | Firebase isn't configured |
  | `RETRYABLE` | temporary FCM/Redis problem (the last try if `FAILED`) |
  | `PERMANENT` | FCM rejected it and retrying won't help |
  | `EXPIRED` / `OBSOLETE` | skipped |

- `attempts`, `lastError` (FCM's error code and message), `fcmMessageId`, `sentAt`.
- Retries: temporary failures are retried after 30s and then 2 min, and become `FAILED` once the third attempt fails. `SENT` rows are kept 30 days, `FAILED` rows 90 days.
- `SENT` means FCM accepted the push. FCM doesn't report whether the user saw it. The in-app stream only reaches users with the app open at that moment.

#### GET /admin/notifications/summary?hours=24
Counts for the period (default: last 24 hours).

```json
{
  "since": "2026-10-12T18:00:00.000Z",
  "total": 120,
  "byStatus": { "SENT": 115, "FAILED": 2, "SKIPPED": 3 },
  "sent": { "pushed": 98, "inAppOnlyNoDevice": 15, "inAppOnlyInvalidToken": 2 },
  "failed": { "pushDisabled": 0, "permanent": 1, "retriesExhausted": 1 },
  "emails": { "sent": 40, "waiting": 2, "failed": 0 }
}
```

#### GET /admin/notifications?status=FAILED&type=SESSION_REMINDER&userId=&page=1&limit=50
Notification rows, newest first, with their errors. All filters are optional. `limit` max is 200.

#### POST /admin/notifications/:id/retry
Puts a `FAILED` or `SKIPPED` notification back in the queue, and/or its `FAILED` email (attempts reset). Returns the row. `404` if neither the notification nor its email gave up.

**Auth required** (all three): Yes (JWT cookie + `SUPER_ADMIN` role)

---

## Admin

### GET /wallet/user/:userId
Get wallet details for any user. Super admin only.

**Auth required**: Yes (JWT cookie + `SUPER_ADMIN` role)

**Path Parameters**:
- `userId` — user ID

**Success Response** `200 OK`: Wallet document.

---

### PATCH /location/:locationId/monthly-pass-sales
Pause or resume selling (and renewing) monthly passes at this pitch. Owner only. Passes already sold stay valid.

**Auth required**: Yes (JWT cookie + `IsOwnerGuard`); you must own the pitch.

**Request Body**: `{ "paused": true }`

**Success Response** `200 OK`:
```json
{
  "message": "Monthly pass sales paused",
  "monthlyPassSalesPaused": true,
  "activePasses": 12,
  "lastPassEndsAt": "2026-12-06T13:00:00.000Z"
}
```
While paused, `POST /location/:locationId/monthly-pass/checkout` returns `409 PASS_SALES_PAUSED`, and a player without a pass who tries to join gets `402 PASS_REQUIRED` with `pass.price: null`. Once `lastPassEndsAt` has passed, the pitch can switch to hourly.

---

### PATCH /location/:locationId/pricing-options
Update pricing options for a location. Owner only.

**Auth required**: Yes (JWT cookie + `IsOwnerGuard`)

**Path Parameters**:
- `locationId` — location ID

**Request Body**:
```json
{
  "tier": "paid",
  "pricingOption": "hourly",
  "pricePerHour": 2000000
}
```

**Other valid payloads**:
```json
{
  "tier": "paid",
  "pricingOption": "monthly",
  "paymentPerPersonMonthly": 2000000
}
```

```json
{
  "tier": "free"
}
```

**Field Notes**:
- `tier`: `"free"` | `"paid"` (required)
- If `tier` is `"paid"`, the owner must already have at least one active bank account on file (`POST /wallet/bank-accounts`) — switching to paid with no payout destination configured is rejected
- If `tier` is `"paid"`, `pricingOption` is required
- If `pricingOption` is `"hourly"`, `pricePerHour` (total for the pitch per hour, kobo) must be greater than `0`. Existing sessions keep the price they were configured with.
- If `pricingOption` is `"monthly"`, `paymentPerPersonMonthly` (price of a 30-day pass) must be greater than `0`. A price change only affects passes bought after it; sold passes keep their price and dates.
- Setting `tier` to `"free"` clears `pricingOption`, `pricePerHour`, `paymentPerPersonHourly` (legacy), and `paymentPerPersonMonthly`

**Monthly passes and switching** (see [Monthly Passes](#monthly-passes)):
- **→ hourly is blocked while monthly passes are running** at this pitch. "Running" means paid passes that haven't ended (including queued ones), or a checkout being paid right now. This also applies when the pitch is currently free, so monthly → free → hourly can't get round it. The response is `409`:
  ```json
  {
    "statusCode": 409,
    "message": "Monthly passes are still running at this pitch — the last one ends on 6 Dec 2026. Pause pass sales, then switch to hourly after that.",
    "details": { "code": "PASSES_ACTIVE", "activeCount": 12, "pendingCount": 0, "lastEndsAt": "2026-12-06T13:00:00.000Z" }
  }
  ```
  To get there, the owner pauses pass sales (`PATCH /location/:locationId/monthly-pass-sales`) and switches once `lastEndsAt` has passed.
- **→ free is allowed at any time, with no refunds.** Passes already sold stay valid by date, and count again if the pitch goes monthly again later.
- **Upcoming sessions** at the pitch that needed a pass (`requiresPass`) stop needing one when it leaves monthly:
  - going **free**, they become free sessions;
  - going **hourly**, they become pool sessions at the new price. That's `pricePerHour` × hours, rounded **up** to whole hours, so a 1h30 session pays for 2 hours.

  Sessions already played or cancelled are untouched.
- **hourly → monthly** is allowed. Sessions already booked keep their pool payment; new sessions need passes.

**Success Response** `200 OK`:
```json
{
  "message": "Location pricing options updated successfully",
  "location": { ...updatedLocationDocument },
  "passSessionsChanged": 2
}
```

**Error Responses**:
- `400` — invalid pricing payload for selected tier/pricing option, or switching to `"paid"` with no active bank account on file
- `403` — not the owner of this location
- `404` — location not found

---

### PATCH /location/:locationId/opening-hours
Update a location's opening and closing hours. Owner only. Both fields are required together — this isn't a partial update, to avoid ending up with a mismatched pair (e.g. a stale closing time that's now before the new opening time).

These hours are what `POST /sessions/start` and session creation check against (`validateSessionWithinOperatingHours` in `sessions.service.ts`) to reject session times outside them, so changing them takes effect on the next session booking, not retroactively on existing sessions.

**Auth required**: Yes (JWT cookie + `IsOwnerGuard`)

**Path Parameters**:
- `locationId` — location ID

**Request Body**:
```json
{ "openingHour": "08:00", "closingHour": "22:00" }
```

**Field Notes**:
- Both fields required, format `HH:mm` (24-hour)
- All times are **Lagos time** (WAT, UTC+1), whatever timezone the server runs in. `closingHour` earlier than `openingHour` means open overnight (e.g. `23:00`–`05:00`, and a game from 23:30 to 01:00 is fine). The same time for both (e.g. `00:00`–`00:00`) means open 24 hours.

**Success Response** `200 OK`:
```json
{
  "message": "Opening hours updated",
  "location": { "_id": "507f...", "name": "Arena Lagos", "openingHour": "08:00", "closingHour": "22:00", ... }
}
```

**Error Responses**:
- `400` — `closingHour` is not after `openingHour`
- `401` — authenticated owner does not own this location
- `403` — caller is not an owner at all
- `404` — location not found

---

### POST /admin/billing/fund-wallet
Manually credit a user's wallet. Super admin only.

**Auth required**: Yes (JWT cookie + `SUPER_ADMIN` role)

**Request Body**:
```json
{
  "userId": "507f...",
  "amount": 500000
}
```

**Success Response** `201 Created`:
```json
{
  "message": "Wallet funded successfully",
  "transaction": { ...transactionDocument }
}
```

---

### POST /admin/billing/sessions/:sessionId/recompute-pool
Rebuilds a POOL session's `amountPaid` / `amountReserved` counters from its payment rows (the source of truth), completes the pot if that shows it full, and broadcasts the result. Super admin only — for reconciliation if a drift warning shows up in the logs.

**Success Response** `201 Created`:
```json
{ "sessionId": "507f...", "amountPaid": 1200000, "amountReserved": 0 }
```

---

### GET /admin/billing/commission-summary
i-One's revenue, from the platform wallet's ledger. Super admin only.

**Auth required**: Yes (JWT cookie + `SUPER_ADMIN` role)

**Success Response** `200 OK` (kobo):
```json
{
  "platformBalance": 16249,
  "commission": { "earned": 60000, "reversed": 30000, "net": 30000 },
  "processingFees": { "collected": 8910, "paidToPaystack": 22661, "surplus": -13751 },
  "auditRecords": { "commissionRecords": 2, "grossCommission": 60000, "reversedCommission": 30000 }
}
```

**Notes**:
- `platformBalance` is all of i-One's money: `commission.net + processingFees.surplus`.
- `commission.reversed` is commission handed back on refunds.
- `processingFees.surplus` is fees collected minus what Paystack actually charged. It's usually positive (we charge 1.9%, Paystack ≈1.5%) and dips when foreign cards cost more. It also includes Paystack's fee on owner wallet funding, which payers aren't charged.
- `auditRecords` sums the per-payment `PlatformCommission` records, including any from before the platform wallet existed.

### GET /admin/billing/platform
The platform wallet plus what's owed to pitch owners. Super admin only.

**Success Response** `200 OK`: everything in `commission-summary`, plus:
```json
{ "owedToOwners": 200000, "ownerWallets": 1, "totalHeld": 216249 }
```
- `owedToOwners`: sum of all owner wallet balances.
- `totalHeld = owedToOwners + platformBalance`: the money that should be held for owners and i-One combined.

---

## Webhooks

### POST /webhooks/:provider (Paystack: `POST /webhooks/paystack`, unchanged)
Receive and process events from a payment provider. **Called by the provider, not by your frontend.** The provider named in the URL checks the signature and parses the event; unknown provider → `404`.

**Payments made through the payment orchestrator** (wallet top-ups today; tournament entries, passes and sessions as they move over) are confirmed by matching the event's reference to **our own pending transaction**. Where the money goes is never decided by the webhook's metadata. The amount must equal what we charged, or the charge is refunded and never credited.

**Auth required**: No (validated by `x-paystack-signature` header)

**Headers**:
- `x-paystack-signature` — HMAC SHA-512 signature from Paystack

**Handled Events**:
| Event | Action |
|---|---|
| `charge.success` (session) | metadata has `sessionId`+`userId` → confirms session payment, credits owner wallet with `baseAmount`, records commission (if any). POOL contributions are matched by `reference`; a contribution that would overfund the pot (or arrives for a cancelled session / a player who left) is confirmed then refunded in full |
| `charge.success` (orchestrator payment) | reference matches a pending orchestrator transaction → amount checked → credited once (redeliveries change nothing). Wrong amount, or the payment can no longer be accepted (e.g. wallet closed) → refunded, transaction `FAILED` with the reason |
| `refund.*` (orchestrator payment) | recorded on the payment's transaction (`apiCalls`); `refund.failed` / `needs-attention` marked `FAILED` on the webhook row for follow-up |
| `charge.success` (legacy v1 tournament) | metadata `type: "TOURNAMENT_REGISTRATION"` → not processed; logged as CRITICAL for a manual refund (v1 was removed). Tournament entry payments arrive with the next release |
| `charge.success` (cancelled bill) | a per-player bill that was cancelled (`EXPIRED`, e.g. by the monthly pass migration) gets paid on a page the player still had open → refunded in full, credited to nobody (`metadata.neverCredited`); its `refund.processed` doesn't debit the owner |
| `charge.success` (monthly pass) | metadata has `type: "MONTHLY_PASS"` + `passId` → activates the pass (30 days, queued after the player's current pass), credits the owner `baseAmount` (`MONTHLY_PASS`) and posts commission/fees to the platform wallet. A payment that can't become a pass (second charge, lapsed checkout, pitch no longer monthly) is refunded in full and credited to nobody. Refund events for those are matched by reference |
| `charge.success` (wallet funding) | metadata has `type: "WALLET_FUNDING"` + `walletId` → credits the owner's wallet and marks the pending transaction as SUCCESS |
| `transfer.success` | Withdrawal sent: `metadata.transferStatus: SUCCESS` |
| `transfer.failed` | The amount comes back to the wallet, once (`WITHDRAWAL_RETURNED_<reference>`; an organiser's withdrawable earnings too); `transferStatus: FAILED` |
| `transfer.reversed` | Same, `transferStatus: REVERSED`. Stored as its own event (`transfer.reversed_<reference>`), so a reversal after a success is never mistaken for a repeat |
| `refund.pending` / `refund.processing` | Logged only — the payment is already `REFUND_PENDING` from the initial refund request (`POST /sessions/cancel/:sessionId` or `DELETE /sessions/leave/:sessionId`) |
| `refund.processed` | Debits the owner's wallet by `baseAmount`, marks the `SessionPayment` as `REFUNDED`, and flips the session to `REFUNDED` once every paid member on it has cleared |
| `refund.failed` | Marks the payment `REFUND_FAILED` — needs manual follow-up/retry, no automatic retry |
| `refund.needs-attention` | Marks the payment `REFUND_NEEDS_ATTENTION` — Paystack couldn't determine the player's bank account from the original transaction. **Not currently automatable**: this app doesn't collect player bank details anywhere, so completing this requires an ops person to obtain them and call the retry-refund flow manually. |

**Idempotency**: Every webhook is stored in `WebhookEvent` before processing. A unique index on `eventId` means only one record ever exists per event. `eventId` is `data.reference` for charge/transfer events; refund events don't carry that field, so it's derived as `` `${event}_${data.transaction_reference}` `` instead.

- Duplicate delivery of an event that was **processed** → `{ "status": "duplicate" }`, nothing re-runs.
- If processing **throws**, the endpoint returns an error so Paystack redelivers, and the event stays `processed: false`. A redelivery more than 2 minutes after the last attempt reclaims and reprocesses it. This is safe because every step is idempotent: the atomic `PENDING → PAID` claim, the wallet credit's reference check, and the commission record's unique index.

**Success Response** `201 Created`:
```json
{ "status": "success" }
```

---


### Debugging payments from the database
Everything about a payment is stored, with secrets removed. Nothing here needs the logs.

**On the transaction** (`transactions`, payments made through the orchestrator):
- `paymentType`, `method` (`PROVIDER` / `WALLET`), `provider` (`paystack`), `channel` (`card`, `bank_transfer`, `ussd`…): what it was for, how, who took the money and how the payer paid inside the provider.
- `apiCalls`: every call we made to the provider for this payment (`initialize`, `verify`, `refund`…), each with `request`, `response`, `error`, `httpStatus`, `at`, `durationMs`. The last 20 are kept. `apiRequest` / `apiResponse` show the latest call.
- `metadata`: `chargedAmount`, `processingFee`, `commission`, `failureReason`, `refundedAmount`; tournament entries also `tournamentId`, `teamId`, `payerWalletId` (wallet payments), `poolAppliedAt`.
- `bucket: "HELD"`, `holdKey` (`tournament:<id>`): money credited to an organiser but not released. `HELD_RELEASED_<tournamentId>` is the release; `HELD_RETURNED_<tournamentId>` takes it back to held when a tournament is cancelled after release.
- `refund`: a confirmed payment being refunded — `state` (`CLAIMED` → `REVERSED`, the payee's and i-One's shares taken back, → `SENT`, the payer has it), `entry`, `commission`, `total`, `reason`, `attempts`, `lastError`. Anything stuck before `SENT` is retried every minute. The ledger rows are `REFUND_<reference>`, `COMMISSION_REVERSAL_<reference>` and, for wallet payments, `REFUND_TO_WALLET_<reference>`.

**On the webhook** (`webhookevents`, every delivery):
- `payload`: what the provider sent, with secrets removed.
- `reference`, `paymentType`.
- `outcome`: `CREDITED`, `REFUNDED`, `HANDLED` (a flow not yet on the orchestrator), `IGNORED`, `FAILED` or `REJECTED`, plus `outcomeDetail` (e.g. `amount mismatch: expected 1029562, got 1000000`).
- `error`, `attempts`: why processing failed and how often it was retried.
- `transactionIds`: the ledger rows it created.
- `deliveries`, `lastDeliveredAt`: duplicates are counted.
- `signatureValid: false`: a forged or mis-signed delivery. Kept for 30 days, then deleted automatically.

**Removed before storing:** the reusable card token (`authorization_code`), signatures, card prefix (`bin`) and expiry, and the customer's email, phone, names and IP. Each is replaced by `"[removed]"`. Kept: references, amounts, fees, status, channel, bank, card brand and last 4. Data stored before this release is cleaned by `npm run sanitize:webhook-payloads`.

## Universal / App Links

Serves the platform link-verification files that let iOS/Android open the app directly (instead of a browser) when a user taps a shared session link (`https://<link-domain>/sessions/:sessionId`) a tournament link (`https://<link-domain>/tournaments/:tournamentId`) or a team invite link (`https://<link-domain>/teams/join/:code`).
- **Tournament link:** the organiser shares it; the app opens the tournament (`GET /tournaments/:id`, guest-readable). Signed in, a team captain enters their team (`POST /tournaments/:id/entries`); other players ask their captain (`POST /tournaments/:id/entry-requests`) or create a team ([Team entries](#team-entries)).
- **Team invite link:** the app shows `GET /teams/invite/:code` (guest-readable), then `POST /teams/join` after sign-in.

**Not under the `/i-one` prefix** — these are fetched directly by the OS (Apple's CDN / Android's Digital Asset Links verifier) at the domain root, so `app.setGlobalPrefix('i-one', { exclude: [...] })` excludes both paths in `main.ts`.

### GET /.well-known/apple-app-site-association
Apple App Site Association (AASA) file. Built from `APPLE_TEAM_ID` + `APPLE_BUNDLE_ID` env vars.

**Auth required**: No

**Response** `200 OK`:
```json
{
  "applinks": {
    "apps": [],
    "details": [
      { "appID": "<APPLE_TEAM_ID>.<APPLE_BUNDLE_ID>", "paths": ["/sessions/*", "/tournaments/*", "/teams/join/*"] }
    ]
  }
}
```

### GET /.well-known/assetlinks.json
Android Digital Asset Links file. Built from `ANDROID_PACKAGE_NAME` + `ANDROID_SHA256_CERT_FINGERPRINTS` (comma-separated) env vars.

**Auth required**: No

**Response** `200 OK`:
```json
[
  {
    "relation": ["delegate_permission/common.handle_all_urls"],
    "target": {
      "namespace": "android_app",
      "package_name": "<ANDROID_PACKAGE_NAME>",
      "sha256_cert_fingerprints": ["<ANDROID_SHA256_CERT_FINGERPRINTS>"]
    }
  }
]
```

**Note**: both endpoints serve empty/invalid identifiers until the four env vars above are set (see `.env`) and the chosen link domain's DNS points at this backend, and the mobile apps ship the matching Associated Domains entitlement (iOS) / intent filter (Android). Until then the files are reachable but won't verify.

---

## Error Handling

All error responses follow this format:

```json
{
  "statusCode": 404,
  "timestamp": "2025-01-01T00:00:00.000Z",
  "path": "/user/profile",
  "message": "User not found"
}
```
- `message` — always a single string (for validation errors, the first problem found).
- Extra fields appear only when an endpoint sends them:
  - `code` and `nextStep` — actionable guard errors (below);
  - `details` — machine-readable context, e.g. the current score on a `409` from a score change (see *Recording safely on a bad network*).

### Common Status Codes

| Code | Meaning |
|---|---|
| `400` | Bad request / validation failed |
| `401` | Not authenticated or invalid credentials |
| `403` | Authenticated but not authorized (wrong role/guard) |
| `404` | Resource not found |
| `409` | Conflict (duplicate email, nickname, etc.) |
| `429` | Too many SSE connections |
| `500` | Server error |

### Guard Errors

Some `403` responses are actionable state transitions for the frontend:

```json
{
  "message": "Email verification is required before continuing",
  "code": "EMAIL_VERIFICATION_REQUIRED",
  "nextStep": "VERIFY_EMAIL"
}
```

```json
{
  "message": "Verification documents are required before continuing",
  "code": "OWNER_VERIFICATION_REQUIRED",
  "nextStep": "SUBMIT_VERIFICATION"
}
```

---

## Types & Interfaces

### User
```typescript
interface User {
  _id: string;
  firstName: string;
  lastName: string;
  email: string;
  nickname: string;
  avatar?: string;
  password: string;         // never returned in responses
  address: string;
  phoneNumber: string;
  position: 'GK' | 'DF' | 'MF' | 'FW' | 'ST';
  isOwner: boolean;
  role: 'USER' | 'SUPER_ADMIN';
  emailVerified: boolean;
  walletId?: string;        // set on verification approval
  currentSession?: string;
  height: number;
  dateOfBirth: Date;
  location: { type: 'Point'; coordinates: [number, number] };
  otp?: number;
  otpExpiration?: Date;
  otpVerified?: boolean;
  deletedAt?: string | null; // set when the account was deleted (anonymised); such users show as "Deleted player"
  createdAt: string;
  updatedAt: string;
}
```

### Session
```typescript
interface Session {
  _id: string;
  location: string;           // Location ID
  captain: string;            // User ID
  members: string[];          // User IDs
  maxNumber: number;          // the most players: maxPlayers (or setNumber × playersPerTeam from older apps)
  playersPerTeam: number;
  setNumber: number;          // 0 = no fixed number of teams; older apps only
  minsPerSet: number;
  timeDuration: number;       // total minutes
  startTime: Date;
  stopTime: Date;
  winningDecider: 'penalties' | 'both_off';
  rotationFormat: 'winner_stays' | 'round_robin';
  matchType: 'FRIENDLY' | string;
  inProgress: boolean;
  finished: boolean;
  isFull: boolean;
  paymentRequired: boolean;
  paymentAmount?: number;
  paymentMode?: 'POOL' | 'PER_PERSON'; // POOL for hourly sessions (default going forward); PER_PERSON for pre-pooling sessions
  requiresPass?: boolean;           // monthly pitch: no bill; members need a monthly pass covering startTime
  pricingOption?: 'hourly' | 'monthly'; // the pitch's pricing when the session was configured (snapshot)
  passHolders?: { userId: string; passId: string }[]; // members who joined with a pass (recorded at join)
  passHolds?: { userId: string; passId: string; expiresAt: string }[]; // spots held for players buying a pass to join
  paymentTarget?: number;   // POOL: total the session pays (kobo, before commission)
  amountPaid?: number;      // POOL: confirmed contributions (kobo). Concurrency guard / cache — use the pool snapshot for display
  amountReserved?: number;  // POOL: held by in-progress checkouts (kobo)
  paymentStatus: 'NOT_INITIATED' | 'PENDING' | 'COMPLETED' | 'EXPIRED'; // PER_PERSON: flips PENDING -> COMPLETED once every member's SessionPayment confirms as PAID. POOL: PENDING once the session fills (pot open), COMPLETED once paid >= paymentTarget
  paymentDeadline?: Date;
  allPaymentsCompleted: boolean; // mirrors paymentStatus === 'COMPLETED'
  status: 'OPEN' | 'CANCELLED' | 'COMPLETED' | 'REFUNDED'; // lifecycle status, layered on top of finished/paymentStatus/isFull above — see POST /sessions/cancel. Absent on sessions created before this field existed until the backfill migration runs.
  allRefunded: boolean;        // true once every paid member's refund has been confirmed by Paystack
  cancelReason?: 'NOT_READY' | 'NEVER_CONFIGURED' | 'NOT_ENOUGH_PLAYERS'; // set when the session was cancelled automatically (see "How sessions end on their own"); unset for a manual cancel
  createdAt: string;
  updatedAt: string;
}
```

### Location
```typescript
interface Location {
  _id: string;
  name: string;
  address: string;
  pitchPhoto?: string;
  location: { type: 'Point'; coordinates: [number, number] };
  friendly: boolean;
  tournament: boolean;
  tournamentHirePerHour?: number; // kobo per hour, display only
  city?: 'Lagos' | 'Abuja' | 'Port Harcourt' | 'Ibadan' | 'Benin City' | 'Kano';
  owner?: string;                   // User ID
  tier: 'free' | 'paid';
  pricingOption?: 'hourly' | 'monthly';
  pricePerHour?: number;            // total for the pitch per hour (kobo), set when pricingOption === 'hourly'
  paymentPerPersonHourly?: number;  // legacy per-player hourly price — no longer set
  paymentPerPersonMonthly?: number; // price of a 30-day monthly pass (kobo), set when pricingOption === 'monthly'
  monthlyPassSalesPaused?: boolean; // owner stopped selling/renewing passes; sold passes stay valid
  openingHour?: string;             // HH:mm Lagos time, e.g. "08:00"
  closingHour?: string;             // HH:mm Lagos time, e.g. "22:00". Earlier than openingHour = overnight; equal = 24 hours
  status?: 'pending_verification' | 'active' | 'rejected' | 'inactive'; // only 'active' (or missing) pitches are listed; 'inactive' = owner deleted their account
  createdAt: string;
  updatedAt: string;
}
```

### Verification
```typescript
interface Verification {
  _id: string;
  userId: string;
  idType: 'BVN' | 'NIN' | 'DRIVERS_LICENSE' | 'PASSPORT';
  idNumber: string;
  address: string;
  frontUrl: string;
  backUrl: string;
  locationPictures: string[];
  status: 'PENDING' | 'APPROVED' | 'REJECTED';
  rejectionReason?: string;
  createdAt: string;
  updatedAt: string;
}
```

### SessionPayment
```typescript
interface SessionPayment {
  _id: string;
  sessionId: string;
  userId: string;
  locationId: string;
  ownerId: string;
  amount: number;              // what the player is charged: baseAmount + commissionAmount
  baseAmount?: number;         // what the owner is credited (location's listed price). Absent on payments created before commission existed — treat as equal to `amount` (no commission) in that case.
  commissionAmount?: number;   // platform's cut, added on top of baseAmount. Never credited to the owner.
  commissionPercentage?: number; // commission rate snapshotted at the time this payment was created
  processingFee?: number;      // kobo, paid on top to cover Paystack's fee; never refunded. amount = baseAmount + commissionAmount + processingFee. Absent on older payments (= 0).
  paystackFee?: number;        // kobo, what Paystack actually charged (data.fees), recorded on confirmation
  status: 'PENDING' | 'PAID' | 'FAILED' | 'REFUND_PENDING' | 'REFUND_NEEDS_ATTENTION' | 'REFUND_FAILED' | 'REFUNDED' | 'EXPIRED'; // EXPIRED: POOL checkout reservation that timed out unpaid
  paymentReference: string;
  previousReferences?: string[]; // references superseded by a checkout retry — verified alongside `paymentReference` so a payment completed on an old, already-superseded checkout tab still gets caught
  transactionId?: string;
  paidAt?: Date;
  refundedAt?: Date;   // set only once refund.processed confirms the refund — absence means "never refunded"
  refundReference?: string; // Paystack's refund id, used to correlate incoming refund.* webhooks
  expiresAt?: Date;
  metadata?: {
    pricingOption?: 'hourly' | 'monthly'; // used for recurring payment checks
    paymentMode?: 'POOL';                 // set on POOL contribution rows (one row per contribution; a player may have several)
    [key: string]: any;
  };
  createdAt: string;
  updatedAt: string;
}
```

**Status lifecycle**: `PENDING` → `PAID` → (on refund request) `REFUND_PENDING` → (Paystack confirms) `REFUNDED`, or `REFUND_FAILED` / `REFUND_NEEDS_ATTENTION` if Paystack can't complete it. See Webhooks section.

### Set (Team)
```typescript
interface Set {
  _id: string;
  session: string;   // Session ID
  name: string;      // e.g. "Team 1", "Team 2"
  players: string[]; // User IDs
  createdAt: string;
  updatedAt: string;
}
```

### Wallet
```typescript
interface Wallet {
  _id: string;
  userId: string;
  kind: 'OWNER' | 'PLAYER' | 'PLATFORM';
  balance: number;            // spendable, kobo
  heldBalance: number;        // credited, not released yet (tournament entry fees)
  earningsAvailable: number;  // released earnings not withdrawn (organisers withdraw ≤ min(this, balance))
  status: 'ACTIVE' | 'SUSPENDED' | 'CLOSED';
  currency: string;           // 'NGN'
  createdAt: string;
  updatedAt: string;
}
```

### Transaction
```typescript
interface Transaction {
  _id: string;
  walletId: string;
  userId: string;
  type: 'CREDIT' | 'DEBIT';
  amount: number;
  balanceBefore: number;
  balanceAfter: number;
  status: 'PENDING' | 'SUCCESS' | 'FAILED' | 'REVERSED';
  source: 'SESSION_PAYMENT' | 'TOURNAMENT_REGISTRATION' | 'WALLET_FUNDING' | 'ADMIN_FUNDING' | 'WITHDRAWAL' | 'TRANSFER' | 'REFUND'
    | 'MONTHLY_PASS' | 'WALLET_REFUND' | 'TOURNAMENT_ENTRY' | 'TOURNAMENT_REFUND' | 'HELD_RELEASED' | 'HELD_RETURNED'
    | 'PLATFORM_COMMISSION' | 'COMMISSION_REVERSAL' | 'PROCESSING_FEE_COLLECTED' | 'PAYSTACK_FEE';
  bucket?: 'HELD';            // moved held money (absent = balance)
  reference: string;
  paystackReference?: string;
  description: string;
  sessionId?: string;
  createdAt: string;
  updatedAt: string;
}
```

### LedgerEntry
Immutable append-only record of every balance movement. The wallet `balance` field is a cached projection of the ledger.
```typescript
interface LedgerEntry {
  _id: string;
  walletId: string;
  transactionId: string;
  type: 'CREDIT' | 'DEBIT';
  amount: number;
  balanceAfter: number;  // wallet balance immediately after this entry
  reason: string;        // source label, e.g. "SESSION_PAYMENT"
  createdAt: string;
}
```

### BankAccount
```typescript
interface BankAccount {
  _id: string;
  userId: string;
  accountNumber: string; // last 4 only, "******3411", once Paystack holds the account; the full number only while PENDING (owner awaiting KYC approval)
  bankCode: string;
  bankName: string;
  accountName: string;
  paystackRecipientCode: string;
  isDefault: boolean;
  status: 'PENDING' | 'ACTIVE' | 'INACTIVE';
  createdAt: string;
  updatedAt: string;
}
```
