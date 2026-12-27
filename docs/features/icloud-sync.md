# iCloud workbook sync

Cavalry is local-first on both iPhone and Mac. Each app keeps its own usable local copy; a private CloudKit database carries validated workbook snapshots between devices when connectivity is available. The HTML workbook remains the portable import/export format, not the live shared database.

Open synchronized workbooks inside Cavalry's iCloud library. Private CloudKit records do not appear
as files in iCloud Drive. Use **Save Workbook As…** on Mac or **Files & Data → Export Copy → Save
to Files** on iPhone to create a separate portable file. See
[workbook storage and recovery](workbook-recovery.md) for retained local versions and update migration.

## Shared Apple identity

- iPhone bundle identifier: `com.juanmbuilder.cavalry.ios`
- Mac bundle identifier: `com.juanmbuilder.cavalry.mac`
- Private CloudKit container: `iCloud.com.juanmbuilder.cavalry`
- Minimum operating systems: iOS 17 and macOS 14

Use the same iCloud account, container and environment on both devices. The iPhone uses the account in Settings. The Mac uses the system account by default and can use a browser-selected account when configured. Development and Production libraries are separate.

The native store verifies the owner before opening an account's cache, change tokens and pending work. Switching accounts suspends the previous queue. Returning to that account can resume its work. The device keeps the local workbook. Outstanding replies from an older account cannot acknowledge the new owner's changes.

## Data path

```text
iPhone local database ⇄ private CloudKit database ⇄ Mac local workbook/cache
```

A local save completes before CloudKit work begins. The native sync engine then queues a record-level snapshot, saves its change-token state atomically, and lets the operating system schedule efficient fetches and sends. Manual refresh asks the same engine to fetch and send now.

Both apps let `CKSyncEngine` discover or create its database subscription, as Apple recommends for a new sync implementation. Cavalry persists the engine's opaque state separately on every device so each app keeps its own change tokens while sharing the same private database. The migration to system-managed subscriptions resets only that opaque engine state and re-seeds the zone and pending outbox; local workbooks and cached payloads are retained.

Each workbook is one `CavalryWorkbook` record in the private custom zone `CavalryWorkbooksV1`. Its stable record name is derived from a SHA-256 hash of the workbook ID. Name, year, currency, revision, source update time, and payload hash use CloudKit encrypted fields. The HTML is a `CKAsset`, which CloudKit encrypts automatically in the private database. Snapshot payloads are capped at 25 MiB and their SHA-256 hash is verified before use.

## Durable offline behavior

Pending saves and deletes, cached remote metadata, CloudKit system fields, sync-engine serialization, and payload files live in Application Support. A queued save can be edited again offline: Cavalry replaces the pending payload and advances its intended revision without creating redundant uploads. Reconnect uses the saved CKSyncEngine state and sends only pending changes.

Both native stores restrict sync to the private `CavalryWorkbooksV1` zone. A record or deletion from a different zone cannot acknowledge an edit with the same name. When callbacks arrive out of order, the stores compare CloudKit creation and modification dates, then fall back to workbook revisions when the dates cannot distinguish the records. This allows a recreated workbook to start at revision 1 without depending on either device’s clock.

A recovery read checks that the record still needs repair when the reply arrives. A conflict lookup also checks that the account, engine, cached copy, queued edit and conflict notice still match. A late missing-record response or network failure cannot undo an intervening repair or cancel a newer edit. These checks use existing record metadata and require no schema change.

When you quit on Mac, Cavalry saves locally and gives the native iCloud queue up to 1.5 seconds to accept the final edit. If that handoff is interrupted, a marker in local recovery storage identifies the exact saved copy, Apple Account, environment and confirmed base revision. On reopening, Cavalry resumes a matching edit only if autosave is on and the remote copy still matches that base. A newer remote revision follows the normal merge rules. Portable exports and older recovery copies carry no marker.

Manual **Add to iCloud** uses that same validated save path. Manual **Remove from iCloud** queues an idempotent deletion for the workbook's stable private-record ID and never removes the workbook stored on the device, even when the local CloudKit cache is incomplete. If a previously listed workbook is missing from the cache when the user opens it, Cavalry performs one exact-record lookup before reporting that the iCloud copy no longer exists.

A deletion fetched from another device carries the exact workbook ID from the native CloudKit change event. The Mac persists a `remoteDeleted` tombstone, turns off automatic sync for that workbook, and keeps both clean and unsaved local changes untouched. A missing or incomplete library listing alone is never treated as a deletion; after a restart or missed event, an exact-record `not found` response is required. **Add to iCloud** is the explicit relink action and resumes autosave after the recreated record is confirmed.

While removal is pending, a delayed upload cannot reverse it. After removal finishes, you can save the local workbook to iCloud again. The native queue ignores late acknowledgements of a completed removal. It compares both revision and payload when rejecting old attempts, since a restored workbook can reuse a revision number. If the private zone is removed, previously synchronized records follow the same recovery rules as individual deletions. New, unsent workbooks stay queued.

Temporary network, service, authentication, rate-limit, and zone-busy failures remain queued for system-managed retry. Terminal failures are removed from the outbox and surfaced to the UI instead of becoming permanent background work. Each native engine shares concurrent sync and send requests. The app combines notifications that arrive during a refresh. When automatic sync is enabled, the open Mac app checks the library on a 10-second schedule to recover missed events and backs off to 30 seconds after a refresh error. The iPhone checks while active every 10 seconds and backs off after temporary failures up to 120 seconds. A longer retry delay from CloudKit takes priority.

On Mac, the native host can check iCloud while the window is hidden. Bringing the window forward or reconnecting to the network also asks for the current state. If the last successful library check was at least five seconds ago, the host can run the scheduled check early. Paused sync, work in progress and retry delays still take priority.

**Last checked** records a successful refresh of the iCloud library. An upload, a cached listing or an edit to the workbook leaves this time unchanged. If 45 seconds pass after a successful check without a new one, the Mac shows **Check delayed** for a linked workbook. This helps distinguish a quiet workbook from a connection that needs attention. Apple controls when changes are delivered.

An offline edit keeps the last confirmed server revision as its starting point, even if several edits replace the pending snapshot. If the server accepts an earlier queued version while a new edit is waiting, the native store checks the revision and payload hash against recent submissions. A match advances the server baseline and leaves the newer edit queued. An unrelated server version still takes the conflict path.

## Autosave and conflict rules

**Autosave with iCloud** is a per-device, per-workbook preference. It defaults on for compatibility with earlier releases. Turning it off never stops local saves and never removes an iCloud copy; it only stops future automatic enrollment, uploads, and remote application on that device. Explicit **Add to iCloud** and **Sync now** actions remain available.

Cavalry uses CloudKit record change tags, a durable workbook revision anchor, and the last server-confirmed workbook as a three-way merge base.

- A queued local save is marked pending; it does not advance the merge base until CloudKit confirms it.
- Two offline devices can both propose the same next numeric revision. The native layer therefore exposes CloudKit's record conflict separately instead of relying on revision numbers alone.
- After a conflict, Cavalry downloads the server winner and combines independent stable-ID changes. Separate transaction additions, one-sided edits, and one-sided deletes are preserved automatically. Both apps use year and month for new monthly plan IDs. When both devices edit an unambiguous monthly plan, amounts and manual lines for different categories can merge independently. Competing edits to one category use the same conflict policy as other items. Existing IDs are retained. When older workbooks contain multiple plans for a month, select the plan to edit in Budget.
- If both devices changed the same stable-ID item differently, the local branch being submitted is selected for that complete item, then the merged workbook is retried against the downloaded CloudKit revision. In effect, the last same-item write accepted by iCloud wins while unrelated edits from both devices survive.
- Delete-versus-edit follows the same server order: the later submitted branch decides whether that stable-ID item exists.
- This policy deliberately does not compare device wall clocks. An older offline edit uploaded later can win, but clock skew cannot choose a different result on each device.
- Conflict notice/package fields remain readable for records created by older builds. New same-item races settle automatically; legacy notices can be cleared after the deterministic merge succeeds.
- A conflicted pending upload is removed from the native outbox so it cannot overwrite the server later.
- The merged result is saved locally first, then sent with one fresh compare-and-swap revision. A second race gets one bounded retry; there is no retry loop.
- Upgrading from an older revision-only anchor first downloads and verifies the actual server snapshot.
- A library revision below the durable Mac anchor is never displayed as synced. Cavalry verifies the exact record once: a current exact revision repairs the stale listing, while a confirmed lower revision latches recovery and blocks automatic writes until the user explicitly chooses the Mac or iCloud copy.
- If a legacy or damaged installation has no confirmed merge base, a one-sided stable ID is ambiguous: it could be a new item on one device or a deletion on the other. Cavalry preserves that item instead of guessing and deleting financial data. A restored confirmed base makes later edit-versus-delete races fully server-ordered again; a completely missing anchor still requires the one-time legacy recovery choice.
- A server echo whose revision and payload hash match the pending save is recognized as the device's own upload, including after an app restart.

Open the Mac toolbar status to see **Account & sync**. **Waiting** and **Syncing** indicate unconfirmed changes. **Synced** means the linked version was acknowledged. **Needs attention** opens recovery details. **On this Mac** can also mean iCloud is disconnected. The local file save indicator is independent.

CloudKit stores one current workbook record, not an append-only backup log. Cavalry must not display cloud version-history or name-version controls until retained version snapshots are implemented.

## Apple Developer setup

Before a signed build can sync, configure the following in the Apple Developer account:

1. Register App IDs for both bundle identifiers.
2. Create or select `iCloud.com.juanmbuilder.cavalry` and assign the same container to both App IDs.
3. Enable iCloud/CloudKit and Push Notifications for both App IDs.
4. Create development and distribution provisioning profiles that include those capabilities.
5. Build and run each app once in the development environment, then use CloudKit Console to deploy the production schema before distributing production builds.
6. Confirm that the signed Mac app embeds a matching provisioning profile and that its effective entitlements contain the shared container and push environment.

Development builds use the development push and CloudKit environments. The Mac release overlay uses `entitlements.release.plist`, embeds the Developer ID provisioning profile, and requires the production environments. No CloudKit API key, database URL, or user credential belongs in an app environment file.

The Production database must contain the complete `CavalryWorkbook` contract below. The record lives in the private custom zone `CavalryWorkbooksV1`; fields marked encrypted are written through `CKRecord.encryptedValues`. CloudKit automatically encrypts asset contents in the private database.

| Field                      | CloudKit type | Storage                | Required for a normal workbook |
| -------------------------- | ------------- | ---------------------- | ------------------------------ |
| `schemaVersion`            | Int(64)       | Plain record field     | Yes                            |
| `workbookId`               | String        | Encrypted              | Yes                            |
| `name`                     | String        | Encrypted              | Yes                            |
| `year`                     | Int(64)       | Encrypted              | No                             |
| `currency`                 | String        | Encrypted              | Yes                            |
| `revision`                 | Int(64)       | Encrypted              | Yes                            |
| `sourceUpdatedAt`          | String        | Encrypted              | Yes                            |
| `payloadHash`              | String        | Encrypted              | Yes                            |
| `payloadAsset`             | Asset         | Private-database asset | Yes                            |
| `conflictId`               | String        | Encrypted              | No                             |
| `conflictSourceDevice`     | String        | Encrypted              | No                             |
| `conflictDetectedAt`       | String        | Encrypted              | No                             |
| `conflictBaseRevision`     | Int(64)       | Encrypted              | No                             |
| `conflictRemoteRevision`   | Int(64)       | Encrypted              | No                             |
| `conflictSummary`          | String        | Encrypted              | No                             |
| `conflictReport`           | String        | Encrypted              | No                             |
| `conflictPackageNoticeId`  | String        | Encrypted              | No                             |
| `conflictPayloadHash`      | String        | Encrypted              | No                             |
| `conflictPayloadAsset`     | Asset         | Private-database asset | No                             |
| `conflictBasePayloadHash`  | String        | Encrypted              | No                             |
| `conflictBasePayloadAsset` | Asset         | Private-database asset | No                             |

The conflict notice and conflict package fields are optional as a group during ordinary sync. A device writes them only while sharing an unresolved conflict and clears them after resolution. Cavalry fetches changes by zone or stable record ID, so this contract does not require app-defined query or sort indexes.

`cloud_database_update_required` is a terminal, user-safe diagnostic: CloudKit rejected a `CavalryWorkbook` write because the Production record type or one of the fields above is absent or behind Development. The local workbook remains unchanged and safe. Do not treat this code as a connectivity problem or queue automatic retries; deploy the current Development schema to Production, validate it, and then let the user retry explicitly.

### Production schema release gate

Before shipping either app with a new or changed CloudKit field:

1. Exercise creation, update, deletion, and conflict reporting against Development so every intended record type and field is registered.
2. Compare the Development `CavalryWorkbook` record type with the contract above, including all five conflict package fields and their exact types.
3. Deploy the Development schema to Production in CloudKit Console for `iCloud.com.juanmbuilder.cavalry`.
4. Re-open the Production schema and verify the `CavalryWorkbook` record type, the `CavalryWorkbooksV1` custom zone, and every field and type in the table. Do not rely only on the deployment success banner.
5. With release-signed iPhone and Mac builds, create a new workbook record in Production, update it from the other platform, exercise a conflict package, clear the conflict, and delete the iCloud copy while confirming both local copies remain usable.
6. Block distribution if a Production write returns `cloud_database_update_required`, `CKError.serverRejectedRequest`, or a partial failure containing that per-record error.

Tauri signs the Node host sidecar separately from the application. The build's codesign shim gives the app the CloudKit, push, application-identifier, and team entitlements while giving the sidecar only the JIT permissions it needs. Applying the app's CloudKit entitlements to the sidecar causes macOS to terminate it. The architecture and release checks enforce that separation.

## Verification

Run these checks from the Mac repository after installing both projects' dependencies. They use the sibling `../Cavalry-Mobile/cavalry-ios` by default. Append `-- /path/to/cavalry-ios` to use another checkout.

- `npm run test:apple-sync` passes disposable workbooks through the Mac host, the iOS client and both finance engines with an in-memory transport. It exercises two-way changes, offline merges, ownership, deletion and invalid snapshots.
  It also records the same scheduled payment independently on each device. Both entries must remain visible in either merge order. When the sum exceeds the expected amount, both apps show the difference for review. Removing one entry clears the alert and keeps the other payment. Installments that add up to the scheduled amount require no review.
  A separate case records part of a February bill in March. Both agendas include the March payment in the recorded total and keep the unpaid balance in review. The February billing month still shows every payment applied to that bill.
- `npm run test:apple-sync:native -- --large` adds 20,000 purchases with multilingual notes, edits the workbook on iPhone, and checks all 40,000 postings after the return trip. Both clients must reject a second copy over 25 MiB before sending it and reopen the last good revision. The Swift record and queue checks use the large snapshots. Omit `:native` to run only the JavaScript checks.
- `npm run test:apple-sync:sessions` mounts both React providers in a headless test with a temporary SQLite database (Node 22.13 or newer). It delivers duplicate change events, delays each client's upload while the other edits, restarts with unsent entries, checks pause and resume, and rejects a stale transaction deletion. It checks both displayed workbooks, both local copies and the remote copy.
- `npm run test:apple-sync:native` adds a macOS Swift harness. Each native codec writes records and assets that the other codec must read. A temporary outbox exercises replacement, acknowledgements, conflicts and deletion. These checks run locally. Signed devices are still needed to verify iCloud delivery and push notifications.
- `npm run test:apple-sync:all` runs the above checks and connects the mounted apps to both Swift stores. Each request reads persisted state in a new process. Only a temporary record and its asset cross between the stores. The test delays delivery in each direction, then reconnects the two queues in both orders. It checks revisions, statuses and exactly one copy of each new transaction in both editors and both local stores. For competing edits to a single transaction, it compares the winning transaction against both editors, both saved copies and the shared record. The same check covers removal on either device, with each device going online first.

The full suite also suppresses every change notification between the two apps. It uses the Mac account router, the host refresh timer and the iPhone session timer to check both directions without a manual refresh. The simulated iPhone stays in the background for longer than one polling interval, issues no periodic fetch and catches up when it returns. These checks verify the editors and saved copies and reject duplicate uploads. They do not measure Apple's delivery time.

Repository checks validate the bundle identities, entitlements, native Swift bridges, and absence of non-Apple package targets. Device testing should cover first upload from each device, simultaneous edits, airplane-mode edits followed by reconnect, app termination with a pending change, Apple Account sign-out/switch, record deletion, iCloud quota failure, and a clean install that downloads an existing private library.
