// Pure timing, player-selection and pending-action logic for the live card.
// No DOM, no network, no Music Assistant imports: fully unit-testable.
// Offset convention matches the standalone stage (clock.js): the lyric
// position is raw position + offset, stored under `lyrics-stage:offset`.

const STALE_AFTER_MS = 30_000;
const OFFSET_LIMIT_MS = 2000;
const OFFSET_STEP_MS = 50;

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function nowMs() {
  return typeof performance !== 'undefined' && performance.now
    ? performance.now() : Date.now();
}

/** Snap an offset to the stage's 50 ms steps, clamped to +/-2000 ms. */
export function clampOffsetMs(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return 0;
  return clamp(Math.round(number / OFFSET_STEP_MS) * OFFSET_STEP_MS, -OFFSET_LIMIT_MS, OFFSET_LIMIT_MS);
}

/**
 * Position anchored to MA's extrapolated queue time and interpolated with
 * performance.now(). Interpolation stops on pause, freeze, and disconnect;
 * every reconnect or seek re-anchors. The offset is applied only when
 * reading the lyric position (effective = raw + offset).
 */
export class PositionAnchor {
  constructor({ now = nowMs } = {}) {
    this.now = now;
    this.anchorMs = 0;
    this.anchorAt = this.now();
    this.playing = false;
    this.frozen = false;
    this.durationMs = 0;
    this.offsetMs = 0;
  }

  sync(ms, { playing = this.playing, at = this.now() } = {}) {
    const duration = this.durationMs > 0 ? this.durationMs : Infinity;
    this.anchorMs = clamp(Number(ms) || 0, 0, duration);
    this.anchorAt = at;
    this.playing = Boolean(playing);
  }

  setPlaying(playing, at = this.now()) {
    const position = this.positionMs(at);
    this.playing = Boolean(playing);
    this.anchorMs = position;
    this.anchorAt = at;
  }

  setDuration(ms) {
    this.durationMs = Number(ms) > 0 ? Number(ms) : 0;
    this.anchorMs = clamp(this.anchorMs, 0, this.durationMs || Infinity);
  }

  setOffset(ms) {
    this.offsetMs = clampOffsetMs(ms);
  }

  freeze(at = this.now()) {
    if (this.frozen) return;
    this.anchorMs = this.positionMs(at);
    this.anchorAt = at;
    this.frozen = true;
  }

  unfreeze(at = this.now()) {
    if (!this.frozen) return;
    this.frozen = false;
    this.anchorAt = at;
  }

  positionMs(at = this.now()) {
    if (!this.playing || this.frozen) return this.anchorMs;
    const delta = Math.max(0, at - this.anchorAt);
    const duration = this.durationMs > 0 ? this.durationMs : Infinity;
    return clamp(this.anchorMs + delta, 0, duration);
  }

  /** Position used for the lyric lookup: raw position plus offset (#282). */
  lyricMs(at = this.now()) {
    const duration = this.durationMs > 0 ? this.durationMs : Infinity;
    return clamp(this.positionMs(at) + this.offsetMs, 0, duration);
  }

  isStale(at = this.now()) {
    return this.playing && !this.frozen && (at - this.anchorAt) > STALE_AFTER_MS;
  }
}

function norm(value) {
  return typeof value === 'string' ? value.trim().toLocaleLowerCase() : '';
}

/**
 * A new uri, title, artist, or duration on either side means a new track.
 * Track -> nothing is a change too, so the card clears stale lyrics to idle.
 */
export function detectTrackChange(previous, next) {
  if (!previous && !next) return false;
  if (!previous || !next) return true;
  if (norm(previous.uri) !== norm(next.uri)) return true;
  if (previous.title && next.title && norm(previous.title) !== norm(next.title)) return true;
  if (previous.artist && next.artist && norm(previous.artist) !== norm(next.artist)) return true;
  const a = Number(previous.durationMs);
  const b = Number(next.durationMs);
  if (a > 0 && b > 0 && Math.abs(a - b) > 1000) return true;
  return false;
}

function nameOf(value) {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object' && typeof value.name === 'string') return value.name;
  return '';
}

function artistTextOf(item) {
  if (typeof item.artist === 'string' && item.artist.trim() !== '') return item.artist;
  if (Array.isArray(item.artists) && item.artists.length > 0) {
    const names = item.artists.map(nameOf).filter((name) => name !== '');
    if (names.length > 0) return names.join(', ');
  }
  const single = nameOf(item.artist);
  if (single !== '') return single;
  if (typeof item.album_artist === 'string') return item.album_artist;
  return '';
}

function imageTextOf(item) {
  const candidates = [
    item.image_url,
    item.image?.path,
    item.images?.[0]?.path,
    item.metadata?.images?.[0]?.path,
    item.album?.metadata?.images?.[0]?.path,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim() !== '') return candidate;
  }
  return '';
}

/**
 * Map MA media into the track shape the stage consumes. Handles both the
 * PlayerMedia shape (`title`, string `artist`/`album`, `image_url`) and the
 * MA Track shape (`name`, `artists: [{name}]`, `album: {name}`).
 */
export function trackFromMedia(media, queue = null) {
  const item = media ?? queue?.current_item?.media_item ?? null;
  if (!item || typeof item !== 'object') return null;
  const queueSeconds = Number(queue?.current_item?.duration);
  const itemSeconds = Number(item.duration ?? item.stream_duration);
  const durationSeconds = Number.isFinite(queueSeconds) && queueSeconds > 0
    ? queueSeconds
    : (Number.isFinite(itemSeconds) ? itemSeconds : 0);
  const title = typeof item.title === 'string' && item.title !== ''
    ? item.title
    : (typeof item.name === 'string' ? item.name : '');
  return {
    uri: String(item.uri ?? ''),
    title: String(title ?? ''),
    artist: artistTextOf(item),
    album: typeof item.album === 'string' ? item.album : nameOf(item.album),
    imageUrl: imageTextOf(item),
    durationMs: Number.isFinite(durationSeconds) && durationSeconds > 0 ? durationSeconds * 1000 : 0,
  };
}

function isPlaying(player) {
  return ['playing', 'buffering'].includes(norm(player?.playback_state));
}

/** Pin the configured player; otherwise prefer playing, then last active. */
export function resolvePlayer(players, { configured = '', persistedId = '' } = {}) {
  const list = Array.isArray(players) ? players : [...(players?.values?.() ?? [])];
  const available = list.filter((p) => p && p.available !== false && p.enabled !== false && p.hide_in_ui !== true);
  if (configured) {
    const needle = norm(configured);
    return available.find((p) => norm(p.player_id) === needle
      || norm(p.name) === needle || norm(p.display_name) === needle) ?? null;
  }
  if (persistedId) {
    const pinned = available.find((p) => norm(p.player_id) === norm(persistedId));
    if (pinned) return pinned;
  }
  const playing = available.filter(isPlaying);
  if (playing.length > 0) return playing[0];
  const active = available.filter((p) => p.current_media || p.powered !== false || isPlaying(p));
  return active.length > 0 ? active[active.length - 1] : (available[0] ?? null);
}

/**
 * Only disable a control when the server model clearly withholds it. When
 * `supported_features` is present it is authoritative (PlayerFeature values
 * from music-assistant-client: pause / next_previous / seek / volume_set /
 * volume_mute); otherwise fall back to availability and value types.
 */
export function mapCapabilities(player, queue = null) {
  const available = Boolean(player && player.available !== false && player.powered !== false);
  const hasQueue = Boolean(queue?.queue_id);
  const features = Array.isArray(player?.supported_features) ? player.supported_features : null;
  const allows = (feature) => (features === null ? true : features.includes(feature));
  const durationSeconds = Number(queue?.current_item?.duration ?? player?.current_media?.duration);
  return {
    play: available && hasQueue && allows('pause'),
    previous: available && hasQueue && allows('next_previous'),
    next: available && hasQueue && allows('next_previous'),
    seek: available && hasQueue && Number.isFinite(durationSeconds) && durationSeconds > 0 && allows('seek'),
    volume: available && typeof player?.volume_level === 'number' && allows('volume_set'),
    mute: available && typeof player?.volume_muted === 'boolean' && allows('volume_mute'),
  };
}

/** Commands are pending until the confirming MA event arrives (or it times out). */
export class PendingActions {
  constructor({ now = nowMs, timeoutMs = 5000 } = {}) {
    this.now = now;
    this.timeoutMs = timeoutMs;
    this.actions = new Map();
  }

  begin(action) {
    this.actions.set(action, this.now() + this.timeoutMs);
  }

  end(action) {
    this.actions.delete(action);
  }

  has(action) {
    const deadline = this.actions.get(action);
    if (deadline === undefined) return false;
    if (this.now() >= deadline) { this.actions.delete(action); return false; }
    return true;
  }

  get busy() {
    for (const action of [...this.actions.keys()]) this.has(action);
    return this.actions.size > 0;
  }

  clear() {
    this.actions.clear();
  }
}

const SPOTIFY_ID = /^[A-Za-z0-9]{22}$/;

/** Extract a Spotify track id from the URI shapes Music Assistant produces. */
export function parseSpotifyId(uri) {
  if (typeof uri !== 'string' || uri.trim() === '') return null;
  const value = uri.trim();
  const patterns = [
    /^spotify:\/\/track\/([A-Za-z0-9]{22})(?:\?.*)?$/i,
    /^spotify:track:([A-Za-z0-9]{22})$/i,
    /^https?:\/\/open\.spotify\.com\/track\/([A-Za-z0-9]{22})(?:[/?#].*)?$/i,
  ];
  for (const pattern of patterns) {
    const match = value.match(pattern);
    if (match) return match[1];
  }
  if (SPOTIFY_ID.test(value)) return value;
  return null;
}

/**
 * Fail-closed exact-match check for normalized search hits (#282 shape:
 * `id`, `tier`, string `artists`, `durationMs`). Missing title or artist
 * metadata on either side never auto-selects.
 */
export function isExactHit(hit, track) {
  if (!hit || hit.tier !== 'exact') return false;
  const hitTitle = norm(hit.title);
  const trackTitle = norm(track?.title);
  if (!hitTitle || !trackTitle) return false;
  if (hitTitle !== trackTitle) return false;
  const hitArtists = norm(typeof hit.artists === 'string' ? hit.artists : '');
  const trackArtists = norm(typeof track?.artist === 'string' ? track.artist : '');
  if (!hitArtists || !trackArtists) return false;
  if (hitArtists !== trackArtists) return false;
  const hitDuration = Number(hit.durationMs);
  const trackDuration = Number(track?.durationMs);
  if (Number.isFinite(hitDuration) && hitDuration > 0
    && Number.isFinite(trackDuration) && trackDuration > 0
    && Math.abs(hitDuration - trackDuration) > 2000) return false;
  return true;
}

/** First hit that passes the fail-closed exact check, or null. */
export function findExactHit(hits, track) {
  if (!Array.isArray(hits)) return null;
  return hits.find((hit) => isExactHit(hit, track)) ?? null;
}
