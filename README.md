# ChatGPT Local

ChatGPT Local is a small Windows desktop container for the browser version of
[ChatGPT](https://chatgpt.com/). It is borderless, resizable and OLED-black,
with compact minimize, maximize/restore and close controls.

## Beta 0.1 behavior

- The first tab is permanently pinned to `chatgpt.com`.
- Links that would take the pinned tab off the ChatGPT site open in a new app tab.
- Tabs are hidden from the chrome when the pinned home tab is the only tab.
- A persistent embedded-browser profile keeps the app's ChatGPT login between launches.
- The pinned ChatGPT tab stays at the far left. After one hour without input,
  temporary tabs are closed and the pinned ChatGPT tab is shown.
- `Ctrl+T`, `Ctrl+W`, and `Ctrl+L` provide familiar tab, close, and home shortcuts.
- `Alt+Space` opens a fresh ChatGPT tab and focuses its message field, even when
  another app is active. ChatGPT Local must be running for the global shortcut
  to work.

## Recovery

ChatGPT Local retries DNS, offline, timeout, connection, and network access denied
errors every nine seconds, including while minimized. A reconnect attempt that
stalls before receiving an HTTP response also retries after nine seconds, including
on the first load. ChatGPT HTTP 502 and 504 responses retry automatically.
A verification page stays open for the user.

- Crashed page and window-control renderers reload automatically. Repeated crashes
  retry every nine seconds.
- Restore, focus, unlock, and system resume restart pending recovery immediately
  and repaint visible views. Window controls keep rendering in the background.
- Slow loads show a notice after 45 seconds. Network errors remain visible with
  automatic retries for connection failures and the Reload control available. Verification pages stay interactive; the app
  does not automatically refresh or bypass Cloudflare challenges.
- An unresponsive page or window-control renderer gets eight seconds to respond
  before it is restarted. While minimized, the app also checks whether the home
  page, active tab, and window controls still respond. Restarting a renderer may
  lose unsent text.
- Bounded recovery logs in the application profile contain event types and error
  codes only, not URLs, cookies, or conversation content.

## Browser profile note

Windows browsers protect their cookie databases with profile locks and account-
bound encryption. An embedded Chromium app cannot safely open Chrome's or Edge's
live profile database, so ChatGPT Local does not claim to share cookies directly
with another desktop browser. Sign in once inside ChatGPT Local; its own profile
is persistent under the normal Electron application-data location. Links opened
by the app stay in app tabs, and the site remains the real ChatGPT web app.

## Icon

The release icon uses the dark ChatGPT icon shipped with the installed Codex
client as its exact base, with a small monitor badge and transparent knockout
at the lower-right. The source and generated sizes are in `assets/icons/`.

## Development

Requires Node.js 20+ and pnpm.

```powershell
pnpm install
pnpm test
pnpm start
```

Build both the Windows installer and portable executable:

```powershell
pnpm dist
```

The build is unsigned in beta 0.1, so Windows SmartScreen may show the normal
unsigned-publisher warning. The app does not install into or modify any game or
other browser profile.
## GitHub updates

Windows builds check GitHub Releases 15 seconds after launch and every six hours.
A newer release downloads in the background. Choose **Install & restart** in the
title bar to apply it. Save drafts first. The portable build offers the Windows
installer, which installs a separate copy. Closing the app does not apply updates.

To publish, bump the version in package.json, commit on main, and run
`./tools/release.ps1 -NotesFile work/release-notes.md` from a clean checkout
with pnpm, Python/Pillow, Git and authenticated GitHub CLI. The script tests,
packages, checks the installer hash, pushes main and creates the matching release.
