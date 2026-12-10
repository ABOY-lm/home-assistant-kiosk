import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PositionAnchor, detectTrackChange, trackFromMedia, resolvePlayer, mapCapabilities, PendingActions,
  clampOffsetMs, parseSpotifyId, isExactHit, findExactHit,
} from './live.js';

test('position interpolates while playing and freezes on pause', () => {
  let now = 1000;
  const anchor = new PositionAnchor({ now: () => now });
  anchor.setDuration(200000);
  anchor.sync(10000, { playing: true });
  now += 150;
  assert.equal(anchor.positionMs(), 10150);
  anchor.setPlaying(false);
  now += 5000;
  assert.equal(anchor.positionMs(), 10150);
  anchor.sync(40000, { playing: false });
  assert.equal(anchor.positionMs(), 40000);
});

test('offset is raw plus offset for lyrics only, snapped and clamped (#282 convention)', () => {
  let now = 0;
  const anchor = new PositionAnchor({ now: () => now });
  anchor.setDuration(60000);
  anchor.setOffset(300);
  anchor.sync(1000, { playing: true });
  now += 500;
  assert.equal(anchor.positionMs(), 1500);
  assert.equal(anchor.lyricMs(), 1800); // raw 1500 + offset 300
  anchor.setOffset(-300);
  assert.equal(anchor.lyricMs(), 1200);
  anchor.setOffset(9000);
  assert.equal(anchor.offsetMs, 2000);
  anchor.setOffset(-9000);
  assert.equal(anchor.offsetMs, -2000);
  assert.equal(clampOffsetMs(313), 300);
  assert.equal(clampOffsetMs('junk'), 0);
  now += 100000;
  assert.equal(anchor.positionMs(), 60000);
});

test('stale anchor and freeze/unfreeze keep a frozen offline frame', () => {
  let now = 0;
  const anchor = new PositionAnchor({ now: () => now });
  anchor.setDuration(300000);
  anchor.sync(1000, { playing: true });
  now += 31000;
  assert.equal(anchor.isStale(), true);
  anchor.freeze();
  const frozen = anchor.positionMs();
  now += 5000;
  assert.equal(anchor.positionMs(), frozen);
  assert.equal(anchor.isStale(), false);
  anchor.unfreeze();
  now += 1000;
  assert.equal(anchor.positionMs(), frozen + 1000);
});

test('re-syncing to a fresh extrapolated anchor refreshes the stale timestamp (P1)', () => {
  let now = 0;
  const anchor = new PositionAnchor({ now: () => now });
  anchor.setDuration(300000);
  anchor.sync(1000, { playing: true });
  now += 29000;
  // A fresh MA event 29 s later must not trip the 30 s stale badge.
  anchor.sync(anchor.positionMs(), { playing: true });
  now += 29000;
  assert.equal(anchor.isStale(), false);
  assert.equal(anchor.positionMs(), 59000);
});

test('track change detection uses uri plus title, artist, and duration; stop clears', () => {
  const a = { uri: 'spotify:track:one', title: 'A', artist: 'B', durationMs: 1000 };
  assert.equal(detectTrackChange(null, a), true);
  assert.equal(detectTrackChange(a, { ...a }), false);
  assert.equal(detectTrackChange(a, { ...a, uri: 'spotify:track:two' }), true);
  assert.equal(detectTrackChange(a, { ...a, title: 'C' }), true);
  assert.equal(detectTrackChange(a, { ...a, artist: 'C' }), true);
  assert.equal(detectTrackChange(a, { ...a, durationMs: 5000 }), true);
  // Track -> stopped/null is a change: stale lyrics must clear to idle (P1).
  assert.equal(detectTrackChange(a, null), true);
  assert.equal(detectTrackChange(null, null), false);
});

test('trackFromMedia reads MA current_media and queue items', () => {
  const media = {
    uri: 'spotify://track/abc', title: 'Title', artist: 'Artist',
    album: 'Album', image_url: 'https://example.org/cover', duration: 200,
  };
  assert.deepEqual(trackFromMedia(media), {
    uri: 'spotify://track/abc', title: 'Title', artist: 'Artist', album: 'Album',
    imageUrl: 'https://example.org/cover', durationMs: 200000,
  });
  assert.equal(trackFromMedia(null, { current_item: { media_item: media, duration: 201 } }).durationMs, 201000);
  assert.equal(trackFromMedia(null), null);
});

test('trackFromMedia handles the MA Track shape (P1)', () => {
  const trackItem = {
    uri: 'spotify:track:xyz', name: 'Song Name',
    artists: [{ name: 'One' }, { name: 'Two' }],
    album: { name: 'The Album' }, duration: 187,
    metadata: { images: [{ path: 'https://example.org/track.jpg' }] },
  };
  assert.deepEqual(trackFromMedia(null, { current_item: { media_item: trackItem } }), {
    uri: 'spotify:track:xyz', title: 'Song Name', artist: 'One, Two',
    album: 'The Album', imageUrl: 'https://example.org/track.jpg', durationMs: 187000,
  });
  // Queue duration still wins over the item duration.
  assert.equal(trackFromMedia(null, { current_item: { media_item: trackItem, duration: 190 } }).durationMs, 190000);
});

test('player selection pins by id or name, else picks playing then last active', () => {
  const players = [
    { player_id: 'p1', name: 'Kitchen', available: true, playback_state: 'idle' },
    { player_id: 'p2', name: 'Living Room', display_name: 'Stage', available: true, playback_state: 'playing' },
    { player_id: 'p3', name: 'Hidden', available: true, hide_in_ui: true, playback_state: 'playing' },
  ];
  assert.equal(resolvePlayer(players, { configured: 'p1' }).player_id, 'p1');
  assert.equal(resolvePlayer(players, { configured: 'stage' }).player_id, 'p2');
  assert.equal(resolvePlayer(players, { configured: 'missing' }), null);
  assert.equal(resolvePlayer(players, { persistedId: 'p1' }).player_id, 'p1');
  assert.equal(resolvePlayer(players, {}).player_id, 'p2');
  assert.equal(resolvePlayer([{ player_id: 'p4', name: 'Off', available: false }], {}), null);
});

test('capabilities are disabled only when the model withholds them', () => {
  const queue = { queue_id: 'q1', current_item: { duration: 180 } };
  const player = { available: true, powered: true, volume_level: 25, volume_muted: false, current_media: { duration: 180 } };
  assert.deepEqual(mapCapabilities(player, queue), {
    play: true, previous: true, next: true, seek: true, volume: true, mute: true,
  });
  const fixed = mapCapabilities({ ...player, volume_level: undefined, volume_muted: undefined }, queue);
  assert.equal(fixed.volume, false);
  assert.equal(fixed.mute, false);
  assert.equal(mapCapabilities(player, null).play, false);
});

test('capabilities honour supported_features when present (P1)', () => {
  const queue = { queue_id: 'q1', current_item: { duration: 180 } };
  const base = { available: true, powered: true, volume_level: 25, volume_muted: false, current_media: { duration: 180 } };
  const limited = mapCapabilities({ ...base, supported_features: ['pause', 'volume_set'] }, queue);
  assert.deepEqual(limited, {
    play: true, previous: false, next: false, seek: false, volume: true, mute: false,
  });
  const full = mapCapabilities(
    { ...base, supported_features: ['pause', 'next_previous', 'seek', 'volume_set', 'volume_mute'] },
    queue,
  );
  assert.deepEqual(full, {
    play: true, previous: true, next: true, seek: true, volume: true, mute: true,
  });
  // An explicitly empty feature list withholds every optional control.
  const none = mapCapabilities({ ...base, supported_features: [] }, queue);
  assert.equal(none.play, false);
  assert.equal(none.volume, false);
});

test('pending actions expire and are cleared', () => {
  let now = 0;
  const pending = new PendingActions({ now: () => now, timeoutMs: 1000 });
  pending.begin('play_pause');
  assert.equal(pending.has('play_pause'), true);
  assert.equal(pending.busy, true);
  now = 1001;
  assert.equal(pending.has('play_pause'), false);
  assert.equal(pending.busy, false);
  pending.begin('seek');
  pending.clear();
  assert.equal(pending.busy, false);
});

test('spotify ids are extracted from MA uri shapes only', () => {
  assert.equal(parseSpotifyId('spotify://track/4uLU6hMCjMI75M1A2tKUQC'), '4uLU6hMCjMI75M1A2tKUQC');
  assert.equal(parseSpotifyId('spotify:track:4uLU6hMCjMI75M1A2tKUQC'), '4uLU6hMCjMI75M1A2tKUQC');
  assert.equal(parseSpotifyId('https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC?si=x'), '4uLU6hMCjMI75M1A2tKUQC');
  assert.equal(parseSpotifyId('4uLU6hMCjMI75M1A2tKUQC'), '4uLU6hMCjMI75M1A2tKUQC');
  assert.equal(parseSpotifyId('spotify:track:abc'), null); // wrong length: no guessing
  assert.equal(parseSpotifyId(''), null);
  assert.equal(parseSpotifyId(null), null);
  assert.equal(parseSpotifyId('yt:video:abc'), null);
});

test('exact-tier selection fails closed on missing metadata (P1)', () => {
  const track = { title: 'Song', artist: 'Artist', durationMs: 120000 };
  const hit = { id: 'x1', tier: 'exact', title: 'Song', artists: 'Artist', durationMs: 120000 };
  assert.equal(isExactHit(hit, track), true);
  assert.equal(isExactHit({ ...hit, title: 'song' }, track), true); // case-insensitive
  assert.equal(findExactHit([hit], track)?.id, 'x1');
  // Missing metadata must never auto-select.
  assert.equal(isExactHit({ ...hit, title: '' }, track), false);
  assert.equal(isExactHit({ ...hit, artists: '' }, track), false);
  assert.equal(isExactHit(hit, { ...track, title: '' }), false);
  assert.equal(isExactHit(hit, { ...track, artist: '' }), false);
  assert.equal(isExactHit(hit, null), false);
  // Wrong tier, wrong words, or a conflicting duration still reject.
  assert.equal(isExactHit({ ...hit, tier: 'likely' }, track), false);
  assert.equal(isExactHit({ ...hit, title: 'Different' }, track), false);
  assert.equal(isExactHit({ ...hit, durationMs: 300000 }, track), false);
  assert.equal(findExactHit([{ ...hit, tier: 'likely' }], track), null);
  assert.equal(findExactHit(null, track), null);
});
