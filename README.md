# JalopyBot

[![CI](https://github.com/kckirch/Jalopy-Bot/actions/workflows/ci.yml/badge.svg)](https://github.com/kckirch/Jalopy-Bot/actions/workflows/ci.yml)
[![License: ISC](https://img.shields.io/badge/License-ISC-blue.svg)](LICENSE)

JalopyBot is an open-source Discord bot and read-only inventory API for Idaho
salvage yards. It tracks when vehicles first appear, supports saved-search
alerts, and powers [JalopyBot.com](https://jalopybot.com) without publishing
Discord identities or saved searches.

The current yard set includes Jalopy Jungle locations in Boise, Caldwell,
Nampa, Garden City, and Twin Falls, plus Trusty Pick A Part.

## Features

- **Daily Saved-Search Alerts**: Receive scheduled Discord notifications for matching inventory.
- **Six-Yard Search**: Search one yard, the Treasure Valley group, or every supported yard.
- **First-Seen Tracking**: Distinguish newly discovered, active, and inactive inventory.
- **Flexible Filters**: Search by make, model aliases, year lists or ranges, and status.
- **Direct HTTP Scraping**: Collect inventory without a browser or driver.
- **Privacy-Preserving API**: Serve a vehicles-only SQLite snapshot to the public website.

## Why JalopyBot?

Source inventory pages do not consistently expose when a vehicle first
appeared. JalopyBot records that history in a private runtime database, uses it
for Discord search and alerts, and creates a separate vehicles-only snapshot
for public API consumers.

## Project layout

- `src/bot`: Discord startup, commands, handlers, and permissions.
- `src/scraping`: HTTP inventory collector and parsing helpers.
- `src/database`: Runtime schema, queries, and saved-search persistence.
- `src/notifications`: Scheduled scrapes and Discord alert processing.
- `src/api`: Read-only JSON and vehicles-only SQLite endpoints.
- `src/testing`: Opt-in live smoke tools.
- `test`: Isolated unit, integration, and recorded-fixture tests.

## Installation

1. Clone the repository:
    ```bash
    git clone https://github.com/kckirch/Jalopy-Bot.git
    cd Jalopy-Bot
    ```

2. Install the required dependencies:
    ```bash
    npm ci
    ```

3. Create the ignored runtime environment file from the checked-in example:
    ```bash
    cp .env.example src/.env
    ```

    At minimum, configure the following values in `src/.env`:
    ```env
    TOKEN=your_discord_token
    GUILD_ID=your_guild_id
    CLIENT_ID=your_client_id
    NEW_VEHICLES_CHANNEL_ID=your_new_vehicles_channel_id
    VEHICLE_DB_PATH=/absolute/path/to/vehicleInventory.db
    SCHEDULER_TIMEZONE=Etc/GMT+7
    SCRAPE_LOG_MODE=summary
    ```

    Keep the production database outside the Git checkout and set `VEHICLE_DB_PATH` to its absolute path. See [`.env.example`](.env.example) for every supported option.

    `SCHEDULER_TIMEZONE` defaults to `Etc/GMT+7` (fixed MST). Scrapes run at
    `05:00` and notifications at `05:45`. Startup and hourly checks at `:30`
    recover missed work. Manual scrapes use the same local calendar, even after
    midnight UTC. Only scheduled scrapes can mark a refresh complete.

    Notifications wait for one attempt to reconcile every configured yard.
    The digest and new-arrival alerts include only vehicles seen in that
    refresh. New arrivals stay `NEW` during same-day retries, even if a failed
    attempt missed them. They become `ACTIVE` when seen on another local day.
    A successful refresh with no arrivals still posts a heartbeat. See
    [Delivery recovery](#delivery-recovery) for retries, upgrades and uncertain
    outcomes.

4. Register slash commands (run on deploys or when command definitions change):
    ```bash
    npm run register:commands
    ```

5. Start the bot:
    ```bash
    npm start
    ```

    Or use one command for production cutovers:
    ```bash
    npm run start:prod
    ```

### Run as user services on Linux

The checked-in systemd user units keep both long-running processes supervised
without requiring an open shell session. They assume the checkout is at
`~/Jalopy-Bot`; change `WorkingDirectory` in both copied units when deploying
somewhere else.

```bash
npm ci --omit=dev
chmod 600 src/.env
mkdir -p ~/.config/systemd/user
cp deploy/systemd/*.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now jalopy-bot.service jalopy-inventory-api.service
```

If user services do not survive logout or reboot on the host, ask its
administrator to enable lingering for the deployment account. Check both
processes after a deploy:

```bash
systemctl --user status jalopy-bot.service jalopy-inventory-api.service
curl --fail http://127.0.0.1:8787/health
```

Run `npm run register:commands` separately whenever the Discord command
definitions change. Keep `src/.env` and the runtime database out of the Git
checkout as described above.

## Usage

### Discord Commands

- **`/commands`**: Show the in-Discord command guide.
- **`/search`**: Search by location, make, model, year, and status. Result
  controls provide pagination, location switching, **Edit Search**, **Save Alert**,
  and **Manage Alerts**. Location defaults to All. Make aliases such as `VW` and
  model spellings such as `4runner` / `4 runner` work consistently. With BMW
  selected, `3series` / `3 SERIES` includes the supported 3 Series variants.
  Autocomplete includes historical models. Invalid makes and no-result searches
  offer close-spelling choices; **Edit Search** opens a prefilled dialog. Suggestions
  never silently change your filters. Known models with no matches get guidance
  to relax years or location instead of being presented as spelling errors.
- **`/savedsearch`**: Privately view, run, pause/resume, or remove your saved
  alerts. **Test DMs** sends one test message only when clicked; it does not
  change alert settings. Removal requires confirmation. All (or no location)
  shows every alert; a yard or yard group shows alerts covering any of its yards.

To create an alert, run `/search make:BMW model:3series year:2006-2011`, review
the results and filters, then select **Save Alert**. Saving also works with zero
matches. New commands reject invalid years; use a four-digit year, an ascending
range, or comma-separated years/ranges. Existing saved filters are not migrated.

Alerts run on the daily schedule, not immediately after saving. The default
Active filter sends **all matching available vehicles**, including new arrivals;
it is not a new-arrivals-only subscription. Select status New for vehicles marked
NEW by the scrape lifecycle. DMs are sent when matches exist and delivery is
allowed. Pausing keeps the filters; resuming re-enables daily delivery. Test DMs
checks current DM permissions, not future delivery or scheduler health.

Search controls expire after two minutes and can only be used by the person
who ran the command. Each search message has its own independent session.
Expiration does not pause or delete an alert; rerun `/search` or `/savedsearch`
to reopen controls. Saved alert details and removal prompts list every excluded
model. If the alert changed since you opened it, review its current settings
before pausing, resuming or confirming removal again.
Edit dialogs wait up to 90 seconds for a submission. If the search expires first,
submitting within that window shows a private expiry notice and changes nothing.

### Guided families and generation shortcuts

After choosing a make, the response's **Search a family or generation** menu
offers the website's explicit model families, even when the original search has
results. For example, a BMW `328I` search can become **3 SERIES**, or a Volkswagen
`GOLF` search can include the **GOLF / GTI FAMILY**. Family selection keeps the
current years, location, and status. These are browsing groups, not assurances
of shared chassis or interchangeable parts.

BMW also has two **approximate US model-year shortcuts**: **E9x 3 Series
(2006–2013)** and **F3x 3 Series (2012–2019)**. Typing `E90`, `E9x`, `F30`, or
`F3x` puts the relevant choice first; it is applied only after you select it.
Generation selection replaces both the model and displayed year range, keeping
location and status. Inventory does not record chassis/VIN/body style, so
transition-year cars can overlap generations. F3x excludes M3/F80, M4, and
4 Series; E9x includes M3. Use the ordinary model family to search outside a
generation's window. A modal-edited year range further narrows that window.

Year-window references: BMW's [2006 sedan/wagon press kit](https://www.press.bmwgroup.com/usa/article/detail/T0019100EN_US/press-kit%3A-2006-bmw-3-series-sedans-and-sports-wagon?language=en_US),
[2012 3 Series launch](https://www.press.bmwgroup.com/usa/article/detail/T0124925EN_US/bmw-at-the-82nd-geneva-motor-show-2012?language=en_US),
and [2014 model-year changes](https://www.press.bmwgroup.com/usa/article/detail/T0151024EN_US/2014-model-year-changes?language=en_US);
the [2019 US model list](https://www.nhtsa.gov/sites/nhtsa.gov/files/documents/2019_aala_alpha_06042019.pdf)
includes the outgoing wagon/GT alongside the [new 2019 sedan](https://www.press.bmwgroup.com/usa/article/detail/T0285572EN_US/the-all-new-2019-bmw-3-series).

**Save Alert** stores exactly the successfully displayed filters. Explicit groups
use namespaced values such as `FAMILY: 3 SERIES` or `GENERATION: E9X (APPROX)` in
the existing model field; daily notifications and **Run Search** resolve the
same catalog. No schema migration or changes to existing saved alerts are
required. The catalog lives in `src/database/vehicleSearchGroups.js`; tests pin
the website family rules and generation boundaries. No website deployment or
slash-command registration change is required for these response controls.

### Maintenance commands

The following commands require elevated Discord permissions:

- **`/scrape`**: Run an inventory scrape for a location and optional make/model.
- **`/runtestscheduler`**: Recover the missed morning scrape and alert workflow.

### Database Structure

The database contains the following tables:

- **vehicles**:
  - `id`: Unique identifier for each vehicle.
  - `yard_id`: Identifier for the yard.
  - `yard_name`: Name of the yard.
  - `vehicle_make`: Make of the vehicle.
  - `vehicle_model`: Model of the vehicle.
  - `vehicle_year`: Year of the vehicle.
  - `row_number`: Row number where the vehicle is located.
  - `first_seen`: Date when the vehicle was first seen.
  - `last_seen`: Date when the vehicle was last seen.
  - `vehicle_status`: Status of the vehicle (e.g., NEW, ACTIVE, INACTIVE).
  - `date_added`: Date when the vehicle was added to the database.
  - `last_updated`: Date when the vehicle data was last updated.
  - `notes`: Additional notes about the vehicle.
  - `session_id`: Scrape session that most recently observed the vehicle.
  - `refresh_id`: Scheduled attempt that last observed the vehicle.
  - `discovery_session_id`: Local day of discovery, preserved across status changes.

- **saved_searches**:
  - `id`: Unique identifier for the saved search.
  - `user_id`: Unique identifier for the user.
  - `username`: Discord username captured with the search.
  - `yard_id`: Identifier for the yard.
  - `yard_name`: Name of the yard.
  - `make`: Make of the vehicle.
  - `model`: Model of the vehicle.
  - `year_range`: Year range for the search.
  - `status`: Status of the vehicle (e.g., NEW, ACTIVE, INACTIVE).
  - `frequency`: Frequency of notifications.
  - `last_notified`: Date when the user was last notified.
  - `create_date`: Date when the search was created.
  - `update_date`: Date when the search was last changed.
  - `alert_on_new`: Whether the search is configured to alert for new rows.
  - `priority`: Optional search priority.
  - `notes`: Additional notes about the search.

- **inventory_refreshes** records the scheduled attempt that reconciled each yard for a local day.
- **scheduled_job_runs** tracks the current claim and final summary for each job and day.
- **notification_deliveries** stores a content hash, part counts and delivery state for each day and saved search. Search ID zero identifies the daily channel digest. No message bodies or recipients are stored in this table.

The runtime database is private and must live outside the Git checkout. Public
API downloads are generated from a separate snapshot containing only the
`vehicles` table.

### Delivery recovery

At startup the bot adds the `inventory_refreshes` and `notification_deliveries`
tables and nullable `vehicles.refresh_id`, `vehicles.discovery_session_id`
and `scheduled_job_runs.attempt_id` columns. Existing job results are preserved.
The first recovery after upgrade checks inventory with a fresh scrape.

Run all workers against the same inventory database path. Manual and scheduled
scrapes reserve a separate SQLite file beside the database, with the suffix
`.scrape.sqlite`. The directory must be writable. The reservation leaves the
inventory database available for other work and releases when the process
exits. Leave this file in place. A waiting worker rechecks the published day
before starting a new scheduled scrape.

After 30 minutes another worker can reclaim a running job. Only the current
claim can reserve a message part or finish the job. Recovery skips completed
deliveries and resumes a rejected multipart message at the first unconfirmed
part. The channel digest also checks recent Discord footers.

**If a send has an uncertain outcome**, the receipt stays `unresolved`.
Automatic recovery will not resend it. Stop the workers and compare the
destination’s message history with the next part after `confirmed_parts`.

- If the part arrived, increment `confirmed_parts` by one. Set `state` to
  `sent` when the count reaches `total_parts`, otherwise set it to `ready`.
- If delivery definitely failed, keep the count and set `state` to `ready`.
- If the outcome remains uncertain, leave the receipt unchanged. A changed
  multipart result also requires review before proceeding.

Apply any correction in a transaction scoped to the verified session and
search. Restart the worker for normal same-day recovery. Keep recipient
details out of issue reports.

## Development

### Prerequisites

- Node.js 22.13+ (22.x) or 24.x (Node.js 24 LTS recommended)
- npm
- SQLite (for local development)

### Running Locally

1. Ensure you have the latest version of Node.js installed.
2. Clone the repository and navigate to the project directory.
3. Install the dependencies:
    ```bash
    npm ci
    ```
4. Set `SCRAPE_LOG_MODE=summary` for concise yard/make logs, or `SCRAPE_LOG_MODE=full` for per-vehicle insert/update logs.
5. Register slash commands when needed:
    ```bash
    npm run register:commands
    ```
6. Start the bot:
    ```bash
    npm start
    ```

### Testing

To run the tests, use:
```bash
npm test
```

Each test run uses a temporary SQLite database and removes it afterward, so tests never open the configured production database.

On Node.js 22.13 or newer, enforce the current regression floor of 82% line, 68% branch, and 90% function coverage:
```bash
npm run test:coverage
```

Lint all source, test, script, and configuration JavaScript:

```bash
npm run lint
```

Check for unused files, dependencies, exports, and production-only dead code:

```bash
npm run check:dead-code
npm run check:dead-code:production
```

Run fixture-based parser replay tests (no live network calls):
```bash
npm test -- test/httpInventoryReplayFixtures.test.js
```

Run the live scrape smoke test against an isolated temporary DB:
```bash
npm run smoke:live -- --location boise
```

Pull requests run the full suite on Node.js 22 and 24, plus coverage,
lint, production dependency audit, and full-history secret scan gates. Keep
branches short-lived and merge them only after CI passes.

See [CONTRIBUTING.md](CONTRIBUTING.md) for the complete development and pull
request workflow. Report vulnerabilities or exposed private data through the
private process in [SECURITY.md](SECURITY.md), never in a public issue.

## Inventory API

The bot host can expose read-only inventory data so external apps do not need
the private runtime database or a database file stored in GitHub.

### Start the API

```bash
npm run start:inventory-api
```

Default bind:
- `INVENTORY_API_HOST=0.0.0.0`
- `INVENTORY_API_PORT=8787`

Optional hardening:
- `INVENTORY_API_KEY=your-long-random-token` (required via `x-api-key` header)
- `INVENTORY_API_ALLOWED_ORIGINS=https://your-site.com,https://www.your-site.com`
- `INVENTORY_DB_CACHE_SECONDS=3600` (snapshot cache TTL sent to clients/CDN)

### Endpoints

- `GET /health`
- `GET /api/vehicles`
- `GET /api/vehicle-db` (vehicles-only SQLite snapshot with ETag/Last-Modified caching)

The downloadable snapshot deliberately contains only the `vehicles` table. Discord identities,
saved searches, and other private runtime state are never copied into the public file.

Supported query params:
- `yard` (single or comma-separated)
- `make`
- `model`
- `status` (`ACTIVE`, `NEW`, `INACTIVE`)
- `year`
- `yearStart`, `yearEnd`
- `limit` (max 10000)

## Community and license

- [Contributing guide](CONTRIBUTING.md)
- [Security policy](SECURITY.md)
- [Support guide](SUPPORT.md)
- [Code of Conduct](CODE_OF_CONDUCT.md)

JalopyBot is available under the [ISC License](LICENSE).

### Private yard-photo beta

Disabled by default and never part of the public inventory snapshot. The
website server must authenticate the configured Discord owner before invoking
`/api/private/yard-photo-beta/requests` and its descendants. The website server
uses a separate `X-Yard-Photo-Beta-Key` (at least 32 characters; use a generated
secret), never the inventory key or a browser token. Configure an absolute
`YARD_PHOTO_BETA_DB_PATH` for a separate owner-only SQLite file and
`YARD_PHOTO_BETA_OWNER_DISCORD_ID` before enabling `YARD_PHOTO_BETA_ENABLED=true`.
Use a private runtime directory; switching owner requires a new database.

- `POST /requests` takes `{vehicleId, yardId, firstSeen}` directly from the
  inventory row and creates at most one request per active listing identity.
- `GET /requests` and `GET /requests/:id` return private review records.
- `POST /requests/:id/photos` with `{}` reserves one of three opaque keys.
  The website validates, stores the upload privately and commits that same
  reservation at `POST /requests/:id/photos/:photoId/commit` with
  `{contentType, bytes}`. Allowed: JPEG, PNG, WebP, up to 5 MiB. Neither endpoint
  accepts an arbitrary image URL or object key. After a failed upload and
  confirmed private object cleanup, `DELETE /requests/:id/photos/:photoId`
  releases the pending reservation, never a committed image.
- Only the private, loopback Discord review action can set a decision. Approval
  never publishes an image. Public inventory routes cannot retrieve it.

Inventory upstream does not supply VIN or stock ID; this binds the request to
the exact reported inventory row and first-seen timestamp, not a guaranteed
physical vehicle if the yard silently replaces it with an identical listing.

Discord notices are separately off by default. Enable only for the intended
guild's verified private category and two text channels by setting the five
`YARD_PHOTO_BETA_DISCORD_*` IDs and enabling
`YARD_PHOTO_BETA_DISCORD_ENABLED=true`. Before each send, the API verifies the
configured owner and bot, category/child linkage, and the exact two private
overwrites: everyone denied View Channel/Connect, and only this bot granted
View Channel/Connect, Manage Channels, Send Messages, Embed Links, and Read
Message History. The review channel alone permits the bot Attach Files for
native image attachments. Discord guild owners and administrators inherently
bypass channel overwrites. If any unauthorized member has Administrator, if assignments
cannot be verified, or if the media cannot be attached, the bot does not attach
photos to a channel post. Where the private channel itself is verified, the
owner can still use **Review photos** for ephemeral previews. Request notices
link to the public upload page; review notices never use a website review link.
Only with explicit owner approval for this exact server and review channel,
set `YARD_PHOTO_BETA_DISCORD_INLINE_ADMIN_READER=<guild>/<review-channel>/235148962103951360`
on both services to allow the verified Carl-bot account as an existing reader.
This does not change Discord roles or let Carl-bot make review decisions.
No other account can be configured as an exception.

Set the same unique `YARD_PHOTO_BETA_DISCORD_REVIEW_KEY` (at least 32 characters,
distinct from other keys and the bot token) on the API and bot on the same host.
Never set it on the website or forward it in a reverse proxy. The bot also uses
a media-only `YARD_PHOTO_BETA_PREVIEW_KEY` to read individual pending photos.
Set only that derived key in the Discord bot: lowercase hex HMAC-SHA256 of
`yard-photo-beta:discord-preview:v1` keyed by the existing inventory API's
`YARD_PHOTO_BETA_KEY` (matching the website's `YARD_PHOTO_BOT_KEY`). Never
copy the underlying API key into the Discord bot process.
On each click the bot checks the owner, the approved private channel and the
original bot message. The original private review post displays the sanitized
WebP uploads inline, with **Accept** and **Reject** on that same message for
the exact attachment count. Only **Accept** and **Reject** are shown once
Discord confirms the inline images. **Review photos** remains the fallback
without a confirmed inline image. Additional uploads update that message, not
a new notification. Upload retries also clear any prior inline photos when access
can no longer be verified and the original post can still be safely identified.
Permission changes outside a review action are not monitored; do not grant
Administrator to unrelated members while photos are pending. A completed decision removes the attachments and buttons from the
message; it cannot recall a copy that was already downloaded. Existing cards
with native buttons can load the attachments in place using **Review photos**
when the same attachment privacy checks pass. Cards with only a legacy website link cannot be
reviewed from that link; reconcile pending card IDs without reposting final
decisions or exposing photos in another channel.

A request and its first submitted photo each have one notification record in
the private DB. Success, rejection, unavailable destination and ambiguous
delivery are persisted. It does not replay uncertain sends (or sends in
progress when the process quits); this avoids duplicate notifications.

For the no-login website submission lane, configure a distinct server-only
`YARD_PHOTO_BETA_SUBMISSION_KEY` (32 characters minimum; never reuse an owner or
inventory credential). Requests with that key also require
`X-Yard-Photo-Beta-Client`, a 64-character lowercase HMAC pseudonym derived by
the trusted website server from the edge-provided client IP. No IP or account
identifier is accepted from a browser. The submission key may only create,
reserve, commit, or release; it cannot list, read or review. Create and commit
return only the request ID. Reservation keys are consumed by the website
server and never returned to the visitor.

Rolling 24-hour limits: 20 total new requests and 60 total upload reservations,
with 10 and 9 respectively for each anonymous pseudonym. Retries for the same
listing do not spend a request slot; attempted reservations keep their quota
charge even when released. A reservation is bound to the allocating pseudonym
for anonymous commit/release, with a 24-hour recovery window. If the website
cannot determine whether an object was written or committed, the owner
service must reconcile the private object and reservation; stale unknown
uploads are not automatically deleted. Independent website edge limits still
apply before opening this feature publicly.

**Private operator recovery:** If an upload dies and fills all three slots, a
new reservation gets HTTP 409. Use the private database to locate pending
`yard_photos` rows for the exact request ID (`content_type IS NULL`), and verify
the request's saved yard, vehicle ID and first-seen tuple. Derive the private R2
key only from the two stored IDs (`yard-photo-beta/<requestId>/<photoId>`).
Pause/reconcile any still-running upload for that reservation before doing
anything else. Use private R2 to inspect the exact object; never pass the key
or direct object access to a visitor. If the object is valid, belongs to the
expected reservation, and the listing/request is still eligible, finalize
with the **owner service** commit API and its actual size/type. If no object
was written, release only that pending reservation with the owner service
DELETE API. If the object is wrong, discard only that verified orphan after
owner authorization, then release the reservation. If object presence or
commit state is uncertain, retain both and investigate; never delete a
committed photo or reclaim the slot by touching the database directly.

### Optional private Garage alerts service

Run `npm run start:garage-alerts` to start `src/api/garageAlertServer.js`. This separate service listens on loopback (port 8791 by default) and uses the same saved alerts as Discord. It starts no Discord client and sends no notifications.

Set `VEHICLE_DB_PATH` to an existing absolute database path outside the checkout. Provide the owner’s `GARAGE_ADMIN_DISCORD_ID` and a dedicated server-only `GARAGE_ALERTS_KEY`. Keep the key out of the browser and logs. The service opens SQLite read-only by default.

To allow the configured owner to preview, create, edit, pause, resume and delete alerts, set `GARAGE_ALERTS_OWNER_MANAGE=true` **on the service** and restart it. This executable ignores `GARAGE_ALERTS_WRITE_ENABLED`. Changing a website setting alone cannot disable owner edits.

Before enabling edits, use a disposable database to check that Discord and Garage see the same changes, stale revisions are rejected and another account cannot read or modify the owner’s alerts. To restore read-only operation, unset `GARAGE_ALERTS_OWNER_MANAGE` and restart the service. Reload the list and confirm that a write on the fixture returns 405 with the saved rows unchanged.
