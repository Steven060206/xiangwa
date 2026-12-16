import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createGameServer } from '../src/server.mjs';
import { createPlay } from '../src/play.mjs';
import { INITIAL_ITEMS, createItemDraft, chooseItem } from '../src/preparation.mjs';
import { checkpoint } from '../src/undo.mjs';

const deck = ['study', 'bathroom', 'dining', 'upstairs', 'basement', 'children', 'storage', 'living'];
const underlyingTokens = corners => corners.map(({ id, token }) => ({
  id, token: token ? Object.fromEntries(Object.entries(token).filter(([key]) => key !== 'name')) : null,
}));

async function startServer(t, options = {}) {
  const server = createGameServer({ deck, silentNumbers: [5, 4, 1, 2, 0, 3],
    initialItemOrder: INITIAL_ITEMS.map(item => item.id), ...options });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(() => server.listening && new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  async function request(path, data, method = data === undefined ? 'GET' : 'POST') {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: data === undefined ? {} : { 'content-type': 'application/json' },
      body: data === undefined ? undefined : JSON.stringify(data),
    });
    return { status: response.status, body: await response.json() };
  }
  return { base, request, server };
}

async function persistentServer(t, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'hako-persistence-'));
  assert.equal(dirname(resolve(directory)), resolve(tmpdir()));
  const dataFile = join(directory, 'rooms.json');
  let running;
  async function restart() {
    if (running) await new Promise((resolve, reject) => running.server.close(error => error ? reject(error) : resolve()));
    running = await startServer(t, { ...options, dataFile });
  }
  await restart();
  t.after(() => rm(directory, { recursive: true, force: true }));
  return { dataFile, restart, request: (...args) => running.request(...args),
    get base() { return running.base; } };
}

async function checkRestart(saved, people) {
  const before = await Promise.all(people.map(async person => (await snapshot(saved.request, person)).body));
  await saved.restart();
  for (let i = 0; i < people.length; i++) {
    const recovered = await snapshot(saved.request, people[i]);
    assert.equal(recovered.status, 200);
    assert.deepEqual(recovered.body, { ...before[i],
      players: before[i].players.map(player => ({ ...player, connected: !!player.isBot })),
    });
  }
}

test('random four- and five-player skill deals persist through refresh, polling and service restarts', async t => {
  const saved = await persistentServer(t, { initialItemOrder: undefined });
  for (const create of [createFour, createFive]) {
    const people = await create(saved.request);
    for (const person of people) await action(saved.request, person, 'ready', { ready: true });
    await action(saved.request, people[0], 'start');
    const claimed = await action(saved.request, people[0], 'claim_hako');
    assert.equal(claimed.status, 200);
    assert.equal(claimed.body.phase, 'map_setup');
    const deal = claimed.body.initialItems;
    assert.equal(deal.length, people.length - 1);
    assert.equal(new Set(deal.map(choice => choice.itemId)).size, deal.length);
    assert.ok(deal.every(choice => INITIAL_ITEMS.some(item => item.id === choice.itemId)));
    for (const person of people) {
      assert.deepEqual((await snapshot(saved.request, person)).body.initialItems, deal);
      assert.deepEqual((await snapshot(saved.request, person, { poll: true })).body.initialItems, deal);
    }
    await checkRestart(saved, people);
    assert.deepEqual((await snapshot(saved.request, people[0])).body.initialItems, deal);
  }
});

test('legacy partial drafts and undo checkpoints complete once while retaining chosen skills and map order', async t => {
  const saved = await persistentServer(t, { initialItemOrder: undefined });
  const people = await createFive(saved.request);
  for (const person of people) await action(saved.request, person, 'ready', { ready: true });
  await action(saved.request, people[0], 'start');
  await action(saved.request, people[0], 'claim_hako');
  const data = JSON.parse(await readFile(saved.dataFile, 'utf8'));
  const room = data.rooms[0];
  const visitorIds = room.draft.visitorIds;
  room.game = null;
  room.draft = createItemDraft(visitorIds);
  const before = checkpoint(room);
  chooseItem(room.draft, visitorIds[0], 'night_vision');
  room.undoHistory = [{ before, actorId: visitorIds[0], type: 'choose_item', label: '旧版领取技能', direct: false }];
  const oldVersion = room.version;
  await writeFile(saved.dataFile, JSON.stringify(data), 'utf8');
  await saved.restart();
  const upgraded = (await snapshot(saved.request, people[0])).body;
  assert.equal(upgraded.phase, 'map_setup');
  assert.equal(upgraded.version, oldVersion + 1);
  assert.equal(upgraded.initialItems.find(choice => choice.playerId === visitorIds[0]).itemId, 'night_vision');
  assert.equal(new Set(upgraded.initialItems.map(choice => choice.itemId)).size, 4);
  const migratedBytes = await readFile(saved.dataFile, 'utf8');
  const migratedRoom = JSON.parse(migratedBytes).rooms[0];
  assert.deepEqual(migratedRoom.undoHistory[0].before.draft, migratedRoom.draft);
  assert.deepEqual(migratedRoom.undoHistory[0].before.game, migratedRoom.game);
  for (const person of people) assert.deepEqual((await snapshot(saved.request, person)).body.initialItems, upgraded.initialItems);
  await checkRestart(saved, people);
  assert.equal(await readFile(saved.dataFile, 'utf8'), migratedBytes, 'Reads and later restarts must not redraw or rewrite the migration');
  const undone = await action(saved.request, people[0], 'undo_request', { version: upgraded.version });
  assert.equal(undone.status, 200);
  assert.equal(undone.body.phase, 'map_setup');
  assert.deepEqual(undone.body.initialItems, upgraded.initialItems);
  assert.deepEqual(undone.body.setup, upgraded.setup);
});

test('legacy auto-deal save failure refuses startup without changing the original partial draft', async t => {
  const saved = await persistentServer(t);
  const people = await createFour(saved.request);
  for (const person of people) await action(saved.request, person, 'ready', { ready: true });
  await action(saved.request, people[0], 'start');
  await action(saved.request, people[0], 'claim_hako');
  const data = JSON.parse(await readFile(saved.dataFile, 'utf8'));
  const room = data.rooms[0];
  room.game = null;
  room.draft = createItemDraft(room.draft.visitorIds);
  chooseItem(room.draft, room.draft.visitorIds[0], 'night_vision');
  const bytes = JSON.stringify(data);
  await writeFile(saved.dataFile, bytes, 'utf8');
  await mkdir(`${saved.dataFile}.tmp`);
  try {
    assert.throws(() => createGameServer({ dataFile: saved.dataFile, deck }), /无法恢复/);
    assert.equal(await readFile(saved.dataFile, 'utf8'), bytes);
  } finally { await rm(`${saved.dataFile}.tmp`, { recursive: true }); }
  await saved.restart();
  const restored = (await snapshot(saved.request, people[0])).body;
  assert.equal(restored.phase, 'map_setup');
  assert.equal(restored.initialItems[0].itemId, 'night_vision');
  assert.equal(restored.initialItems.length, 3);
});

test('legacy initial skill help reflects current rules over HTTP without rewriting the saved deal', async t => {
  const saved = await persistentServer(t, { initialItemOrder: ['relic_ring', 'walkie_talkie', 'night_vision'] });
  const people = await createFour(saved.request);
  for (const person of people) await action(saved.request, person, 'ready', { ready: true });
  await action(saved.request, people[0], 'start');
  await action(saved.request, people[0], 'claim_hako');
  const data = JSON.parse(await readFile(saved.dataFile, 'utf8'));
  for (const item of data.rooms[0].draft.items) item.description = '旧版说明';
  const bytes = JSON.stringify(data);
  await writeFile(saved.dataFile, bytes, 'utf8');
  await saved.restart();
  for (const person of people) {
    const state = (await snapshot(saved.request, person)).body;
    for (const choice of state.initialItems) {
      assert.equal(choice.itemDescription, INITIAL_ITEMS.find(item => item.id === choice.itemId).description);
    }
  }
  assert.equal(await readFile(saved.dataFile, 'utf8'), bytes);
});

async function createFour(request) {
  const first = await request('/api/rooms', { name: '箱娃' });
  assert.equal(first.status, 201);
  const identities = [first.body];
  for (const name of ['访问者甲', '访问者乙', '访问者丙']) {
    const joined = await request(`/api/rooms/${first.body.roomCode.toLowerCase()}/join`, { name });
    assert.equal(joined.status, 201);
    identities.push(joined.body);
  }
  return identities;
}

async function createFive(request) {
  const first = await request('/api/rooms', { name: '五人房主', playerCount: 5 });
  assert.equal(first.status, 201);
  const people = [first.body];
  for (let seat = 1; seat < 5; seat++) {
    const joined = await request(`/api/rooms/${first.body.roomCode}/join`, { name: `玩家${seat + 1}` });
    assert.equal(joined.status, 201);
    people.push(joined.body);
  }
  return people;
}

function action(request, identity, type, values = {}) {
  return request(`/api/rooms/${identity.roomCode}/actions`, {
    playerId: identity.playerId, token: identity.token, type, ...values,
  });
}

function snapshot(request, identity, { poll = false } = {}) {
  return request(`/api/rooms/${identity.roomCode}?${new URLSearchParams({
    playerId: identity.playerId, token: identity.token,
    ...(poll ? { poll: '1' } : {}),
  })}`);
}

async function waitForSnapshot(request, identity, predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  let state;
  do {
    const response = await snapshot(request, identity);
    assert.equal(response.status, 200);
    state = response.body;
    if (predicate(state)) return state;
    await delay(10);
  } while (Date.now() < deadline);
  assert.fail(`Room did not reach the expected state: phase=${state.phase}, round=${state.round?.phase}, version=${state.version}`);
}

async function preparePlay(request, people, hako = people[0]) {
  for (const person of people) await action(request, person, 'ready', { ready: true });
  assert.equal((await action(request, people[0], 'start')).body.phase, 'hako_selection');
  let state = (await action(request, hako, 'claim_hako')).body;
  assert.equal(state.initialItems.length, people.length - 1);
  while (state.phase === 'map_setup') {
    const person = people.find(person => person.playerId === state.setup.turnPlayerId);
    state = (await action(request, person, 'draw')).body;
    state = (await action(request, person, 'place', state.setup.legalPlacements[0])).body;
  }
  await action(request, people[0], 'prepare_opening');
  await action(request, hako, 'choose_secrets', { password: [1, 2, 3], weakness: 'gasoline' });
  await action(request, hako, 'place_remains', { cornerId: 'living_sofa' });
  await action(request, hako, 'inspect_initial_room', { roomId: 'children_room' });
  const hidden = (await action(request, hako, 'choose_initial_hiding', { cornerId: 'children_cabinet' })).body;
  const result = await action(request, hako, 'choose_initial_power', { powerId: hidden.opening.initialPowerOptions.find(card => card.canChoose !== false).id });
  assert.equal(result.status, 200);
  return result.body;
}

async function stream(t, base, identity) {
  const abort = new AbortController();
  const response = await fetch(`${base}/api/rooms/${identity.roomCode}/events?${new URLSearchParams({
    playerId: identity.playerId, token: identity.token,
  })}`, { signal: abort.signal });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /text\/event-stream/);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const closed = () => { abort.abort(); return reader.cancel().catch(() => {}); };
  t.after(closed);
  return {
    close: closed,
    async state(predicate = () => true, timeoutMs = 3000) {
      const readState = async () => {
        while (true) {
          const boundary = buffer.indexOf('\n\n');
          if (boundary >= 0) {
            const event = buffer.slice(0, boundary);
            buffer = buffer.slice(boundary + 2);
            if (!event.startsWith('event: state\n')) continue;
            const state = JSON.parse(event.split('\n').find(line => line.startsWith('data: ')).slice(6));
            if (predicate(state)) return state;
          } else {
            const { value, done } = await reader.read();
            assert.equal(done, false, 'SSE connection ended before matching state');
            buffer += decoder.decode(value, { stream: true });
          }
        }
      };
      let timeout;
      try {
        return await Promise.race([
          readState(),
          new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error('SSE state timed out')), timeoutMs); }),
        ]);
      } finally {
        clearTimeout(timeout);
      }
    },
  };
}

test('five-player rooms validate capacity, wait for everyone, and reuse the fifth seat', async t => {
  const { request } = await startServer(t);
  for (const playerCount of [0, 3, 6, '5', null, 4.5, true]) {
    assert.equal((await request('/api/rooms', { name: '无效人数', playerCount })).status, 400);
  }
  assert.equal((await request('/api/rooms', { name: '默认房间' })).body.state.playerCount, 4);
  const people = await createFive(request);
  const host = people[0];
  let state = (await snapshot(request, host)).body;
  assert.equal(state.playerCount, 5);
  assert.deepEqual(state.players.map(player => player.seat), [0, 1, 2, 3, 4]);
  assert.equal((await request(`/api/rooms/${host.roomCode}/join`, { name: '第六人' })).status, 409);
  for (const person of people.slice(0, 4)) await action(request, person, 'ready', { ready: true });
  assert.equal((await action(request, host, 'start')).status, 409, 'The fifth person must also prepare');
  assert.equal((await action(request, host, 'add_bots')).status, 409);
  assert.equal((await action(request, people[4], 'leave')).status, 200);
  assert.equal((await action(request, host, 'start')).status, 409, 'Five-player rooms cannot start with four seats');
  const replacement = (await request(`/api/rooms/${host.roomCode}/join`, { name: '替补第五人' })).body;
  assert.equal(replacement.state.players.find(player => player.id === replacement.playerId).seat, 4);
  people[4] = replacement;
  for (const person of people) await action(request, person, 'ready', { ready: true });
  assert.equal((await action(request, host, 'start')).body.phase, 'hako_selection');
  const claims = await Promise.all([people[4], people[1]].map(person => action(request, person, 'claim_hako')));
  assert.deepEqual(claims.map(result => result.status).sort(), [200, 409]);
  state = (await snapshot(request, host)).body;
  assert.equal(state.players.filter(player => player.role === 'hako').length, 1);
  assert.equal(state.players.filter(player => player.role === 'visitor').length, 4);
  assert.equal(state.draft, null);
  assert.equal(state.initialItems.length, 4);
  assert.equal(new Set(state.initialItems.map(item => item.itemId)).size, 4);
});

test('five players restore each setup phase and the fourth visitor acts with private SSE and polling views', async t => {
  const saved = await persistentServer(t, { silentNumbers: [0, 1, 2, 3, 4, 5] });
  const { request } = saved;
  const people = await createFive(request);
  const hako = people[4];
  await checkRestart(saved, people);
  for (const person of people) await action(request, person, 'ready', { ready: true });
  await action(request, people[0], 'start');
  await checkRestart(saved, people);
  let state = (await action(request, hako, 'claim_hako')).body;
  assert.equal(state.setup.turnPlayerId, people[0].playerId, 'Seat order wraps after a fifth-seat hako');
  assert.equal(state.phase, 'map_setup');
  assert.equal(new Set(state.initialItems.map(item => item.itemId)).size, 4);
  await checkRestart(saved, people);
  assert.equal(state.initialItems.length, 4);
  const drawers = [];
  while (state.phase === 'map_setup') {
    const person = people.find(person => person.playerId === state.setup.turnPlayerId);
    drawers.push(person.playerId);
    state = (await action(request, person, 'draw')).body;
    state = (await action(request, person, 'place', state.setup.legalPlacements[0])).body;
  }
  assert.deepEqual(drawers, [...people.slice(0, 4), ...people.slice(0, 4)].map(person => person.playerId));
  await checkRestart(saved, people);
  for (const [type, input] of [
    ['prepare_opening', {}], ['choose_secrets', { password: [1, 2, 3], weakness: 'gasoline' }],
    ['place_remains', { cornerId: 'living_sofa' }], ['inspect_initial_room', { roomId: 'children_room' }],
    ['choose_initial_hiding', { cornerId: 'children_cabinet' }],
  ]) assert.equal((await action(request, type === 'prepare_opening' ? people[0] : hako, type, input)).status, 200);
  await checkRestart(saved, people);
  state = (await snapshot(request, hako)).body;
  assert.equal((await action(request, hako, 'choose_initial_power', { powerId: state.opening.initialPowerOptions.find(card => card.canChoose !== false).id })).status, 200);
  await checkRestart(saved, people);
  const fourth = people[3];
  const live = await stream(t, saved.base, fourth);
  await live.state();
  for (let index = 0; index < 4; index++) {
    const person = people[index];
    state = (await snapshot(request, person)).body;
    assert.equal(state.round.silent.turnPlayerId, person.playerId);
    const revealed = await action(request, person, 'silent_reveal', { index });
    assert.equal(revealed.status, 200);
    assert.ok(revealed.body.round.moveTargets.length);
    assert.equal((await action(request, person, 'move', { roomId: revealed.body.round.moveTargets[0] })).status, 200);
    assert.equal((await action(request, hako, 'resolve_visitor_action')).status, 200);
  }
  state = (await snapshot(request, fourth)).body;
  assert.equal(state.round.silent.turnPlayerId, people[0].playerId);
  assert.equal(state.round.visitors.length, 4);
  assert.equal(Object.hasOwn(state.round.hako, 'cornerId'), false);
  assert.equal(state.round.inventory.items.length, 1);
  assert.deepEqual(await live.state(update => update.version === state.version), state);
  assert.deepEqual((await snapshot(request, fourth, { poll: true })).body, state);
  await live.close();
  await checkRestart(saved, people);
});

test('five-player undo requires the fifth human and ending or leaving preserves the selected mode', async t => {
  const { request } = await startServer(t);
  const people = await createFive(request);
  await preparePlay(request, people);
  for (const person of people) await snapshot(request, person, { poll: true });
  const host = people[0];
  const before = (await snapshot(request, host)).body;
  const proposed = (await action(request, people[1], 'undo_request', { version: before.version })).body;
  assert.equal(proposed.undo.pending.requiredIds.length, 5);
  const requestId = proposed.undo.pending.id;
  for (const person of [host, people[2], people[3]]) {
    assert.equal((await action(request, person, 'undo_respond', { requestId, accept: true })).status, 200);
  }
  assert.ok((await snapshot(request, host)).body.undo.pending, 'The fifth human has not voted');
  const restored = (await action(request, people[4], 'undo_respond', { requestId, accept: true })).body;
  assert.equal(restored.undo.pending, null);
  assert.equal(restored.phase, 'opening_setup');
  assert.equal(restored.playerCount, 5);
  const ended = (await action(request, host, 'restart_game', { abandon: true })).body;
  assert.equal(ended.phase, 'lobby');
  assert.equal(ended.playerCount, 5);
  assert.equal(ended.players.length, 5);
  assert.ok(ended.players.every(player => !player.ready));
  await action(request, host, 'leave');
  assert.equal((await snapshot(request, people[4])).body.hostId, people[1].playerId);
  assert.equal((await snapshot(request, people[4])).body.playerCount, 5);
});

test('five-player bot filling restores four bots, fills a released fifth seat and keeps bots ready', async t => {
  const saved = await persistentServer(t);
  const { request } = saved;
  const host = (await request('/api/rooms', { name: '五人试玩', playerCount: 5 })).body;
  const filled = (await action(request, host, 'add_bots')).body;
  assert.equal(filled.players.length, 5);
  assert.equal(filled.players.filter(player => player.isBot && player.ready).length, 4);
  await checkRestart(saved, [host]);
  const fifthBot = filled.players.find(player => player.seat === 4);
  assert.equal((await action(request, host, 'remove_player', { targetId: fifthBot.id })).status, 200);
  const refilled = (await action(request, host, 'add_bots')).body;
  assert.equal(refilled.players.find(player => player.seat === 4).isBot, true);
  assert.equal(refilled.playerCount, 5);
  await action(request, host, 'ready', { ready: true });
  assert.equal((await action(request, host, 'start')).body.phase, 'hako_selection');
  assert.equal((await action(request, host, 'bot_claim_hako')).body.players.filter(player => player.role === 'visitor').length, 4);
});

test('legacy four-player archives default to four while invalid capacities and out-of-range fifth seats are rejected', async t => {
  const saved = await persistentServer(t);
  const host = (await saved.request('/api/rooms', { name: '旧房间' })).body;
  const archive = JSON.parse(await readFile(saved.dataFile, 'utf8'));
  delete archive.rooms[0].playerCount;
  await writeFile(saved.dataFile, JSON.stringify(archive));
  await saved.restart();
  assert.equal((await snapshot(saved.request, host)).body.playerCount, 4);
  const { createRoomStore } = await import('../src/storage.mjs');
  for (const playerCount of [3, 6, '5', null]) {
    archive.rooms[0].playerCount = playerCount;
    await writeFile(saved.dataFile, JSON.stringify(archive));
    assert.throws(() => createRoomStore(saved.dataFile).load(), /房间存档无效/);
  }
  archive.rooms[0].playerCount = 4;
  archive.rooms[0].players[0].seat = 4;
  await writeFile(saved.dataFile, JSON.stringify(archive));
  assert.throws(() => createRoomStore(saved.dataFile).load(), /玩家数据无效/);
});

test('four HTTP identities enforce lobby capacity, roles, readiness and authorization', async t => {
  const { request } = await startServer(t);
  for (const name of ['', '  ', '名'.repeat(17)]) {
    assert.equal((await request('/api/rooms', { name })).status, 400);
  }
  const people = await createFour(request);
  const [host, visitor, third, fourth] = people;
  assert.match(host.roomCode, /^[A-Z0-9]{6}$/);
  assert.equal(new Set(people.map(person => person.token)).size, 4);
  assert.equal(new Set(people.map(person => person.playerId)).size, 4);
  const state = (await snapshot(request, host)).body;
  assert.equal(state.hostId, host.playerId);
  assert.ok(state.players.every(player => player.role === 'visitor'));
  assert.deepEqual(state.players.map(player => player.seat), [0, 1, 2, 3]);
  assert.equal(state.you, host.playerId);
  assert.equal(state.setup, null);
  assert.ok(state.log.every(entry => typeof entry === 'string'));
  for (const person of people) assert.equal(JSON.stringify(state).includes(person.token), false);
  assert.equal((await request(`/api/rooms/${host.roomCode}/join`, { name: '第五人' })).status, 409);
  assert.equal((await action(request, { ...visitor, token: host.token }, 'ready', { ready: true })).status, 403);
  assert.equal((await request(`/api/rooms/${host.roomCode}`)).status, 403);
  assert.equal((await action(request, visitor, 'release_hako')).status, 400);
  assert.equal((await action(request, third, 'claim_hako')).status, 409);
  assert.equal((await action(request, visitor, 'start')).status, 403);
  assert.equal((await action(request, host, 'start')).status, 409);
  assert.equal((await action(request, visitor, 'ready', { ready: 'yes' })).status, 400);
  assert.equal((await action(request, visitor, 'ready', { ready: true })).status, 200);
  for (const person of people) assert.equal((await action(request, person, 'ready', { ready: true })).status, 200);
  const started = await action(request, host, 'start');
  assert.equal(started.status, 200);
  assert.equal(started.body.phase, 'hako_selection');
  assert.equal(started.body.draft, null);
  assert.ok(started.body.players.every(player => player.role === 'visitor' && player.ready));
  assert.equal((await action(request, host, 'ready', { ready: false })).status, 409);
  assert.equal((await action(request, fourth, 'leave')).status, 409);
  assert.equal((await request(`/api/rooms/${host.roomCode}/join`, { name: '后来者' })).status, 409);
  assert.equal((await action(request, host, 'start')).status, 409);
  const claimed = await action(request, third, 'claim_hako', { targetId: host.playerId });
  assert.equal(claimed.status, 200);
  assert.equal(claimed.body.phase, 'map_setup');
  assert.deepEqual(claimed.body.players.filter(player => player.role === 'hako').map(player => player.id), [third.playerId],
    'An extra target cannot assign another player the role');
  assert.equal(claimed.body.setup.turnPlayerId, fourth.playerId, 'visitor after hako places maps first');
  assert.equal(claimed.body.initialItems.length, 3);
  assert.equal(new Set(claimed.body.initialItems.map(item => item.itemId)).size, 3);
  assert.equal((await action(request, third, 'choose_item', { itemId: 'spirit_pen' })).status, 409);
  assert.equal((await action(request, host, 'start')).status, 409);
  assert.equal((await action(request, host, 'claim_hako')).status, 409);
  assert.equal((await action(request, third, 'release_hako')).status, 400);
  assert.equal((await action(request, fourth, 'ready', { ready: false })).status, 409);
  assert.equal((await action(request, fourth, 'leave')).status, 409);
  assert.equal((await action(request, third, 'draw')).status, 409);
});

test('only a started selection accepts all four contenders and the first claim deals all skills atomically', async t => {
  const { base, request } = await startServer(t);
  const people = await createFour(request);
  const [host, first] = people;
  assert.ok(people.every(person => person.state.players.every(player => player.role === 'visitor')),
    'Creating and joining a room must not assign hako automatically');
  const streams = await Promise.all(people.map(person => stream(t, base, person)));
  for (const person of people) assert.equal((await action(request, person, 'claim_hako')).status, 409);
  for (const person of people) await action(request, person, 'ready', { ready: true });
  const before = (await snapshot(request, host)).body;
  for (const person of people) assert.equal((await action(request, person, 'claim_hako')).status, 409);
  assert.deepEqual((await snapshot(request, host)).body, before);
  assert.equal((await action(request, { ...first, token: host.token }, 'claim_hako')).status, 403);
  const selection = await action(request, host, 'start');
  assert.equal(selection.status, 200);
  assert.equal(selection.body.phase, 'hako_selection');
  assert.equal(selection.body.draft, null);
  assert.ok(selection.body.players.every(player => player.role === 'visitor' && player.ready));
  for (let i = 0; i < people.length; i++) {
    const refreshed = (await snapshot(request, people[i])).body;
    assert.deepEqual(refreshed, { ...selection.body, you: people[i].playerId });
    assert.deepEqual(await streams[i].state(update => update.version >= selection.body.version), refreshed);
  }
  const attempts = await Promise.all(people.map(person => action(request, person, 'claim_hako')));
  assert.deepEqual(attempts.map(result => result.status).sort(), [200, 409, 409, 409]);
  const winnerIndex = attempts.findIndex(result => result.status === 200);
  const winner = people[winnerIndex];
  const state = (await snapshot(request, host)).body;
  assert.equal(state.phase, 'map_setup', 'The first claim deals skills and starts maps without another ready or selection action');
  assert.deepEqual(state.players.filter(player => player.role === 'hako').map(player => player.id), [winner.playerId]);
  assert.equal(state.hostId, host.playerId, 'Claiming a role does not transfer host authority');
  assert.ok(state.players.every(player => player.ready));
  for (let i = 0; i < people.length; i++) {
    const refreshed = (await snapshot(request, people[i])).body;
    assert.deepEqual(refreshed, { ...state, you: people[i].playerId });
    assert.deepEqual(await streams[i].state(update => update.version >= state.version), refreshed);
  }
  for (const person of people) {
    assert.equal((await action(request, person, 'claim_hako')).status, 409);
    assert.equal((await action(request, person, 'release_hako', { targetId: winner.playerId })).status, 400);
  }
  assert.equal((await action(request, host, 'set_hako', { targetId: host.playerId })).status, 400);
  const visitorOrder = [1, 2, 3].map(offset => people[(winnerIndex + offset) % 4]);
  assert.deepEqual(state.initialItems.map(choice => choice.playerId), visitorOrder.map(person => person.playerId));
  assert.equal(new Set(state.initialItems.map(choice => choice.itemId)).size, 3);
  for (const visitor of visitorOrder) assert.equal((await action(request, visitor, 'choose_item', { itemId: 'night_vision' })).status, 409);
  assert.deepEqual((await snapshot(request, host)).body, state, 'Rejected manual choices cannot reroll the deal');
  assert.equal((await action(request, winner, 'claim_hako')).status, 409);
});

test('the ready selection and the claimed role survive restart and disconnected players keep their seats', async t => {
  const saved = await persistentServer(t);
  const { request } = saved;
  const people = await createFour(request);
  await checkRestart(saved, people);
  const claimant = people[1];
  for (const person of people) await action(request, person, 'ready', { ready: true });
  assert.equal((await action(request, people[0], 'start')).body.phase, 'hako_selection');
  const disk = JSON.parse(await readFile(saved.dataFile, 'utf8'));
  assert.equal(disk.format, 1);
  assert.equal(disk.rooms[0].selectingHako, true);
  assert.ok(disk.rooms[0].players.every(player => player.role === 'visitor' && player.ready));
  const live = await stream(t, saved.base, claimant);
  assert.equal((await live.state()).phase, 'hako_selection');
  await live.close();
  await checkRestart(saved, people);
  const restored = (await snapshot(request, claimant)).body;
  assert.equal(restored.phase, 'hako_selection');
  assert.equal(restored.draft, null);
  assert.ok(restored.players.every(player => player.role === 'visitor' && player.ready));
  assert.equal((await action(request, claimant, 'leave')).status, 409);
  const claimed = await action(request, claimant, 'claim_hako');
  assert.equal(claimed.status, 200);
  assert.equal(claimed.body.phase, 'map_setup');
  assert.equal(JSON.parse(await readFile(saved.dataFile, 'utf8')).rooms[0].selectingHako, false);
  const reconnected = await stream(t, saved.base, claimant);
  assert.equal((await reconnected.state()).players.find(player => player.role === 'hako').id, claimant.playerId);
  await reconnected.close();
  await checkRestart(saved, people);
  assert.equal((await snapshot(request, people[0])).body.players.find(player => player.role === 'hako').id, claimant.playerId);
  assert.equal((await action(request, people[2], 'claim_hako')).status, 409);
  assert.equal((await action(request, claimant, 'claim_hako')).status, 409);
  assert.equal((await action(request, claimant, 'release_hako')).status, 400);
  assert.equal((await action(request, claimant, 'leave')).status, 409);
});

test('leaving the lobby frees a seat and transfers host authority', async t => {
  const { request } = await startServer(t);
  const [host, next] = await createFour(request);
  assert.equal((await action(request, host, 'leave')).status, 200);
  const state = (await snapshot(request, next)).body;
  assert.equal(state.hostId, next.playerId);
  assert.equal(state.players.length, 3);
  assert.equal(state.players.some(player => player.role === 'hako'), false);
  assert.equal((await snapshot(request, host)).status, 403);
  const replacement = await request(`/api/rooms/${next.roomCode}/join`, { name: '替补' });
  assert.equal(replacement.status, 201);
  assert.equal(replacement.body.state.players.length, 4);
  assert.equal(replacement.body.state.players.find(player => player.id === replacement.body.playerId).seat, 0);
});

test('only the lobby host can remove an offline seat, and the server rechecks live connections', async t => {
  const { base, request } = await startServer(t);
  const people = await createFour(request);
  const [host, liveVisitor, pollingVisitor, offlineVisitor] = people;
  for (const person of people) await action(request, person, 'ready', { ready: true });
  const observer = await stream(t, base, host);
  await observer.state();
  const live = await stream(t, base, liveVisitor);
  await live.state();
  await observer.state(state => state.players.find(player => player.id === liveVisitor.playerId).connected);
  await snapshot(request, pollingVisitor, { poll: true });
  const before = (await snapshot(request, host)).body;
  for (const [actor, targetId, status] of [
    [liveVisitor, offlineVisitor.playerId, 403],
    [host, host.playerId, 409],
    [host, 'missing-player', 404],
    [host, liveVisitor.playerId, 409],
    [host, pollingVisitor.playerId, 409],
  ]) {
    assert.equal((await action(request, actor, 'remove_player', { targetId })).status, status);
    assert.deepEqual((await snapshot(request, host)).body, before);
  }
  const removed = await action(request, host, 'remove_player', { targetId: offlineVisitor.playerId });
  assert.equal(removed.status, 200);
  assert.equal(removed.body.players.length, 3);
  assert.equal(removed.body.hostId, host.playerId);
  assert.ok(removed.body.players.every(player => !player.ready));
  assert.deepEqual(await observer.state(state => state.version >= removed.body.version), removed.body);
  assert.equal((await snapshot(request, offlineVisitor)).status, 403);
  const replacement = await request(`/api/rooms/${host.roomCode}/join`, { name: '新访问者' });
  assert.equal(replacement.status, 201);
  assert.equal(replacement.body.state.players.find(player => player.id === replacement.body.playerId).seat, 3);
  for (const person of [host, liveVisitor, pollingVisitor, replacement.body]) await action(request, person, 'ready', { ready: true });
  const started = await action(request, host, 'start');
  assert.equal(started.status, 200);
  assert.equal((await action(request, host, 'remove_player', { targetId: replacement.body.playerId })).status, 409);
  assert.deepEqual((await snapshot(request, host)).body, started.body);
  const claimed = await action(request, host, 'claim_hako');
  assert.equal(claimed.status, 200);
  assert.equal((await action(request, host, 'remove_player', { targetId: replacement.body.playerId })).status, 409);
  assert.deepEqual((await snapshot(request, host)).body, claimed.body);
});

test('offline seat removal saves atomically and remains removed after restarting', async t => {
  const saved = await persistentServer(t);
  const host = (await saved.request('/api/rooms', { name: '房主' })).body;
  const visitor = (await saved.request(`/api/rooms/${host.roomCode}/join`, { name: '暂离玩家' })).body;
  await action(saved.request, host, 'ready', { ready: true });
  const before = (await snapshot(saved.request, host)).body;
  const bytes = await readFile(saved.dataFile, 'utf8');
  await mkdir(`${saved.dataFile}.tmp`);
  try {
    assert.equal((await action(saved.request, host, 'remove_player', { targetId: visitor.playerId })).status, 503);
    assert.deepEqual((await snapshot(saved.request, host)).body, before);
    assert.equal(await readFile(saved.dataFile, 'utf8'), bytes);
  } finally { await rm(`${saved.dataFile}.tmp`, { recursive: true }); }
  const removed = await action(saved.request, host, 'remove_player', { targetId: visitor.playerId });
  assert.equal(removed.status, 200);
  assert.equal(removed.body.players.length, 1);
  assert.equal(removed.body.players[0].ready, false);
  await checkRestart(saved, [host]);
  assert.equal((await snapshot(saved.request, visitor)).status, 403);
  const replacement = await saved.request(`/api/rooms/${host.roomCode}/join`, { name: '接替玩家' });
  assert.equal(replacement.status, 201);
  assert.equal(replacement.body.state.players.length, 2);
  assert.equal(replacement.body.state.players.find(player => player.id === replacement.body.playerId).seat, 1);
});

test('bot seats fill the lobby securely, can be removed online, and never inherit human host authority', async t => {
  const saved = await persistentServer(t, { botDelayMs: 10 });
  const { request } = saved;
  const host = (await request('/api/rooms', { name: '真人房主', isBot: true })).body;
  assert.equal(host.state.players[0].isBot, undefined, 'A client cannot create a bot by supplying its flag');
  assert.equal((await action(request, host, 'bot_claim_hako')).status, 409);
  const filled = await action(request, host, 'add_bots');
  assert.equal(filled.status, 200);
  assert.equal(filled.body.you, host.playerId);
  assert.equal(filled.body.players.length, 4);
  const bots = filled.body.players.filter(player => player.isBot);
  assert.equal(bots.length, 3);
  assert.ok(bots.every(bot => bot.ready && bot.connected && bot.role === 'visitor'));
  assert.deepEqual(filled.body.players.map(player => player.seat), [0, 1, 2, 3]);
  assert.equal((await action(request, host, 'add_bots')).status, 409);
  assert.equal((await request(`/api/rooms/${host.roomCode}/join`, { name: '第五席' })).status, 409);
  const disk = JSON.parse(await readFile(saved.dataFile, 'utf8'));
  for (const bot of disk.rooms[0].players.filter(player => player.isBot)) {
    assert.equal(JSON.stringify(filled.body).includes(bot.token), false, 'A bot credential must not reach a client');
    const forged = { ...host, playerId: bot.id, token: bot.token };
    assert.equal((await snapshot(request, forged)).status, 403);
    assert.equal((await snapshot(request, forged, { poll: true })).status, 403);
    assert.equal((await action(request, forged, 'ready', { ready: false })).status, 403);
    assert.equal((await request(`/api/rooms/${host.roomCode}/events?${new URLSearchParams({ playerId: bot.id, token: bot.token })}`)).status, 403);
  }
  assert.equal(JSON.stringify(filled.body).includes('"token"'), false);
  const removed = await action(request, host, 'remove_player', { targetId: bots[1].id });
  assert.equal(removed.status, 200, 'A bot can be removed while displayed as online');
  assert.ok(removed.body.players.filter(player => player.isBot).every(bot => bot.ready));
  assert.equal(removed.body.players.find(player => player.id === host.playerId).ready, false);
  const guest = (await request(`/api/rooms/${host.roomCode}/join`, { name: '真人来客' })).body;
  assert.equal(guest.state.players.find(player => player.id === guest.playerId).seat, 2);
  assert.equal((await action(request, guest, 'add_bots')).status, 403);
  assert.equal((await action(request, guest, 'bot_claim_hako')).status, 403);
  assert.equal((await action(request, guest, 'remove_player', { targetId: bots[0].id })).status, 403);
  assert.equal((await action(request, host, 'leave')).status, 200);
  const transferred = (await snapshot(request, guest)).body;
  assert.equal(transferred.hostId, guest.playerId, 'Host authority skips an earlier bot seat');
  assert.ok(transferred.players[0].isBot);
  assert.equal((await action(request, guest, 'leave')).status, 200);
  assert.equal((await snapshot(request, guest)).status, 404, 'The last human leaving removes the remaining bots and room');
  assert.equal(JSON.parse(await readFile(saved.dataFile, 'utf8')).rooms.length, 0);
});

test('a human hako gets three automatically dealt bot visitors through maps, then controls opening and reactions', async t => {
  const { base, request } = await startServer(t, { botDelayMs: 10 });
  const host = (await request('/api/rooms', { name: '真人箱娃' })).body;
  const live = await stream(t, base, host);
  await live.state();
  const added = await action(request, host, 'add_bots');
  const bots = added.body.players.filter(player => player.isBot);
  await action(request, host, 'ready', { ready: true });
  const started = await action(request, host, 'start');
  assert.equal(started.body.phase, 'hako_selection');
  assert.equal((await action(request, host, 'add_bots')).status, 409);
  assert.equal((await action(request, host, 'remove_player', { targetId: bots[0].id })).status, 409);
  const claimed = await action(request, host, 'claim_hako');
  assert.equal(claimed.status, 200);
  assert.equal(claimed.body.players.find(player => player.role === 'hako').id, host.playerId);
  assert.equal((await action(request, host, 'bot_claim_hako')).status, 409);
  const mapped = await live.state(state => state.phase === 'map_ready');
  assert.equal(mapped.initialItems.length, 3);
  assert.ok(mapped.initialItems.every(choice => bots.some(bot => bot.id === choice.playerId)));
  assert.equal(mapped.setup.placements.length, 9);
  await delay(40);
  assert.equal((await snapshot(request, host)).body.version, mapped.version, 'Bots wait for the human host to prepare opening');
  for (const [type, values] of [
    ['prepare_opening', {}], ['choose_secrets', { password: [1, 2, 3], weakness: 'gasoline' }],
    ['place_remains', { cornerId: 'living_sofa' }], ['inspect_initial_room', { roomId: 'children_room' }],
    ['choose_initial_hiding', { cornerId: 'children_cabinet' }],
  ]) assert.equal((await action(request, host, type, values)).status, 200);
  const initialOptions = (await snapshot(request, host)).body.opening.initialPowerOptions;
  assert.equal((await action(request, host, 'choose_initial_power', { powerId: initialOptions.find(card => card.canChoose !== false).id })).status, 200);
  const pending = await live.state(state => state.round?.phase === 'visitor_reaction');
  assert.equal(pending.round.pendingAction.playerId, bots[0].id);
  await delay(40);
  assert.equal((await snapshot(request, host)).body.version, pending.version, 'Bots wait for the human hako to confirm their declared action');
  const resolved = await action(request, host, 'resolve_visitor_action');
  assert.equal(resolved.status, 200);
  const continued = await live.state(state => state.version > resolved.body.version
    && state.round.silent.turnPlayerId !== bots[0].id);
  assert.ok(continued.round);
});

test('a human visitor plays beside two bot visitors and receives automatic private responses from a bot hako', async t => {
  const { base, request } = await startServer(t, { botDelayMs: 10 });
  const host = (await request('/api/rooms', { name: '真人访问者' })).body;
  const live = await stream(t, base, host);
  await live.state();
  const added = await action(request, host, 'add_bots');
  const hako = added.body.players.find(player => player.isBot);
  await action(request, host, 'ready', { ready: true });
  await action(request, host, 'start');
  const claimed = await action(request, host, 'bot_claim_hako');
  assert.equal(claimed.status, 200);
  assert.equal(claimed.body.you, host.playerId, 'Choosing a bot hako must keep the human HTTP identity');
  assert.equal(claimed.body.players.find(player => player.role === 'hako').id, hako.id);
  let state = await live.state(update => update.phase === 'map_setup' && update.setup.turnPlayerId === host.playerId);
  assert.equal(state.initialItems.length, 3);
  assert.equal(state.initialItems.find(choice => choice.playerId === host.playerId).itemId, 'ventriloquist_doll');
  await delay(40);
  assert.equal((await snapshot(request, host)).body.version, state.version, 'Bots wait for the human map placement');
  while (state.phase === 'map_setup') {
    if (state.setup.turnPlayerId !== host.playerId) {
      const version = state.version;
      state = await live.state(update => update.version > version
        && (update.phase !== 'map_setup' || update.setup.turnPlayerId === host.playerId));
      continue;
    }
    const drawn = await action(request, host, 'draw');
    assert.equal(drawn.status, 200);
    const placed = await action(request, host, 'place', drawn.body.setup.legalPlacements[0]);
    assert.equal(placed.status, 200);
    state = placed.body;
  }
  assert.equal(state.phase, 'map_ready');
  assert.equal(state.setup.placements.length, 9);
  assert.equal((await action(request, host, 'prepare_opening')).status, 200);
  const opened = await live.state(update => update.phase === 'practice');
  assert.equal(opened.initialPower, null);
  const visitorText = JSON.stringify(opened);
  for (const field of ['password', 'weakness', 'hidingCornerId', 'cornerTokens', 'powerDeck']) {
    assert.equal(visitorText.includes(`"${field}":`), false, `The human visitor must not see bot hako ${field}`);
  }
  state = await live.state(update => update.phase === 'practice' && update.round.phase === 'visitor_reveal'
    && update.round.silent.turnPlayerId === host.playerId);
  await delay(40);
  assert.equal((await snapshot(request, host)).body.version, state.version, 'Bots leave the human silent-card decision untouched');
  const lowestDown = [4, 2, 3, 5, 1, 0].find(index => state.round.silent.cards[index].status === 'down');
  const revealed = await action(request, host, 'silent_reveal', { index: lowestDown });
  assert.equal(revealed.status, 200);
  assert.equal(revealed.body.round.phase, 'visitor_action');
  const questioned = await action(request, host, 'use_item', {
    itemId: 'ventriloquist_doll', roomId: revealed.body.round.items.roomOptions[0].id,
  });
  assert.equal(questioned.status, 200);
  const waiting = await live.state(update => update.round?.resolution?.kind === 'waiting'
    && update.round.resolution.playerId === hako.id);
  assert.deepEqual(waiting.round.resolution, { kind: 'waiting', playerId: hako.id });
  const answered = await live.state(update => update.round?.items.events.some(event => event.kind === 'item_answer'
    && event.itemId === 'ventriloquist_doll' && event.userId === host.playerId));
  const answer = answered.round.items.events.find(event => event.kind === 'item_answer'
    && event.itemId === 'ventriloquist_doll' && event.userId === host.playerId);
  assert.equal(typeof answer.answer, 'boolean');
  assert.equal(Object.hasOwn(answer, 'truth'), false);
});

test('bot seats and paused progress survive restart and resume only when a human reconnects', async t => {
  const saved = await persistentServer(t, { botDelayMs: 25 });
  const { request } = saved;
  const host = (await request('/api/rooms', { name: '暂停测试' })).body;
  const added = await action(request, host, 'add_bots');
  const botSeats = added.body.players.filter(player => player.isBot).map(({ id, seat }) => ({ id, seat }));
  await action(request, host, 'ready', { ready: true });
  await action(request, host, 'start');
  const claimed = await action(request, host, 'claim_hako');
  await delay(75);
  assert.deepEqual((await snapshot(request, host)).body, claimed.body, 'Ordinary GETs and connected-looking bots cannot start bot timers');
  const live = await stream(t, saved.base, host);
  await live.state(state => state.phase === 'map_setup' && state.setup.drawnTileId === deck[0]);
  await live.close();
  const paused = await waitForSnapshot(request, host, state => !state.players.find(player => player.id === host.playerId).connected);
  await delay(75);
  assert.deepEqual((await snapshot(request, host)).body, paused, 'Bot timers stop after the last human disconnects');
  await checkRestart(saved, [host]);
  const restored = (await snapshot(request, host)).body;
  assert.deepEqual(restored.players.filter(player => player.isBot).map(({ id, seat }) => ({ id, seat })), botSeats);
  assert.ok(restored.players.filter(player => player.isBot).every(player => player.connected && player.ready));
  await delay(75);
  assert.deepEqual((await snapshot(request, host)).body, restored, 'Restoring a room does not run bots without a human');
  assert.equal((await snapshot(request, host, { poll: true })).status, 200);
  const resumed = await waitForSnapshot(request, host, state => state.phase === 'map_ready');
  assert.equal(resumed.initialItems.length, 3);
  assert.equal(resumed.setup.placements.length, 9);
});

test('bot seat changes and scheduled bot actions commit only after successful storage and retry safely', async t => {
  const saved = await persistentServer(t, { botDelayMs: 10 });
  const { request } = saved;
  const host = (await request('/api/rooms', { name: '人机存档测试' })).body;
  const before = (await snapshot(request, host)).body;
  const originalBytes = await readFile(saved.dataFile, 'utf8');
  await mkdir(`${saved.dataFile}.tmp`);
  try {
    assert.equal((await action(request, host, 'add_bots')).status, 503);
    assert.deepEqual((await snapshot(request, host)).body, before);
    assert.equal(await readFile(saved.dataFile, 'utf8'), originalBytes);
  } finally { await rm(`${saved.dataFile}.tmp`, { recursive: true }); }
  assert.equal((await action(request, host, 'add_bots')).status, 200);
  await action(request, host, 'ready', { ready: true });
  const selection = await action(request, host, 'start');
  const selectionBytes = await readFile(saved.dataFile, 'utf8');
  await mkdir(`${saved.dataFile}.tmp`);
  try {
    assert.equal((await action(request, host, 'bot_claim_hako')).status, 503);
    assert.deepEqual((await snapshot(request, host)).body, selection.body);
    assert.equal(await readFile(saved.dataFile, 'utf8'), selectionBytes);
  } finally { await rm(`${saved.dataFile}.tmp`, { recursive: true }); }
  const claimed = await action(request, host, 'bot_claim_hako');
  assert.equal(claimed.status, 200);
  const claimedBytes = await readFile(saved.dataFile, 'utf8');
  const errors = [];
  t.mock.method(console, 'error', (...values) => errors.push(values.join(' ')));
  await mkdir(`${saved.dataFile}.tmp`);
  let live;
  try {
    live = await stream(t, saved.base, host);
    const connected = await live.state();
    const deadline = Date.now() + 2000;
    while (!errors.some(message => message.includes('人机行动失败')) && Date.now() < deadline) await delay(10);
    assert.ok(errors.some(message => message.includes('人机行动失败') && message.includes('本次操作未生效')),
      'A scheduled bot action must actually attempt the blocked write');
    assert.deepEqual((await snapshot(request, host)).body, connected);
    assert.equal(await readFile(saved.dataFile, 'utf8'), claimedBytes);
  } finally { await rm(`${saved.dataFile}.tmp`, { recursive: true }); }
  const retried = await live.state(state => state.version > claimed.body.version, 4000);
  assert.equal(retried.initialItems.length, 3);
  assert.equal(retried.setup.drawnTileId, deck[0], 'The pending bot map draw succeeds once storage is repaired');
  assert.equal(retried.version, claimed.body.version + 1);
});

test('authenticated polling expires despite ordinary GETs and shares transient presence with SSE', { timeout: 25000 }, async t => {
  const saved = await persistentServer(t);
  const { request } = saved;
  const people = await createFour(request);
  const [host, pollingVisitor, mixedVisitor, offlineVisitor] = people;
  const connected = (state, person) => state.players.find(player => player.id === person.playerId).connected;
  const before = (await snapshot(request, host)).body;
  const bytes = await readFile(saved.dataFile, 'utf8');
  assert.ok(before.players.every(player => !player.connected));
  assert.equal((await request(`/api/rooms/${host.roomCode}?poll=1`)).status, 403);
  assert.equal((await snapshot(request, { ...offlineVisitor, token: host.token }, { poll: true })).status, 403);
  assert.equal(connected((await snapshot(request, offlineVisitor)).body, offlineVisitor), false,
    'Neither an invalid poll nor an authenticated ordinary GET marks a player online');

  const observer = await stream(t, saved.base, host);
  await observer.state();
  const mixedStream = await stream(t, saved.base, mixedVisitor);
  await mixedStream.state();
  await observer.state(state => connected(state, mixedVisitor));
  const polled = await Promise.all([pollingVisitor, mixedVisitor].map(person => snapshot(request, person, { poll: true })));
  const pollsFinished = Date.now();
  for (let index = 0; index < polled.length; index++) {
    assert.equal(polled[index].status, 200);
    assert.equal(connected(polled[index].body, [pollingVisitor, mixedVisitor][index]), true);
    assert.equal(polled[index].body.version, before.version);
    assert.deepEqual(polled[index].body.log, before.log);
  }
  const online = await observer.state(state => connected(state, pollingVisitor));
  assert.deepEqual(online, { ...polled[0].body, you: host.playerId }, 'SSE observes polling players joining');

  await delay(8000);
  assert.equal(connected((await snapshot(request, pollingVisitor)).body, pollingVisitor), true);
  assert.equal(connected((await snapshot(request, offlineVisitor)).body, offlineVisitor), false);
  const expired = await observer.state(state => !connected(state, pollingVisitor), 10000);
  assert.equal(expired.version, before.version);
  assert.deepEqual(expired.log, before.log);
  await delay(Math.max(0, pollsFinished + 15100 - Date.now()));
  const afterExpiry = (await snapshot(request, host)).body;
  assert.equal(connected(afterExpiry, pollingVisitor), false, 'An ordinary GET must not extend the polling heartbeat');
  assert.equal(connected(afterExpiry, mixedVisitor), true, 'An active SSE connection keeps a player online after polling expires');
  assert.equal(connected(afterExpiry, offlineVisitor), false);
  await mixedStream.close();
  const disconnected = await observer.state(state => !connected(state, mixedVisitor));
  assert.equal(disconnected.version, before.version);
  assert.deepEqual(disconnected.log, before.log);
  assert.equal(await readFile(saved.dataFile, 'utf8'), bytes, 'Online presence must not rewrite persistent game state');
});

test('SSE synchronizes all players, preserves disconnected seats and completes nine maps', async t => {
  const { base, request } = await startServer(t);
  const people = await createFour(request);
  const streams = [];
  for (const person of people) streams.push(await stream(t, base, person));
  const connected = await streams[0].state(state => state.players.every(player => player.connected));
  assert.equal(connected.you, people[0].playerId);
  await streams[3].close();
  await streams[0].state(state => !state.players.find(player => player.id === people[3].playerId).connected);
  assert.equal((await request(`/api/rooms/${people[0].roomCode}/join`, { name: '不能占位' })).status, 409);
  const resumed = (await snapshot(request, people[3])).body;
  assert.equal(resumed.you, people[3].playerId);
  assert.equal(resumed.players.length, 4);
  streams[3] = await stream(t, base, people[3]);
  await streams[0].state(state => state.players.every(player => player.connected));
  for (const person of people) await action(request, person, 'ready', { ready: true });
  assert.equal((await action(request, people[0], 'start')).body.phase, 'hako_selection');
  let state = (await action(request, people[0], 'claim_hako')).body;
  assert.equal(state.phase, 'map_setup');
  assert.equal(state.draft, null);
  assert.equal(state.initialItems.length, 3);
  assert.equal(state.setup.placements.length, 1);
  for (let turn = 0; turn < 8; turn += 1) {
    const current = people.find(person => person.playerId === state.setup.turnPlayerId);
    const other = people.find(person => person.playerId !== current.playerId);
    assert.equal((await action(request, other, 'draw')).status, 409);
    const draws = await Promise.all([action(request, current, 'draw'), action(request, current, 'draw')]);
    assert.deepEqual(draws.map(result => result.status).sort(), [200, 409]);
    const drawn = draws.find(result => result.status === 200).body;
    assert.equal(drawn.setup.drawnTileId, deck[turn]);
    assert.equal(Object.hasOwn(drawn.setup, 'deck'), false);
    assert.ok(drawn.setup.legalPlacements.length > 0);
    assert.equal((await action(request, current, 'place', { floor: 1, x: 0, y: 0, rotation: 0 })).status, 409);
    const placed = await action(request, current, 'place', drawn.setup.legalPlacements[0]);
    assert.equal(placed.status, 200);
    state = placed.body;
    assert.equal(state.setup.placements.length, turn + 2);
    assert.equal((await action(request, current, 'place', drawn.setup.legalPlacements[0])).status, 409);
    for (let index = 0; index < people.length; index += 1) {
      const update = await streams[index].state(update => update.version >= state.version);
      assert.equal(update.you, people[index].playerId);
      assert.deepEqual(update.setup, state.setup);
    }
  }
  assert.equal(state.phase, 'map_ready');
  assert.equal(state.setup.remaining, 0);
  assert.equal(state.setup.placements.length, 9);
  assert.equal((await action(request, people[1], 'draw')).status, 409);
  const finalViews = await Promise.all(people.map(person => snapshot(request, person)));
  for (const view of finalViews) assert.deepEqual(view.body.setup, state.setup);

  const [hako, firstVisitor] = people;
  assert.equal((await action(request, firstVisitor, 'prepare_opening')).status, 403);
  state = (await action(request, hako, 'prepare_opening')).body;
  assert.equal(state.phase, 'opening_setup');
  assert.equal((await action(request, firstVisitor, 'choose_secrets', {
    password: [1, 2, 3], weakness: 'gasoline',
  })).status, 409);
  const version = state.version;
  assert.equal((await action(request, hako, 'choose_secrets', {
    password: [1, 1, 2], weakness: 'gasoline',
  })).status, 409);
  assert.equal((await snapshot(request, hako)).body.version, version);

  async function assertPrivateViews() {
    const current = (await snapshot(request, hako)).body;
    for (let index = 1; index < people.length; index += 1) {
      const view = (await snapshot(request, people[index])).body;
      assert.equal(view.version, current.version);
      const text = JSON.stringify(view);
      for (const field of ['password', 'weakness', 'remainsCornerId', 'hidingCornerId', 'hidingUnderToken',
        'inspectedRoom', 'lastInspectedRoom', 'cornerTokens', 'powerDeck', 'hidingTargets', 'hidingRooms', 'cornerId',
        'initialPowerId', 'initialPowerName', 'initialPowerOptions', 'initialPowerCandidates']) {
        assert.equal(text.includes(`"${field}":`), false, `visitor HTTP must omit ${field}`);
      }
      const pushed = await streams[index].state(update => update.version >= current.version);
      assert.deepEqual(pushed, view, 'SSE must use the same filtered participant view as HTTP');
    }
  }

  state = (await action(request, hako, 'choose_secrets', { password: [1, 2, 3], weakness: 'gasoline' })).body;
  await assertPrivateViews();
  assert.equal(state.opening.corners.filter(corner => !corner.occupied).length, 1);
  assert.equal((await action(request, hako, 'place_remains', { cornerId: 'study_desk' })).status, 409);
  state = (await action(request, hako, 'place_remains', { cornerId: 'living_sofa' })).body;
  await assertPrivateViews();
  state = (await action(request, hako, 'inspect_initial_room', { roomId: 'children_room' })).body;
  await assertPrivateViews();
  assert.equal(state.opening.inspectedRoom.id, 'children_room');
  const initialContents = structuredClone(state.opening.inspectedRoom.corners);
  assert.ok(initialContents.every(corner => !Object.hasOwn(corner, 'token')));
  const initialCorner = state.opening.hidingTargets[0];
  assert.equal((await action(request, hako, 'inspect_initial_room', { roomId: 'dark_room' })).status, 409);
  assert.equal((await action(request, hako, 'choose_initial_hiding', { cornerId: 'dark_bed' })).status, 409);
  state = (await action(request, hako, 'choose_initial_hiding', { cornerId: state.opening.hidingTargets[0] })).body;
  assert.equal(state.opening.lastInspectedRoom.id, 'children_room');
  assert.equal(state.opening.lastInspectedRoom.cycle, 0);
  assert.deepEqual(state.opening.lastInspectedRoom.corners, [{ id: initialCorner, token: state.opening.hidingUnderToken }]);
  const initialMemory = underlyingTokens(state.opening.lastInspectedRoom.corners);
  await assertPrivateViews();
  assert.equal(state.opening.initialPowerOptions.length, 3);
  const candidates = state.opening.initialPowerOptions.map(card => card.id);
  const unoffered = Array.from({ length: 11 }, (_, index) => index + 1).find(id => !candidates.includes(id));
  assert.equal((await action(request, hako, 'choose_initial_power', { powerId: unoffered })).status, 409);
  const chosenPowerId = candidates.find(id => id !== 4);
  state = (await action(request, hako, 'choose_initial_power', { powerId: chosenPowerId })).body;
  await assertPrivateViews();
  assert.equal(state.phase, 'practice');
  assert.equal(state.initialPower.id, chosenPowerId);
  assert.deepEqual(underlyingTokens(state.round.hako.lastInspectedRoom.corners), initialMemory);
  assert.equal(state.round.visitors.every(visitor => visitor.roomId === 'hall_room'), true);
  assert.equal((await action(request, hako, 'prepare_opening')).status, 409);
  assert.equal((await action(request, hako, 'silent_reveal', { index: 0 })).status, 409);

  for (let index = 0; index < 3; index += 1) {
    const current = people.find(person => person.playerId === state.round.silent.turnPlayerId);
    const revealed = await action(request, current, 'silent_reveal', { index });
    assert.equal(revealed.status, 200);
    assert.equal(revealed.body.round.phase, 'visitor_action');
    assert.equal(revealed.body.round.silent.total, [5, 9, 10][index]);
    const target = revealed.body.round.moveTargets[0];
    const declared = await action(request, current, 'move', { roomId: target });
    assert.equal(declared.body.round.phase, 'visitor_reaction');
    assert.equal(declared.body.round.visitors.find(visitor => visitor.id === current.playerId).roomId, 'hall_room');
    assert.equal((await action(request, current, 'resolve_visitor_action')).status, 409);
    const resolved = await action(request, hako, 'resolve_visitor_action');
    assert.equal(resolved.status, 200);
    state = resolved.body;
    assert.equal(state.round.visitors.find(visitor => visitor.id === current.playerId).roomId, target);
  }
  const interrupted = state.round.silent.turnPlayerId;
  const current = people.find(person => person.playerId === interrupted);
  state = (await action(request, current, 'silent_reveal', { index: 3 })).body;
  assert.equal(state.round.phase, 'hako_phase');
  assert.equal(state.round.silent.total, 12);
  assert.equal((await action(request, current, 'move', { roomId: 'hall_room' })).status, 409);
  assert.equal((await action(request, current, 'pass_noise_reaction')).status, 409);
  assert.equal((await action(request, hako, 'pass_noise_reaction')).status, 409);
  assert.equal(state.round.phase, 'hako_phase');
  await assertPrivateViews();
  assert.equal(state.round.powers.step, 'preparation');
  state = (await action(request, hako, 'begin_hako_action')).body;
  assert.equal((await action(request, hako, 'hako_hide', { cornerId: initialCorner })).status, 409);
  assert.equal((await action(request, firstVisitor, 'inspect_hiding_room', { roomId: 'children_room' })).status, 409);
  state = (await action(request, hako, 'inspect_hiding_room', { roomId: 'children_room' })).body;
  assert.deepEqual(state.round.hako.inspectedRoom.corners.map(corner => corner.id), initialContents.map(corner => corner.id));
  assert.ok(state.round.hako.inspectedRoom.corners.every(corner => !Object.hasOwn(corner, 'token')));
  assert.equal((await action(request, hako, 'inspect_hiding_room', { roomId: 'dark_room' })).status, 409);
  await assertPrivateViews();
  const nextHiding = state.round.hako.hidingTargets.find(id => id !== initialCorner);
  state = (await action(request, hako, 'hako_hide', { cornerId: nextHiding })).body;
  assert.equal(state.round.silent.cycle, 2);
  assert.equal(state.round.hako.lastInspectedRoom.cycle, 1);
  assert.equal(state.round.hako.lastInspectedRoom.corners.length, 1);
  assert.equal(state.round.hako.lastInspectedRoom.corners[0].id, nextHiding);
  assert.equal(state.round.silent.turnPlayerId, interrupted);
  assert.equal(state.round.silent.cards.every(card => card.status === 'down' && !Object.hasOwn(card, 'number')), true);
  await assertPrivateViews();
  for (let index = 0; index < 5; index += 1) {
    const visitor = people.find(person => person.playerId === state.round.silent.turnPlayerId);
    const skipped = await action(request, visitor, 'silent_skip', { index });
    assert.equal(skipped.status, 200);
    state = skipped.body;
  }
  assert.equal(state.round.phase, 'hako_phase');
  assert.equal(state.round.silent.trigger, 'one_hidden');
  assert.equal(state.round.silent.cards.filter(card => card.status === 'held').length, 5);
  state = (await action(request, hako, 'begin_hako_action')).body;
  state = (await action(request, hako, 'inspect_hiding_room', { roomId: 'children_room' })).body;
  assert.ok(state.round.hako.inspectedRoom.corners.every(corner => !Object.hasOwn(corner, 'token')),
    'Returning to a room never reveals its other pieces');
  state = (await action(request, hako, 'hako_hide', { cornerId: nextHiding })).body;
  assert.equal(state.round.silent.cycle, 3);
  assert.equal(state.round.silent.cards.every(card => card.status === 'down'), true);
});

test('HTTP, polling and SSE isolate peeks, inventories, deliberate sharing and consensual transfers', async t => {
  let firstId;
  const { base, request } = await startServer(t, {
    createPlayState(setup, opening, options) {
      const play = createPlay(setup, opening, options);
      firstId = setup.visitorIds[0];
      const found = Object.keys(play.tokens).find(id => play.tokens[id]?.type === 'password' && play.tokens[id].number === 4);
      [play.tokens.hall_clock, play.tokens[found]] = [play.tokens[found], play.tokens.hall_clock];
      return play;
    },
  });
  const people = await createFour(request);
  await preparePlay(request, people);
  const [hako, first, second, third] = people;
  assert.equal(first.playerId, firstId);
  const originalMemory = (await snapshot(request, hako)).body.round.hako.lastInspectedRoom;
  const streams = await Promise.all(people.map(person => stream(t, base, person)));
  await action(request, first, 'silent_reveal', { index: 0 });
  const declared = await action(request, first, 'peek', { cornerId: 'hall_clock', useNightVision: false });
  assert.equal(declared.status, 200);
  assert.equal(declared.body.round.resolution, null);
  assert.equal((await action(request, second, 'resolve_visitor_action')).status, 409);
  const confirmed = await action(request, hako, 'resolve_visitor_action');
  assert.equal(confirmed.status, 200);
  for (let index = 0; index < people.length; index += 1) {
    const view = (await snapshot(request, people[index])).body;
    const polled = await snapshot(request, people[index], { poll: true });
    assert.equal(polled.status, 200);
    assert.deepEqual(polled.body, view, 'Polling uses the same authenticated private view as HTTP and SSE');
    const pushed = await streams[index].state(update => update.version >= confirmed.body.version);
    assert.deepEqual(pushed, view);
    if (index === 1) {
      assert.equal(view.round.resolution.token.number, 4);
      assert.equal(view.round.resolution.token.type, 'password');
    } else {
      assert.deepEqual(view.round.resolution, { kind: 'waiting', playerId: firstId });
      if (index === 0) {
        // The fixture relocates the token after the initial room was remembered.
        // Preserve legitimately seen history while denying the new private result.
        assert.deepEqual(view.round.hako.lastInspectedRoom, originalMemory);
        const { lastInspectedRoom, ...hakoWithoutHistory } = view.round.hako;
        assert.equal(JSON.stringify({ ...view.round, hako: hakoWithoutHistory }).includes('password_4'), false);
      } else assert.equal(JSON.stringify(view.round).includes('password_4'), false);
    }
  }
  const before = (await snapshot(request, first)).body;
  assert.equal((await action(request, second, 'resolve_peek', { take: true, replacement: 'empty_box' })).status, 409);
  assert.equal((await action(request, first, 'resolve_peek', { take: true, replacement: 'none' })).status, 409);
  assert.deepEqual((await snapshot(request, first)).body, before);
  const taken = await action(request, first, 'resolve_peek', { take: true, replacement: 'empty_box' });
  assert.equal(taken.status, 200);
  const tokenId = taken.body.round.inventory.tokens[0].id;
  assert.equal(taken.body.round.inventory.tokens[0].number, 4);
  assert.equal(taken.body.round.silent.turnPlayerId, second.playerId);
  assert.equal((await snapshot(request, hako)).body.round.inventory.tokens.length, 0);
  await action(request, first, 'show_token', { tokenId, targetId: second.playerId });
  assert.equal((await snapshot(request, second)).body.round.sharedTokens.token.id, tokenId);
  assert.equal((await snapshot(request, third)).body.round.sharedTokens, null);
  let offered = await action(request, first, 'offer_exchange', {
    targetId: second.playerId, giveTokenIds: [tokenId],
  });
  assert.equal(offered.status, 200);
  const offerId = offered.body.round.exchangeOffers[0].id;
  const recipient = (await snapshot(request, second)).body;
  assert.equal(recipient.round.exchangeOffers[0].giveTokens[0].number, 4);
  assert.equal((await snapshot(request, third)).body.round.exchangeOffers.length, 0);
  assert.equal((await action(request, third, 'respond_exchange', { offerId, accept: true })).status, 409);
  assert.equal((await action(request, second, 'respond_exchange', { offerId, accept: true })).status, 200);
  assert.equal((await snapshot(request, first)).body.round.inventory.tokens.length, 0);
  assert.equal((await snapshot(request, second)).body.round.inventory.tokens[0].id, tokenId);
  assert.equal((await action(request, second, 'respond_exchange', { offerId, accept: true })).status, 409);
  for (const requested of [[tokenId], ['unknown_secret_id']]) {
    offered = await action(request, third, 'offer_exchange', { targetId: second.playerId, requestTokenIds: requested });
    assert.equal(offered.status, 200, 'The sender must not learn whether a guessed private id exists');
    const requestOffer = offered.body.round.exchangeOffers.at(-1);
    assert.equal(Object.hasOwn(requestOffer, 'requestTokens'), false);
  }
  const logs = (await snapshot(request, hako)).body.log.join('\n');
  assert.equal(logs.includes(tokenId), false);
  assert.equal(logs.includes('密码4'), false);
});

test('HTTP deaths discard skills without empty inheritance, preserve one-person turns, and lock a declared result', async t => {
  const { request } = await startServer(t, {
    createPlayState(setup, opening, options) {
      const play = createPlay(setup, opening, options);
      play.round.hidingCornerId = 'hall_clock';
      return play;
    },
  });
  const people = await createFour(request);
  await preparePlay(request, people);
  const [hako, ...visitors] = people;
  for (let index = 0; index < 2; index += 1) {
    const person = visitors[index];
    await action(request, person, 'silent_reveal', { index });
    await action(request, person, 'peek', { cornerId: 'hall_clock' });
    assert.equal((await action(request, hako, 'resolve_visitor_action')).status, 200);
    const inheritance = (await snapshot(request, person)).body.round.resolution;
    assert.equal(inheritance, null);
    assert.equal((await action(request, person, 'bequeath', { targetId: visitors[2].playerId })).status, 409);
    const owner = (await snapshot(request, person)).body;
    assert.equal(owner.round.ghost.cornerId, 'hall_clock');
    assert.equal(owner.round.visitors.find(player => player.id === person.playerId).status, 'box_person');
    const living = (await snapshot(request, visitors[2])).body;
    assert.equal(Object.hasOwn(living.round.visitors[index], 'roomId'), false);
    assert.equal(Object.hasOwn(living.round, 'ghost'), false);
    assert.equal(living.round.hako.cornerId, undefined);
    assert.equal((await action(request, person, 'silent_reveal', { index: index + 1 })).status, 409);
  }
  let state = (await snapshot(request, visitors[2])).body;
  assert.equal(state.round.silent.turnPlayerId, visitors[2].playerId);
  const voted = await action(request, visitors[2], 'surrender');
  assert.equal(voted.status, 200);
  assert.equal(voted.body.phase, 'game_over');
  assert.equal(voted.body.round.result.winner, 'hako');
  assert.equal((await action(request, visitors[2], 'silent_reveal', { index: 2 })).status, 409);
  assert.equal((await action(request, hako, 'pass_noise_reaction')).status, 409);
  state = (await snapshot(request, visitors[2])).body;
  assert.deepEqual(state, voted.body);
});

test('a box-person host can abandon a pending peek with an offline hako, saving and broadcasting the reset atomically', async t => {
  const saved = await persistentServer(t, {
    createPlayState(setup, opening, options) {
      const play = createPlay(setup, opening, options);
      play.round.hidingCornerId = 'hall_clock';
      return play;
    },
  });
  const { request } = saved;
  const people = await createFour(request);
  const [host, visitor, , hako] = people;
  assert.equal((await action(request, host, 'restart_game', { abandon: true })).status, 409);
  await preparePlay(request, people, hako);
  await action(request, host, 'silent_reveal', { index: 0 });
  await action(request, host, 'peek', { cornerId: 'hall_clock' });
  await action(request, hako, 'resolve_visitor_action');
  assert.equal((await action(request, host, 'bequeath', { targetId: visitor.playerId })).status, 409);
  await action(request, visitor, 'silent_reveal', { index: 1 });
  assert.equal((await action(request, visitor, 'peek', { cornerId: 'hall_clock' })).status, 200);
  const live = await stream(t, saved.base, host);
  const before = await live.state();
  assert.equal(before.round.phase, 'visitor_reaction');
  assert.equal(before.round.pendingAction.type, 'peek');
  assert.equal(before.round.visitors.find(player => player.id === host.playerId).status, 'box_person');
  assert.equal(before.players.find(player => player.id === hako.playerId).connected, false);
  assert.equal(before.round.result, null);
  for (const abandon of [undefined, false, 'true']) {
    assert.equal((await action(request, host, 'restart_game', { abandon })).status, 409);
  }
  assert.equal((await action(request, hako, 'restart_game', { abandon: true })).status, 403);
  assert.equal((await action(request, host, 'restart_game', { abandon: true, expectedVersion: before.version - 1 })).status, 409);
  assert.deepEqual((await snapshot(request, host)).body, before);
  const bytes = await readFile(saved.dataFile, 'utf8');
  await mkdir(`${saved.dataFile}.tmp`);
  try {
    assert.equal((await action(request, host, 'restart_game', { abandon: true, expectedVersion: before.version })).status, 503);
    assert.deepEqual((await snapshot(request, host)).body, before);
    assert.equal(await readFile(saved.dataFile, 'utf8'), bytes);
  } finally { await rm(`${saved.dataFile}.tmp`, { recursive: true }); }
  const reset = await action(request, host, 'restart_game', { abandon: true, expectedVersion: before.version });
  assert.equal(reset.status, 200);
  assert.equal(reset.body.phase, 'lobby');
  assert.equal(reset.body.version, before.version + 1);
  assert.equal(reset.body.hostId, host.playerId);
  assert.deepEqual(reset.body.players, before.players.map(player => ({ ...player, role: 'visitor', ready: false })));
  assert.equal(reset.body.round, null);
  assert.equal(reset.body.undo.available, false);
  assert.deepEqual(await live.state(), reset.body, 'Only the successfully saved reset reaches SSE');
  assert.equal((await action(request, hako, 'resolve_visitor_action', { expectedVersion: before.version })).status, 409);
  await live.close();
  await checkRestart(saved, people);
});

test('hosts can abandon unfinished role selection and map preparation while preserving the original seats', async t => {
  const { request } = await startServer(t);
  const people = await createFour(request);
  const [host, guest] = people;
  for (const claim of [false, true]) {
    for (const person of people) await action(request, person, 'ready', { ready: true });
    let current = (await action(request, host, 'start')).body;
    if (claim) current = (await action(request, guest, 'claim_hako')).body;
    assert.equal(current.phase, claim ? 'map_setup' : 'hako_selection');
    assert.equal((await action(request, host, 'restart_game')).status, 409);
    const reset = await action(request, host, 'restart_game', { abandon: true, expectedVersion: current.version });
    assert.equal(reset.status, 200);
    assert.equal(reset.body.phase, 'lobby');
    assert.deepEqual(reset.body.players.map(player => player.id), people.map(person => person.playerId));
    assert.ok(reset.body.players.every(player => player.role === 'visitor' && !player.ready));
    assert.equal(reset.body.draft, null);
  }
});

test('confirmed visitor and hako departures end the game, release seats and transfer the host atomically during undo voting', async t => {
  for (const leavingIndex of [0, 1]) {
    const saved = await persistentServer(t);
    const { request } = saved;
    const people = await createFour(request);
    await preparePlay(request, people);
    const leaving = people[leavingIndex];
    const observer = people[(leavingIndex + 1) % 4];
    const live = await stream(t, saved.base, observer);
    await live.state();
    const leavingLive = await stream(t, saved.base, leaving);
    await leavingLive.state();
    const current = (await snapshot(request, leaving)).body;
    const proposed = await action(request, leaving, 'undo_request', { version: current.version });
    assert.ok(proposed.body.undo.pending);
    const before = (await snapshot(request, observer)).body;
    await live.state(state => state.version === before.version);
    assert.equal((await action(request, leaving, 'leave')).status, 409);
    assert.equal((await action(request, leaving, 'leave', { endGame: true, expectedVersion: before.version - 1 })).status, 409);
    const bytes = await readFile(saved.dataFile, 'utf8');
    await mkdir(`${saved.dataFile}.tmp`);
    try {
      assert.equal((await action(request, leaving, 'leave', { endGame: true, expectedVersion: before.version })).status, 503);
      assert.deepEqual((await snapshot(request, observer)).body, before);
      assert.equal(await readFile(saved.dataFile, 'utf8'), bytes);
    } finally { await rm(`${saved.dataFile}.tmp`, { recursive: true }); }
    const left = await action(request, leaving, 'leave', { endGame: true, expectedVersion: before.version });
    assert.equal(left.status, 200);
    const state = (await snapshot(request, observer)).body;
    assert.equal(state.phase, 'lobby');
    assert.equal(state.version, before.version + 1);
    assert.equal(state.players.length, 3);
    assert.ok(state.players.every(player => player.id !== leaving.playerId && player.role === 'visitor' && !player.ready));
    assert.equal(state.hostId, people[leavingIndex === 0 ? 1 : 0].playerId);
    assert.match(state.endNotice, /退出房间，本局结束/);
    assert.equal(state.round, null);
    assert.equal(state.undo.pending, null);
    assert.equal(state.undo.available, false);
    assert.equal((await snapshot(request, leaving)).status, 403, 'Leaving revokes the old identity');
    assert.deepEqual(await live.state(), state, 'Failed departure must never enter SSE');
    await live.close();
    await leavingLive.close();
    await checkRestart(saved, people.filter(person => person !== leaving));
    assert.equal((await request(`/api/rooms/${observer.roomCode}/join`, { name: '替补' })).status, 201);
  }
});

test('the last human explicitly leaving an active bot game deletes the room and its pending timers', async t => {
  const saved = await persistentServer(t, { offlineGraceMs: 60 });
  const { request } = saved;
  const host = (await request('/api/rooms', { name: '最后一位真人' })).body;
  const live = await stream(t, saved.base, host);
  await live.state();
  await action(request, host, 'add_bots');
  await action(request, host, 'ready', { ready: true });
  await action(request, host, 'start');
  assert.equal((await action(request, host, 'leave', { endGame: true })).status, 200);
  await live.close();
  await delay(100);
  assert.equal((await snapshot(request, host)).status, 404);
  assert.deepEqual(JSON.parse(await readFile(saved.dataFile, 'utf8')).rooms, []);
});

test('the host can explicitly end an active game during an unresolved undo vote without another player responding', async t => {
  const { base, request } = await startServer(t);
  const people = await createFour(request);
  await preparePlay(request, people);
  const hostLive = await stream(t, base, people[0]);
  await hostLive.state();
  const guestLive = await stream(t, base, people[1]);
  await guestLive.state();
  const before = (await snapshot(request, people[1])).body;
  const pending = await action(request, people[1], 'undo_request', { version: before.version });
  assert.ok(pending.body.undo.pending);
  assert.equal((await action(request, people[1], 'restart_game', { abandon: true })).status, 403);
  const ended = await action(request, people[0], 'restart_game', { abandon: true, expectedVersion: pending.body.version });
  assert.equal(ended.status, 200);
  assert.equal(ended.body.phase, 'lobby');
  assert.match(ended.body.endNotice, /结束了本局，已返回大厅/);
  assert.equal(ended.body.undo.pending, null);
  assert.ok(ended.body.players.every(player => !player.ready));
});

test('all-human absence ends the game only after the grace period, with multiple tabs and reconnection canceling the timer', async t => {
  const saved = await persistentServer(t, { offlineGraceMs: 300 });
  const { request } = saved;
  const people = await createFour(request);
  await preparePlay(request, people);
  const original = (await snapshot(request, people[0])).body;
  await delay(350);
  assert.equal((await snapshot(request, people[0])).body.version, original.version,
    'Old saves and programmatic setup do not expire before a real participant connects');
  const firstTab = await stream(t, saved.base, people[0]);
  await firstTab.state();
  const secondTab = await stream(t, saved.base, people[0]);
  await secondTab.state();
  const guest = await stream(t, saved.base, people[1]);
  await guest.state();
  await firstTab.close();
  await guest.close();
  await delay(350);
  assert.equal((await snapshot(request, people[0])).body.phase, 'practice', 'One remaining tab keeps the game alive');
  await secondTab.close();
  await delay(60);
  const reconnected = await stream(t, saved.base, people[2]);
  await reconnected.state();
  await delay(350);
  assert.equal((await snapshot(request, people[2])).body.version, original.version, 'Reconnecting cancels the old timer');
  await reconnected.close();
  const ended = await waitForSnapshot(request, people[0], state => state.phase === 'lobby');
  assert.equal(ended.version, original.version + 1);
  assert.match(ended.endNotice, /所有真人.*5分钟.*自动结束/);
  assert.equal(ended.players.length, 4);
  assert.ok(ended.players.every(player => !player.ready && player.role === 'visitor'));
  assert.equal(ended.round, null);
  assert.equal(ended.undo.available, false);
  await checkRestart(saved, people);
});

test('offline auto-ending preserves the original save on failure and retries the same ending after storage recovers', async t => {
  const saved = await persistentServer(t, { offlineGraceMs: 60 });
  const { request } = saved;
  const people = await createFour(request);
  await preparePlay(request, people);
  const live = await stream(t, saved.base, people[0]);
  await live.state();
  const { roomCode, playerId, token } = people[0];
  const { body: { recoveryCode } } = await request(`/api/rooms/${roomCode}/recovery-code`, { playerId, token });
  const bytes = await readFile(saved.dataFile, 'utf8');
  const original = (await snapshot(request, people[0])).body;
  const errors = [];
  t.mock.method(console, 'error', (...values) => errors.push(values.join(' ')));
  await mkdir(`${saved.dataFile}.tmp`);
  try {
    await live.close();
    const deadline = Date.now() + 2000;
    while (!errors.some(message => message.includes('自动结束房间')) && Date.now() < deadline) await delay(20);
    assert.ok(errors.some(message => message.includes('自动结束房间')));
    assert.equal((await snapshot(request, people[0])).body.version, original.version);
    assert.equal((await snapshot(request, people[0])).body.phase, 'practice');
    assert.equal(await readFile(saved.dataFile, 'utf8'), bytes);
  } finally { await rm(`${saved.dataFile}.tmp`, { recursive: true }); }
  const ended = await waitForSnapshot(request, people[0], state => state.phase === 'lobby', 5000);
  assert.equal(ended.version, original.version + 1);
  assert.match(ended.endNotice, /自动结束/);
  const restored = await request(`/api/rooms/${roomCode}/recover`, { recoveryCode, application: 'a'.repeat(64) });
  assert.equal(restored.status, 200);
  assert.equal(restored.body.playerId, playerId);
  assert.equal(restored.body.state.phase, 'lobby');
  assert.equal(restored.body.state.version, ended.version);
});

test('polling presence keeps a game alive until its lease expires, then starts the offline grace period', { timeout: 22000 }, async t => {
  const { request } = await startServer(t, { offlineGraceMs: 60 });
  const people = await createFour(request);
  for (const person of people) await action(request, person, 'ready', { ready: true });
  await action(request, people[0], 'start');
  const polled = (await snapshot(request, people[0], { poll: true })).body;
  await delay(150);
  const stillOnline = (await snapshot(request, people[0])).body;
  assert.equal(stillOnline.phase, 'hako_selection');
  assert.equal(stillOnline.version, polled.version);
  assert.equal(stillOnline.players[0].connected, true);
  await delay(14900);
  const ended = await waitForSnapshot(request, people[0], state => state.phase === 'lobby');
  assert.equal(ended.version, polled.version + 1);
  assert.equal(ended.players[0].connected, false);
});

test('service shutdown preserves unfinished saves and completed reviews survive all-human disconnection', async t => {
  const saved = await persistentServer(t, { offlineGraceMs: 100 });
  const { request } = saved;
  const people = await createFour(request);
  await preparePlay(request, people);
  const live = await stream(t, saved.base, people[0]);
  await live.state();
  await live.close();
  await checkRestart(saved, people);
  await delay(150);
  assert.equal((await snapshot(request, people[0])).body.phase, 'practice', 'A stopped service must preserve existing archives');
  for (const person of people.slice(1)) await action(request, person, 'surrender');
  const review = (await snapshot(request, people[0])).body;
  const terminalLive = await stream(t, saved.base, people[0]);
  await terminalLive.state();
  await terminalLive.close();
  await delay(150);
  const after = (await snapshot(request, people[0])).body;
  assert.equal(after.phase, 'game_over');
  assert.equal(after.version, review.version);
  assert.deepEqual(after.round.review, review.round.review);
});

test('finished rooms restart in place over SSE and polling, persist clean lobbies and allow a different hako', async t => {
  const saved = await persistentServer(t);
  const { request } = saved;
  const people = await createFour(request);
  const [host, first, second, third] = people;
  assert.equal((await action(request, host, 'restart_game')).status, 409);
  await preparePlay(request, people);
  assert.equal((await action(request, host, 'restart_game')).status, 409);
  assert.equal((await action(request, first, 'chat_send', {
    channelKind: 'room', roomId: 'hall_room', text: '上一局的私密消息',
  })).status, 200);
  for (const person of people.slice(1)) assert.equal((await action(request, person, 'surrender')).status, 200);
  const observer = await stream(t, saved.base, host);
  await observer.state();
  const guestStream = await stream(t, saved.base, first);
  await guestStream.state();
  await snapshot(request, second, { poll: true });
  const ended = (await snapshot(request, host)).body;
  assert.equal(ended.phase, 'game_over');
  assert.equal((await action(request, first, 'restart_game', { expectedVersion: ended.version })).status, 403);
  assert.equal((await action(request, host, 'restart_game', { expectedVersion: ended.version - 1 })).status, 409);
  const reset = await action(request, host, 'restart_game', { expectedVersion: ended.version });
  assert.equal(reset.status, 200);
  const lobby = reset.body;
  assert.equal(lobby.phase, 'lobby');
  assert.equal(lobby.code, ended.code);
  assert.equal(lobby.hostId, host.playerId);
  assert.equal(lobby.version, ended.version + 1);
  assert.deepEqual(lobby.players, ended.players.map(player => ({ ...player, role: 'visitor', ready: false })));
  for (const field of ['round', 'setup', 'opening', 'draft', 'initialPower']) assert.equal(lobby[field], null);
  assert.deepEqual(lobby.initialItems, []);
  assert.deepEqual(lobby.chat.messages, []);
  assert.equal(lobby.chat.channel, null);
  assert.ok(lobby.chat.revision > ended.chat.revision);
  assert.equal(lobby.undo.available, false);
  assert.equal(lobby.undo.steps, 0);
  assert.equal(lobby.log.length, 1);
  assert.deepEqual(await observer.state(state => state.version === lobby.version), lobby);
  assert.deepEqual(await guestStream.state(state => state.version === lobby.version), { ...lobby, you: first.playerId });
  assert.deepEqual((await snapshot(request, second, { poll: true })).body, { ...lobby, you: second.playerId });
  assert.equal((await action(request, host, 'restart_game')).status, 409);
  assert.equal((await action(request, first, 'silent_reveal', { index: 0, expectedVersion: ended.version })).status, 409);
  assert.equal((await action(request, host, 'undo_request', { version: lobby.version })).status, 409);
  await observer.close();
  await guestStream.close();
  await checkRestart(saved, people);
  assert.equal((await action(request, host, 'start')).status, 409, 'Humans must prepare again');
  for (const person of people) await action(request, person, 'ready', { ready: true });
  assert.equal((await action(request, host, 'start')).body.phase, 'hako_selection');
  let state = (await action(request, third, 'claim_hako')).body;
  assert.equal(state.players.find(player => player.role === 'hako').id, third.playerId);
  assert.equal(state.initialPower, null);
  assert.equal(state.phase, 'map_setup');
  assert.equal(state.setup.placements.length, 1);
  assert.equal(state.setup.remaining, 8);
  assert.equal(state.round, null);
});

test('restart waits for undo voting and failed saves preserve the result, review, identities and SSE', async t => {
  const saved = await persistentServer(t);
  const { request } = saved;
  const people = await createFour(request);
  const [host, guest] = people;
  await preparePlay(request, people);
  for (const person of people.slice(1)) await action(request, person, 'surrender');
  const live = await stream(t, saved.base, host);
  let before = await live.state();
  const proposed = await action(request, guest, 'undo_request', { version: before.version });
  assert.equal(proposed.status, 200);
  assert.ok(proposed.body.undo.pending);
  assert.equal((await action(request, host, 'restart_game')).status, 409);
  await action(request, guest, 'undo_cancel', { requestId: proposed.body.undo.pending.id });
  before = (await snapshot(request, host)).body;
  await live.state(state => state.version === before.version);
  const bytes = await readFile(saved.dataFile, 'utf8');
  await mkdir(`${saved.dataFile}.tmp`);
  try {
    assert.equal((await action(request, host, 'restart_game', { expectedVersion: before.version })).status, 503);
    assert.deepEqual((await snapshot(request, host)).body, before);
    assert.equal(await readFile(saved.dataFile, 'utf8'), bytes);
  } finally { await rm(`${saved.dataFile}.tmp`, { recursive: true }); }
  const reset = await action(request, host, 'restart_game', { expectedVersion: before.version });
  assert.equal(reset.status, 200);
  assert.equal(reset.body.version, before.version + 1);
  assert.deepEqual(await live.state(), reset.body, 'Failed reset must never reach the SSE stream');
});

test('rematching preserves bot seats and automatic readiness while waiting for the human to start', async t => {
  const { base, request } = await startServer(t, { botDelayMs: 10,
    createPlayState(setup, opening, options) {
      const play = createPlay(setup, opening, options);
      play.result = { winner: 'hako', reason: 'all_dead', winners: [opening.hakoId] };
      return play;
    },
  });
  const host = (await request('/api/rooms', { name: '再开一局的人机房主' })).body;
  const live = await stream(t, base, host);
  await live.state();
  const filled = (await action(request, host, 'add_bots')).body;
  await action(request, host, 'ready', { ready: true });
  await action(request, host, 'start');
  await action(request, host, 'claim_hako');
  await live.state(state => state.phase === 'map_ready');
  for (const [type, input] of [
    ['prepare_opening', {}], ['choose_secrets', { password: [1, 2, 3], weakness: 'gasoline' }],
    ['place_remains', { cornerId: 'living_sofa' }], ['inspect_initial_room', { roomId: 'children_room' }],
    ['choose_initial_hiding', { cornerId: 'children_cabinet' }],
  ]) assert.equal((await action(request, host, type, input)).status, 200);
  const options = (await snapshot(request, host)).body.opening.initialPowerOptions;
  assert.equal((await action(request, host, 'choose_initial_power', { powerId: options.find(card => card.canChoose !== false).id })).body.phase, 'game_over');
  const lobby = (await action(request, host, 'restart_game')).body;
  assert.equal(lobby.phase, 'lobby');
  assert.deepEqual(lobby.players, filled.players);
  await delay(50);
  assert.equal((await snapshot(request, host)).body.version, lobby.version, 'Bots must not start or claim on their own');
  assert.equal((await action(request, host, 'start')).status, 409);
  await action(request, host, 'ready', { ready: true });
  assert.equal((await action(request, host, 'start')).body.phase, 'hako_selection');
  assert.equal((await action(request, host, 'bot_claim_hako')).body.phase, 'map_setup');
});

test('HTTP and SSE keep phone results private and announce truthful and false NO.9 answers alike', async t => {
  const saved = await persistentServer(t, {
    createPlayState(setup, opening, options) {
      const play = createPlay(setup, opening, options);
      const phoneIndex = play.availableItems.findIndex(item => item.id === 'smartphone');
      play.inventories[setup.visitorIds[0]].items.push(play.availableItems.splice(phoneIndex, 1)[0]);
      play.powers.deck = play.powers.deck.filter(id => ![4, 6, 9].includes(id));
      play.powers.hand = play.powers.hand.filter(card => ![4, 6, 9].includes(card.id));
      play.powers.hand.push({ id: 4, ignoreThreshold: false });
      play.powers.slots = [{ id: 6, ignoreThreshold: true, faceUp: false }, { id: 9, ignoreThreshold: false, faceUp: false }];
      const source = Object.keys(play.tokens).find(id => play.tokens[id]?.id === 'password_4');
      [play.tokens.hall_clock, play.tokens[source]] = [play.tokens[source], play.tokens.hall_clock];
      return play;
    },
  });
  const { base, request, dataFile } = saved;
  const people = await createFour(request);
  await preparePlay(request, people);
  const [hako, first, second, third] = people;
  const streams = await Promise.all(people.map(person => stream(t, base, person)));
  const initial = (await snapshot(request, first)).body;
  assert.deepEqual(initial.round.powers.slots.map(slot => slot.card), [undefined, undefined]);
  assert.equal(initial.round.powers.hand, undefined);
  assert.equal((await action(request, first, 'activate_power', { slot: 0 })).status, 409);
  assert.deepEqual((await snapshot(request, first)).body, initial);
  await action(request, first, 'silent_reveal', { index: 0 });
  const photographedIndex = (await snapshot(request, hako)).body.round.powers.hand.findIndex(card => card.id === 4);
  assert.ok(photographedIndex >= 0);
  assert.equal((await action(request, first, 'use_item', { itemId: 'smartphone', targetZone: 'hand', index: photographedIndex })).status, 200);
  const photo = await action(request, hako, 'resolve_visitor_action');
  assert.equal(photo.status, 200);
  for (let index = 0; index < people.length; index++) {
    const state = (await snapshot(request, people[index])).body;
    assert.deepEqual(await streams[index].state(update => update.version >= photo.body.version), state);
    assert.equal(state.round.items.result?.card?.id, index === 1 ? 4 : undefined);
    if (index > 1) assert.equal(JSON.stringify(state).includes('动来动去'), false);
  }
  await action(request, second, 'silent_reveal', { index: 1 });
  await action(request, second, 'use_item', { itemId: 'spirit_pen', roomId: 'children_room' });
  const question = await action(request, hako, 'resolve_visitor_action');
  assert.equal(question.body.round.resolution.truth, true);
  for (const person of people.slice(1)) {
    const waiting = (await snapshot(request, person)).body.round.resolution;
    assert.deepEqual(waiting, { kind: 'waiting', playerId: hako.playerId });
  }
  const beforeAnswer = (await snapshot(request, second)).body;
  assert.deepEqual(await streams[2].state(update => update.version >= beforeAnswer.version), beforeAnswer);
  assert.equal((await action(request, second, 'answer_item', { answer: true })).status, 409);
  assert.equal((await action(request, hako, 'answer_item', { answer: 'true' })).status, 409);
  assert.equal((await action(request, hako, 'answer_item', { answer: true, expectedVersion: beforeAnswer.version - 1 })).status, 409);
  assert.deepEqual((await snapshot(request, second)).body, beforeAnswer);
  const bytes = await readFile(dataFile, 'utf8');
  await mkdir(`${dataFile}.tmp`);
  try {
    assert.equal((await action(request, hako, 'answer_item', { answer: true })).status, 503);
    assert.deepEqual((await snapshot(request, second)).body, beforeAnswer);
    assert.equal(await readFile(dataFile, 'utf8'), bytes);
  } finally { await rm(`${dataFile}.tmp`, { recursive: true }); }
  const answer = await action(request, hako, 'answer_item', { answer: true });
  assert.equal(answer.status, 200);
  assert.equal(answer.body.round.powers.lastActivation.powerId, 9);
  assert.equal((await streams[2].state()).version, answer.body.version, 'Only the saved answer reaches SSE');
  async function checkAnswer(version, serial, value) {
    for (let index = 1; index < people.length; index++) {
      const state = index === 2 && serial === 1 ? (await snapshot(request, second)).body
        : await streams[index].state(update => update.version >= version);
      assert.deepEqual(state, (await snapshot(request, people[index])).body);
      assert.deepEqual(state, (await snapshot(request, people[index], { poll: true })).body);
      assert.equal(state.log.at(-1), '箱娃发动了能力。');
      assert.equal(state.undo.label, '箱娃发动了能力。');
      assert.deepEqual(state.round.powers.activationNotice, { serial, cycle: 1 });
      assert.equal(state.round.powers.lastActivation, null);
      const event = state.round.items.events.at(-1);
      assert.equal(event.answer, value);
      assert.equal(Object.hasOwn(event, 'truth'), false);
      assert.equal(Object.hasOwn(event, 'canLie'), false);
      assert.equal(Object.hasOwn(event, 'sourcePowerId'), false);
      assert.equal(Object.hasOwn(event, 'card'), false);
      assert.equal(state.round.powers.slots[1].card, undefined);
    }
  }
  await checkAnswer(answer.body.version, 1, true);
  await action(request, third, 'silent_reveal', { index: 2 });
  await action(request, third, 'use_item', { itemId: 'ventriloquist_doll', roomId: 'study_room' });
  const secondQuestion = await action(request, hako, 'resolve_visitor_action');
  assert.equal(secondQuestion.status, 200);
  const falseAnswer = !secondQuestion.body.round.resolution.truth;
  const lie = await action(request, hako, 'answer_item', { answer: falseAnswer });
  assert.equal(lie.status, 200);
  await checkAnswer(lie.body.version, 2, falseAnswer);
  assert.equal((await action(request, first, 'silent_reveal', { index: 4 })).status, 200);
  assert.equal((await action(request, first, 'peek', { cornerId: 'hall_clock' })).status, 200);
  const interrupted = await action(request, hako, 'activate_power', { slot: 0, public: true });
  assert.equal(interrupted.status, 200);
  const forced = await streams[1].state(update => update.version >= interrupted.body.version);
  assert.deepEqual(forced.round.powers.activationNotice, { serial: 3, cycle: 1 });
  assert.equal(forced.round.powers.lastActivation, null);
  assert.equal(forced.log.at(-1), '箱娃发动了能力。');
  assert.equal(forced.round.resolution.kind, 'forced_peek');
  assert.ok(forced.round.resolution.cornerIds.includes('hall_clock'));
  assert.equal(forced.round.pendingAction, null);
  assert.equal((await action(request, hako, 'resolve_visitor_action')).status, 409);
  const picked = await action(request, first, 'choose_forced_peek', { cornerId: 'hall_clock' });
  assert.equal(picked.status, 200);
  assert.equal(picked.body.round.resolution.token.number, 4);
  assert.equal((await action(request, first, 'resolve_peek', { take: false })).status, 200);
  const logs = (await snapshot(request, hako)).body.log.join('\n');
  assert.equal(logs.includes('动来动去'), false);
  assert.equal(logs.includes('password_4'), false);

  assert.equal((await action(request, second, 'silent_reveal', { index: 3 })).status, 200);
  assert.equal((await snapshot(request, hako)).body.round.phase, 'hako_phase');
  assert.equal((await action(request, hako, 'set_power', { powerId: 4, slot: 0 })).status, 200);
  assert.equal((await action(request, hako, 'begin_hako_action')).status, 200);
  const beforeSilent = (await snapshot(request, first)).body;
  const silent = await action(request, hako, 'activate_power', { slot: 0, roomId: 'bathroom_room', public: true });
  assert.equal(silent.status, 200);
  assert.equal(silent.body.round.powers.lastActivation.powerId, 4);
  assert.equal(silent.body.round.powers.slots[0].occupied, false);
  for (let index = 1; index < people.length; index++) {
    const pushed = await streams[index].state(update => update.version >= silent.body.version);
    assert.deepEqual(pushed, (await snapshot(request, people[index], { poll: true })).body);
    assert.deepEqual(pushed.round.powers.activationNotice, { serial: 3, cycle: 1 });
    assert.equal(pushed.round.powers.lastActivation, null);
    assert.deepEqual(pushed.round.powers.slots[0], { slot: 0, occupied: false });
    assert.equal(Object.hasOwn(pushed.round.powers, 'rearrangement'), false);
    assert.deepEqual(pushed.log, beforeSilent.log);
    assert.equal(pushed.undo.label, '箱娃操作');
  }
  const order = silent.body.round.powers.rearrangement.corners.map(corner => corner.id).reverse();
  const rearranged = await action(request, hako, 'power_rearrange', { order });
  assert.equal(rearranged.status, 200);
  for (let index = 1; index < people.length; index++) {
    const pushed = await streams[index].state(update => update.version >= rearranged.body.version);
    assert.deepEqual(pushed.round.powers.activationNotice, { serial: 3, cycle: 1 });
    assert.deepEqual(pushed.log, beforeSilent.log);
    assert.equal(pushed.undo.label, '箱娃操作');
  }
  await Promise.all(streams.map(live => live.close()));
  await checkRestart(saved, people);
  assert.deepEqual((await snapshot(request, first)).body.round.powers.activationNotice, { serial: 3, cycle: 1 });
});

test('only the overflow flipper can respond and NO.5 activation stays pending across restart and undo', async t => {
  const saved = await persistentServer(t, {
    createPlayState(setup, opening, options) {
      const play = createPlay(setup, opening, options);
      const source = Object.keys(play.tokens).find(id => play.tokens[id]?.type === 'extinguisher');
      play.inventories[setup.visitorIds[0]].tokens.push(play.tokens[source]);
      play.tokens[source] = null;
      play.powers.deck = play.powers.deck.filter(id => id !== 5);
      play.powers.hand = play.powers.hand.filter(card => card.id !== 5);
      play.powers.slots[0] = { id: 5, ignoreThreshold: true, faceUp: false };
      return play;
    },
  });
  const { request } = saved;
  const people = await createFour(request);
  await preparePlay(request, people);
  const [hako, first, second] = people;
  let state;
  for (let index = 0; index < 3; index++) {
    const person = people[index + 1];
    state = (await action(request, person, 'silent_reveal', { index })).body;
    await action(request, person, 'move', { roomId: state.round.moveTargets[0] });
    assert.equal((await action(request, hako, 'resolve_visitor_action')).status, 200);
  }
  state = (await action(request, first, 'silent_reveal', { index: 3 })).body;
  assert.deepEqual(state.round.interruption, { kind: 'noise', canRespond: true });
  assert.deepEqual((await snapshot(request, second)).body.round.interruption, { kind: 'noise', canRespond: false });
  await checkRestart(saved, people);
  state = (await snapshot(request, first)).body;
  assert.equal((await action(request, hako, 'pass_noise_reaction')).status, 409);
  assert.equal((await action(request, second, 'extinguisher_response', { use: true })).status, 409);
  assert.equal((await action(request, first, 'extinguisher_response', { use: false, expectedVersion: state.version - 1 })).status, 409);
  const responseBytes = await readFile(saved.dataFile, 'utf8');
  await mkdir(`${saved.dataFile}.tmp`);
  try {
    assert.equal((await action(request, first, 'extinguisher_response', { use: false, expectedVersion: state.version })).status, 503);
    assert.deepEqual((await snapshot(request, first)).body, state);
    assert.equal(await readFile(saved.dataFile, 'utf8'), responseBytes);
  } finally { await rm(`${saved.dataFile}.tmp`, { recursive: true }); }
  const responses = await Promise.all([0, 1].map(() => action(request, first, 'extinguisher_response', {
    use: false, expectedVersion: state.version,
  })));
  assert.deepEqual(responses.map(response => response.status).sort(), [200, 409]);
  state = (await snapshot(request, first)).body;
  assert.equal(state.round.interruption, null);
  assert.equal(state.round.phase, 'hako_phase');
  assert.equal((await action(request, first, 'extinguisher_response', { use: true })).status, 409);
  await checkRestart(saved, people);
  assert.equal((await snapshot(request, first)).body.round.interruption, null);
  assert.equal((await action(request, hako, 'pass_noise_reaction')).status, 409);
  assert.equal((await action(request, hako, 'begin_hako_action')).status, 200);
  const restorePowers = JSON.parse(await readFile(saved.dataFile, 'utf8')).rooms[0].play.powers;
  const activation = await action(request, hako, 'activate_power', { slot: 0 });
  assert.equal(activation.status, 200);
  assert.deepEqual(activation.body.round.powers.pendingBehindYou, { cycle: 2 });
  state = (await snapshot(request, first)).body;
  assert.equal(state.round.interruption, null);
  assert.equal(state.round.powers.pendingBehindYou, null);
  assert.equal(state.round.powers.lastActivation, null);
  assert.deepEqual(state.round.powers.activationNotice, { serial: 1, cycle: 1 });
  assert.equal(state.log.at(-1), '箱娃发动了能力。');
  assert.equal((await action(request, first, 'extinguisher_response', { use: true })).status, 409);
  const inspected = await action(request, hako, 'inspect_hiding_room', { roomId: 'children_room' });
  assert.equal(inspected.status, 200);

  const archive = JSON.parse(await readFile(saved.dataFile, 'utf8'));
  const [room] = archive.rooms;
  const oldWindow = { kind: 'power', responders: [first.playerId], passed: [], deaths: [], restorePowers };
  room.play.interruption = oldWindow;
  room.undoHistory.at(-1).before.play.interruption = oldWindow;
  await writeFile(saved.dataFile, JSON.stringify(archive));
  await saved.restart();
  const owner = (await snapshot(request, hako)).body;
  assert.equal(owner.round.interruption, null);
  assert.deepEqual(owner.round.powers.pendingBehindYou, { cycle: 2 });
  assert.equal((await action(request, first, 'extinguisher_response', { use: true })).status, 409);
  const undone = await action(request, hako, 'undo_request', { version: owner.version });
  assert.equal(undone.status, 200);
  assert.equal(undone.body.round.interruption, null);
  assert.deepEqual(undone.body.round.powers.pendingBehindYou, { cycle: 2 });
  const visitor = (await snapshot(request, first)).body;
  assert.equal(visitor.round.powers.pendingBehindYou, null);
  assert.ok(visitor.round.inventory.tokens.some(token => token.type === 'extinguisher'));
  assert.equal((await action(request, hako, 'inspect_hiding_room', { roomId: 'children_room' })).status, 200);
});

test('legacy overflow responders are filtered and extinguisher use saves once before skipping the entire hako stage', async t => {
  const saved = await persistentServer(t, {
    createPlayState(setup, opening, options) {
      const play = createPlay(setup, opening, options);
      const source = Object.keys(play.tokens).find(id => play.tokens[id]?.type === 'extinguisher');
      play.inventories[setup.visitorIds[0]].tokens.push(play.tokens[source]);
      play.tokens[source] = null;
      return play;
    },
  });
  const { request } = saved;
  const people = await createFour(request);
  await preparePlay(request, people);
  const [hako, first, second] = people;
  for (let index = 0; index < 3; index++) {
    const person = people[index + 1];
    const revealed = await action(request, person, 'silent_reveal', { index });
    assert.equal(revealed.status, 200);
    assert.equal((await action(request, person, 'move', { roomId: revealed.body.round.moveTargets[0] })).status, 200);
    assert.equal((await action(request, hako, 'resolve_visitor_action')).status, 200);
  }
  assert.equal((await action(request, first, 'silent_reveal', { index: 3 })).status, 200);
  const archive = JSON.parse(await readFile(saved.dataFile, 'utf8'));
  const [room] = archive.rooms;
  room.play.interruption = { kind: 'noise', responders: [second.playerId, first.playerId, hako.playerId],
    passed: [second.playerId], deaths: [{ playerId: first.playerId }], restorePowers: structuredClone(room.play.powers) };
  await writeFile(saved.dataFile, JSON.stringify(archive));
  await saved.restart();
  let state = (await snapshot(request, first)).body;
  assert.deepEqual(state.round.interruption, { kind: 'noise', canRespond: true });
  assert.deepEqual((await snapshot(request, second)).body.round.interruption, { kind: 'noise', canRespond: false });
  assert.equal((await action(request, second, 'extinguisher_response', { use: true })).status, 409);
  assert.equal((await action(request, hako, 'pass_noise_reaction')).status, 409);
  assert.equal((await action(request, first, 'extinguisher_response', { use: true, expectedVersion: state.version - 1 })).status, 409);
  assert.equal((await action(request, first, 'extinguisher_response', { use: 'true' })).status, 409);
  const bytes = await readFile(saved.dataFile, 'utf8');
  await mkdir(`${saved.dataFile}.tmp`);
  try {
    assert.equal((await action(request, first, 'extinguisher_response', { use: true, expectedVersion: state.version })).status, 503);
    assert.deepEqual((await snapshot(request, first)).body, state);
    assert.equal(await readFile(saved.dataFile, 'utf8'), bytes);
  } finally { await rm(`${saved.dataFile}.tmp`, { recursive: true }); }
  const results = await Promise.all([0, 1].map(() => action(request, first, 'extinguisher_response', {
    use: true, expectedVersion: state.version,
  })));
  assert.deepEqual(results.map(result => result.status).sort(), [200, 409]);
  const accepted = results.find(result => result.status === 200).body;
  assert.equal(accepted.version, state.version + 1);
  assert.equal(accepted.round.phase, 'visitor_reveal');
  assert.equal(accepted.round.interruption, null);
  assert.equal(accepted.round.inventory.tokens.some(token => token.type === 'extinguisher'), false);
  assert.equal((await action(request, hako, 'begin_hako_action')).status, 409);
  assert.equal((await action(request, first, 'extinguisher_response', { use: true })).status, 409);
  const disk = JSON.parse(await readFile(saved.dataFile, 'utf8')).rooms[0].play;
  assert.equal(disk.interruption, null);
  assert.equal(disk.removedTokens.filter(token => token.type === 'extinguisher').length, 1);
  assert.equal(disk.round.visitors.find(visitor => visitor.id === first.playerId).status, 'alive');
  await checkRestart(saved, people);
  state = (await snapshot(request, first, { poll: true })).body;
  assert.equal(state.round.interruption, null);
  assert.equal(state.round.phase, 'visitor_reveal');
  assert.equal(state.round.inventory.tokens.some(token => token.type === 'extinguisher'), false);
});

test('stored lobbies recover identities, readiness, presence and multiple rooms; leaving stays final', async t => {
  const saved = await persistentServer(t);
  const people = await createFour(saved.request);
  const other = (await saved.request('/api/rooms', { name: '另一房间' })).body;
  await action(saved.request, people[1], 'ready', { ready: true });
  const live = await stream(t, saved.base, people[0]);
  assert.equal((await live.state()).players[0].connected, true);
  const disk = JSON.parse(await readFile(saved.dataFile, 'utf8'));
  assert.equal(disk.rooms.length, 2);
  assert.ok(disk.rooms.every(room => room.selectingHako === false));
  assert.ok(disk.rooms.every(room => room.players.every(player => player.role === 'visitor')));
  assert.ok(disk.rooms.every(room => room.players.every(player => !Object.hasOwn(player, 'connections'))));
  await checkRestart(saved, [...people, other]);
  assert.equal((await snapshot(saved.request, { ...people[0], token: people[1].token })).status, 403);
  await action(saved.request, people[0], 'leave');
  await action(saved.request, other, 'leave');
  await saved.restart();
  assert.equal((await snapshot(saved.request, people[0])).status, 403);
  assert.equal((await snapshot(saved.request, other)).status, 404);
  const remaining = (await snapshot(saved.request, people[1])).body;
  assert.equal(remaining.hostId, people[1].playerId);
  assert.equal(remaining.players.length, 3);
  assert.equal((await saved.request(`/api/rooms/${people[0].roomCode}/join`, { name: '替补' })).body.state.players.length, 4);
});

test('automatic deal, a drawn map, secret opening and original shuffled decks survive restarts', async t => {
  const saved = await persistentServer(t);
  const { request } = saved;
  const people = await createFour(request);
  for (const person of people) await action(request, person, 'ready', { ready: true });
  assert.equal((await action(request, people[0], 'start')).body.phase, 'hako_selection');
  let state = (await action(request, people[0], 'claim_hako')).body;
  const deal = structuredClone(state.initialItems);
  await checkRestart(saved, people);
  state = (await snapshot(request, people[0])).body;
  assert.deepEqual(state.initialItems, deal);
  while (state.phase === 'map_setup') {
    const current = people.find(person => person.playerId === state.setup.turnPlayerId);
    state = (await action(request, current, 'draw')).body;
    if (state.setup.placements.length === 1) {
      const before = await readFile(saved.dataFile, 'utf8');
      await checkRestart(saved, people);
      assert.equal(await readFile(saved.dataFile, 'utf8'), before, 'Loading must not reshuffle the remaining maps');
    }
    state = (await action(request, current, 'place', state.setup.legalPlacements[0])).body;
  }
  await action(request, people[0], 'prepare_opening');
  await action(request, people[0], 'choose_secrets', { password: [1, 2, 3], weakness: 'gasoline' });
  const before = await readFile(saved.dataFile, 'utf8');
  await checkRestart(saved, people);
  assert.equal(await readFile(saved.dataFile, 'utf8'), before, 'Loading must preserve randomly assigned corner tokens');
  await action(request, people[0], 'place_remains', { cornerId: 'living_sofa' });
  await action(request, people[0], 'inspect_initial_room', { roomId: 'children_room' });
  await checkRestart(saved, people);
  const hidden = (await action(request, people[0], 'choose_initial_hiding', { cornerId: 'children_cabinet' })).body;
  const candidates = hidden.opening.initialPowerOptions;
  await checkRestart(saved, people);
  assert.deepEqual((await snapshot(request, people[0])).body.opening.initialPowerOptions, candidates,
    'Restart keeps the same privately dealt three-card choice');
  assert.equal((await action(request, people[0], 'choose_initial_power', { powerId: candidates.find(card => card.canChoose !== false).id })).status, 200);
  await checkRestart(saved, people);
});

test('confirmed hiding history survives HTTP refresh and restart without revealing later marker changes or visitor secrets', async t => {
  const rememberedId = 'remembered-http-password';
  const coveredId = 'remembered-covered-password';
  const saved = await persistentServer(t, { createPlayState(setup, opening, options) {
    const play = createPlay(setup, opening, options);
    play.tokens.children_cabinet = { id: rememberedId, type: 'password', number: 4 };
    play.tokens.children_bed = { id: coveredId, type: 'password', number: 6 };
    play.round.visitors.forEach(visitor => { visitor.roomId = 'children_room'; });
    play.opening.emptyBoxTokens = [];
    return play;
  } });
  const { request } = saved;
  const people = await createFour(request);
  const [hako, first] = people;
  let state = await preparePlay(request, people);
  for (let index = 0; index < 5; index++) {
    const current = people.find(person => person.playerId === state.round.silent.turnPlayerId);
    const response = await action(request, current, 'silent_skip', { index });
    assert.equal(response.status, 200);
    state = response.body;
  }
  assert.equal((await action(request, hako, 'begin_hako_action')).status, 200);
  const hakoEvents = await stream(t, saved.base, hako);
  const visitorEvents = await stream(t, saved.base, first);
  const inspected = await action(request, hako, 'inspect_hiding_room', { roomId: 'children_room' });
  assert.equal(inspected.status, 200);
  assert.ok(inspected.body.round.hako.inspectedRoom.corners.every(corner => !Object.hasOwn(corner, 'token')));
  assert.equal(JSON.stringify(inspected.body.round.hako).includes(coveredId), false,
    'Selecting the room does not reveal the future replaced piece');
  const confirmed = await action(request, hako, 'hako_hide', { cornerId: 'children_bed' });
  assert.equal(confirmed.status, 200);
  assert.equal(Object.hasOwn(confirmed.body.round.hako, 'inspectedRoom'), false);
  const memory = confirmed.body.round.hako.lastInspectedRoom;
  assert.equal(memory.cycle, 1);
  assert.equal(memory.corners.length, 1);
  assert.equal(memory.corners[0].id, 'children_bed');
  assert.equal(memory.corners[0].token.id, coveredId);
  const ownerPush = await hakoEvents.state(update => update.version >= confirmed.body.version);
  assert.deepEqual(ownerPush.round.hako.lastInspectedRoom, memory);
  const visitorPush = await visitorEvents.state(update => update.version >= confirmed.body.version);
  assert.equal(JSON.stringify(visitorPush).includes('lastInspectedRoom'), false);
  assert.equal(JSON.stringify(visitorPush).includes(rememberedId), false);
  await hakoEvents.close();
  await visitorEvents.close();
  await checkRestart(saved, people);
  assert.deepEqual((await snapshot(request, hako)).body.round.hako.lastInspectedRoom, memory);

  state = (await snapshot(request, hako)).body;
  const current = people.find(person => person.playerId === state.round.silent.turnPlayerId);
  assert.equal((await action(request, current, 'silent_reveal', { index: 0 })).status, 200);
  assert.equal((await action(request, current, 'peek', { cornerId: 'children_cabinet' })).status, 200);
  assert.equal((await action(request, hako, 'resolve_visitor_action')).status, 200);
  assert.equal((await action(request, current, 'resolve_peek', { take: true, replacement: 'none' })).status, 200);
  assert.equal((await snapshot(request, current)).body.round.inventory.tokens.some(token => token.id === rememberedId), true);
  assert.deepEqual((await snapshot(request, hako)).body.round.hako.lastInspectedRoom, memory,
    'A visitor taking another marker cannot turn the private replaced-piece history into a live room view');
  await checkRestart(saved, people);
  assert.deepEqual((await snapshot(request, hako)).body.round.hako.lastInspectedRoom, memory);
  for (const person of people.slice(1)) {
    const view = (await snapshot(request, person, { poll: true })).body;
    assert.equal(JSON.stringify(view).includes('lastInspectedRoom'), false);
    assert.equal(JSON.stringify(view).includes('hidingMemories'), false);
  }
});

test('HTTP, SSE, polling and restart hide the temporary vacancy during a private notebook replacement', async t => {
  const saved = await persistentServer(t, { createPlayState(setup, opening, options) {
    const play = createPlay(setup, opening, options);
    const source = Object.keys(play.tokens).find(id => play.tokens[id]?.type === 'notebook');
    [play.tokens.hall_clock, play.tokens[source]] = [play.tokens[source], play.tokens.hall_clock];
    return play;
  } });
  const { request } = saved;
  const people = await createFour(request);
  const [hako, first, second, third] = people;
  await preparePlay(request, people);
  assert.equal((await action(request, first, 'silent_reveal', { index: 0 })).status, 200);
  const observers = [hako, second, third];
  const before = new Map(await Promise.all(observers.map(async person =>
    [person.playerId, (await snapshot(request, person)).body.round.cornerState])));
  let streams = await Promise.all(observers.map(person => stream(t, saved.base, person)));
  const assertHidden = async version => {
    for (let index = 0; index < observers.length; index++) {
      const person = observers[index];
      const http = await snapshot(request, person);
      const poll = await snapshot(request, person, { poll: true });
      const sse = await streams[index].state(state => state.version >= version);
      for (const state of [http.body, poll.body, sse]) {
        assert.deepEqual(state.round.cornerState, before.get(person.playerId),
          'No observer transport may expose a temporary notebook vacancy');
        if (state.round.pendingAction) assert.deepEqual(state.round.pendingAction, { type: 'peek', playerId: first.playerId });
        if (state.round.resolution) assert.deepEqual(state.round.resolution, { kind: 'waiting', playerId: first.playerId });
      }
    }
  };
  const declared = await action(request, first, 'peek', { cornerId: 'hall_clock' });
  assert.equal(declared.status, 200);
  await assertHidden(declared.body.version);
  const pending = await action(request, hako, 'resolve_visitor_action');
  assert.equal(pending.status, 200);
  await assertHidden(pending.body.version);
  const own = (await snapshot(request, first)).body;
  assert.equal(own.round.resolution.cornerId, 'hall_clock');
  assert.equal(own.round.cornerState.find(corner => corner.id === 'hall_clock').occupied, false);
  assert.equal(pending.body.round.notebooks.length, 1);
  await Promise.all(streams.map(live => live.close()));
  await checkRestart(saved, people);
  streams = await Promise.all(observers.map(person => stream(t, saved.base, person)));
  await assertHidden(pending.body.version);
  const completed = await action(request, first, 'resolve_peek', { replacement: 'empty_box' });
  assert.equal(completed.status, 200);
  await assertHidden(completed.body.version);
  assert.equal(completed.body.round.resolution, null);
});

test('pending peeks, private results, inventory, exchanges and the final result recover without leaks', async t => {
  let created = 0;
  const saved = await persistentServer(t, { createPlayState(setup, opening, options) {
    created++;
    const play = createPlay(setup, opening, options);
    const source = Object.keys(play.tokens).find(id => play.tokens[id]?.id === 'password_4');
    [play.tokens.hall_clock, play.tokens[source]] = [play.tokens[source], play.tokens.hall_clock];
    return play;
  } });
  const { request } = saved;
  const people = await createFour(request);
  const [hako, first, second, third] = people;
  await preparePlay(request, people);
  const originalHakoMemory = (await snapshot(request, hako)).body.round.hako.lastInspectedRoom;
  await action(request, first, 'silent_reveal', { index: 0 });
  await action(request, first, 'peek', { cornerId: 'hall_clock' });
  await checkRestart(saved, people);
  assert.equal((await action(request, hako, 'resolve_visitor_action')).status, 200);
  await checkRestart(saved, people);
  assert.equal((await snapshot(request, first)).body.round.resolution.token.id, 'password_4');
  for (const person of [hako, second, third]) {
    const live = await stream(t, saved.base, person);
    const view = await live.state();
    assert.deepEqual(view.round.resolution, { kind: 'waiting', playerId: first.playerId });
    if (person.playerId === hako.playerId) {
      // The fixture moves password_4 after opening. The owner may already have
      // seen it in the randomly dealt room; that unchanged history is allowed.
      assert.deepEqual(view.round.hako.lastInspectedRoom, originalHakoMemory,
        'Peeking must not add private visitor results to the owner\'s existing room history');
      const { lastInspectedRoom, ...hakoWithoutHistory } = view.round.hako;
      assert.equal(JSON.stringify({ ...view, round: { ...view.round, hako: hakoWithoutHistory } }).includes('password_4'), false);
    } else {
      assert.equal(JSON.stringify(view).includes('password_4'), false);
    }
    await live.close();
  }
  await action(request, first, 'resolve_peek', { take: true, replacement: 'empty_box' });
  await action(request, first, 'offer_exchange', { targetId: second.playerId, giveTokenIds: ['password_4'] });
  await checkRestart(saved, people);
  const offer = (await snapshot(request, second)).body.round.exchangeOffers[0];
  assert.equal((await action(request, second, 'respond_exchange', { offerId: offer.id, accept: true })).status, 200);
  await checkRestart(saved, people);
  assert.equal((await snapshot(request, second)).body.round.inventory.tokens[0].id, 'password_4');
  for (const person of people.slice(1)) await action(request, person, 'surrender');
  await checkRestart(saved, people);
  assert.equal((await snapshot(request, hako)).body.phase, 'game_over');
  assert.equal((await action(request, second, 'silent_reveal', { index: 1 })).status, 409);
  assert.equal(created, 1, 'Restoring must not recreate opening state or redraw decks');
  for (const path of ['/data/rooms.json', '/data/rooms.json.tmp', '/src/storage.mjs']) {
    assert.equal((await fetch(`${saved.base}${path}`)).status, 404);
  }
});

test('failed disk writes leave actions, joins, departures and SSE unchanged and allow retry', async t => {
  const saved = await persistentServer(t);
  const { request } = saved;
  const host = (await request('/api/rooms', { name: '房主' })).body;
  const live = await stream(t, saved.base, host);
  const before = await live.state();
  const bytes = await readFile(saved.dataFile, 'utf8');
  // An occupied temporary path makes replacement fail consistently on Windows and Unix.
  await mkdir(`${saved.dataFile}.tmp`);
  try {
    for (const attempt of [
      () => action(request, host, 'ready', { ready: true }),
      () => request(`/api/rooms/${host.roomCode}/join`, { name: '未入席' }),
      () => action(request, host, 'leave'),
      () => request('/api/rooms', { name: '未创建' }),
    ]) {
      const failed = await attempt();
      assert.equal(failed.status, 503);
      assert.match(failed.body.error, /本次操作未生效/);
      assert.deepEqual((await snapshot(request, host)).body, before);
      assert.equal(await readFile(saved.dataFile, 'utf8'), bytes);
    }
  } finally { await rm(`${saved.dataFile}.tmp`, { recursive: true }); }
  const retry = await action(request, host, 'ready', { ready: true });
  assert.equal(retry.status, 200);
  assert.equal(retry.body.version, before.version + 1);
  assert.deepEqual(await live.state(), retry.body, 'No uncommitted state may have entered the SSE stream');
  const people = [host];
  for (const name of ['访问者甲', '访问者乙', '访问者丙']) {
    const joined = await request(`/api/rooms/${host.roomCode}/join`, { name });
    assert.equal(joined.status, 201);
    people.push(joined.body);
    assert.equal((await action(request, joined.body, 'ready', { ready: true })).status, 200);
  }
  const ready = (await snapshot(request, host)).body;
  await live.state(update => update.version >= ready.version);
  const readyBytes = await readFile(saved.dataFile, 'utf8');
  await mkdir(`${saved.dataFile}.tmp`);
  try {
    assert.equal((await action(request, host, 'start')).status, 503);
    assert.deepEqual((await snapshot(request, host)).body, ready);
    assert.equal(await readFile(saved.dataFile, 'utf8'), readyBytes);
  } finally { await rm(`${saved.dataFile}.tmp`, { recursive: true }); }
  const selection = await action(request, host, 'start');
  assert.equal(selection.status, 200);
  assert.equal(selection.body.phase, 'hako_selection');
  assert.equal(selection.body.version, ready.version + 1);
  assert.deepEqual(await live.state(), selection.body, 'A failed start must not have published a selection');
  const selectionBytes = await readFile(saved.dataFile, 'utf8');
  await mkdir(`${saved.dataFile}.tmp`);
  try {
    assert.equal((await action(request, people[2], 'claim_hako')).status, 503);
    assert.deepEqual((await snapshot(request, host)).body, selection.body);
    assert.ok(selection.body.players.every(player => player.role === 'visitor'));
    assert.equal(selection.body.draft, null);
    assert.equal(await readFile(saved.dataFile, 'utf8'), selectionBytes);
  } finally { await rm(`${saved.dataFile}.tmp`, { recursive: true }); }
  const claimed = await action(request, people[2], 'claim_hako');
  assert.equal(claimed.status, 200);
  assert.equal(claimed.body.phase, 'map_setup');
  assert.equal(claimed.body.version, selection.body.version + 1);
  assert.deepEqual(claimed.body.players.filter(player => player.role === 'hako').map(player => player.id), [people[2].playerId]);
  assert.deepEqual(await live.state(), { ...claimed.body, you: host.playerId },
    'A failed claim must not publish a role or deal skills');
  await live.close();
  await checkRestart(saved, people);
});

test('invalid actions and presence changes do not rewrite stored game state', async t => {
  const saved = await persistentServer(t);
  const people = await createFour(saved.request);
  const before = await readFile(saved.dataFile, 'utf8');
  const live = await stream(t, saved.base, people[0]);
  await live.state();
  await live.close();
  assert.equal((await action(saved.request, people[1], 'start')).status, 403);
  assert.equal((await action(saved.request, people[0], 'ready', { ready: 'yes' })).status, 400);
  await snapshot(saved.request, people[0]);
  assert.equal(await readFile(saved.dataFile, 'utf8'), before);
});

test('corrupt or unsupported storage refuses startup and preserves the original file', async t => {
  const saved = await persistentServer(t);
  const host = (await saved.request('/api/rooms', { name: '房主' })).body;
  const valid = await readFile(saved.dataFile, 'utf8');
  const invalidRoom = JSON.parse(valid);
  invalidRoom.rooms[0].players[0].seat = 8;
  const invalidGame = JSON.parse(valid);
  invalidGame.rooms[0].game = { phase: 'map_setup', placements: null };
  const botHost = JSON.parse(valid);
  botHost.rooms[0].players[0].isBot = true;
  const invalidBotFlag = JSON.parse(valid);
  invalidBotFlag.rooms[0].players[0].isBot = 'true';
  for (const content of ['{', JSON.stringify({ format: 2, rooms: [] }),
    JSON.stringify(invalidRoom), JSON.stringify(invalidGame), JSON.stringify(botHost), JSON.stringify(invalidBotFlag)]) {
    await writeFile(saved.dataFile, content);
    assert.throws(() => createGameServer({ dataFile: saved.dataFile }), /存档/);
    assert.equal(await readFile(saved.dataFile, 'utf8'), content);
  }
  await writeFile(saved.dataFile, valid);
  await checkRestart(saved, [host]);
});

test('the real entry point saves to DATA_DIR before an abrupt process restart', { timeout: 20000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'hako-process-'));
  assert.equal(dirname(resolve(directory)), resolve(tmpdir()));
  const children = [];
  async function stop(child) {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, 'exit');
    child.kill('SIGKILL');
    await exited;
  }
  t.after(async () => {
    for (const child of children) await stop(child);
    await rm(directory, { recursive: true, force: true });
  });
  async function boot() {
    const child = spawn(process.execPath, ['server.mjs'], {
      cwd: fileURLToPath(new URL('..', import.meta.url)),
      env: { ...process.env, HOST: '127.0.0.1', PORT: '0', DATA_DIR: directory, ACCESS_DIR: directory },
      windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.push(child);
    let output = '';
    let timer;
    const base = await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`Entry point did not start: ${output}`)), 5000);
      child.stdout.on('data', chunk => {
        output += chunk;
        const match = /http:\/\/localhost:(\d+)/.exec(output);
        if (match) resolve(`http://127.0.0.1:${match[1]}`);
      });
      child.stderr.on('data', chunk => { output += chunk; });
      child.once('error', reject);
      child.once('exit', () => reject(new Error(`Entry point exited: ${output}`)));
    }).finally(() => clearTimeout(timer));
    return { child, base };
  }
  const first = await boot();
  const denied = await fetch(`${first.base}/api/rooms`, { method: 'POST',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: '未验证' }),
  });
  assert.equal(denied.status, 401, 'The real entry point enables admission protection by default');
  const { adminKey } = JSON.parse(await readFile(join(directory, 'access.json'), 'utf8'));
  const issued = await fetch(`${first.base}/api/access/admin`, { method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${adminKey}` },
    body: JSON.stringify({ action: 'create', maxUses: 1 }),
  });
  assert.equal(issued.status, 200);
  const { code } = await issued.json();
  const admitted = await fetch(`${first.base}/api/access/redeem`, { method: 'POST',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code }),
  });
  assert.equal(admitted.status, 200);
  const cookie = admitted.headers.get('set-cookie').split(';')[0];
  const response = await fetch(`${first.base}/api/rooms`, { method: 'POST',
    headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify({ name: '重启测试' }),
  });
  assert.equal(response.status, 201);
  const person = await response.json();
  assert.equal(JSON.parse(await readFile(join(directory, 'rooms.json'), 'utf8')).rooms[0].code, person.roomCode);
  await stop(first.child);
  const second = await boot();
  const recovered = await fetch(`${second.base}/api/rooms/${person.roomCode}?${new URLSearchParams({
    playerId: person.playerId, token: person.token,
  })}`);
  assert.equal(recovered.status, 200);
  assert.deepEqual(await recovered.json(), person.state);
});

test('HTTP boundary rejects malformed requests and only exposes intended static resources', async t => {
  const { base, request } = await startServer(t);
  assert.deepEqual((await request('/api/health')).body, { ok: true });
  const malformed = await fetch(`${base}/api/rooms`, { method: 'POST', body: '{' });
  assert.equal(malformed.status, 400);
  assert.equal(typeof (await malformed.json()).error, 'string');
  const oversized = await fetch(`${base}/api/rooms`, { method: 'POST', body: 'x'.repeat(65537) });
  assert.equal(oversized.status, 413);
  assert.equal((await request('/api/rooms', undefined, 'PUT')).status, 405);
  assert.equal((await request('/api/rooms/NOPE00/join', { name: '访客' })).status, 404);
  assert.equal((await request('/api/nothing')).status, 404);
  assert.equal((await request('/package.json')).status, 404);
  assert.equal((await request('/src/server.mjs')).status, 404);
  const maps = await fetch(`${base}/shared/maps.mjs`);
  assert.equal(maps.status, 200);
  assert.match(maps.headers.get('content-type'), /javascript/);
  assert.match(await maps.text(), /MAP_TILES/);
});

test('only the six local realistic illustrations are served, with no retired theme files', async t => {
  const { base } = await startServer(t);
  for (const name of ['calligraphy', 'rainhouse', 'witnesses', 'manor', 'desk', 'evidence']) {
    const url = base + '/' + name + '.webp';
    const head = await fetch(url, { method: 'HEAD' });
    assert.equal(head.status, 200, name);
    assert.equal(head.headers.get('content-type'), 'image/webp');
    assert.match(head.headers.get('cache-control'), /max-age=\d+/);
    assert.equal((await head.arrayBuffer()).byteLength, 0);
    const response = await fetch(url);
    assert.equal(response.status, 200);
    const data = Buffer.from(await response.arrayBuffer());
    assert.equal(data.length, Number(head.headers.get('content-length')));
    assert.deepEqual(data, await readFile(new URL('../public/' + name + '.webp', import.meta.url)));
  }
  for (const name of ['wordmark', 'moonlit', 'companions', 'playrooms', 'garden', 'charms', 'gear', 'unlisted']) {
    assert.equal((await fetch(base + '/' + name + '.webp')).status, 404);
  }
  assert.equal((await fetch(base + '/public/evidence.webp')).status, 404);
  assert.equal((await fetch(base + '/api/health')).headers.get('cache-control'), 'no-store');
});
