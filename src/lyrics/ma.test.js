import test from 'node:test';
import assert from 'node:assert/strict';
import { MaAdapter, deriveWsUrl, redactUrl, safeError } from './ma.js';

class FakeClient {
  constructor() {
    this.listeners = new Map();
    this.stateListeners = new Set();
    this.players = new Map();
    this.queues = new Map();
    this.isConnected = false;
    this.calls = [];
    this.nowSeconds = 1000;
  }

  serverNow() { return this.nowSeconds; }

  on(event, listener) {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set());
    this.listeners.get(event).add(listener);
    return () => this.listeners.get(event)?.delete(listener);
  }

  onStateChange(listener) {
    this.stateListeners.add(listener);
    return () => this.stateListeners.delete(listener);
  }

  emit(event, data, objectId = null) {
    for (const listener of this.listeners.get(event) ?? []) listener(data, objectId);
  }

  emitState(state) {
    this.isConnected = state === 'connected';
    for (const listener of this.stateListeners) listener(state);
  }

  start() {}

  stop() {}

  async playPause(id) { this.calls.push(['playPause', id]); }

  async next(id) { this.calls.push(['next', id]); }

  async previous(id) { this.calls.push(['previous', id]); }

  async seek(id, seconds) { this.calls.push(['seek', id, seconds]); }

  async setVolume(id, level) { this.calls.push(['setVolume', id, level]); }

  async setMute(id, muted) { this.calls.push(['setMute', id, muted]); }

  async resync(id) { this.calls.push(['resync', id]); }
}

function adapterWithData() {
  const client = new FakeClient();
  const adapter = new MaAdapter({
    url: 'http://music-assistant.local:8095',
    token: 'secret-token',
    clientFactory: () => client,
  });
  client.players.set('p1', {
    player_id: 'p1', name: 'Stage', available: true, powered: true,
    playback_state: 'playing', volume_level: 25, volume_muted: false,
    current_media: { uri: 'spotify:track:one', title: 'Title', duration: 180 },
  });
  client.queues.set('p1', {
    queue_id: 'p1', active: true, state: 'playing', elapsed_time: 42,
    elapsed_time_last_updated: 1000,
    current_item: { duration: 180, media_item: { uri: 'spotify:track:one' } },
  });
  return { adapter, client };
}

test('URL derivation and redaction never expose credentials', () => {
  assert.equal(deriveWsUrl('http://music-assistant.local:8095'), 'ws://music-assistant.local:8095/ws');
  assert.equal(deriveWsUrl('https://music-assistant.local'), 'wss://music-assistant.local/ws');
  assert.equal(deriveWsUrl('http://user:hunter2@music-assistant.local:8095'), 'ws://music-assistant.local:8095/ws');
  assert.equal(deriveWsUrl('not a url'), '');
  assert.equal(redactUrl('http://user:hunter2@music-assistant.local:8095/ws?token=abc'),
    'http://music-assistant.local:8095/ws');
  assert.equal(redactUrl('nonsense'), '<invalid-url>');
  assert.ok(!safeError(new Error('auth failed for hunter2secrettoken012345678901234567')).includes('hunter2'));
});

test('adapter maps players, queues, elapsed time and connection state', () => {
  const { adapter, client } = adapterWithData();
  const states = [];
  adapter.onConnection((state) => states.push(state));
  adapter.start();
  adapter.selectPlayerId('p1');
  client.emitState('connected');
  const snapshot = adapter.snapshot();
  assert.equal(snapshot.playerName, 'Stage');
  assert.equal(snapshot.queue.queue_id, 'p1');
  assert.equal(snapshot.elapsedMs, 42000);
  assert.equal(snapshot.connected, true);
  assert.deepEqual(states, ['connected']);
  adapter.stop();
  assert.equal(states.length, 1);
});

test('snapshot extrapolates elapsed time with the library clock math (P1)', () => {
  const { adapter, client } = adapterWithData();
  adapter.start();
  adapter.selectPlayerId('p1');
  client.nowSeconds = 1003; // 3 s of server time since the anchor
  assert.equal(adapter.snapshot().elapsedMs, 45000);
  client.queues.get('p1').state = 'paused';
  assert.equal(adapter.snapshot().elapsedMs, 42000); // paused: raw value only
  adapter.stop();
});

test('commands are confirmed by events, not by send alone', async () => {
  const { adapter, client } = adapterWithData();
  adapter.start();
  adapter.selectPlayerId('p1');

  const pause = adapter.playPause('p1', 'playing');
  await Promise.resolve();
  client.emit('queue_updated', { state: 'paused' }, 'p1');
  assert.deepEqual(await pause, { confirmed: true });

  const volume = adapter.setVolume('p1', 40);
  await Promise.resolve();
  client.emit('player_updated', { volume_level: 40 }, 'p1');
  assert.deepEqual(await volume, { confirmed: true });

  assert.deepEqual(client.calls, [['playPause', 'p1'], ['setVolume', 'p1', 40]]);
  adapter.stop();
});

test('events for another queue or player never confirm a command (P1)', async () => {
  const { adapter, client } = adapterWithData();
  adapter.start();
  adapter.selectPlayerId('p1');

  let pauseDone = false;
  const pause = adapter.playPause('p1', 'playing').then((value) => { pauseDone = true; return value; });
  await Promise.resolve();
  client.emit('queue_updated', { queue_id: 'other', state: 'paused' }, 'other');
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(pauseDone, false);
  client.emit('queue_updated', { queue_id: 'p1', state: 'paused' }, 'p1');
  assert.deepEqual(await pause, { confirmed: true });

  let volumeDone = false;
  const volume = adapter.setVolume('p1', 40).then((value) => { volumeDone = true; return value; });
  await Promise.resolve();
  client.emit('player_updated', { player_id: 'other', volume_level: 40 }, 'other');
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(volumeDone, false);
  client.emit('player_updated', { player_id: 'p1', volume_level: 40 }, 'p1');
  assert.deepEqual(await volume, { confirmed: true });
  adapter.stop();
});

test('a small seek confirms without any minimum-distance precondition (P1)', async () => {
  const { adapter, client } = adapterWithData();
  adapter.start();
  adapter.selectPlayerId('p1');
  const seeking = adapter.seek('p1', 1000);
  await Promise.resolve();
  client.emit('queue_time_updated', 1.2, 'p1');
  assert.deepEqual(await seeking, { confirmed: true });
  assert.deepEqual(client.calls, [['seek', 'p1', 1]]);
  adapter.stop();
});

test('resync notifies listeners after the library resync completes (P1)', async () => {
  const { adapter, client } = adapterWithData();
  adapter.start();
  adapter.selectPlayerId('p1');
  const seen = [];
  adapter.onSnapshot((snapshot) => seen.push(snapshot.elapsedMs));
  await adapter.resync('p1');
  assert.deepEqual(client.calls, [['resync', 'p1']]);
  assert.deepEqual(seen, [42000]);
  adapter.stop();
});

test('an unconfirmed command is reported as unconfirmed', async () => {
  const { adapter } = adapterWithData();
  const original = globalThis.setTimeout;
  globalThis.setTimeout = (fn) => { fn(); return 0; };
  try {
    assert.deepEqual(await adapter.seek('p1', 5000), { confirmed: false });
  } finally {
    globalThis.setTimeout = original;
  }
});

test('a rejected command surfaces an error through the adapter', async () => {
  const { adapter, client } = adapterWithData();
  client.playPause = async () => { throw new Error('secret-token rejected'); };
  await assert.rejects(() => adapter.playPause('p1', 'playing'), /rejected/);
});
