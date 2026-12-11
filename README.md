# Cheap Show: Discover. Connect. Go.

Locality-based discovery app for students. Browse events with entry prices and price drops, find budget hangouts,
mark Interested / Going, follow people, and control your online status.

**Stack:** Node.js + Express, SQLite (Node's built-in `node:sqlite`, nothing to compile), JWT login with bcrypt-hashed passwords, plain HTML/CSS/JS front-end.

## Run it

Needs **Node.js 22.13 or newer**.

```bash
npm install
npm start          # http://localhost:3000
```

The database file (`cheapshow.db`) is created and seeded automatically on first start.
For anything public, set a secret: `JWT_SECRET=some-long-random-string npm start`.

**Demo login:** `tinydino` / `TinyDino@123` (has followers, following and friend activity already). The other demo people (`meera_s`, `dev.rao`, `isha.p`, `rohan_b`) use `demo1234`.
Open the app in two browsers (or a private window) with two accounts to show live presence, follow and notifications.

`npm test` runs an API smoke test against a temporary database.

## Project layout

| File | Purpose |
|---|---|
| `server.js` | REST API, auth, validation, static hosting |
| `db.js` | SQLite schema, indexes, seed data |
| `public/index.html` | Front-end (calls the API with `fetch`) |
| `smoke.sh` | API smoke test |

## What is stored in the database

`users`, `events`, `places`, `user_interests`, `event_status` (Interested/Going), `saves`, `follows`,
`notifications`, `activity_daily` (time connected per day). Foreign keys are on, with cascading deletes.

## API

All routes are under `/api`. Routes marked **auth** need `Authorization: Bearer <token>`.

| Method | Route | What it does |
|---|---|---|
| POST | `/auth/register`, `/auth/login` | Create account / log in, returns a token |
| POST | `/auth/logout` **auth** | Marks you offline immediately |
| GET | `/bootstrap` **auth** | Everything the app needs after login |
| GET | `/events`, `/places` | List with filters (`cat`, `q`, `locality`, `maxPrice`); works logged out |
| GET | `/people`, `/social`, `/notifications`, `/activity` **auth** | Live data used for refresh |
| POST | `/events` **auth** | Post an event (also notifies matching users) |
| DELETE | `/events/:id` **auth** | Delete your own event |
| POST | `/events/:id/status` **auth** | `{status: "int" \| "go" \| null}`; "go" notifies your followers |
| PUT / DELETE | `/saves/:kind/:id` **auth** | Save / unsave (`kind` = `event` or `place`) |
| PUT / DELETE | `/follows/:userId` **auth** | Follow / unfollow |
| PATCH | `/me` **auth** | Status, privacy toggles, locality, at-event badge |
| PUT | `/me/interests` **auth** | Replace your interests |
| POST | `/notifications/read`, `/heartbeat` **auth** | Mark read / report presence |

## How the main features work

- **Presence:** the app sends a heartbeat every 30 seconds while the tab is visible. You count as online if your last heartbeat is under 90 seconds old and your status and privacy settings allow it. Invisible or hidden users appear offline.
- **Activity chart:** each heartbeat adds the elapsed seconds to today's total in `activity_daily`.
- **Privacy:** last seen, online status and the "stats" line are shown to others only if that user turned them on.
- **Event dates:** demo events are re-dated to the next upcoming day each time the server starts, so the "Happening today" section is never empty. Events disappear 6 hours after they start.

## Known limits (good "next steps" to mention)

- The demo people are seed data; their online dots are simulated until they log in.
- No password reset, email verification or rate limiting yet.
- Times use the server's timezone.
- Locality is a fixed list of three areas.
