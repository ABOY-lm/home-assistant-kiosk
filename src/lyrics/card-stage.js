// Shadow-DOM lyric renderer for the live Home Assistant card.
//
// This is the card mount of the shared #282 core: it consumes the normalized
// model from parse.js (words/segments/background, nullable timings), renders
// the same lyric DOM and --fill behavior as the standalone stage, and reuses
// the standalone stylesheets (tokens.css + lyrics.css) scoped into the shadow
// root. It owns DOM only; card.js drives it from Music Assistant snapshots.
// There is no second lyric model, API client, cache, or offset convention.

import tokensCss from '../../tokens.css?raw';
import lyricsCss from '../../lyrics.css?raw';
import { attributionFor, formatTime, safeUrl } from './parse.js';

const ICONS = {
  back: '<path d="M15 18 9 12l6-6"/>',
  settings: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .34 1.88l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.7 1.7 0 0 0-1.88-.34 1.7 1.7 0 0 0-1.03 1.56V21a2 2 0 1 1-4 0v-.09A1.7 1.7 0 0 0 9 19.4a1.7 1.7 0 0 0-1.88.34l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.7 1.7 0 0 0 4.6 15a1.7 1.7 0 0 0-1.56-1.03H3a2 2 0 1 1 0-4h.09A1.7 1.7 0 0 0 4.6 9a1.7 1.7 0 0 0-.34-1.88l-.06-.06a2 2 0 1 1 2.83 2.83l.06.06A1.7 1.7 0 0 0 19.4 9v.03a1.7 1.7 0 0 0 1.56 1.03H21a2 2 0 1 1 0 4h-.09A1.7 1.7 0 0 0 19.4 15Z"/>',
  play: '<path d="M8 5.5 19 12 8 18.5z" fill="currentColor" stroke="none"/>',
  pause: '<path d="M9 5v14M15 5v14"/>',
  previous: '<path d="M18 5v14L8 12z" fill="currentColor" stroke="none"/><path d="M6 5v14"/>',
  next: '<path d="M6 5v14l10-7z" fill="currentColor" stroke="none"/><path d="M18 5v14"/>',
  volume: '<path d="M4 9v6h4l5 4V5L8 9H4z"/><path d="M16 9a4 4 0 0 1 0 6"/>',
  mute: '<path d="M4 9v6h4l5 4V5L8 9H4z"/><path d="m17 9 4 6m0-6-4 6"/>',
  close: '<path d="M6 6l12 12M18 6L6 18"/>',
};

function icon(name) {
  return `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${ICONS[name] ?? ''}</svg>`;
}

function iconButton(action, label, iconName, extraClass = '') {
  return `<button class="icon-button ${extraClass}" type="button" data-action="${action}" aria-label="${label}" title="${label}">${icon(iconName)}</button>`;
}

// The standalone stylesheets speak in :root; inside a shadow root the host
// element takes that role. Card-only rules follow, using the same tokens.
const SCOPED_CSS = `${tokensCss.replaceAll(':root', ':host')}\n${lyricsCss.replaceAll(':root', ':host')}`;
const CARD_CSS = `
:host{display:block;width:100%;height:100%;position:relative;color:var(--stage-text);background:var(--stage-base);font-family:var(--font-body);line-height:var(--leading-body);}
:host(.stage--fullscreen){position:fixed;inset:0;z-index:2147483647;width:100vw;height:100vh;}
.stage{position:absolute;inset:0;}
.sheet-backdrop{position:absolute;}
.sheet{position:absolute;}
.live-spacer{flex:1;}
.live-volume{width:120px;height:var(--touch-target);margin:0;}
.live-badge[data-state="auth_failed"]{color:var(--stage-error);border-color:var(--stage-error);}
[data-action].pending{opacity:.55;}
.live-offset-value{font-variant-numeric:tabular-nums;min-width:8ch;text-align:center;}
@media (max-width:600px){.live-volume{display:none;}}
`;

const TEMPLATE = `
<div class="stage">
  <div class="stage__backdrop" aria-hidden="true">
    <img class="stage__cover live-cover" alt="" />
    <div class="stage__scrim"></div>
    <div class="stage__vignette"></div>
  </div>
  <header class="stage__top">
    ${iconButton('back', 'Back to dashboard', 'back')}
    <span class="stage__mark live-player-name"></span>
    <span class="demo-badge live-badge" data-state="connecting">Connecting</span>
    ${iconButton('settings', 'Lyrics settings', 'settings')}
  </header>
  <main class="stage__main">
    <section class="state-panel live-state" hidden aria-label="Lyrics status">
      <div class="skeleton live-skeleton" aria-hidden="true"><span></span><span></span><span></span><span></span></div>
      <div class="state-panel__content live-state-content" hidden>
        <h2 class="state-panel__title live-state-title"></h2>
        <p class="state-panel__message live-state-message"></p>
        <button class="pill-button live-state-retry" type="button" data-action="retry" hidden>Retry</button>
      </div>
    </section>
    <section class="lyrics-view live-lyrics" hidden aria-label="Lyrics">
      <p class="sync-note live-sync-note" hidden>Not synced — static sync: no timing data, so no line is animated.</p>
      <div class="lyrics__lines live-lines"></div>
      <p class="attribution live-attribution" hidden></p>
    </section>
  </main>
  <div class="stage__meta live-meta" hidden>
    <img class="track-meta__cover live-meta-cover" alt="" />
    <div class="track-meta__text">
      <p class="track-meta__title live-meta-title"></p>
      <p class="track-meta__artist live-meta-artist"></p>
      <p class="track-meta__album live-meta-album"></p>
    </div>
  </div>
  <footer class="controls live-controls" hidden aria-label="Playback controls">
    <div class="progress">
      <span class="progress__time live-elapsed">0:00</span>
      <input class="progress__range live-seek" type="range" min="0" max="1000" value="0" step="1" aria-label="Seek position" />
      <span class="progress__time live-duration">0:00</span>
    </div>
    <div class="controls__buttons">
      ${iconButton('previous', 'Previous track', 'previous')}
      ${iconButton('play_pause', 'Play', 'play', 'icon-button--primary')}
      ${iconButton('next', 'Next track', 'next')}
      <span class="live-spacer"></span>
      ${iconButton('mute', 'Mute', 'volume')}
      <input class="live-volume" type="range" min="0" max="100" value="100" step="1" aria-label="Volume" />
    </div>
  </footer>
  <div class="sheet-backdrop live-backdrop" hidden></div>
  <aside class="sheet live-sheet" role="dialog" aria-modal="true" aria-label="Lyrics settings" hidden>
    <div class="sheet__head">
      <h2>Lyrics settings</h2>
      ${iconButton('close_settings', 'Close settings', 'close')}
    </div>
    <div class="sheet__body">
      <section class="sheet__section" aria-label="Sync offset">
        <h3>Sync offset</h3>
        <p class="sheet__help">Shift the lyrics against playback. Stored in this browser.</p>
        <div class="sheet__row">
          ${iconButton('offset_minus', 'Decrease lyrics offset', 'back')}
          <span class="live-offset-value">0 ms</span>
          ${iconButton('offset_plus', 'Increase lyrics offset', 'next')}
        </div>
      </section>
      <section class="sheet__section" aria-label="Publishable key">
        <h3>Spicy publishable key</h3>
        <label class="field">
          <span>Key</span>
          <input class="field__input live-key-input" type="password" autocomplete="off" spellcheck="false" placeholder="sl_pk_…" aria-label="Spicy publishable key" />
        </label>
        <p class="sheet__help">The key stays in this browser. Add the kiosk origin to the key's allowlist.</p>
        <p class="sheet__status live-key-status" role="status"></p>
        <div class="sheet__row">
          <button class="pill-button" type="button" data-action="save_key">Save key</button>
          <button class="text-button" type="button" data-action="clear_key">Clear key</button>
          <button class="text-button" type="button" data-action="clear_cache">Clear cache</button>
        </div>
      </section>
    </div>
  </aside>
  <p class="sr-only live-region" role="status" aria-live="polite"></p>
</div>
`;

const STATUS_TITLES = Object.freeze({
  setup: 'Setup needed',
  idle: 'Waiting for playback',
  loading: 'Loading lyrics',
  no_lyrics: 'No lyrics for this track',
  error: 'Something went wrong',
});
const SEEK_STEP_MS = 5000;
const AUTO_HIDE_MS = 5000;

/** Build lyric segment DOM once per track; per-frame work only changes --fill. */
function appendSegment(parent, segment, dimmed) {
  const span = document.createElement('span');
  span.className = dimmed ? 'seg seg--dim' : 'seg';
  span.style.setProperty('--fill', '0');

  const base = document.createElement('span');
  base.className = 'seg__base';
  base.textContent = segment.text;

  const ink = document.createElement('span');
  ink.className = 'seg__ink';
  ink.setAttribute('aria-hidden', 'true');
  ink.textContent = segment.text;

  span.append(base, ink);
  parent.appendChild(span);
  return { span, segment };
}

function appendSegments(parent, line, dimmed) {
  const targets = [];
  if (line.words.length > 0) {
    for (const word of line.words) {
      if (word.leadingSpace) parent.appendChild(document.createTextNode(' '));
      const wordNode = document.createElement('span');
      wordNode.className = 'lyric-word';
      for (const segment of word.syllables) {
        targets.push(appendSegment(wordNode, segment, dimmed));
      }
      parent.appendChild(wordNode);
    }
  } else {
    for (const segment of line.segments) {
      targets.push(appendSegment(parent, segment, dimmed));
    }
  }
  return targets;
}

function fillFor(position, startMs, endMs) {
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return 0;
  return Math.min(1, Math.max(0, (position - startMs) / (endMs - startMs)));
}

/** Remote artwork must be http(s); same-origin relative paths are allowed. */
function artworkUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const candidate = value.trim();
  if (
    (candidate.startsWith('./') || (candidate.startsWith('/') && !candidate.startsWith('//')))
    && !candidate.includes('://')
  ) {
    return candidate;
  }
  return safeUrl(candidate);
}

export class LiveLyricsStage {
  constructor(root, { onControl = () => {}, fullscreen = true } = {}) {
    if (!root) throw new Error('LiveLyricsStage requires a root element');
    this.root = root;
    this.options = { onControl };
    this.root.innerHTML = `<style>${SCOPED_CSS}\n${CARD_CSS}</style>${TEMPLATE}`;
    if (fullscreen && this.root.host instanceof HTMLElement) {
      this.root.host.classList.add('stage--fullscreen');
    }

    this._model = null;
    this._lineRefs = [];
    this._activeIndex = -1;
    this._playing = false;
    this._pending = null;
    this._caps = { play: true, previous: true, next: true, seek: true, volume: true, mute: true };
    this._hideTimer = null;
    this._retry = null;
    this._hasTrack = false;
    this._statusVisible = false;
    this._lastRawMs = 0;
    this._lastElapsedSec = -1;
    this._sheetOpen = false;
    this._lastFocus = null;
    this._small = typeof matchMedia === 'function' ? matchMedia('(max-width: 800px)') : null;

    this._onClick = (event) => {
      const target = event.target.closest?.('[data-action]');
      if (!target || target.disabled) return;
      this._emit(target.dataset.action);
    };
    this._onInput = (event) => {
      const el = event.target;
      if (el.classList.contains('live-seek')) {
        const ms = Number(el.value) || 0;
        this._q('.live-elapsed').textContent = formatTime(ms);
        el.style.setProperty('--fill', String(this._seekFraction(ms)));
        this._emit('seek_preview', { ms });
      } else if (el.classList.contains('live-volume')) {
        this._emit('volume', { level: Number(el.value) });
      } else if (el.classList.contains('live-key-input')) {
        this._emit('key_input', { key: el.value });
      }
    };
    this._onChange = (event) => {
      const el = event.target;
      if (el.classList.contains('live-seek')) this._emit('seek', { ms: Number(el.value) || 0 });
      if (el.classList.contains('live-volume')) this._emit('volume_commit', { level: Number(el.value) });
    };
    this._onKeydown = (event) => {
      const sheet = this._q('.live-sheet');
      if (event.key === 'Escape' && !sheet.hidden) {
        this.toggleSettings(false);
        event.preventDefault();
        return;
      }
      if (event.key === 'Tab' && this._sheetOpen && !sheet.hidden) {
        const focusable = [...sheet.querySelectorAll('button:not([disabled]), input:not([disabled])')];
        if (focusable.length === 0) return;
        const index = focusable.indexOf(this.root.activeElement);
        const next = event.shiftKey
          ? (index <= 0 ? focusable.length - 1 : index - 1)
          : (index + 1) % focusable.length;
        if (focusable[next]) { focusable[next].focus(); event.preventDefault(); }
        return;
      }
      // While the settings sheet is open, transport keys do nothing (the
      // standalone stage behaves the same; focus is trapped in the sheet).
      if (this._sheetOpen && !sheet.hidden) return;
      // Interactive elements own their keys: a focused button/link already
      // activates on Space, and form fields need their own arrow handling.
      if (
        event.target.closest?.('input, textarea, select, button, a, [contenteditable="true"]')
      ) {
        return;
      }
      // Transport keys require a loaded track and the matching capability,
      // exactly like the on-screen controls they mirror.
      if (!this._hasTrack) return;
      if ((event.key === ' ' || event.key === 'Spacebar')) {
        if (!this._caps.play) return;
        this._emit('play_pause');
        event.preventDefault();
      } else if (event.key === 'ArrowRight') {
        if (!this._caps.seek) return;
        // _lastRawMs is milliseconds; seek a fixed step from the raw position.
        this._emit('seek', { ms: this._lastRawMs + SEEK_STEP_MS });
        event.preventDefault();
      } else if (event.key === 'ArrowLeft') {
        if (!this._caps.seek) return;
        this._emit('seek', { ms: Math.max(0, this._lastRawMs - SEEK_STEP_MS) });
        event.preventDefault();
      }
    };
    this._onPointer = () => this.showControls();

    this.root.addEventListener('click', this._onClick);
    this.root.addEventListener('input', this._onInput);
    this.root.addEventListener('change', this._onChange);
    this.root.addEventListener('keydown', this._onKeydown);
    this.root.addEventListener('pointerdown', this._onPointer);
    this._syncVisibility();
  }

  _q(selector) {
    return this.root.querySelector(selector);
  }

  _stageEl() {
    return this._q('.stage');
  }

  _emit(action, detail = {}) {
    this.showControls();
    this.options.onControl(action, detail);
  }

  _seekFraction(ms) {
    const max = Number(this._q('.live-seek').max) || 0;
    return max > 0 ? Math.min(1, Math.max(0, ms / max)) : 0;
  }

  /** Toggle the bottom bar; auto-hide only while playing with the sheet shut. */
  showControls() {
    this._stageEl()?.classList.remove('stage--controls-hidden');
    clearTimeout(this._hideTimer);
    this._hideTimer = null;
    if (!this._playing || this._sheetOpen) return;
    const active = this.root.activeElement;
    if (active && this._q('.live-controls')?.contains(active)) return;
    this._hideTimer = setTimeout(() => {
      this._hideTimer = null;
      if (!this._playing || this._sheetOpen) return;
      const focused = this.root.activeElement;
      if (focused && this._q('.live-controls')?.contains(focused)) return;
      this._stageEl()?.classList.add('stage--controls-hidden');
    }, AUTO_HIDE_MS);
  }

  _syncVisibility() {
    this._q('.live-meta').hidden = !this._hasTrack;
    this._q('.live-controls').hidden = !this._hasTrack;
    this._q('.live-lyrics').hidden = this._statusVisible || !this._model;
  }

  setTrack(track) {
    this._hasTrack = Boolean(track?.title);
    this._q('.live-meta-title').textContent = String(track?.title ?? '');
    this._q('.live-meta-artist').textContent = String(track?.artist ?? '');
    this._q('.live-meta-album').textContent = String(track?.album ?? '');
    this._q('.live-meta-album').hidden = !track?.album;
    const url = artworkUrl(track?.imageUrl);
    const cover = this._q('.live-cover');
    const metaCover = this._q('.live-meta-cover');
    if (url) {
      cover.src = url;
      metaCover.src = url;
      metaCover.hidden = false;
      this._stageEl().classList.remove('stage--no-cover');
    } else {
      cover.removeAttribute('src');
      metaCover.removeAttribute('src');
      metaCover.hidden = true;
      this._stageEl().classList.add('stage--no-cover');
    }
    this._syncVisibility();
  }

  setPlayer(name, capabilities = {}) {
    this._q('.live-player-name').textContent = String(name ?? '');
    this._caps = { ...this._caps, ...capabilities };
    this._applyCapabilities();
  }

  _applyCapabilities() {
    const map = {
      play_pause: this._caps.play,
      previous: this._caps.previous,
      next: this._caps.next,
      mute: this._caps.mute,
    };
    for (const [action, enabled] of Object.entries(map)) {
      const el = this.root.querySelector(`[data-action="${action}"]`);
      if (el) el.disabled = !enabled || Boolean(this._pending);
    }
    this._q('.live-seek').disabled = !this._caps.seek || Boolean(this._pending);
    this._q('.live-volume').disabled = !this._caps.volume || Boolean(this._pending);
  }

  setConnection(state) {
    const labels = {
      connecting: 'Connecting', authenticating: 'Authenticating', connected: 'Connected',
      reconnecting: 'Reconnecting', offline: 'Offline', auth_failed: 'Token rejected',
      stopped: 'Offline',
    };
    const badge = this._q('.live-badge');
    badge.dataset.state = state;
    badge.textContent = labels[state] ?? state;
  }

  setStale(stale) {
    const badge = this._q('.live-badge');
    if (stale && badge.dataset.state === 'connected') {
      badge.dataset.state = 'stale';
      badge.textContent = 'Position stale';
    } else if (!stale && badge.dataset.state === 'stale') {
      this.setConnection('connected');
    }
  }

  setPlaying(playing) {
    this._playing = Boolean(playing);
    const buttonEl = this.root.querySelector('[data-action="play_pause"]');
    buttonEl.innerHTML = icon(playing ? 'pause' : 'play');
    buttonEl.setAttribute('aria-label', playing ? 'Pause' : 'Play');
    buttonEl.title = playing ? 'Pause' : 'Play';
    this.showControls();
  }

  setVolume(level, muted) {
    const value = Math.min(100, Math.max(0, Number(level) || 0));
    const volume = this._q('.live-volume');
    if (this.root.activeElement !== volume) volume.value = String(value);
    const buttonEl = this.root.querySelector('[data-action="mute"]');
    buttonEl.innerHTML = icon(muted ? 'mute' : 'volume');
    buttonEl.setAttribute('aria-label', muted ? 'Unmute' : 'Mute');
    buttonEl.title = muted ? 'Unmute' : 'Mute';
  }

  setDuration(ms) {
    const duration = Number(ms) || 0;
    this._q('.live-duration').textContent = formatTime(duration);
    const seek = this._q('.live-seek');
    seek.max = String(Math.max(0, Math.floor(duration)));
    seek.style.setProperty('--fill', '0');
  }

  setPending(action) {
    this._pending = action;
    for (const el of this.root.querySelectorAll('[data-action]')) {
      const pending = el.dataset.action === action;
      el.classList.toggle('pending', pending);
      el.setAttribute('aria-busy', pending ? 'true' : 'false');
    }
    this._applyCapabilities();
    if (action) this._announce(`${action} pending`);
  }

  setOffset(ms) {
    const value = Math.round(Number(ms) || 0);
    this._q('.live-offset-value').textContent = `${value > 0 ? '+' : ''}${value} ms`;
  }

  setKey(value) {
    this._q('.live-key-input').value = String(value ?? '');
  }

  toggleSettings(open) {
    const sheet = this._q('.live-sheet');
    const backdrop = this._q('.live-backdrop');
    const next = open === undefined ? sheet.hidden : Boolean(open);
    this._sheetOpen = next;
    sheet.hidden = !next;
    backdrop.hidden = !next;
    if (next) {
      this._lastFocus = this.root.activeElement;
      this._q('.live-key-input').focus();
    } else {
      const settingsButton = this.root.querySelector('[data-action="settings"]');
      if (this._lastFocus && typeof this._lastFocus.focus === 'function') this._lastFocus.focus();
      else settingsButton?.focus();
    }
    this.showControls();
  }

  _announce(message) {
    this._q('.live-region').textContent = message;
  }

  /** Replace the lyric window with the shared normalized model. Text via textContent only. */
  setLyrics(model) {
    this._model = model;
    this._activeIndex = -1;
    this._lineRefs = [];
    const linesEl = this._q('.live-lines');
    const attributionEl = this._q('.live-attribution');
    const syncNote = this._q('.live-sync-note');
    linesEl.replaceChildren();

    if (!model) {
      attributionEl.hidden = true;
      syncNote.hidden = true;
      this._syncVisibility();
      return;
    }

    linesEl.dataset.sync = model.type === 'Static' ? 'static' : 'synced';
    syncNote.hidden = model.type !== 'Static';
    const fragment = document.createDocumentFragment();
    this._lineRefs = model.lines.map((line, index) => {
      const node = document.createElement('p');
      node.className = 'lyric-line';
      node.dataset.index = String(index);
      node.setAttribute('dir', 'auto');

      if (line.isEmpty) {
        const rest = document.createElement('span');
        rest.className = 'lyric-line__rest';
        rest.setAttribute('aria-hidden', 'true');
        rest.textContent = '♪';
        node.appendChild(rest);
        const label = document.createElement('span');
        label.className = 'sr-only';
        label.textContent = 'instrumental break';
        node.appendChild(label);
        return { node, line, fills: [] };
      }

      const fills = appendSegments(node, line, false);
      for (const background of line.background) {
        const layer = document.createElement('span');
        layer.className = 'lyric-line__background';
        layer.setAttribute('dir', 'auto');
        fills.push(...appendSegments(layer, background, true));
        node.appendChild(layer);
      }
      return { node, line, fills };
    });
    for (const entry of this._lineRefs) fragment.appendChild(entry.node);
    linesEl.replaceChildren(fragment);

    attributionEl.replaceChildren();
    const info = attributionFor(model.attribution);
    attributionEl.appendChild(document.createTextNode(info.text));
    for (const link of info.links) {
      const anchor = document.createElement('a');
      anchor.href = link.url;
      anchor.target = '_blank';
      anchor.rel = 'noopener noreferrer';
      anchor.textContent = link.label;
      attributionEl.appendChild(anchor);
    }
    attributionEl.hidden = false;
    // Fresh lyrics replace any loading/status overlay.
    this._statusVisible = false;
    this._retry = null;
    this._q('.live-state').hidden = true;
    this._syncVisibility();
  }

  /**
   * Status overlay: setup / idle / loading / no_lyrics / error, or null to
   * clear. A retry function renders a Retry button that emits `retry`.
   */
  setStatus(status) {
    const stateEl = this._q('.live-state');
    const skeleton = this._q('.live-skeleton');
    const content = this._q('.live-state-content');
    const titleEl = this._q('.live-state-title');
    const messageEl = this._q('.live-state-message');
    const retryEl = this._q('.live-state-retry');
    if (!status) {
      this._statusVisible = false;
      this._retry = null;
      stateEl.hidden = true;
      this._syncVisibility();
      return;
    }
    const kind = status.kind ?? 'error';
    this._statusVisible = true;
    this._retry = typeof status.retry === 'function' ? status.retry : null;
    stateEl.hidden = false;
    stateEl.classList.toggle('state-panel--error', kind === 'error');
    skeleton.hidden = kind !== 'loading';
    content.hidden = kind === 'loading';
    titleEl.textContent = STATUS_TITLES[kind] ?? 'Something went wrong';
    messageEl.textContent = status.message ?? '';
    retryEl.hidden = !this._retry;
    this._syncVisibility();
    this._announce(messageEl.textContent);
  }

  _updateWindow(activeIndex) {
    const total = this._lineRefs.length;
    if (this._model?.type === 'Static') {
      for (const entry of this._lineRefs) {
        entry.node.hidden = false;
        entry.node.classList.remove('lyric-line--active', 'lyric-line--near', 'lyric-line--far');
      }
      return;
    }
    const size = this._small?.matches ? 3 : 5;
    const half = Math.floor(size / 2);
    const start = Math.min(Math.max(activeIndex - half, 0), Math.max(0, total - size));
    const end = Math.min(total, start + size);
    this._lineRefs.forEach((entry, index) => {
      const distance = Math.abs(index - activeIndex);
      entry.node.hidden = index < start || index >= end;
      entry.node.classList.toggle('lyric-line--active', index === activeIndex);
      entry.node.classList.toggle('lyric-line--near', distance === 1);
      entry.node.classList.toggle('lyric-line--far', distance > 1);
    });
  }

  _findActiveIndex(position) {
    const lines = this._model?.lines ?? [];
    let found = 0;
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      if (Number.isFinite(line.startMs) && line.startMs <= position) found = index;
      if (Number.isFinite(line.startMs) && Number.isFinite(line.endMs)
        && position >= line.startMs && position < line.endMs) {
        return index;
      }
    }
    return found;
  }

  _updateFills(position) {
    const type = this._model?.type;
    if (type === 'Static') return;
    this._lineRefs.forEach((entry) => {
      if (entry.node.hidden || !Number.isFinite(entry.line.startMs)) return;
      const useSyllables = type === 'Syllable' && entry.line.segments.every((s) => s.timed);
      if (useSyllables && entry.line.words.length > 0) {
        for (const { span, segment } of entry.fills) {
          if (!segment.timed) continue;
          span.style.setProperty('--fill', String(fillFor(position, segment.startMs, segment.endMs)));
        }
      } else {
        // Line-level fill: never invent word timings for untimed segments.
        const fill = fillFor(position, entry.line.startMs, entry.line.endMs);
        for (const { span } of entry.fills) span.style.setProperty('--fill', String(fill));
      }
    });
  }

  _renderClock(displayed) {
    const seek = this._q('.live-seek');
    const elapsedSec = Math.floor(displayed / 1000);
    if (elapsedSec === this._lastElapsedSec) return;
    this._lastElapsedSec = elapsedSec;
    this._q('.live-elapsed').textContent = formatTime(displayed);
    seek.style.setProperty('--fill', String(this._seekFraction(displayed)));
    if (this.root.activeElement !== seek) seek.value = String(Math.round(displayed));
  }

  /** Per-frame work: window classes only on line change, --fill variables otherwise. */
  render(positionMs, displayPositionMs = positionMs) {
    const pos = Math.max(0, Number(positionMs) || 0);
    const displayed = Math.max(0, Number(displayPositionMs) || 0);
    this._lastRawMs = displayed;
    this._renderClock(displayed);
    if (!this._model || this._model.type === 'Static') {
      if (this._model?.type === 'Static') this._updateWindow(-1);
      return;
    }
    const activeIndex = this._findActiveIndex(pos);
    if (activeIndex !== this._activeIndex) {
      this._activeIndex = activeIndex;
      this._updateWindow(activeIndex);
    }
    this._updateFills(pos);
  }

  setPosition(ms, durationMs) {
    if (Number.isFinite(durationMs) && durationMs > 0) this.setDuration(durationMs);
    this.render(ms);
  }

  destroy() {
    clearTimeout(this._hideTimer);
    this._hideTimer = null;
    this.root.removeEventListener('click', this._onClick);
    this.root.removeEventListener('input', this._onInput);
    this.root.removeEventListener('change', this._onChange);
    this.root.removeEventListener('keydown', this._onKeydown);
    this.root.removeEventListener('pointerdown', this._onPointer);
  }
}
