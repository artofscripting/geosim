// End-to-end smoke test of the worker protocol (SPEC §4) in Node: `self` and `fetch` are stubbed,
// messages are delivered through self.onmessage exactly as a browser would deliver them.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const posted = [];
globalThis.self = {
  postMessage(msg, transfer) { posted.push({ msg, transfer }); },
  onmessage: null,
};
const realFetch = globalThis.fetch;
globalThis.fetch = async (url) => {
  const bytes = await fs.readFile(fileURLToPath(url));
  return {
    ok: true,
    status: 200,
    json: async () => JSON.parse(bytes.toString('utf8')),
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  };
};
const realInfo = console.info;

const send = (data) => globalThis.self.onmessage({ data });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const messages = (type) => posted.filter((p) => p.msg.type === type);
async function waitFor(pred, timeoutMs = 20000) {
  const t0 = Date.now();
  for (;;) {
    const hit = posted.find(pred);
    if (hit) return hit;
    if (Date.now() - t0 > timeoutMs) throw new Error('timed out waiting for a worker message');
    await sleep(5);
  }
}
const clear = () => { posted.length = 0; };

before(async () => {
  console.info = () => {};
  await import('../public/js/sim/worker.js');
});

after(() => {
  send({ type: 'pause' });
  globalThis.fetch = realFetch;
  console.info = realInfo;
});

test('worker: init posts progress, ready and one state with transferred buffers', async () => {
  clear();
  send({ type: 'init', config: { preset: 'continents', seed: 11, level: 5, plateCount: 10, continentalFraction: 0.3, hotspotCount: 6 } });
  const stateMsg = await waitFor((p) => p.msg.type === 'state');
  const prog = messages('progress').map((p) => p.msg);
  assert.ok(prog.length >= 3, 'progress messages');
  for (const p of prog) assert.ok(typeof p.phase === 'string' && p.fraction >= 0 && p.fraction <= 1);
  const ready = messages('ready')[0].msg;
  assert.equal(ready.level, 5);
  assert.equal(ready.count, 10242);
  assert.equal(ready.preset, 'continents');
  assert.equal(ready.seed, 11);
  assert.equal(ready.meanChronMyr, 8);
  assert.ok(Number.isInteger(ready.magneticSeed));
  assert.equal(typeof ready.attribution, 'string');
  assert.equal(ready.params.dt, 1);
  assert.ok(posted.indexOf(messages('ready')[0]) < posted.indexOf(stateMsg), 'ready before state');
  const s = stateMsg.msg.state;
  assert.equal(s.step, 0);
  assert.ok(s.owner instanceof Int16Array && s.elev instanceof Float32Array && s.activity instanceof Uint8Array);
  assert.equal(stateMsg.transfer.length, 7);
  for (const key of ['owner', 'elev', 'thick', 'felsic', 'age', 'boundary', 'activity']) {
    assert.ok(stateMsg.transfer.includes(s[key].buffer), `${key} buffer transferred`);
  }
  assert.equal(messages('state').length, 1, 'exactly one state after init');
});

test('worker: recycled buffers are reused by the next state', async () => {
  clear();
  send({ type: 'requestState' });
  const first = (await waitFor((p) => p.msg.type === 'state')).msg.state;
  const buffers = [first.owner, first.elev, first.thick, first.felsic, first.age, first.boundary, first.activity].map((a) => a.buffer);
  send({ type: 'recycle', buffers });
  clear();
  send({ type: 'requestState' });
  const second = (await waitFor((p) => p.msg.type === 'state')).msg.state;
  assert.equal(second.owner.buffer, first.owner.buffer, 'Int16 owner buffer reused');
  const floats = new Set([first.elev, first.thick, first.felsic, first.age].map((a) => a.buffer));
  for (const a of [second.elev, second.thick, second.felsic, second.age]) assert.ok(floats.has(a.buffer), 'Float32 buffer reused');
});

test('worker: step, setParams (+ params reply), errors', async () => {
  clear();
  send({ type: 'step', count: 3 });
  const s = (await waitFor((p) => p.msg.type === 'state')).msg.state;
  assert.equal(s.step, 3);
  assert.equal(s.time, 3);
  clear();
  send({ type: 'setParams', params: { erosion: false, erosionRate: 99, bogus: 1 } });
  const params = (await waitFor((p) => p.msg.type === 'params')).msg.params;
  assert.equal(params.erosion, false);
  assert.equal(params.erosionRate, 1, 'clamped');
  assert.ok(!('bogus' in params));
  await waitFor((p) => p.msg.type === 'state');
  clear();
  send({ type: 'nonsense' });
  const err = (await waitFor((p) => p.msg.type === 'error')).msg;
  assert.match(err.message, /unknown message type/);
  send({ type: 'setParams', params: { erosion: true, erosionRate: 0.06 } });
});

test('worker: play honours the speed, posts <= 30 states/s, pause acknowledges', async () => {
  clear();
  send({ type: 'setSpeed', myrPerSecond: 40 });
  send({ type: 'play' });
  assert.equal(messages('playing')[0].msg.playing, true);
  const t0 = Date.now();
  await sleep(1000);
  send({ type: 'pause' });
  const elapsed = (Date.now() - t0) / 1000;
  const playingMsgs = messages('playing').map((p) => p.msg.playing);
  assert.deepEqual(playingMsgs, [true, false]);
  const states = messages('state').map((p) => p.msg.state);
  assert.ok(states.length >= 3, `states while playing: ${states.length}`);
  assert.ok(states.length <= 30 * elapsed + 2, `at most 30 states/s (${states.length} in ${elapsed.toFixed(2)} s)`);
  const steps = states.map((s) => s.step);
  for (let k = 1; k < steps.length; k++) assert.ok(steps[k] >= steps[k - 1]);
  const advanced = steps[steps.length - 1] - 3;
  assert.ok(advanced >= 25 && advanced <= 55, `about 40 Myr simulated in ~1 s, got ${advanced}`);
  // after pause no more states arrive
  const count = messages('state').length;
  await sleep(150);
  assert.equal(messages('state').length, count, 'no states after pause');
});

test('worker: commands rift / addHotspot / removeHotspot', async () => {
  clear();
  send({ type: 'requestState' });
  const s0 = (await waitFor((p) => p.msg.type === 'state')).msg.state;
  const big = [...s0.plates].sort((a, b) => b.area - a.area)[0];
  const c = big.centroid;
  // two points 15° either side of the centroid along a great circle through it
  const t = Math.abs(c[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
  const ax = [c[1] * t[2] - c[2] * t[1], c[2] * t[0] - c[0] * t[2], c[0] * t[1] - c[1] * t[0]];
  const al = Math.hypot(...ax);
  const dir = ax.map((v) => v / al);
  const ang = (15 * Math.PI) / 180;
  const a = c.map((v, k) => v * Math.cos(ang) + dir[k] * Math.sin(ang));
  const b = c.map((v, k) => v * Math.cos(ang) - dir[k] * Math.sin(ang));
  clear();
  send({ type: 'command', command: 'rift', a, b });
  const s1 = (await waitFor((p) => p.msg.type === 'state')).msg.state;
  assert.equal(s1.plates.length, s0.plates.length + 1, 'one more plate');
  assert.ok(s1.events.some((e) => e.kind === 'rift'), 'rift event');
  clear();
  send({ type: 'command', command: 'addHotspot', pos: [0, 0, 1], strength: 1.2 });
  const s2 = (await waitFor((p) => p.msg.type === 'state')).msg.state;
  const added = s2.hotspots[s2.hotspots.length - 1];
  assert.ok(Math.abs(added.pos[2] - 1) < 1e-9 && added.strength === 1.2);
  assert.ok(s2.events.some((e) => e.kind === 'hotspot'));
  clear();
  send({ type: 'command', command: 'removeHotspot', id: added.id });
  const s3 = (await waitFor((p) => p.msg.type === 'state')).msg.state;
  assert.equal(s3.hotspots.length, s2.hotspots.length - 1);
});

test('worker: Earth preset loads its data through fetch', async () => {
  clear();
  send({ type: 'init', config: { preset: 'earth', seed: 1, level: 5, hotspotCount: 18 } });
  const ready = (await waitFor((p) => p.msg.type === 'ready')).msg;
  assert.equal(ready.preset, 'earth');
  assert.match(ready.attribution, /ETOPO1/);
  const s = (await waitFor((p) => p.msg.type === 'state')).msg.state;
  assert.equal(s.plates.length, 16);
  assert.equal(s.hotspots.length, 18);
});
