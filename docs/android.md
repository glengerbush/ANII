# Android

ANII for Android is a Kotlin/Jetpack Compose client, not a WebView. Install `ANII-<version>.apk` from the GitHub release on Android 8.0 or later. For offline planning, update both the server and Android app to a build with sync v1.

On first launch enter the server root, such as `https://anii.example.com` or `http://192.168.1.20:3000`. The device saves it only after a successful connection. **Settings → Edit server URL** changes it. App restarts, upgrades signed with the same key, and ordinary connection failures preserve the address. Android backup/device transfer includes the connection preference; clearing app storage removes it, and backup restoration depends on the device and backup provider.

Use the server's address on your phone's network, not `localhost` (which means the phone itself). HTTPS uses Android certificate validation; the app never bypasses certificate errors. HTTP supports trusted LAN servers. The app uses ANII's existing shared-profile model, not an additional login. Authenticating proxy login pages are not supported by this first client. Connect through your trusted network/VPN or an appropriate accessible server endpoint; do not expose an unauthenticated server publicly.

## Native UI

- Now, Backlog, Chores, Projects, and Calendar open immediately from the same local plan while sync runs in the background. The navigation drawer also contains Completed.
- You can start typing a task while the app opens. Save becomes available when the plan and profile are ready. Tasks added to Now use the date at save time in the plan’s time zone, even if the app was open overnight.
- Chores use native schedule editors with presets, custom intervals, day/month filters, assignments, and ordered rotation. Due chores appear between Focus and Queue in Now; completing clears accrued counts and rotates once. Update web and Android together for Chores support.
- Native task sheets edit details, effort, dates, schedule, projects, dependencies, and history.
- Long-press task actions queue/unqueue, move between Focus and Queue, and reorder.
- The week or month grid scrolls with the selected day's tasks. Tap an empty date to search and assign a task.
- Capture supports messages, AI proposals, acceptance/dismissal, retry, and deletion. Plan checks remain available in Now.
- Capture keeps one draft while browsing messages. Each draft belongs to its server, plan generation and profile. Sending clears only the acknowledged version. Open **Sync status** to export pending changes and Capture drafts for that server, including drafts from a previous plan or removed profile.
- Task details and Calendar restore the selected task, unsaved fields and original schedule when Android recreates the activity. A changed schedule requires a new review before saving. Calendar search uses the schedule observed when the picker opened for direct taps and the assignment menu, including after a background sync.
- Check plan suggestions expire when the plan, profile, day or task changes. Refresh and run **Check plan** again to review current suggestions.
- Share text from other Android apps to create a task; task mutations provide haptic feedback.
- System light/dark appearance from the launch window and Android 12+ splash onward, large touch targets, retained list positions, and Android back navigation.

Wait for **Synced** once per server. Then the planning screens work from SQLite, even after a restart. The sync indicator opens pending work, retry, conflict review and export. Unsent changes stay with their original server URL and profile. Editing the URL keeps the previous local copy. Returning to that URL resumes its sync. Uninstalling or clearing app storage removes all local edits. The plan, device identity and drafts are excluded from Android backup.

Foreground sync and a network-constrained WorkManager job retry saved changes. Resolving a conflict schedules background sync when it leaves work ready to send. AI actions and server administration require a connection. Older servers continue in online-only mode. See [offline planning](offline.md).

## Release signing: one-time setup

A release must use the same private key forever to allow in-place upgrades. Never commit signing files. Back them up securely.

Generate once if you do not already have the ANII release key:

```sh
android/scripts/create-signing-key.sh
```

The default directory is `~/.local/share/anii/signing/`. In the repository's **Settings → Secrets and variables → Actions → New repository secret**, create:

| Secret | File whose full contents to paste |
| --- | --- |
| `ANII_KEYSTORE_BASE64` | `~/.local/share/anii/signing/ANII_KEYSTORE_BASE64.txt` |
| `ANII_STORE_PASSWORD` | `~/.local/share/anii/signing/ANII_STORE_PASSWORD.txt` |
| `ANII_KEY_PASSWORD` | `~/.local/share/anii/signing/ANII_KEY_PASSWORD.txt` |

The alias is `anii`. `android/release-certificate.sha256` contains only the public certificate digest; CI rejects a different key. The initial key was generated for this repository; keep it rather than generating a replacement. If recovering this repository on a new computer, restore the original key and passwords from your secure backup.

The release workflow builds/tests/lints the APK and verifies its signature before publishing the container or release. It attaches the APK and SHA-256 checksum to the release, then makes the release public. Missing secrets stop publication. After adding them, use **Actions → Publish web and Android release → Run workflow** on `main` (or rerun the failed release run).

## Build and test

Requires Node.js with npm, JDK 17, Android SDK Platform 36 and Build Tools 35.0.0. Gradle uses esbuild to bundle the shared TypeScript planner for the embedded QuickJS runtime. Gradle is pinned by the checked-in wrapper. Android version name/code derive from the root `package.json`; bump it once for both clients.

```sh
npm ci --ignore-scripts
./android/gradlew -p android :app:assembleDebug :app:testDebugUnitTest :app:lintDebug
```

The debug app has a separate application ID, `org.anii.app.debug`, so it cannot replace the signed release or its saved connection.

For a local release build, use the existing signing files without putting passwords into command history:

```sh
export ANII_KEYSTORE="$HOME/.local/share/anii/signing/anii-release.jks"
export ANII_STORE_PASSWORD="$(cat "$HOME/.local/share/anii/signing/ANII_STORE_PASSWORD.txt")"
export ANII_KEY_PASSWORD="$(cat "$HOME/.local/share/anii/signing/ANII_KEY_PASSWORD.txt")"
./android/gradlew -p android :app:testReleaseUnitTest :app:lintRelease :app:assembleRelease
unset ANII_KEYSTORE ANII_STORE_PASSWORD ANII_KEY_PASSWORD
```

For the device smoke test, start a disposable server with `DATABASE_PATH=:memory: npm run dev -- --port 5197`, boot an Android emulator, and run `./android/gradlew -p android :app:connectedDebugAndroidTest`. It verifies first connection, retained settings after recreation/relaunch, task creation/completion, calendar scheduling, project completion/reopening, and that a failed server edit cannot overwrite the saved address.

## JSON API

`GET /api/mobile/<view>` returns an `apiVersion: 1` envelope with profiles, active profile, server date/version/settings, and the view data. Supported views: `now`, `backlog`, `projects`, `project?id=<id>`, `calendar`, `chores`, `completed`, `settings`, `chat`. Existing view filters are supported.

Mutations use `POST` to the same view with `Content-Type: application/json`, `X-ANII-Client: android-v1`, and `{ "action": "...", "fields": { "id": "..." } }`. Field values are strings. The `life_profile` cookie selects the profile; profile/date validation also applies to mutations. This header identifies the protocol, not authentication. There is no cross-origin browser opt-in. Backups/restores are not part of the mobile mutation surface.
