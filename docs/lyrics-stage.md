# Lyrics stage: design prototype and live Home Assistant card

This document covers both layers of the lyrics stage:

1. The standalone design prototype from issue #279 (`lyrics.html`,
   `src/lyrics/stage.js`, `src/lyrics/clock.js`): a fullscreen page for
   reviewing a Spicy Lyrics-style experience with demo fixtures and a demo
   clock. It has no audio and no Home Assistant or Music Assistant connection.
2. The live Home Assistant / Music Assistant card from issue #280
   (`src/lyrics/card.js`, `card-stage.js`, `ma.js`, `live.js`, `config.js`):
   a Lovelace custom element, `lyrics-stage-card`, driven by real playback.

Both layers share **one lyric model, one API client, one cache, and one offset
convention**: `normalizeLyrics` in `src/lyrics/parse.js`, `getLyrics` /
`searchTracks` / `LyricsCache` in `src/lyrics/api.js`, and
effective lyric position = raw position + offset, stored under
`lyrics-stage:offset`. There are two thin DOM mounts of that core — the
standalone page (`stage.js`, bound to `lyrics.html`) and the shadow-DOM card
renderer (`card-stage.js`) — which render the same normalized lyric DOM and
fill behavior. Both layers are JavaScript only; the native Rust/Slint app is
unchanged.

## Run the prototype

The page uses the existing Vite setup on port 5914:

```bash
npm install
npm run dev
# open http://localhost:5914/lyrics.html
npm run build   # builds both index.html and lyrics.html
npm test        # node --test src/lyrics/*.test.js
python3 scripts/check-docs.py
```

The Overview at `/index.html` is unchanged. Open `/lyrics.html` directly; it is
not linked from the Overview.

### Review links

| Query | Effect |
| --- | --- |
| `?fixture=syllable` | Word-level fill, background vocals, default view |
| `?fixture=line` | Line-level fill; no invented word timings |
| `?fixture=static` | Plain text, "Not synced" note, no active line |
| `?fixture=long` | Many lines, long words, a long line and an RTL line |
| `?fixture=empty` | No lyrics state |
| `?fixture=error` | Rate-limit error with a retry action |
| `?track=<spotify-id-or-isrc>` | Load a real track through the API |
| `?cover=light` / `?cover=dark` | Contrast test with a light or dark cover |

All fixtures are original placeholder text with a locally authored SVG cover.
No real song lyrics, copyrighted artwork, or production data is committed.

## Key and origin setup

The API needs a **publishable** key (`sl_pk_…`). A secret (`sl_sk_…`) key must
never be used in a browser.

1. Create an application in the Spicy Lyrics developer dashboard and copy the
   publishable key.
2. Add the browser origins to the key's allowlist: `http://localhost:5914` for
   local development, the exact LAN or preview origin used for review, and —
   for the live card — the origin of the Home Assistant dashboard URL the
   kiosk loads.
3. Open Settings (gear), paste the key, and choose **Save key**.

The key is stored only in `localStorage` under `lyrics-stage:spicy-key`. It is
never logged, never placed in a URL, and never committed. **Clear key** removes
it. With no key the standalone page falls back to fixture mode and shows a
setup notice; search and `?track=` require a key. The live card accepts the
key from its config or from the same browser store.

Cached lyrics live in `localStorage` for 24 hours, capped at 30 entries and
1 MB with least-recently-used eviction. There is no prefetch or bulk download;
**Clear cached lyrics** (standalone) / **Clear cache** (card) empties the cache.

## API, sources and attribution

Requests go only to `https://api.spicylyrics.org`, plus the artwork URL returned
by the API and local assets. There is no font or icon CDN.

- `GET /v1/lyrics/{id}` returns `Body.Type` of `Syllable`, `Line` or `Static`.
- `GET /v1/tracks/search` returns candidates with a `tier`. Only `exact` is
  auto-selected; `likely`, `version`, `other_artist` and `related` require a tap
  in the standalone page. The live card goes further: an exact hit is accepted
  automatically only when its title, artists, and (when both sides carry one)
  duration match the playing track. Missing title or artist metadata never
  auto-selects.
- Source and attribution are always visible beside real lyrics. Community
  syncs link the uploader and maker; Apple Music and Spotify are credited by
  name. The API and sync data are not re-exposed.

The service is free but rate-limited, with no uptime guarantee. Each viewer
needs their own key. A publishable key is designed for browser clients with an
origin allowlist. Reviewed documentation: <https://developers.spicylyrics.org/docs>.

Error states are distinct and actionable (`LyricsApiError.code`): missing key,
401, 403 origin, 404 no lyrics, 429 with Retry-After, timeout, server failure,
malformed response, cancelled, and offline. Every state offers Retry where
retrying can help. Loading shows a skeleton and a "Still loading" line with
Retry after 10 seconds on the standalone page, never an endless spinner. When
the browser goes offline, the clock pauses and cached lyrics are not shown as
live.

## Live card install

### 1. Build the bundle

```bash
npm install
npm run build:card
```

The library build writes `dist/lyrics-stage-card.js`. The normal page build
(`npm run build`) is independent and still produces `dist/index.html` and
`dist/lyrics.html`.

### 2. Copy the bundle into Home Assistant

Copy the built file into the HA config `www` directory, which HA serves at
`/local/`:

```bash
mkdir -p <ha-config>/www/lyrics-stage
cp dist/lyrics-stage-card.js <ha-config>/www/lyrics-stage/lyrics-stage-card.js
```

Add it as a Lovelace resource (Settings -> Dashboards -> Resources, or in
`configuration.yaml` / the dashboard's `resources:` block):

```yaml
url: /local/lyrics-stage/lyrics-stage-card.js
type: module
```

Reload the browser after changing resources. The stage survives a browser
reload and a Home Assistant restart: on connect it re-authenticates with MA,
restores the pinned player and offset from `localStorage`, and reloads lyrics
for the current track.

### 3. Create a Music Assistant long-lived token

In Music Assistant: **Settings -> Profile -> Long-lived access tokens**, create
a token with a 365-day lifetime. Store it in a private HA secret or the kiosk's
private configuration, never in the repository. Rotate it by creating a new
token, updating the secret, and reloading the dashboard. A rejected token puts
the card into `auth_failed`; it does not retry with a bad token.

### 4. Get a Spicy publishable key

See "Key and origin setup" above. A secret key (`sl_sk_...`) must never ship
to a browser and is rejected by the card. The key can come from the card
config or from the local settings field (the gear button).

### 5. Add a panel view

```yaml
views:
  - title: Lyrics
    path: lyrics
    panel: true
    cards:
      - type: custom:lyrics-stage-card
        ma_url: http://music-assistant.local:8095
        ma_token: !secret ma_long_lived_token
        player: Living Room
        spicy_key: sl_pk_replace_me
        offset_ms: 300
        back_path: /lovelace/0
        fullscreen: true
```

Replace every placeholder. If the dashboard has no secret support, keep the
MA token and Spicy key in the kiosk's private local configuration or enter the
Spicy key in the settings field; do not paste them into a public dashboard
file. The `ma_url` may be `https://` when MA is behind a proxy; TLS validation
is handled by the browser.

Configuration fields:

| Field | Required | Meaning |
| --- | --- | --- |
| `ma_url` | yes | MA base URL (`http(s)://host:port`). The client derives `ws(s)://host:port/ws`. Must be bare: credentials, query, and fragment are rejected. |
| `ma_token` | yes | MA long-lived token. Never logged. |
| `player` | no | MA player id or exact display name. If omitted, see selection below. |
| `spicy_key` | yes | Publishable Spicy key, or use the settings field. |
| `offset_ms` | no | Lyrics offset, `-2000..2000`, snapped to 50 ms. Per-browser overrides are saved by the gear button under `lyrics-stage:offset`. |
| `back_path` | no | Fallback path when there is no browser history. Default `/lovelace/0`. Must be a local path; protocol-relative (`//host/...`) values are rejected. |
| `fullscreen` | no | Cover the viewport in the panel view. Default `true`. |

Structural errors (bad or credentialed URL, non-boolean `fullscreen`, invalid
`back_path`, non-numeric offset) are thrown by `setConfig` and shown by HA.
Missing secrets are an honest setup state on the stage, not a blank card.

### 6. Open it from "now playing"

Add a tap action to the existing now-playing card, for example:

```yaml
tap_action:
  action: navigate
  navigation_path: /lovelace/lyrics
```

The card itself never hijacks navigation. Auto-opening on playback is a
non-goal: use an HA automation or the existing card's auto-switch if you want
it. If the now-playing card's source is available, embedding the stage as a
tab there is preferred over adding a second fullscreen view; that is a change
to the owner's dashboard, not to this repository.

## Player and playback (live card)

- If `player` is set, that exact id or name is pinned. If the player is
  unavailable, off, or missing, the card shows an honest idle state and does
  **not** silently switch.
- If `player` is omitted, the first playing/buffering player is chosen;
  otherwise the last active player. The result is persisted in
  `lyrics-stage:player`, which acts as the pinned choice until the configured
  name changes.
- The selected player's name is visible in the stage header.
- Current media comes from MA `current_media` (with the queue item as the
  duration fallback), including the MA Track shape (`name`,
  `artists: [{name}]`, `album: {name}`). Cover URLs are normalized through the
  MA client's image resolution when available. A track change is detected by
  uri plus title, artist, and duration — including track -> stopped, which
  clears stale lyrics to the idle state. On change the old lyrics are cleared,
  a loading overlay is shown, and the new lookup starts.
- Position uses the MA library's extrapolated queue elapsed time
  (`currentElapsed(queue, serverNow())`) as the anchor and interpolates with
  `performance.now()` while playing. Every fresh MA event re-syncs the anchor
  timestamp. Pause freezes; play, seek, track change, and reconnect re-anchor.
  The library `resync()` is used on connect and when the tab becomes visible,
  and listeners are notified after it completes.
- The offset is applied **only** to the lyric lookup
  (effective = raw + offset). The time label always shows MA's real position.
- Commands (play/pause, previous, next, seek, volume, mute) are marked pending
  and only confirmed when an event for the targeted queue/player arrives and
  matches. A command that is not confirmed within five seconds is reported as
  unconfirmed, never as a success. Volume changes are debounced (150 ms); the
  latest value is flushed after a pending command completes instead of being
  dropped while busy (if the player disappears entirely, the pending value is
  discarded with the player). Unsupported controls are disabled from the
  player model,
  including `supported_features` (`pause`, `next_previous`, `seek`,
  `volume_set`, `volume_mute`) when the server provides it.
- When MA disconnects, the last frame stays visible with a Reconnecting badge
  and a frozen position; lyrics do not advance. A Position stale badge appears if
  the anchor is older than 30 seconds during playback. Reconnecting resyncs.

## Lyrics (shared core, both layers)

- Lyrics are fetched on track change only (standalone: on search, fixture, or
  `?track=` selection), cached for 24 hours, limited to 30 entries / 1 MB with
  LRU eviction. The card uses the same `LyricsCache` as the standalone page
  (raw payloads under `lyrics-stage:cache:` keys in `localStorage`).
- If the MA media uri is a Spotify track (`spotify://track/<id>`,
  `spotify:track:<id>`, or `https://open.spotify.com/track/<id>`), the id is
  used directly. Other providers trigger a Spicy search by title, artist,
  album, and duration; only a fail-closed `tier: "exact"` match (see above) is
  accepted automatically. No Spotify Web API call is made for metadata.
- Syllable sync fills per syllable; Line sync fills over the line's duration;
  Static shows plain text labelled "Not synced". Background vocals are
  smaller and dimmer when they have timing. Timings are nullable: untimed
  segments render as plain text without an invented fill. Zero/negative
  durations are defensive, and long lines wrap.
- Attribution is always visible with the lyrics: the provider, and for
  community syncs the uploader and maker as links (only when safe http(s)
  URLs exist).
- Distinct states: missing key, 401, 403 origin, 404 no lyrics, 429 with
  Retry-After, network/offline, malformed response, and server errors. Each
  has a message and a Retry action where retrying can help. "No lyrics for
  this track" keeps the cover, title, and artist on screen in the live card.
  On the standalone page the retry action reloads the last fixture or track.

## Design exception

[`DESIGN.md`](../DESIGN.md) and [`tokens.css`](../tokens.css) define the light,
touch-first kiosk theme. This stage intentionally uses a dark cinema surface:
it is viewed in a dim room, the cover supplies all colour, and the lyrics are
the only sharp element. The exception is scoped to `--stage-*` tokens in
[`lyrics.css`](../lyrics.css). Spacing, type steps, radii, motion durations and
44 px touch targets still come from `tokens.css`. The dark surface does not
change the adopted kiosk design system. The card reuses the same two
stylesheets scoped into its shadow root (`:host` takes the `:root` role);
override `--stage-*` custom properties to retheme.

Colour is cover-derived only: no new brand accent. Semantic colour is reserved
for errors. Body and muted text are kept at AA contrast over the scrim; use
`?cover=light` to verify the brightest case.

Two deliberate choices that a design detector flags: Inter is the adopted
font token with a system-sans fallback, and `background-clip: text` carries a
gradient that encodes sung progress rather than decoration. The gradient has a
solid-colour fallback under `@supports`.

## Visual and accessibility notes

All controls are at least 44 x 44 px, labelled, keyboard reachable (Space
toggles play, ArrowLeft/ArrowRight seek by five seconds in milliseconds,
Escape closes settings), and have a visible `:focus-visible` ring. The lyric
area announces status through a live region. `prefers-reduced-motion` disables
cover drift, shimmer, and transitions. The animation loop suspends in hidden
tabs (standalone clock `suspend()`; card stops its rAF loop). There are no
continuous animations other than the cover drift and the lyric fill.

Supported layouts to verify: 2048 wide, 1920 x 1200, 1280+, 1024 x 600,
800 x 480, and 390 x 844. At short heights the lyric size and padding step down; at phone
width the card volume slider is hidden. No horizontal scrolling. In WebKitGTK
the `clip-path` fill is used rather than relying on `background-clip: text`.
Breakpoint rendering (mobile 390, desktop 1280, wide 2048, plus awkward widths
320/375/1024/1440) is a release gate, not yet recorded for the merged card —
see "Tests and verification".

## Architecture

- `src/lyrics/parse.js` — DOM-free normalization of API payloads into the
  shared model (`normalizeLyrics`), plus attribution, search-hit, time, and
  URL helpers.
- `src/lyrics/api.js` — fetch client (`getLyrics` returns the raw payload),
  error mapping (`LyricsApiError.code`), key store, and `LyricsCache`.
- `src/lyrics/clock.js` — standalone demo clock with `position`, `duration`,
  `playing`, `offsetMs`, `play`, `pause`, `seek`, and `setOffset`
  (effective position = raw + offset). The live card replaces this transport
  with the MA-backed `PositionAnchor` in `live.js` under the same convention.
- `src/lyrics/fixtures.js` — original placeholder fixtures (standalone only).
- `src/lyrics/stage.js` — standalone DOM mount (`start()`): lyric window,
  demo controls, settings, search, and attribution. Per-frame work changes
  only text and `--fill` variables.
- `src/lyrics/card-stage.js` — shadow-DOM mount of the same model for the
  live card: transport (previous/play/next/volume/mute), connection badge,
  player name, simplified settings (offset and key), and `destroy()` teardown.
- `src/lyrics/ma.js` — replaceable boundary around `music-assistant-client`
  (pinned `0.1.0`): snapshots with extrapolated elapsed time, identity-checked
  command confirmation, resync notification, URL redaction.
- `src/lyrics/live.js` — pure position anchor, track-change detection
  (including track -> stopped), Track/PlayerMedia mapping, player selection,
  capabilities from `supported_features`, pending actions, Spotify id parsing,
  and fail-closed exact-hit selection.
- `src/lyrics/config.js` — Lovelace config validation (bare `ma_url`,
  local `back_path`, snapped offset).
- `src/lyrics/card.js` — the `lyrics-stage-card` custom element wiring MA
  snapshots to the stage, lyric lookup through the shared cache, debounced
  volume with latest-value flush, and teardown (`destroy()`) on disconnect.
- `vite.config.js` builds the standalone pages; `vite.card.config.js` builds
  only the card library bundle.

Reduced motion disables cover drift, shimmer and line transitions. Controls
auto-hide after five seconds while playing (standalone and card) and return on
tap, pointer move or keyboard focus. Space and arrow keys work outside inputs;
Escape closes the settings sheet, which traps focus and returns it afterwards.

## Security

- The MA token and Spicy key stay in the private HA configuration or this
  browser's `localStorage`. They are never committed, logged, or placed in a
  URL, query string, or screenshot. The card needs no Home Assistant token and
  makes no HA service calls.
- MA is contacted only at the configured origin over WS/WSS. Spicy requests
  go only to `https://api.spicylyrics.org` with the key in a Bearer header. No
  third-party image host receives the key or token; MA cover URLs are resolved
  through the MA client and accepted only as http(s) or same-origin relative
  paths.
- Exception text and URLs are redacted before display (`redactUrl`,
  `safeError`); opaque ids longer than 32 characters are masked. The MA
  client's logger is silent by default.
- Attribution links open in a new tab with `noopener noreferrer`.
- Artwork and lyrics shown in tests or documentation are placeholders, never
  copyrighted material.

## Tests and verification

```bash
npm test                 # node --test, pure logic; no live MA or Spicy calls
npm run build            # standalone pages: index.html + lyrics.html
npm run build:card       # library build -> dist/lyrics-stage-card.js
python3 scripts/check-docs.py
cargo fmt --check        # no Rust changes; still passes
```

Unit tests cover the shared API/parser/cache/clock, position math and offset
convention, track-change detection, Spotify id parsing, fail-closed exact
selection, capability mapping (including `supported_features`), player
selection, config validation (including credentialed `ma_url` and
protocol-relative `back_path`), extrapolated elapsed time, identity-checked
command confirmation, resync notification, and URL redaction.

Integration behaviour must be checked with a real HA + MA + kiosk setup:
track change, pause, seek, volume, idle, offline/reconnect, no lyrics, and
offset. Record the result in the pull request without secrets, personal URLs,
entity ids, or copyrighted artwork/lyrics. That live check, browser
breakpoint verification (overflow, tokens, accessibility, semantics, layout
at each supported width in WebKit/Safari and one Chromium browser), and fps
measurement on the target kiosk remain release gates for the merged port.

## Limitations and non-goals

- No Rust, Slint, `Cargo.*`, `src/**/*.rs`, `ui/`, `PLAN.md`, `tokens.css`
  (values), `index.html`, or `styles.css` changes. The standalone page alone
  has no audio playback; only the live card layer talks to Music Assistant.
- No HA long-lived token in the browser, no backend, no token in a URL.
- No Music Assistant server plugin, Spotify login, Spotify Web API, Canvas,
  music videos, or DRM. The standalone page uses no private endpoints.
- No HACS packaging or release workflow; auto-open is not built in.
- No native Slint lyrics view (post-v1) and no extension-shop work.
- Cross-origin WebSocket access is the kiosk's responsibility. If a reverse
  proxy blocks WSS, document it and decide on a HA-only `media_player`
  fallback separately; it is out of scope here.
- Spicy Lyrics is free but rate-limited with no uptime guarantee. Each user
  needs their own key.
- Background vocals are rendered smaller and dimmer when their timing exists;
  untimed background text is shown without a fill.
- Very long static lyric sets are not paged on the standalone page; it is for
  visual review, not production playback.
- Previous/next and volume controls exist only in the live card; the
  standalone demo deliberately omits them.

## Follow-ups (not in this port)

- Live HA + MA + kiosk verification and browser breakpoint/fps records.
- A licensed local video loop or a separate Canvas legal/technical spike.
- HACS packaging or a release workflow for the card bundle.
- A native Slint lyrics view under the software-renderer constraints.
