'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createAudit, filterEntries, PART_SIZE } = require('../lib/audit');

const DAY = 86400000, NOW = Date.parse('2026-12-23T10:00:00Z');

function setup(assets = [], options = {}) {
    const docs = new Map(), state = { now: NOW, days: 365, fail: 0, writes: 0, errors: 0 };
    const audit = createAudit({
        dbGet: async (id) => docs.has(id) ? structuredClone(docs.get(id)) : null,
        dbSet: async (doc) => { if (state.fail > 0) { state.fail--; throw new Error('database is offline'); } state.writes++; docs.set(doc._id, structuredClone(doc)); },
        dbRemove: async (id) => { docs.delete(id); },
        dbAll: async () => structuredClone(assets), retention: async () => state.days, log: () => { state.errors++; }, now: () => state.now, ...options
    });
    return { audit, docs, state, assets };
}
const entry = (at, details, extra) => ({ at, actor: 'user//sam', action: 'asset.updated', details, assetId: 'inventoryasset//1', name: 'PC-1', serial: 'SN-1', ...extra });
const record = (id, times) => ({ _id: `inventoryasset//${id}`, name: `PC-${id}`, identity: { serial: `SN-${id}` }, history: times.map((at, index) => ({ at, actor: 'system', action: 'node.linked', details: `${id}-${index}` })) });

test('existing history of every record is added once, in date order, with its original dates', async () => {
    const { audit, docs, state } = setup([record('a', [NOW - 3 * DAY, NOW - DAY]), record('b', [NOW - 2 * DAY, NOW - 400 * DAY])]);
    audit.add('', [entry(NOW - 10, 'new')]);
    const list = await audit.read('');
    assert.deepEqual(list.map((item) => item.details), ['new', 'a-1', 'b-0', 'a-0'], 'newest first; older than the retention period is left out');
    assert.equal(list[1].at, NOW - DAY); assert.equal(list[1].name, 'PC-a'); assert.equal(list[1].serial, 'SN-a');
    const writes = state.writes;
    await audit.ready(''); await audit.read('');
    assert.equal(state.writes, writes, 'not added again');
    // An import that was interrupted runs again without listing anything twice.
    docs.delete('inventoryauditstate/');
    const again = setup([record('a', [NOW - 3 * DAY, NOW - DAY]), record('b', [NOW - 2 * DAY])]);
    for (const [id, doc] of docs) again.docs.set(id, doc);
    assert.deepEqual((await again.audit.read('')).map((item) => item.details), ['new', 'a-1', 'b-0', 'a-0']);
});

test('entries written during a database error are kept and written later', async () => {
    const { audit, state } = setup();
    await audit.ready('');
    state.fail = 1;
    audit.add('', [entry(NOW - 5, 'first')]);
    await audit.flush('');
    assert.equal(state.errors, 1);
    audit.add('', [entry(NOW - 4, 'second')]);
    assert.deepEqual((await audit.read('')).map((item) => item.details), ['second', 'first']);
});

test('large days are split, bursts are combined and a restart continues the same day', async () => {
    const { audit, docs, state } = setup();
    await audit.ready('');
    const before = state.writes;
    for (let index = 0; index < PART_SIZE + 500; index++) audit.add('', [entry(NOW - 60000 + index, `e${index}`)]);
    assert.equal((await audit.read('')).length, PART_SIZE + 500);
    assert.ok(state.writes - before <= 4, `writes: ${state.writes - before}`);
    assert.equal(docs.get('inventoryaudit//2026-12-23/n0').entries.length, PART_SIZE);
    const restarted = setup();
    for (const [id, doc] of docs) restarted.docs.set(id, doc);
    restarted.audit.add('', [entry(NOW - 1, 'after restart')]);
    const list = await restarted.audit.read('');
    assert.equal(list.length, PART_SIZE + 501); assert.equal(list[0].details, 'after restart');
});

test('old entries are deleted after the retention period, or never', async () => {
    const { audit, docs, state } = setup([record('a', [NOW - 100 * DAY, NOW - 95 * DAY, NOW - 5 * DAY])]);
    await audit.ready('');
    state.days = 0; await audit.purge('');
    assert.equal((await audit.read('')).length, 3);
    state.days = 90; await audit.purge('');
    state.days = 0;
    assert.deepEqual((await audit.read('')).map((item) => item.details), ['a-2']);
    assert.equal([...docs.keys()].filter((id) => id.startsWith('inventoryaudit/')).length, 1);
});

test('date range and filters', async () => {
    const { audit } = setup();
    audit.add('', [entry(NOW - 40 * DAY, 'old'), entry(NOW - DAY, 'Location: empty \u2192 Lab'), entry(NOW - 100, 'x', { actor: 'agent', action: 'assignment.auto' }), entry(NOW - 50, 'y', { actor: 'user//kim', action: 'asset.deleted', name: 'OLD-PC' })]);
    const all = await audit.read('');
    assert.equal(all.length, 3, 'the log starts on the day it was created');
    assert.equal((await audit.read('', NOW - 1000, 0)).length, 2);
    const count = (filter) => filterEntries(all, filter).length;
    assert.deepEqual([count({}), count({ by: 'users' }), count({ by: 'automatic' }), count({ by: 'user//kim' }), count({ group: 'records' }), count({ group: 'constructor' })], [3, 2, 1, 1, 1, 3]);
    assert.deepEqual([count({ search: 'lab' }), count({ search: 'old-pc' }), count({ search: 'KIM' }), count({ search: 'sn-1' }), count({ search: 'nothing' })], [1, 1, 1, 3, 0]);
});
