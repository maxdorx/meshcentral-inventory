'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const email = require('../lib/email');

const DAY = 86400000, START = Date.parse('2026-12-14T08:00:00Z');
const repair = (id, since, extra) => Object.assign({ _id: `inventoryasset//${id}`, type: 'inventoryasset', domain: '', assetKind: 'workstation', source: 'manual', recordState: 'Active', name: id, status: 'In Repair', repairSince: since, identity: { serial: `SN-${id}` }, manualHardware: { manufacturer: 'Dell Inc.', model: 'Latitude 5420' }, assignment: { assignees: [] }, history: [] }, extra);

// The plugin with a database in memory, a mail server and a clock that the test moves.
async function server(assets, options = {}) {
    const store = new Map(assets.map((asset) => [asset._id, asset])), mails = [], copy = (value) => JSON.parse(JSON.stringify(value)), timers = [], context = { mails, store, fail: '', now: START };
    const db = {
        Get: (id, done) => done(null, store.has(id) ? [copy(store.get(id))] : []), Set: (doc, done) => { store.set(doc._id, copy(doc)); done(null); }, Remove: (id, done) => { store.delete(id); done(null); },
        GetAll: (done) => done(null, [...store.values()].map(copy)),
        GetAllTypeNoTypeField: (type, domain, done) => done(null, [...store.values()].filter((doc) => doc.type === type && doc.domain === domain).map((doc) => { const result = copy(doc); delete result.type; return result; }))
    };
    const mailserver = options.noMail ? null : { config: { smtp: { from: 'mesh@example.com' } }, smtpServer: { sendMail: async (mail) => { if (context.fail) throw new Error(context.fail); mails.push(mail); return { rejected: context.rejected || [] }; } } };
    const handler = { parent: { db, webserver: { meshes: {}, wsagents: {} }, config: { domains: { '': {} } }, mailserver }, registerPermissions() {}, getAccessPermissions: async () => (name) => name === '_ALL_' ? [] : options.rights ? options.rights.includes(name) : true };
    const realInterval = global.setInterval, realTimeout = global.setTimeout, realNow = Date.now;
    Date.now = () => context.now;
    global.setInterval = (work, time) => { timers.push([work, time]); return {}; };
    global.setTimeout = () => ({});
    const plugin = require('../inventory').inventory(handler);
    plugin.server_startup();
    global.setInterval = realInterval; global.setTimeout = realTimeout;
    context.restore = () => { Date.now = realNow; };
    context.tick = async () => { timers.filter((timer) => timer[1] === 60000).forEach((timer) => timer[0]()); for (let i = 0; i < 40; i++) await new Promise(setImmediate); };
    context.ask = (pluginaction, payload) => new Promise((resolve) => plugin.serveraction({ requestId: '1', pluginaction, ...payload }, { domain: { id: '' }, user: { _id: 'user//admin', name: 'admin', domain: '', siteadmin: 0xFFFFFFFF }, ws: { send: (message) => resolve(JSON.parse(message)) } }));
    context.audit = async () => (await context.ask('audit-list', { limit: 200 })).result.entries;
    return context;
}
const CONFIG = { enabled: true, days: 5, time: '09:00', timeZone: 'UTC', to: 'it@example.com, helpdesk@example.com', cc: '', escalate: true, escalateDays: 5, escalateTo: 'manager@example.com', repeat: false };

test('each workstation gets one first email and one escalation, on its own days', async () => {
    const s = await server([repair('A', START), repair('B', START + DAY), repair('C', START)]), log = [];
    try {
        assert.equal((await s.ask('email-save', { config: CONFIG })).ok, true);
        for (let day = 0; day <= 20; day++) {
            for (const time of ['08:30', '09:00', '09:01', '15:00']) {
                s.now = START + day * DAY - 8 * 3600000 + Number(time.slice(0, 2)) * 3600000 + Number(time.slice(3)) * 60000;
                if (day === 7) s.store.get('inventoryasset//C').status = 'Assigned';
                const before = s.mails.length;
                await s.tick();
                s.mails.slice(before).forEach((mail) => log.push(`day ${day} ${time} ${mail.subject} cc ${mail.cc || '-'}`));
            }
        }
        assert.deepEqual(log, [
            'day 5 09:00 2 devices have been in repair for 5 days cc -',
            'day 6 09:00 1 device has been in repair for 5 days cc -',
            'day 10 09:00 Escalation: 1 device has been in repair for 10 days cc manager@example.com',
            'day 11 09:00 Escalation: 1 device has been in repair for 10 days cc manager@example.com'
        ]);
        assert.deepEqual(s.mails[0].to, ['it@example.com', 'helpdesk@example.com']);
        assert.match(s.mails[2].text, /We already sent an email about this device on Dec 19, 2026/);
        const entries = (await s.audit()).filter((entry) => entry.action === 'email.sent');
        assert.equal(entries.length, 4);
        const view = await s.ask('email-view', { emailId: entries[3].emailId });
        assert.equal(view.result.subject, '2 devices have been in repair for 5 days');
    } finally { s.restore(); }
});

test('repeat sends the escalation again until the workstation is back, and a new repair starts again', async () => {
    const s = await server([repair('A', START)]);
    try {
        await s.ask('email-save', { config: { ...CONFIG, repeat: true } });
        for (let day = 0; day <= 21; day++) { s.now = START + day * DAY + 3600000; await s.tick(); }
        assert.deepEqual(s.mails.map((mail) => mail.subject.replace(/.* for /, '')), ['5 days', '10 days', '15 days', '20 days']);
        const edit = (status) => s.ask('update', { assetId: 'inventoryasset//A', changes: { status, name: 'A' } });
        assert.equal((await edit('Available')).ok, true);
        assert.equal(s.store.get('inventoryasset//A').repairSince, undefined);
        s.now += 2 * DAY; await edit('In Repair');
        assert.equal(s.store.get('inventoryasset//A').repairSince, s.now);
        const again = s.now;
        for (let day = 0; day <= 5; day++) { s.now = again + day * DAY; await s.tick(); }
        assert.equal(s.mails.length, 5);
        assert.equal(s.mails[4].subject, '1 device has been in repair for 5 days');
    } finally { s.restore(); }
});

test('a failed email is tried again without repeating what was already sent', async () => {
    const s = await server([repair('A', START - 5 * DAY)]);
    try {
        await s.ask('email-save', { config: CONFIG });
        s.now = START + 3600000; s.fail = 'Invalid login'; await s.tick(); await s.tick();
        assert.equal((await s.audit()).filter((entry) => entry.action === 'email.failed').length, 1);
        assert.match((await s.ask('email-get', {})).result.error, /did not accept the email: Invalid login/);
        s.now += 31 * 60000; await s.tick(); assert.equal((await s.audit()).filter((entry) => entry.action === 'email.failed').length, 1);
        s.fail = ''; await s.tick(); assert.equal(s.mails.length, 0, 'waits 30 minutes');
        s.now += 31 * 60000; await s.tick(); s.now += 31 * 60000; await s.tick();
        assert.equal(s.mails.length, 1); assert.equal((await s.ask('email-get', {})).result.error, '');
    } finally { s.restore(); }
});

test('a workstation that is over the limit gets the first email, not both at once', async () => {
    const s = await server([repair('Old', START - 30 * DAY), repair('Unknown', undefined), repair('Archived', START - 30 * DAY, { recordState: 'Archived' }), repair('Mouse', START - 30 * DAY, { assetKind: 'peripheral' })]);
    try {
        await s.ask('email-save', { config: CONFIG });
        for (let day = 0; day <= 5; day++) { s.now = START + day * DAY + 3600000; await s.tick(); }
        assert.deepEqual(s.mails.map((mail) => mail.subject), ['1 device has been in repair for 30 days', '1 device has been in repair for 5 days', 'Escalation: 1 device has been in repair for 35 days']);
    } finally { s.restore(); }
});

test('saving after the time of day waits until tomorrow, and other settings are kept', async () => {
    const s = await server([repair('A', START - 9 * DAY)]);
    try {
        await s.ask('settings-update', { settings: { mode: 'custom', days: 12, auditDays: 90, ignoredUsers: ['svc'] } });
        s.now = START + 4 * 3600000; await s.ask('email-save', { config: CONFIG }); await s.tick(); assert.equal(s.mails.length, 0);
        const saved = s.store.get('inventorysettings/'); assert.equal(saved.days, 12); assert.equal(saved.auditDays, 90); assert.deepEqual(saved.ignoredUsers, ['svc']);
        await s.ask('settings-update', { settings: { mode: 'custom', days: 14, auditDays: 90 } }); assert.equal(s.store.get('inventorysettings/').email.enabled, true);
        s.now += DAY; await s.tick(); assert.equal(s.mails.length, 1);
    } finally { s.restore(); }
});

test('an email about selected workstations goes to every address and is saved', async () => {
    const s = await server([repair('A', START - 3 * DAY), repair('<b>B</b>', undefined, { status: 'Assigned' })]);
    try {
        const ids = [...s.store.keys()], send = (extra) => s.ask('email-send', { assetIds: ids, to: 'a@example.com; b@example.com', cc: 'A@example.com, c@example.com', note: 'Line 1\nLine <2>', subject: 'For\r\nBcc: x', ...extra });
        s.rejected = ['b@example.com'];
        const sent = await send();
        assert.deepEqual([sent.result.to, sent.result.cc, sent.result.rejected], [['a@example.com', 'b@example.com'], ['c@example.com'], ['b@example.com']]);
        const mail = s.mails[0];
        assert.equal(mail.subject, 'For Bcc: x'); assert.match(mail.html, /&lt;b&gt;B&lt;\/b&gt;/); assert.match(mail.html, /Line 1<br>Line &lt;2&gt;/); assert.doesNotMatch(mail.html, /<b>B<\/b>|<a |id="/);
        assert.match(mail.html, />Status</); assert.match((await s.audit())[0].details, /Not accepted: b@example\.com; Devices: /);
        for (const [extra, message] of [[{ to: '' }, /at least one address/], [{ to: 'nobody' }, /not a valid email address/], [{ to: 'a@example.com>\r\nBcc:x@example.com' }, /not a valid/], [{ assetIds: [] }, /Select at least one/], [{ assetIds: ['inventoryasset//none'] }, /no longer exist/]]) assert.match((await send(extra)).error, message);
        assert.equal(s.mails.length, 1);
    } finally { s.restore(); }
});

test('email needs Manage inventory and a mail server', async () => {
    const viewer = await server([repair('A', START)], { rights: ['can_view', 'can_sync'] });
    try { for (const action of ['email-get', 'email-save', 'email-view', 'email-example', 'email-test', 'email-compose', 'email-send']) assert.equal((await viewer.ask(action, { config: CONFIG, assetIds: ['inventoryasset//A'], to: 'a@example.com' })).error, 'Permission denied.', action); } finally { viewer.restore(); }
    const none = await server([repair('A', START)], { noMail: true });
    try {
        assert.equal((await none.ask('list', {})).result.capabilities.canEmail, false);
        assert.match((await none.ask('email-save', { config: CONFIG })).error, /No mail server/);
        assert.match((await none.ask('email-send', { assetIds: ['inventoryasset//A'], to: 'a@example.com' })).error, /No mail server/);
    } finally { none.restore(); }
});

test('the start of a repair comes from the history of older records', () => {
    const at = (time, details, action = 'lifecycle.changed') => ({ at: time, action, details });
    const start = (history, extra) => email.repairStart({ status: 'In Repair', history, ...extra });
    assert.equal(start([at(1, 'Status: Assigned → In Repair'), at(2, 'Status: In Repair → Available'), at(3, 'Status: Available → In Repair; Location: A → B'), at(4, 'Location: B → C', 'asset.updated')]), 3);
    assert.equal(start([at(7, 'Created manual workstation inventory record', 'workstation.created')]), 7);
    assert.equal(start([at(4, 'Location: B → C', 'asset.updated')]), null);
    assert.equal(start([], { repairSince: 9 }), 9); assert.equal(email.repairStart({ status: 'Assigned', repairSince: 9 }), null);
});

test('days are calendar days in the time zone of the settings', () => {
    assert.equal(email.daysBetween(Date.parse('2026-12-18T20:30:00Z'), Date.parse('2026-12-23T04:00:00Z'), 'Asia/Karachi'), 4);
    assert.equal(email.daysBetween(Date.parse('2026-12-18T20:30:00Z'), Date.parse('2026-12-23T04:00:00Z'), 'UTC'), 5);
    assert.equal(email.daysBetween(Date.parse('2026-03-28T12:00:00Z'), Date.parse('2026-03-30T12:00:00Z'), 'Europe/Berlin'), 2);
    assert.throws(() => email.normalizeConfig({ ...CONFIG, to: '' }), /at least one address/); assert.throws(() => email.normalizeConfig({ ...CONFIG, days: 0 }), /1 to 365/); assert.throws(() => email.normalizeConfig({ ...CONFIG, time: '25:00' }), /time to send/);
    assert.equal(email.savedConfig({ days: 'x' }).enabled, false);
});

test('repair start is read from older history entries and corrects a later saved time', () => {
    const DAY = 86400000, entry = (at, details, action) => ({ at, action: action || 'lifecycle.changed', details });
    const start = (history, repairSince) => email.repairStart({ status: 'In Repair', history, repairSince });
    assert.equal(start([entry(DAY, 'Assigned \u2192 In Repair')]), DAY);
    assert.equal(start([entry(DAY, 'Available \u2192 In Repair'), entry(2 * DAY, 'Updated manual inventory fields', 'asset.updated')], 9 * DAY), DAY);
    assert.equal(start([entry(DAY, 'Status: Assigned \u2192 In Repair; Office: A \u2192 B')], 9 * DAY), DAY);
    // The saved time stays when it belongs to the same change or to a later repair.
    assert.equal(start([entry(DAY, 'Status: Assigned \u2192 In Repair')], DAY + 50), DAY + 50);
    assert.equal(start([entry(DAY, 'Assigned \u2192 In Repair'), entry(2 * DAY, 'In Repair \u2192 Available')], 9 * DAY), 9 * DAY);
    // Text in other fields is not a status change.
    assert.equal(start([entry(DAY, 'Office: Store \u2192 In Repair', 'workstation.updated')], 9 * DAY), 9 * DAY);
});

const peripheral = (id, since, extra) => repair(id, since, { assetKind: 'peripheral', peripheral: { type: 'Monitor', manufacturer: 'Dell', model: 'P2422H' }, ...extra });

test('peripherals are only in the repair emails when they are switched on', async () => {
    const s = await server([repair('A', START), peripheral('SCREEN', START)]), at = (day) => { s.now = START + day * DAY + 3600000; return s.tick(); };
    try {
        assert.equal(email.savedConfig({ ...CONFIG }).peripherals, false);
        await s.ask('email-save', { config: CONFIG });
        await at(5);
        assert.equal(s.mails.length, 1);
        assert.doesNotMatch(s.mails[0].text, /SCREEN|Type:/);
        assert.equal((await s.ask('email-save', { config: { ...CONFIG, peripherals: true } })).result.config.peripherals, true);
        assert.ok((await s.audit()).some((entry) => /Peripherals included: off \u2192 on/.test(entry.details)));
        await at(6);
        assert.equal(s.mails.length, 2);
        assert.match(s.mails[1].text, /Name: SCREEN\nType: Monitor\nSerial number: SN-SCREEN\nModel: Dell P2422H/);
        assert.doesNotMatch(s.mails[1].text, /Name: A\n/);
        // Off and on again does not repeat the first email. The escalation follows its own days.
        await s.ask('email-save', { config: CONFIG }); await at(7);
        await s.ask('email-save', { config: { ...CONFIG, peripherals: true } }); await at(8);
        assert.equal(s.mails.length, 2);
        await at(10); await at(11);
        assert.deepEqual(s.mails.slice(2).map((mail) => /SCREEN/.test(mail.text)), [false, true]);
    } finally { s.restore(); }
});

test('an email about selected devices can have peripherals', async () => {
    const s = await server([repair('A', START), peripheral('SCREEN', START, { status: 'Available', repairSince: undefined })]);
    try {
        const sent = await s.ask('email-send', { assetIds: ['inventoryasset//A', 'inventoryasset//SCREEN'], to: 'it@example.com', cc: '', timeZone: 'UTC' });
        assert.equal(sent.ok, true);
        assert.match(s.mails[0].text, /Name: A\nType: Workstation/);
        assert.match(s.mails[0].text, /Name: SCREEN\nType: Monitor/);
        await s.ask('email-send', { assetIds: ['inventoryasset//A'], to: 'it@example.com', cc: '', timeZone: 'UTC' });
        assert.doesNotMatch(s.mails[1].text, /Type:/);
    } finally { s.restore(); }
    assert.equal(email.repairStart({ status: 'In Repair', history: [{ at: 7, action: 'peripheral.created', details: '' }] }), 7);
});

test('the time to send follows the selected time zone', async () => {
    const s = await server([repair('A', START)]);
    try {
        await s.ask('email-save', { config: { ...CONFIG, timeZone: 'Asia/Dubai' } });
        s.now = Date.parse('2026-12-19T04:59:00Z'); await s.tick();
        assert.equal(s.mails.length, 0);
        // A later zone moves the time, and the change is in the audit log.
        assert.equal((await s.ask('email-save', { config: { ...CONFIG, timeZone: 'UTC' } })).ok, true);
        assert.ok((await s.audit()).some((entry) => /Time zone: Asia\/Dubai \u2192 UTC/.test(entry.details)));
        s.now = Date.parse('2026-12-19T05:01:00Z'); await s.tick();
        assert.equal(s.mails.length, 0);
        s.now = Date.parse('2026-12-19T09:00:00Z'); await s.tick();
        assert.equal(s.mails.length, 1);
    } finally { s.restore(); }
});

test('the start of a repair can be edited, and the emails follow it', async () => {
    const entry = (at) => [{ at, action: 'lifecycle.changed', details: 'Assigned \u2192 In Repair' }];
    const automatic = (id, extra) => repair(id, START, { source: 'automatic', manualHardware: undefined, history: entry(START), manual: {}, ...extra });
    const s = await server([automatic('A'), automatic('B'), peripheral('SCREEN', START, { manual: {}, identity: { serial: '' } })]), id = (name) => `inventoryasset//${name}`;
    const edit = (name, repairDate, changes) => s.ask('update', { assetId: id(name), changes: { ...changes, repairDate }, timeZone: 'Asia/Dubai' });
    const start = (name) => new Date(email.repairStart(s.store.get(id(name)))).toISOString().slice(0, 10), at = (day) => { s.now = START + day * DAY + 3600000; return s.tick(); };
    try {
        await s.ask('email-save', { config: { ...CONFIG, peripherals: true } });
        s.now = START + DAY;
        // Earlier: the first email is due at the next check.
        assert.equal((await edit('A', '2026-12-01')).ok, true);
        assert.equal(start('A'), '2026-12-01');
        assert.equal((await edit('SCREEN', '2026-12-10')).ok, true);
        assert.equal(start('SCREEN'), '2026-12-10');
        await at(1);
        assert.equal(s.mails.length, 1);
        assert.match(s.mails[0].text, /Name: A\n/); assert.match(s.mails[0].text, /Name: SCREEN\n/); assert.doesNotMatch(s.mails[0].text, /Name: B\n/);
        assert.ok((await s.audit()).some((item) => /In repair since: 2026-12-14 \u2192 2026-12-01/.test(item.details)));
        // A second edit does not repeat the email, and the escalation keeps its day.
        await edit('A', '2026-12-05'); await at(2);
        assert.equal(s.mails.length, 1);
        // Later than the history entry: the entered date counts.
        s.now = START + 3 * DAY; await edit('B', '2026-12-16'); assert.equal(start('B'), '2026-12-16');
        await at(5); assert.equal(s.mails.length, 1);
        await at(6); assert.deepEqual(s.mails.slice(1).map((mail) => [/Escalation/.test(mail.subject), /Name: A\n/.test(mail.text), /Name: B\n/.test(mail.text)]), [[true, true, false]]);
        await at(7); assert.match(s.mails[2].text, /Name: B\n/);
        // The same day is no change. Wrong dates are refused and nothing is saved.
        assert.equal((await edit('B', '2026-12-16')).result.unchanged, true);
        for (const bad of ['', '2026-12-31', '0002-12-01', 'x']) assert.equal((await edit('B', bad, { location: 'Shelf' })).ok, false);
        assert.equal(s.store.get(id('B')).manual.location, undefined);
        // Status and date in one save, and a new repair starts without the old date.
        await s.ask('update', { assetId: id('B'), changes: { status: 'Available' } });
        assert.equal(s.store.get(id('B')).repairSince, undefined); assert.equal(s.store.get(id('B')).repairDateEntered, undefined);
        await edit('B', '2026-12-18', { status: 'In Repair' }); assert.equal(start('B'), '2026-12-18');
        await s.ask('update', { assetId: id('B'), changes: { status: 'Available' } });
        await s.ask('update', { assetId: id('B'), changes: { status: 'In Repair' } }); assert.equal(s.store.get(id('B')).repairSince, s.now);
    } finally { s.restore(); }
});
