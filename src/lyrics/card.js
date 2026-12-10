// Home Assistant Lovelace card: lyrics-stage-card.
// HA supplies the dashboard shell and the `hass` object; Music Assistant is the
// source of truth for playback, Spicy is the source for lyrics. Lyrics use the
// shared #282 core (api.js / parse.js / LyricsCache) and the #282 offset
// convention: effective lyric position = raw position + offset, stored under
// `lyrics-stage:offset`. Nothing here imports HA frontend internals, stores a
// HA token, or navigates on its own.

import { LiveLyricsStage } from './card-stage.js';
import {
  LyricsCache, errorMessage, getLyrics, isPublishableKey, keyStore, searchTracks,
} from './api.js';
import { normalizeLyrics } from './parse.js';
import { validateConfig } from './config.js';
import { MaAdapter, safeError } from './ma.js';
import {
  PositionAnchor, clampOffsetMs, detectTrackChange, trackFromMedia, resolvePlayer,
  mapCapabilities, PendingActions, parseSpotifyId, findExactHit,
} from './live.js';

const STORAGE = {
  offset: 'lyrics-stage:offset',
  player: 'lyrics-stage:player',
};

function readLocal(name) {
  try { return localStorage.getItem(name) ?? ''; } catch { return ''; }
}

function writeLocal(name, value) {
  try { localStorage.setItem(name, String(value)); } catch { /* private mode */ }
}

export class LyricsStageCard extends HTMLElement {
  constructor() {
    super();
    this._config = null;
    this._hass = null;
    this._running = false;
    this._disposed = false;
    this._raf = 0;
    this._volumeTimer = null;
    this._pendingVolume = null;
    this._fetchController = null;
    this._retry = null;
    this._track = null;
    this._key = '';
    this._pendingKey = '';
    this._cache = null;
    this._navigated = false;
  }

  setConfig(config) {
    const result = validateConfig(config);
    if (!result.ok) throw new Error(`Invalid lyrics-stage-card config: ${result.problems.join('; ')}`);
    this._config = result.config;
    if (this.isConnected) this._restart();
  }

  // HA calls this on every state change. Keep it cheap and side-effect free.
  set hass(hass) {
    this._hass = hass;
  }

  connectedCallback() {
    if (!this.shadowRoot) this.attachShadow({ mode: 'open' });
    if (!this._stage) {
      this._stage = new LiveLyricsStage(this.shadowRoot, {
        fullscreen: this._config?.fullscreen ?? true,
        onControl: (action, detail) => this._onControl(action, detail),
      });
    }
    if (this._config) this._restart();
  }

  disconnectedCallback() {
    this._teardown();
    this._stage?.destroy();
    this._stage = null;
  }

  getCardSize() {
    return 1;
  }

  static get stubConfig() {
    return {
      type: 'custom:lyrics-stage-card',
      ma_url: 'http://music-assistant.local:8095',
      ma_token: '',
      spicy_key: '',
      player: '',
      offset_ms: 0,
      back_path: '/lovelace/0',
      fullscreen: true,
    };
  }

  _readOffsetMs() {
    const raw = readLocal(STORAGE.offset);
    if (raw === '') return this._config.offsetMs;
    const value = Number(raw);
    return Number.isFinite(value) ? clampOffsetMs(value) : this._config.offsetMs;
  }

  _teardown() {
    this._running = false;
    cancelAnimationFrame(this._raf);
    this._raf = 0;
    clearTimeout(this._volumeTimer);
    this._volumeTimer = null;
    this._pendingVolume = null;
    this._fetchController?.abort();
    this._fetchController = null;
    this._unsubscribeSnapshot?.();
    this._unsubscribeConnection?.();
    this._unsubscribeSnapshot = null;
    this._unsubscribeConnection = null;
    if (this._onVisibility) document.removeEventListener('visibilitychange', this._onVisibility);
    this._ma?.stop();
    this._ma = null;
    this._pending?.clear();
    if (this._stage) {
      this._stage.setPending(null);
      this._stage.setPlaying(false);
    }
  }

  _restart() {
    this._teardown();
    this._running = true;
    if (this._stage) {
      this._stage.root.host.classList.toggle('stage--fullscreen', this._config.fullscreen);
    }

    const key = (this._config.spicyKey || keyStore.read()).trim();
    this._key = key;
    const hasKey = isPublishableKey(key);
    if (!this._cache) this._cache = new LyricsCache();
    const offsetMs = this._readOffsetMs();
    this._anchor = new PositionAnchor();
    this._anchor.setOffset(offsetMs);
    this._pending = new PendingActions();
    this._stage.setOffset(offsetMs);
    this._stage.setKey(hasKey ? key : '');
    this._stage.setTrack(null);
    this._stage.setLyrics(null);
    this._stage.setConnection(this._config.maToken ? 'connecting' : 'offline');

    this._retry = null;
    this._track = null;

    // A key saved in this browser satisfies the config requirement too.
    const setup = hasKey
      ? this._config.setup.filter((line) => !line.includes('spicy_key'))
      : [...this._config.setup, 'Lyrics key is missing. Open the settings gear to add one.'];
    if (setup.length > 0) {
      this._stage.setStatus({ kind: 'setup', message: setup.join(' ') });
      return;
    }

    this._ma = new MaAdapter({ url: this._config.maUrl, token: this._config.maToken });
    this._unsubscribeSnapshot = this._ma.onSnapshot((snapshot) => this._onSnapshot(snapshot));
    this._unsubscribeConnection = this._ma.onConnection((state) => this._onConnection(state));
    this._onVisibility = () => this._onVisible();
    document.addEventListener('visibilitychange', this._onVisibility);
    this._ma.start();
    this._tick();
  }

  _onConnection(state) {
    if (!this._running) return;
    const online = state === 'connected';
    if (online) {
      this._anchor.unfreeze();
      const snapshot = this._ma.snapshot();
      this._anchor.sync(snapshot.elapsedMs, { playing: this._isPlaying(snapshot.player) });
      this._ma.resync(snapshot.queue?.queue_id).catch(() => {});
    } else if (state !== 'stopped') {
      this._anchor.freeze();
    }
    this._stage.setConnection(state === 'connected' ? 'connected' : state);
    this._stage.setStale(false);
  }

  _isPlaying(player) {
    return ['playing', 'buffering'].includes(String(player?.playback_state ?? '').toLowerCase());
  }

  _clearToIdle(message) {
    this._fetchController?.abort();
    this._fetchController = new AbortController();
    this._track = null;
    this._retry = null;
    this._stage.setTrack(null);
    this._stage.setLyrics(null);
    this._stage.setStatus({ kind: 'idle', message });
    this._stage.setPlaying(false);
  }

  _onSnapshot(snapshot) {
    if (!this._running) return;
    const player = resolvePlayer(snapshot.players, {
      configured: this._config.player,
      persistedId: readLocal(STORAGE.player),
    });
    if (!player) {
      this._stage.setPlayer('', { play: false, previous: false, next: false, seek: false, volume: false, mute: false });
      this._clearToIdle('Selected player is unavailable or off.');
      return;
    }
    if (player.player_id !== this._ma.playerId) {
      this._ma.selectPlayerId(player.player_id);
      writeLocal(STORAGE.player, player.player_id);
    }

    const queue = snapshot.queue;
    const playing = this._isPlaying(player);
    const track = trackFromMedia(player.current_media, queue);
    // Library image resolution normalizes MA proxy and relative cover URLs.
    if (track?.imageUrl && typeof this._ma.client?.resolveImageUrl === 'function') {
      try { track.imageUrl = this._ma.client.resolveImageUrl(track.imageUrl); } catch { /* keep raw */ }
    }
    const capabilities = mapCapabilities(player, queue);
    this._stage.setPlayer(player.display_name ?? player.name, capabilities);
    this._stage.setVolume(player.volume_level ?? 0, player.volume_muted === true);
    this._stage.setPlaying(playing);
    const durationMs = Math.max(track?.durationMs ?? 0, (queue?.current_item?.duration ?? 0) * 1000);
    if (durationMs > 0) {
      this._anchor.setDuration(durationMs);
      this._stage.setDuration(durationMs);
    }

    // Every fresh (already extrapolated) MA anchor re-syncs the position, so
    // the anchor timestamp stays fresh: no false stale badge, no sawtooth.
    if (!this._anchor.frozen) {
      this._anchor.sync(snapshot.elapsedMs, { playing });
    }

    if (detectTrackChange(this._track, track)) this._onTrackChange(track);
  }

  _onTrackChange(track) {
    this._fetchController?.abort();
    this._fetchController = new AbortController();
    this._track = track;
    this._stage.setTrack(track);
    this._stage.setLyrics(null);

    if (!track || !track.title) {
      this._stage.setStatus({ kind: 'idle', message: 'Waiting for playback. Nothing is playing right now.' });
      this._retry = null;
      return;
    }
    this._stage.setStatus({ kind: 'loading', message: 'Loading lyrics…' });
    this._retry = () => this._loadLyrics(track);
    this._loadLyrics(track);
  }

  async _loadLyrics(track) {
    const signal = this._fetchController?.signal;
    if (this._track !== track) return; // a newer track won the race
    const key = this._key;
    const noLyrics = () => this._stage.setStatus({ kind: 'no_lyrics', message: 'No synced lyrics for this track.' });
    try {
      let id = parseSpotifyId(track.uri);
      if (!id) {
        const hits = await searchTracks({
          title: track.title,
          artist: track.artist,
          album: track.album,
          duration: track.durationMs > 0 ? track.durationMs / 1000 : undefined,
          limit: 5,
        }, { key, signal });
        if (this._track !== track || !this._running) return;
        const exact = findExactHit(hits, track);
        if (!exact) {
          noLyrics();
          return;
        }
        id = exact.id;
      }

      // Honest offline state: cached lyrics are never presented as live.
      const offline = typeof navigator !== 'undefined' && navigator.onLine === false;
      const cached = offline ? null : this._cache.get(id);
      if (cached) {
        if (this._track !== track || !this._running) return;
        const normalized = normalizeLyrics(cached);
        if (!normalized.hasContent) {
          noLyrics();
          return;
        }
        this._stage.setLyrics(normalized);
        return;
      }

      const payload = await getLyrics(id, { key, signal });
      if (this._track !== track || !this._running) return;
      const normalized = normalizeLyrics(payload);
      if (!normalized.hasContent) {
        noLyrics();
        return;
      }
      // Cache only payloads that parsed into real content (raw payloads).
      this._cache.set(id, payload);
      this._stage.setLyrics(normalized);
    } catch (error) {
      if (signal?.aborted || !this._running) return;
      if (error?.code === 'cancelled') return;
      const code = typeof error?.code === 'string' ? error.code : 'error';
      const kind = code === 'not_found' ? 'no_lyrics'
        : code === 'missing_key' ? 'setup'
          : 'error';
      const retryable = !['not_found', 'missing_key', 'unauthorized', 'forbidden', 'invalid_id'].includes(code);
      this._stage.setStatus({
        kind,
        message: kind === 'no_lyrics' ? 'No synced lyrics for this track.' : errorMessage(error) || safeError(error),
        retry: retryable ? () => this._loadLyrics(track) : null,
      });
    }
  }

  _onVisible() {
    if (!this._running) return;
    if (document.hidden) {
      cancelAnimationFrame(this._raf);
      this._raf = 0;
      return;
    }
    const snapshot = this._ma?.snapshot();
    if (snapshot && !this._anchor.frozen) {
      this._anchor.sync(snapshot.elapsedMs, { playing: this._isPlaying(snapshot.player) });
      this._ma.resync(snapshot.queue?.queue_id).catch(() => {});
    }
    if (!this._raf) this._tick();
  }

  _tick() {
    if (!this._running || document.hidden) return;
    const position = this._anchor.positionMs();
    // One renderer call per frame: the lyric lookup uses raw + offset, while
    // the clock label keeps showing MA's real position.
    this._stage.render(this._anchor.lyricMs(), position);
    this._stage.setStale(this._anchor.isStale());
    this._raf = requestAnimationFrame(() => this._tick());
  }

  _navigateBack() {
    if (this._navigated) return;
    this._navigated = true;
    if (typeof history !== 'undefined' && history.length > 1) {
      history.back();
    } else if (typeof location !== 'undefined') {
      location.assign(this._config.backPath);
    }
  }

  async _runCommand(action, work) {
    if (!this._ma || this._pending.has(action) || this._pending.busy) return false;
    this._pending.begin(action);
    this._stage.setPending(action);
    try {
      const result = await work();
      if (!this._running) return true;
      if (result?.confirmed === false) {
        this._stage.setStatus({ kind: 'error', message: `${action} was not confirmed by Music Assistant.`, retry: null });
      }
    } catch (error) {
      if (this._running) {
        this._stage.setStatus({ kind: 'error', message: safeError(error), retry: null });
      }
    } finally {
      this._pending.end(action);
      if (this._running) this._stage.setPending(null);
    }
    return true;
  }

  /**
   * Send the latest debounced volume level. While another command is pending
   * the latest value is kept and retried, never silently dropped (P1). Both
   * the slider input and its release go through this single `volume` action.
   */
  async _flushVolume() {
    if (!this._running || this._pendingVolume === null || !this._ma) return;
    const level = this._pendingVolume;
    const playerId = this._ma.snapshot()?.player?.player_id;
    if (!playerId) {
      this._pendingVolume = null;
      return;
    }
    const started = await this._runCommand('volume', () => this._ma.setVolume(playerId, level));
    if (started) {
      if (this._pendingVolume === level) this._pendingVolume = null;
    } else {
      clearTimeout(this._volumeTimer);
      this._volumeTimer = setTimeout(() => this._flushVolume(), 150);
    }
  }

  _onControl(action, detail) {
    if (!this._running && !['back', 'settings'].includes(action)) return;
    const snapshot = this._ma?.snapshot();
    const player = snapshot?.player;
    const queueId = snapshot?.queue?.queue_id ?? player?.player_id;
    // Transport commands need a resolved player/queue. Without one there is
    // nothing to confirm against, so sending would fake success.
    const transport = ['play_pause', 'next', 'previous', 'seek', 'volume', 'volume_commit', 'mute'];
    if (transport.includes(action) && !queueId && !player?.player_id) return;
    switch (action) {
      case 'back':
        this._navigateBack();
        break;
      case 'settings':
        this._stage.toggleSettings();
        break;
      case 'close_settings':
        this._stage.toggleSettings(false);
        break;
      case 'play_pause':
        this._runCommand(action, () => this._ma.playPause(queueId, String(player?.playback_state ?? '')));
        break;
      case 'next':
        this._runCommand(action, () => this._ma.next(queueId, this._track?.uri ?? ''));
        break;
      case 'previous':
        this._runCommand(action, () => this._ma.previous(queueId, this._track?.uri ?? ''));
        break;
      case 'seek':
        this._runCommand(action, () => this._ma.seek(queueId, detail.ms));
        break;
      case 'volume':
        this._pendingVolume = detail.level;
        clearTimeout(this._volumeTimer);
        this._volumeTimer = setTimeout(() => this._flushVolume(), 150);
        break;
      case 'volume_commit':
        clearTimeout(this._volumeTimer);
        this._pendingVolume = detail.level;
        this._flushVolume();
        break;
      case 'mute':
        this._runCommand(action, () => this._ma.setMute(player?.player_id, player?.volume_muted !== true));
        break;
      case 'offset_minus':
      case 'offset_plus': {
        const delta = action === 'offset_plus' ? 50 : -50;
        const value = clampOffsetMs(this._readOffsetMs() + delta);
        this._anchor.setOffset(value);
        this._stage.setOffset(value);
        writeLocal(STORAGE.offset, value);
        break;
      }
      case 'key_input':
        // Held only in the password field until Save is pressed.
        this._pendingKey = detail.key;
        break;
      case 'save_key': {
        const key = String(this._pendingKey ?? '').trim();
        if (isPublishableKey(key)) {
          keyStore.write(key);
          this._pendingKey = '';
          this._stage.setStatus(null);
          this._restart();
        } else {
          this._stage.setStatus({ kind: 'setup', message: 'Enter a publishable key starting with sl_pk_.' });
        }
        break;
      }
      case 'clear_key':
        keyStore.write('');
        this._key = '';
        this._pendingKey = '';
        this._fetchController?.abort();
        this._fetchController = new AbortController();
        this._stage.setKey('');
        this._stage.setStatus({ kind: 'setup', message: 'Key cleared. Add a publishable key to load lyrics.' });
        break;
      case 'clear_cache':
        this._cache?.clear();
        if (this._track?.title) this._onTrackChange(this._track);
        break;
      case 'retry':
        this._retry?.();
        break;
      default:
        break;
    }
  }
}

if (typeof customElements !== 'undefined' && !customElements.get('lyrics-stage-card')) {
  customElements.define('lyrics-stage-card', LyricsStageCard);
}
