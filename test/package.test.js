'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');

const root = path.resolve(__dirname, '..');

function runRescan(plugin, requestId) {
    const session = {
        domain: { id: '' },
        user: { _id: 'user//admin', domain: '', siteadmin: 0xFFFFFFFF },
        ws: { send(message) { session.response(JSON.parse(message)); } }
    };
    return new Promise((resolve) => {
        session.response = resolve;
        plugin.serveraction({ requestId: requestId || 'test-rescan', pluginaction: 'rescan' }, session);
    });
}

test('server plugin loads and registers the expected permissions', () => {
    let registered = null;
    const database = {
        Get() {}, Set() {}, Remove() {}, GetAllTypeNoTypeField() {}
    };
    const pluginHandler = {
        parent: { db: database, webserver: {}, config: { domains: { '': {} } } },
        registerPermissions(name, permissions) { registered = { name, permissions }; },
        getAccessPermissions() { return Promise.resolve(() => true); }
    };
    const plugin = require('../inventory').inventory(pluginHandler);
    assert.equal(registered.name, 'inventory');
    assert.deepEqual(Object.keys(registered.permissions), ['can_view', 'can_manage', 'can_sync']);
    assert.equal(typeof plugin.serveraction, 'function');
    assert.equal(typeof plugin.handleAdminReq, 'function');
    assert.equal(plugin.hook_agentCoreIsStable, undefined);
    assert.equal(plugin.hook_processAgentData, undefined);
    assert.ok(plugin.exports.includes('onDeviceRefreshEnd'));
    assert.ok(plugin.exports.includes('goPageStart'));
    assert.ok(plugin.exports.includes('setInventoryUrlMarker'));
    assert.ok(plugin.exports.includes('setInventoryHeading'));
    assert.ok(plugin.exports.includes('setInventorySelected'));
    assert.ok(plugin.exports.includes('setInventoryHostChrome'));
    assert.ok(plugin.exports.includes('inventoryBack'));
    assert.ok(!plugin.exports.includes('enforceModernUI'));
    assert.ok(plugin.exports.includes('trackPluginFrame'));
});

test('manual deletion is allowed only after the MeshCentral node is confirmed missing', async () => {
    const assetId = 'inventoryasset//missing-node-asset';
    let removed = null;
    let asset = {
        _id: assetId, type: 'inventoryasset', domain: '', nodeid: 'node//deleted-device',
        meshid: 'mesh//group-1', automatic: { nodeExists: false }
    };
    const database = {
        Get(id, callback) { callback(null, id === assetId ? [asset] : []); },
        Set(document, callback) { callback(null); },
        Remove(id, callback) { removed = id; callback(null); },
        GetAllTypeNoTypeField(type, domain, callback) { callback(null, []); }
    };
    const pluginHandler = {
        parent: { db: database, webserver: {}, config: { domains: { '': {} } } },
        registerPermissions() {},
        getAccessPermissions() { return Promise.resolve(() => true); }
    };
    const plugin = require('../inventory').inventory(pluginHandler);
    const session = {
        domain: { id: '' },
        user: { _id: 'user//admin', domain: '', siteadmin: 0xFFFFFFFF },
        ws: { send(message) { session.response(JSON.parse(message)); } }
    };
    const invoke = (command) => new Promise((resolve) => {
        session.response = resolve;
        plugin.serveraction(Object.assign({ requestId: 'delete-test' }, command), session);
    });

    let response = await invoke({ pluginaction: 'delete', assetId, confirm: true });
    assert.equal(response.ok, true);
    assert.equal(response.result.kind, 'deleted');
    assert.equal(removed, assetId);

    removed = null;
    asset = Object.assign({}, asset, { automatic: { nodeExists: true } });
    response = await invoke({ pluginaction: 'delete', assetId, confirm: true });
    assert.equal(response.ok, false);
    assert.match(response.error, /only be deleted after/i);
    assert.equal(removed, null);
});

test('opening a retained workstation without a mesh never asks MeshCentral to resolve its missing node', async () => {
    const assetId = 'inventoryasset//retained-node-asset';
    const asset = {
        _id: assetId, type: 'inventoryasset', domain: '', source: 'automatic',
        nodeid: 'node//no-longer-present', name: 'RETAINED-PC',
        automatic: { nodeExists: false }, assignment: { assignees: [], pending: [] }
    };
    const permissionContexts = [];
    const database = {
        Get(id, callback) { callback(null, id === assetId ? [asset] : []); },
        Set() {}, Remove() {}, GetAllTypeNoTypeField(type, domain, callback) { callback(null, []); }
    };
    const pluginHandler = {
        parent: { db: database, webserver: {}, config: { domains: { '': {} } } },
        registerPermissions() {},
        getAccessPermissions(name, user, context) {
            permissionContexts.push(context);
            if (context && context.nodeid && !context.meshid) throw new Error('unsafe missing-node lookup');
            return Promise.resolve(() => true);
        }
    };
    const plugin = require('../inventory').inventory(pluginHandler);
    const session = {
        domain: { id: '' }, user: { _id: 'user//admin', domain: '', siteadmin: 0xFFFFFFFF },
        ws: { send(message) { session.response(JSON.parse(message)); } }
    };
    const response = await new Promise((resolve) => {
        session.response = resolve;
        plugin.serveraction({ requestId: 'retained-get', pluginaction: 'get', assetId }, session);
    });

    assert.equal(response.ok, true);
    assert.equal(response.result.asset.name, 'RETAINED-PC');
    assert.deepEqual(permissionContexts, [{}]);
});

test('full synchronization accepts nodes in MeshCentral default domain', async () => {
    let savedAsset;
    const node = {
        _id: 'node//device-1', domain: '', meshid: 'mesh//group-1', name: 'DEMO-LAP-042',
        osdesc: 'Windows 11', users: ['EXAMPLE\\serviceaccount', 'EXAMPLE\\operator'], agent: { id: 4, ver: 125 }
    };
    const sysinfo = {
        _id: 'sinode//device-1', domain: '', type: 'sysinfo', time: Date.now(),
        hardware: { identifiers: { chassis_serial: 'SERIAL-042', product_uuid: '2e1efb37-4707-4a5f-861f-fbb8c30dc001' } }
    };
    const database = {
        Get(id, callback) {
            if (id === node._id) return callback(null, [node]);
            if (id === `si${node._id}`) return callback(null, [sysinfo]);
            if (id === 'inventorysettings/') return callback(null, [{ _id: id, type: 'inventorysettings', mode: 'meshcentral', days: 30, ignoredUsers: ['serviceaccount'] }]);
            callback(null, []);
        },
        GetAllTypeNoTypeField(type, domain, callback) {
            assert.equal(domain, '');
            if (type === 'node') return callback(null, [node]);
            if (type === 'sysinfo') return callback(null, [sysinfo]);
            if (type === 'inventoryasset') return callback(null, []);
            callback(null, []);
        },
        Set(document, callback) {
            if (document.type === 'inventoryasset') savedAsset = document;
            callback(null);
        }
    };
    const pluginHandler = {
        parent: {
            db: database,
            webserver: { meshes: { 'mesh//group-1': { name: 'Example Fleet' } }, wsagents: { [node._id]: {} } },
            config: { domains: { '': {} } }
        },
        registerPermissions() {},
        getAccessPermissions() { return Promise.resolve(() => true); }
    };
    const plugin = require('../inventory').inventory(pluginHandler);
    const response = await runRescan(plugin, 'default-domain-rescan');
    assert.equal(response.ok, true);
    assert.equal(savedAsset.domain, '');
    assert.equal(savedAsset.type, 'inventoryasset');
    assert.equal(savedAsset.name, 'DEMO-LAP-042');
    assert.deepEqual(savedAsset.assignment.assignees.map((user) => user.id), ['example\\operator']);
    assert.deepEqual(savedAsset.assignment.pending, []);
});

test('synchronization splits a node from a legacy placeholder-serial merge', async () => {
    const nodeId = 'node//device-b';
    const oldNodeId = 'node//device-a';
    const legacyAsset = {
        _id: 'inventoryasset//legacy', type: 'inventoryasset', domain: '',
        nodeid: oldNodeId, nodeids: [oldNodeId, nodeId], meshid: 'mesh//group-1', name: 'DEVICE-A',
        identity: { serial: 'OEM CHASSIS SERIAL NUMBER', uuid: '9805dbee-769e-744d-9e98-07300c922190' },
        automatic: {}, manual: {}, assignment: { assignees: [], pending: [], resolutions: [] }, history: []
    };
    const node = {
        _id: nodeId, domain: '', meshid: 'mesh//group-1', name: 'DEVICE-B',
        users: [], agent: { id: 4, ver: 125 }
    };
    const sysinfo = {
        _id: `si${nodeId}`, time: 1234,
        hardware: { identifiers: {
            chassis_serial: 'OEM Chassis Serial Number', bios_serial: 'BIOS-B',
            product_uuid: '081e37bf-d691-774b-86ce-a80af333132d'
        } }
    };
    const saved = [];
    const database = {
        Get(id, callback) {
            if (id === nodeId) return callback(null, [node]);
            if (id === `si${nodeId}`) return callback(null, [sysinfo]);
            callback(null, []);
        },
        GetAllTypeNoTypeField(type, domain, callback) {
            if (type === 'node') return callback(null, [node]);
            if (type === 'sysinfo') return callback(null, [sysinfo]);
            callback(null, type === 'inventoryasset' ? [legacyAsset] : []);
        },
        Set(document, callback) {
            saved.push(JSON.parse(JSON.stringify(document)));
            callback(null);
        }
    };
    const pluginHandler = {
        parent: { db: database, webserver: { meshes: {}, wsagents: {} }, config: { domains: { '': {} } } },
        registerPermissions() {},
        getAccessPermissions() { return Promise.resolve(() => true); }
    };
    const plugin = require('../inventory').inventory(pluginHandler);
    const response = await runRescan(plugin, 'legacy-split-rescan');
    assert.equal(response.ok, true);
    const repairedLegacy = saved.find((item) => item._id === legacyAsset._id);
    const newAsset = saved.find((item) => item.type === 'inventoryasset' && item._id !== legacyAsset._id);
    assert.deepEqual(repairedLegacy.nodeids, [oldNodeId]);
    assert.deepEqual(repairedLegacy.assignment.pending, []);
    assert.ok(repairedLegacy.history.some((item) => item.action === 'identity.merge-repaired'));
    assert.equal(newAsset.nodeid, nodeId);
    assert.equal(newAsset.identity.serial, 'BIOS-B');
    assert.equal(newAsset.identity.uuid, '081e37bf-d691-774b-86ce-a80af333132d');
});

test('legacy split never overwrites an existing asset whose id came from the reported UUID', async () => {
    const nodeId = 'node//device-b';
    const oldNodeId = 'node//device-a';
    const reportedUuid = '081e37bf-d691-774b-86ce-a80af333132d';
    const legacyIdHash = crypto.createHash('sha256').update(`\n${reportedUuid}`).digest('hex').substring(0, 32);
    const legacyAsset = {
        _id: `inventoryasset//${legacyIdHash}`, type: 'inventoryasset', domain: '',
        nodeid: oldNodeId, nodeids: [oldNodeId, nodeId], meshid: 'mesh//group-1', name: 'DEVICE-A',
        identity: { serial: 'OEM CHASSIS SERIAL NUMBER', uuid: '9805dbee-769e-744d-9e98-07300c922190' },
        automatic: {}, manual: {}, assignment: { assignees: [], pending: [], resolutions: [] }, history: []
    };
    const node = {
        _id: nodeId, domain: '', meshid: 'mesh//group-1', name: 'DEVICE-B',
        users: [], agent: { id: 4, ver: 125 }
    };
    const sysinfo = {
        _id: `si${nodeId}`, time: 1234,
        hardware: { identifiers: {
            chassis_serial: 'OEM Chassis Serial Number', bios_serial: 'BIOS-B', product_uuid: reportedUuid
        } }
    };
    const saved = [];
    const database = {
        Get(id, callback) {
            if (id === nodeId) return callback(null, [node]);
            if (id === `si${nodeId}`) return callback(null, [sysinfo]);
            callback(null, []);
        },
        GetAllTypeNoTypeField(type, domain, callback) {
            if (type === 'node') return callback(null, [node]);
            if (type === 'sysinfo') return callback(null, [sysinfo]);
            callback(null, type === 'inventoryasset' ? [legacyAsset] : []);
        },
        Set(document, callback) {
            saved.push(JSON.parse(JSON.stringify(document)));
            callback(null);
        }
    };
    const pluginHandler = {
        parent: { db: database, webserver: { meshes: {}, wsagents: {} }, config: { domains: { '': {} } } },
        registerPermissions() {},
        getAccessPermissions() { return Promise.resolve(() => true); }
    };
    const plugin = require('../inventory').inventory(pluginHandler);
    const response = await runRescan(plugin, 'collision-safe-split-rescan');
    assert.equal(response.ok, true);

    const repairedLegacy = saved.find((item) => item._id === legacyAsset._id);
    const newAsset = saved.find((item) => item.type === 'inventoryasset' && item._id !== legacyAsset._id);
    assert.ok(repairedLegacy, 'the original asset must still be saved under its original id');
    assert.ok(newAsset, 'the split hardware must receive a different id');
    assert.deepEqual(repairedLegacy.nodeids, [oldNodeId]);
    assert.equal(newAsset.identity.uuid, reportedUuid);
    assert.notEqual(newAsset._id, legacyAsset._id);
});

test('manual peripherals support creation, CSV preview validation, workstation links, and deletion', async () => {
    const workstation = {
        _id: 'inventoryasset//workstation-1', type: 'inventoryasset', domain: '', nodeid: 'node//device-1',
        nodeids: ['node//device-1'], meshid: 'mesh//group-1', name: 'DEMO-LAP-001',
        identity: { serial: 'PC-001', uuid: '11111111-1111-4111-8111-111111111111' },
        automatic: { nodeExists: true }, manual: { assetTag: 'PC-TAG-001' },
        assignment: { mode: 'unassigned', assignees: [], pending: [] }
    };
    const records = new Map([[workstation._id, workstation]]);
    const database = {
        Get(id, callback) { callback(null, records.has(id) ? [records.get(id)] : []); },
        GetAllTypeNoTypeField(type, domain, callback) { callback(null, Array.from(records.values()).filter((record) => record.type === type)); },
        Set(document, callback) { records.set(document._id, JSON.parse(JSON.stringify(document))); callback(null); },
        Remove(id, callback) { records.delete(id); callback(null); }
    };
    const pluginHandler = {
        parent: { db: database, webserver: {}, config: { domains: { '': {} } } },
        registerPermissions() {}, getAccessPermissions() { return Promise.resolve(() => true); }
    };
    const plugin = require('../inventory').inventory(pluginHandler);
    const session = {
        domain: { id: '' }, user: { _id: 'user//admin', domain: '', siteadmin: 0xFFFFFFFF },
        ws: { send(message) { session.response(JSON.parse(message)); } }
    };
    let requestId = 0;
    const invoke = (command) => new Promise((resolve) => {
        session.response = resolve;
        plugin.serveraction(Object.assign({ requestId: `peripheral-test-${++requestId}` }, command), session);
    });

    const createdResponse = await invoke({ pluginaction: 'peripheral-create', peripheral: {
        type: 'mouse', name: 'Reception mouse', serial: 'MOUSE-001', asset_tag: 'PER-001',
        assigned_user: 'reception@example.com', linked_workstation: 'DEMO-LAP-001', status: 'Assigned'
    } });
    assert.equal(createdResponse.ok, true);
    const created = createdResponse.result.assets[0];
    assert.equal(created.assetKind, 'peripheral');
    assert.equal(created.links.workstationAssetId, workstation._id);
    assert.equal(created.assignment.assignees[0].id, 'reception@example.com');
    const backupId = created.id.replace('inventoryasset/', 'inventoryassetbackup/');
    assert.equal(records.get(backupId).assetId, created.id);
    assert.equal(records.get(backupId).asset.assetKind, 'peripheral');

    const preview = await invoke({ pluginaction: 'peripheral-preview', rows: [
        { rowNumber: 2, type: 'Keyboard', serial: 'KEY-001', asset_tag: 'PER-002', linked_workstation: 'PC-001' },
        { rowNumber: 3, type: 'Monitor', serial: 'KEY-001', asset_tag: 'PER-002' },
        { rowNumber: 4, type: 'Printer', linked_workstation: 'DOES-NOT-EXIST' }
    ] });
    assert.equal(preview.ok, true);
    assert.deepEqual(preview.result.rows[0].errors, []);
    assert.ok(preview.result.rows[1].errors.some((error) => error.includes('Serial number already')));
    assert.ok(preview.result.rows[1].errors.some((error) => error.includes('Asset tag already')));
    assert.ok(preview.result.rows[2].errors.some((error) => error.includes('Type must be')));
    assert.ok(preview.result.rows[2].errors.some((error) => error.includes('was not found')));

    const deleted = await invoke({ pluginaction: 'delete', assetId: created.id, confirm: true });
    assert.equal(deleted.ok, true);
    assert.equal(records.has(created.id), false);
    assert.equal(records.has(backupId), false);
    const rescanned = await invoke({ pluginaction: 'rescan' });
    assert.equal(rescanned.ok, true);
    assert.equal(records.has(created.id), false, 'confirmed deletion must not be restored');
});

test('full synchronization never merges a workstation into a manual peripheral with the same serial', async () => {
    const node = { _id: 'node//device-2', domain: '', meshid: 'mesh//group-1', name: 'DEMO-LAP-002', users: [], agent: { id: 4, ver: 125 } };
    const sysinfo = {
        _id: `si${node._id}`, time: 1000,
        hardware: { identifiers: { chassis_serial: 'SHARED-SERIAL', product_uuid: '22222222-2222-4222-8222-222222222222' } }
    };
    const peripheral = {
        _id: 'inventoryasset//peripheral-1', type: 'inventoryasset', domain: '', assetKind: 'peripheral', source: 'manual',
        name: 'Tagged mouse', identity: { serial: 'SHARED-SERIAL', uuid: '' }, nodeid: '', nodeids: [],
        peripheral: { type: 'Mouse' }, automatic: {}, manual: {},
        assignment: { mode: 'unassigned', assignees: [], pending: [] }, history: []
    };
    const records = new Map([[peripheral._id, peripheral]]);
    const database = {
        Get(id, callback) {
            if (id === node._id) return callback(null, [node]);
            if (id === `si${node._id}`) return callback(null, [sysinfo]);
            callback(null, records.has(id) ? [records.get(id)] : []);
        },
        GetAllTypeNoTypeField(type, domain, callback) {
            if (type === 'node') return callback(null, [node]);
            if (type === 'sysinfo') return callback(null, [sysinfo]);
            callback(null, Array.from(records.values()).filter((record) => record.type === type));
        },
        Set(document, callback) {
            records.set(document._id, JSON.parse(JSON.stringify(document)));
            callback(null);
        }
    };
    const pluginHandler = {
        parent: { db: database, webserver: { meshes: {}, wsagents: {} }, config: { domains: { '': {} } } },
        registerPermissions() {}, getAccessPermissions() { return Promise.resolve(() => true); }
    };
    const plugin = require('../inventory').inventory(pluginHandler);
    const response = await runRescan(plugin, 'peripheral-collision-rescan');
    assert.equal(response.ok, true);
    assert.equal(Array.from(records.values()).filter((record) => record.type === 'inventoryasset').length, 2);
    assert.equal(records.get(peripheral._id).nodeid, '');
    const workstation = Array.from(records.values()).find((asset) => asset.type === 'inventoryasset' && asset.assetKind !== 'peripheral');
    assert.equal(workstation.nodeid, node._id);
    assert.equal(workstation.identity.serial, 'SHARED-SERIAL');
});

test('manual workstation creation blocks identifiers already used by automatic inventory', async () => {
    const automatic = {
        _id: 'inventoryasset//automatic-1', type: 'inventoryasset', domain: '', assetKind: 'workstation', source: 'automatic',
        name: 'DEMO-LAP-010', identity: { serial: 'SERIAL-010', uuid: '10101010-1010-4010-8010-101010101010' },
        nodeid: 'node//device-10', nodeids: ['node//device-10'], meshid: 'mesh//group-1',
        automatic: { assetTagReported: 'TAG-010', nodeExists: true }, manual: { assetTag: '' },
        assignment: { mode: 'unassigned', assignees: [], pending: [] }, history: []
    };
    const records = new Map([[automatic._id, automatic]]);
    const database = {
        Get(id, callback) { callback(null, records.has(id) ? [records.get(id)] : []); },
        GetAllTypeNoTypeField(type, domain, callback) { callback(null, Array.from(records.values()).filter((record) => record.type === type)); },
        Set(document, callback) { records.set(document._id, JSON.parse(JSON.stringify(document))); callback(null); },
        Remove(id, callback) { records.delete(id); callback(null); }
    };
    const pluginHandler = {
        parent: { db: database, webserver: {}, config: { domains: { '': {} } } },
        registerPermissions() {}, getAccessPermissions() { return Promise.resolve(() => true); }
    };
    const plugin = require('../inventory').inventory(pluginHandler);
    const session = {
        domain: { id: '' }, user: { _id: 'user//admin', domain: '', siteadmin: 0xFFFFFFFF },
        ws: { send(message) { session.response(JSON.parse(message)); } }
    };
    let requestId = 0;
    const invoke = (command) => new Promise((resolve) => {
        session.response = resolve;
        plugin.serveraction(Object.assign({ requestId: `manual-workstation-${++requestId}` }, command), session);
    });

    let response = await invoke({ pluginaction: 'workstation-create', workstation: { name: 'Duplicate PC', serial: 'serial-010' } });
    assert.equal(response.ok, false);
    assert.match(response.error, /Serial number already belongs to DEMO-LAP-010/);
    response = await invoke({ pluginaction: 'workstation-create', workstation: {
        name: 'Spare laptop', serial: 'MANUAL-011', uuid: '11111111-2222-4333-8444-555555555555', asset_tag: 'TAG-011'
    } });
    assert.equal(response.ok, true);
    assert.equal(response.result.kind, 'workstation-created');
    assert.equal(response.result.asset.source, 'manual');
    assert.equal(response.result.asset.nodeid, '');
    assert.equal(Array.from(records.values()).filter((record) => record.type === 'inventoryasset').length, 2);
});

test('full synchronization never merges into a manual workstation and both records receive a duplicate warning', async () => {
    const node = { _id: 'node//device-20', domain: '', meshid: 'mesh//group-1', name: 'DEMO-LAP-020', users: [], agent: { id: 4, ver: 126 } };
    const sysinfo = {
        _id: `si${node._id}`, time: 1000,
        hardware: { identifiers: { chassis_serial: 'COLLISION-020', product_uuid: '20202020-2020-4020-8020-202020202020' } }
    };
    const manual = {
        _id: 'inventoryasset//manual-20', type: 'inventoryasset', domain: '', assetKind: 'workstation', source: 'manual',
        name: 'Manually recorded laptop', identity: { serial: 'COLLISION-020', uuid: '' }, nodeid: '', nodeids: [], meshid: '',
        automatic: { online: false, nodeExists: false }, manualHardware: {}, manual: { assetTag: '' },
        assignment: { mode: 'unassigned', assignees: [], pending: [], initialized: true }, duplicateConflicts: [], history: []
    };
    const records = new Map([[manual._id, manual]]);
    const database = {
        Get(id, callback) {
            if (id === node._id) return callback(null, [node]);
            if (id === `si${node._id}`) return callback(null, [sysinfo]);
            callback(null, records.has(id) ? [records.get(id)] : []);
        },
        GetAllTypeNoTypeField(type, domain, callback) {
            if (type === 'node') return callback(null, [node]);
            if (type === 'sysinfo') return callback(null, [sysinfo]);
            callback(null, Array.from(records.values()).filter((record) => record.type === type));
        },
        Set(document, callback) {
            records.set(document._id, JSON.parse(JSON.stringify(document)));
            callback(null);
        }
    };
    const pluginHandler = {
        parent: { db: database, webserver: { meshes: {}, wsagents: {} }, config: { domains: { '': {} } } },
        registerPermissions() {}, getAccessPermissions() { return Promise.resolve(() => true); }
    };
    const plugin = require('../inventory').inventory(pluginHandler);
    const response = await runRescan(plugin, 'manual-workstation-collision-rescan');
    assert.equal(response.ok, true);
    assert.equal(Array.from(records.values()).filter((record) => record.type === 'inventoryasset').length, 2);
    assert.equal(records.get(manual._id).nodeid, '');
    const automatic = Array.from(records.values()).find((asset) => asset.source === 'automatic');
    assert.ok(automatic);
    assert.equal(automatic.nodeid, node._id);
    assert.equal(automatic.duplicateConflicts[0].otherAssetId, manual._id);
    assert.equal(records.get(manual._id).duplicateConflicts[0].otherAssetId, automatic._id);
});

test('inventory list is read-only and only returns assets in the users accessible scopes', async () => {
    const assets = [
        {
            _id: 'inventoryasset//allowed-workstation', type: 'inventoryasset', domain: '',
            assetKind: 'workstation', source: 'automatic', meshid: 'mesh//allowed', name: 'VISIBLE-PC',
            identity: {}, automatic: {}, manual: {}, assignment: { assignees: [], pending: [] }
        },
        {
            _id: 'inventoryasset//denied-workstation', type: 'inventoryasset', domain: '',
            assetKind: 'workstation', source: 'automatic', meshid: 'mesh//denied', name: 'HIDDEN-PC',
            identity: {}, automatic: {}, manual: {}, assignment: { assignees: [], pending: [] }
        },
        {
            _id: 'inventoryasset//manual-workstation', type: 'inventoryasset', domain: '',
            assetKind: 'workstation', source: 'manual', name: 'SHARED-MANUAL',
            identity: {}, automatic: {}, manual: {}, assignment: { assignees: [], pending: [] }
        },
        {
            _id: 'inventoryasset//allowed-peripheral', type: 'inventoryasset', domain: '',
            assetKind: 'peripheral', source: 'manual', name: 'VISIBLE-MOUSE', scope: { meshid: 'mesh//allowed' },
            identity: {}, automatic: {}, manual: {}, assignment: { assignees: [], pending: [] }
        },
        {
            _id: 'inventoryasset//denied-peripheral', type: 'inventoryasset', domain: '',
            assetKind: 'peripheral', source: 'manual', name: 'HIDDEN-KEYBOARD', scope: { meshid: 'mesh//denied' },
            identity: {}, automatic: {}, manual: {}, assignment: { assignees: [], pending: [] }
        },
        {
            _id: 'inventoryasset//unscoped-peripheral', type: 'inventoryasset', domain: '',
            assetKind: 'peripheral', source: 'manual', name: 'ADMIN-ONLY-MOUSE',
            identity: {}, automatic: {}, manual: {}, assignment: { assignees: [], pending: [] }
        },
        {
            _id: 'inventoryasset//domain-peripheral', type: 'inventoryasset', domain: '',
            assetKind: 'peripheral', source: 'manual', name: 'DOMAIN-HEADSET', scope: { kind: 'domain' },
            identity: {}, automatic: {}, manual: {}, assignment: { assignees: [], pending: [] }
        }
    ];
    let inventoryReads = 0;
    let writes = 0;
    const database = {
        Get(id, callback) { callback(null, []); },
        GetAllTypeNoTypeField(type, domain, callback) {
            if (type === 'inventoryasset') inventoryReads++;
            callback(null, type === 'inventoryasset' ? assets : []);
        },
        Set(document, callback) { writes++; callback(null); },
        Remove() {}
    };
    const pluginHandler = {
        parent: {
            db: database,
            webserver: { GetAllMeshIdWithRights() { return ['mesh//allowed']; } },
            config: { domains: { '': {} } }
        },
        registerPermissions() {},
        getAccessPermissions() { return Promise.resolve(() => true); }
    };
    const plugin = require('../inventory').inventory(pluginHandler);
    const session = {
        domain: { id: '' }, user: { _id: 'user//operator', domain: '', siteadmin: 0 },
        ws: { send(message) { session.response(JSON.parse(message)); } }
    };
    const response = await new Promise((resolve) => {
        session.response = resolve;
        plugin.serveraction({ requestId: 'scoped-list', pluginaction: 'list' }, session);
    });

    assert.equal(response.ok, true);
    assert.deepEqual(response.result.assets.map((asset) => asset.name), ['DOMAIN-HEADSET', 'SHARED-MANUAL', 'VISIBLE-MOUSE', 'VISIBLE-PC']);
    assert.equal(response.result.capabilities.canCreateManualWorkstation, true);
    assert.equal(response.result.capabilities.canBackupRestore, true);
    assert.equal(inventoryReads, 1);
    assert.equal(writes, 0);
});

test('a scoped manager cannot link a peripheral to a workstation outside their device groups', async () => {
    const assets = [
        {
            _id: 'inventoryasset//allowed-workstation', type: 'inventoryasset', domain: '',
            assetKind: 'workstation', source: 'automatic', meshid: 'mesh//allowed', name: 'VISIBLE-PC',
            identity: { serial: 'VISIBLE-SERIAL' }, automatic: {}, manual: {}, assignment: { assignees: [], pending: [] }
        },
        {
            _id: 'inventoryasset//denied-workstation', type: 'inventoryasset', domain: '',
            assetKind: 'workstation', source: 'automatic', meshid: 'mesh//denied', name: 'HIDDEN-PC',
            identity: { serial: 'HIDDEN-SERIAL' }, automatic: {}, manual: {}, assignment: { assignees: [], pending: [] }
        }
    ];
    const database = {
        Get() {}, Set() {}, Remove() {},
        GetAllTypeNoTypeField(type, domain, callback) { callback(null, type === 'inventoryasset' ? assets : []); }
    };
    const pluginHandler = {
        parent: {
            db: database,
            webserver: { GetAllMeshIdWithRights() { return ['mesh//allowed']; } },
            config: { domains: { '': {} } }
        },
        registerPermissions() {},
        getAccessPermissions() { return Promise.resolve(() => true); }
    };
    const plugin = require('../inventory').inventory(pluginHandler);
    const session = {
        domain: { id: '' }, user: { _id: 'user//manager', domain: '', siteadmin: 0 },
        ws: { send(message) { session.response(JSON.parse(message)); } }
    };
    const invoke = (rows) => new Promise((resolve) => {
        session.response = resolve;
        plugin.serveraction({ requestId: `scoped-preview-${rows[0].rowNumber}`, pluginaction: 'peripheral-preview', rows }, session);
    });

    let response = await invoke([{ rowNumber: 2, type: 'Mouse', name: 'Mouse', linked_workstation: 'HIDDEN-SERIAL' }]);
    assert.equal(response.ok, true);
    assert.equal(response.result.rows[0].linkedWorkstation, null);
    assert.ok(response.result.rows[0].errors.some((error) => error.includes('was not found')));
    assert.ok(response.result.rows[0].errors.some((error) => error.includes('accessible device group')));

    response = await invoke([{ rowNumber: 3, type: 'Mouse', name: 'Mouse', linked_workstation: 'VISIBLE-SERIAL' }]);
    assert.equal(response.ok, true);
    assert.deepEqual(response.result.rows[0].errors, []);
    assert.equal(response.result.rows[0].linkedWorkstation.name, 'VISIBLE-PC');
});

test('adding a workstation needs the Manage inventory permission, not a full administrator', async () => {
    let writes = 0, manage = false;
    const saved = [];
    const hidden = { _id: 'inventoryasset//hidden', type: 'inventoryasset', domain: '', name: 'SECRET-PC', meshid: 'mesh//other', nodeid: 'node//x', status: 'Assigned', identity: { serial: 'TAKEN-001' }, manual: {} };
    const database = {
        Get(id, callback) { callback(null, []); }, Remove() {},
        GetAllTypeNoTypeField(type, domain, callback) { callback(null, type === 'inventoryasset' ? [hidden, ...saved] : []); },
        Set(document, callback) { writes++; if (document.type === 'inventoryasset') saved.push(document); callback(null); }
    };
    const pluginHandler = {
        parent: {
            db: database,
            webserver: { GetAllMeshIdWithRights() { return ['mesh//allowed']; } },
            config: { domains: { '': {} } }
        },
        registerPermissions() {},
        getAccessPermissions() { return Promise.resolve((name) => name === 'can_manage' ? manage : true); }
    };
    const plugin = require('../inventory').inventory(pluginHandler);
    const session = {
        domain: { id: '' }, user: { _id: 'user//manager', domain: '', siteadmin: 0 },
        ws: { send(message) { session.response(JSON.parse(message)); } }
    };
    const create = (serial) => new Promise((resolve) => {
        session.response = resolve;
        plugin.serveraction({ requestId: 'create-' + serial, pluginaction: 'workstation-create', workstation: { name: 'New workstation', serial } }, session);
    });

    let response = await create('NEW-001');
    assert.equal(response.ok, false);
    assert.match(response.error, /Permission denied/);
    assert.equal(writes, 0);

    manage = true;
    response = await create('TAKEN-001');
    assert.equal(response.ok, false);
    assert.match(response.error, /another workstation/);
    assert.doesNotMatch(response.error, /SECRET-PC/, 'a record the user cannot open is not named');
    assert.equal(writes, 0);

    response = await create('NEW-001');
    assert.equal(response.ok, true, response.error);
    assert.equal(response.result.kind, 'workstation-created');
    assert.ok(writes > 0);

    const list = () => new Promise((resolve) => {
        session.response = resolve;
        plugin.serveraction({ requestId: 'list-' + Math.random(), pluginaction: 'list' }, session);
    });
    assert.deepEqual((await list()).result.assets.map((asset) => asset.name), ['New workstation'], 'still visible after a reload');

    session.user.siteadmin = 0xFFFFFFFF;
    assert.equal((await create('ADMIN-001')).ok, true);
    session.user.siteadmin = 0;
    assert.deepEqual((await list()).result.assets.map((asset) => asset.name), ['New workstation', 'New workstation'], 'records added by a full administrator are shared, other device groups are not');
});

test('full synchronization loads the inventory collection once for all nodes', async () => {
    const nodes = [
        { _id: 'node//one', domain: '', meshid: 'mesh//group-1', name: 'PC-ONE', users: [], agent: { id: 4, ver: 126 } },
        { _id: 'node//two', domain: '', meshid: 'mesh//group-1', name: 'PC-TWO', users: [], agent: { id: 4, ver: 126 } },
        { _id: 'node//three', domain: '', meshid: 'mesh//group-1', name: 'PC-THREE', users: [], agent: { id: 4, ver: 126 } }
    ];
    const sysinfos = nodes.map((node, index) => ({
        _id: `si${node._id}`, domain: '', type: 'sysinfo', time: 1000 + index,
        hardware: { identifiers: {
            chassis_serial: `SERIAL-${index + 1}`,
            product_uuid: `00000000-0000-4000-8000-00000000000${index + 1}`
        } }
    }));
    const existingWorkstation = {
        _id: 'inventoryasset//existing-one', type: 'inventoryasset', domain: '',
        assetKind: 'workstation', source: 'automatic', nodeid: nodes[0]._id, nodeids: [nodes[0]._id],
        meshid: 'mesh//group-1', name: 'PC-ONE', identity: { serial: 'SERIAL-1', uuid: '00000000-0000-4000-8000-000000000001' },
        automatic: { nodeExists: true }, manual: {}, assignment: { assignees: [], pending: [] }, history: []
    };
    const linkedPeripheral = {
        _id: 'inventoryasset//linked-mouse', type: 'inventoryasset', domain: '',
        assetKind: 'peripheral', source: 'manual', name: 'PC-ONE mouse', identity: { serial: 'MOUSE-ONE' },
        links: { workstationAssetId: existingWorkstation._id, workstationName: existingWorkstation.name },
        automatic: {}, manual: {}, peripheral: { type: 'Mouse' }, assignment: { assignees: [], pending: [] }, history: []
    };
    const unlinkedPeripheral = {
        _id: 'inventoryasset//unlinked-headset', type: 'inventoryasset', domain: '',
        assetKind: 'peripheral', source: 'manual', name: 'Shared headset', identity: { serial: 'HEADSET-ONE' },
        links: {}, automatic: {}, manual: {}, peripheral: { type: 'Headset' },
        assignment: { assignees: [], pending: [] }, history: []
    };
    let inventoryReads = 0;
    const saved = [];
    const database = {
        Get(id, callback) { callback(null, []); }, Remove() {},
        GetAllTypeNoTypeField(type, domain, callback) {
            if (type === 'node') return callback(null, nodes);
            if (type === 'sysinfo') return callback(null, sysinfos);
            if (type === 'lastconnect') return callback(null, []);
            if (type === 'inventoryasset') {
                inventoryReads++;
                return callback(null, [existingWorkstation, linkedPeripheral, unlinkedPeripheral]);
            }
            callback(null, []);
        },
        Set(document, callback) { saved.push(JSON.parse(JSON.stringify(document))); callback(null); }
    };
    const pluginHandler = {
        parent: {
            db: database,
            webserver: { meshes: { 'mesh//group-1': { name: 'Managed PCs' } }, wsagents: {} },
            config: { domains: { '': {} } }
        },
        registerPermissions() {},
        getAccessPermissions() { return Promise.resolve(() => true); }
    };
    const plugin = require('../inventory').inventory(pluginHandler);
    const session = {
        domain: { id: '' }, user: { _id: 'user//admin', domain: '', siteadmin: 0xFFFFFFFF },
        ws: { send(message) { session.response(JSON.parse(message)); } }
    };
    const response = await new Promise((resolve) => {
        session.response = resolve;
        plugin.serveraction({ requestId: 'one-pass-rescan', pluginaction: 'rescan' }, session);
    });

    assert.equal(response.ok, true);
    // Once for the scan, and once to add existing history to the audit log.
    assert.equal(inventoryReads, 2);
    assert.equal(new Set(saved.map((asset) => asset.nodeid).filter(Boolean)).size, 3);
    const savedPeripheral = saved.find((asset) => asset._id === linkedPeripheral._id);
    assert.equal(savedPeripheral.scope.kind, 'mesh');
    assert.equal(savedPeripheral.scope.meshid, 'mesh//group-1');
    assert.equal(savedPeripheral.links.workstationMeshId, 'mesh//group-1');
    const savedUnlinkedPeripheral = saved.find((asset) => asset._id === unlinkedPeripheral._id);
    assert.equal(savedUnlinkedPeripheral.scope.kind, 'domain');
    assert.ok(saved.some((record) => record._id === linkedPeripheral._id.replace('inventoryasset/', 'inventoryassetbackup/')));
    assert.ok(saved.some((record) => record._id === unlinkedPeripheral._id.replace('inventoryasset/', 'inventoryassetbackup/')));
});

test('trusted scans restore a missing peripheral from its preservation copy', async () => {
    const peripheral = {
        _id: 'inventoryasset//preserved-mouse', type: 'inventoryasset', domain: '',
        assetKind: 'peripheral', source: 'manual', name: 'Preserved mouse', status: 'Available',
        identity: { serial: 'PRESERVED-001', uuid: '' }, peripheral: { type: 'Mouse' },
        scope: { kind: 'domain' }, links: {}, manual: {}, automatic: {},
        assignment: { mode: 'unassigned', assignees: [], pending: [] }, history: [], updatedAt: 1000
    };
    const backupId = peripheral._id.replace('inventoryasset/', 'inventoryassetbackup/');
    const backup = {
        _id: backupId, type: 'inventoryassetbackup', domain: '', assetId: peripheral._id,
        asset: JSON.parse(JSON.stringify(peripheral)), updatedAt: 1000
    };
    const records = new Map([[backup._id, backup]]);
    let removes = 0;
    const database = {
        Get(id, callback) { callback(null, records.has(id) ? [records.get(id)] : []); },
        GetAllTypeNoTypeField(type, domain, callback) {
            callback(null, Array.from(records.values()).filter((record) => record.type === type && record.domain === domain));
        },
        Set(document, callback) { records.set(document._id, JSON.parse(JSON.stringify(document))); callback(null); },
        Remove(id, callback) { removes++; records.delete(id); callback(null); }
    };
    const pluginHandler = {
        parent: { db: database, webserver: { meshes: {}, wsagents: {} }, config: { domains: { '': {} } } },
        registerPermissions() {}, getAccessPermissions() { return Promise.resolve(() => true); }
    };
    const plugin = require('../inventory').inventory(pluginHandler);
    const session = {
        domain: { id: '' }, user: { _id: 'user//admin', domain: '', siteadmin: 0xFFFFFFFF },
        ws: { send(message) { session.response(JSON.parse(message)); } }
    };
    const response = await new Promise((resolve) => {
        session.response = resolve;
        plugin.serveraction({ requestId: 'restore-preserved-peripheral', pluginaction: 'rescan' }, session);
    });

    assert.equal(response.ok, true);
    assert.equal(removes, 0);
    const restored = records.get(peripheral._id);
    assert.ok(restored);
    assert.equal(restored.assetKind, 'peripheral');
    assert.ok(restored.history.some((entry) => entry.action === 'asset.restored'));
    assert.equal(records.get(backupId).assetId, peripheral._id);
});

test('automatic workstation updates reject invalid dates without writing', async () => {
    const asset = {
        _id: 'inventoryasset//automatic-date', type: 'inventoryasset', domain: '', assetKind: 'workstation', source: 'automatic',
        nodeid: 'node//date', nodeids: ['node//date'], meshid: 'mesh//group-1', name: 'DATE-PC', status: 'Available',
        identity: {}, automatic: { nodeExists: true }, manual: { purchaseDate: '' },
        assignment: { mode: 'unassigned', assignees: [], pending: [] }, history: []
    };
    let writes = 0;
    const database = {
        Get(id, callback) { callback(null, id === asset._id ? [asset] : []); },
        GetAllTypeNoTypeField(type, domain, callback) { callback(null, type === 'inventoryasset' ? [asset] : []); },
        Set(document, callback) { writes++; callback(null); }, Remove() {}
    };
    const pluginHandler = {
        parent: { db: database, webserver: {}, config: { domains: { '': {} } } },
        registerPermissions() {},
        getAccessPermissions() { return Promise.resolve(() => true); }
    };
    const plugin = require('../inventory').inventory(pluginHandler);
    const session = {
        domain: { id: '' }, user: { _id: 'user//admin', domain: '', siteadmin: 0xFFFFFFFF },
        ws: { send(message) { session.response(JSON.parse(message)); } }
    };
    const response = await new Promise((resolve) => {
        session.response = resolve;
        plugin.serveraction({
            requestId: 'invalid-date', pluginaction: 'update', assetId: asset._id,
            changes: { purchaseDate: 'not-a-date' }
        }, session);
    });

    assert.equal(response.ok, false);
    assert.match(response.error, /Purchase date must be/);
    assert.equal(writes, 0);
    assert.equal(asset.manual.purchaseDate, '');
    const assignedResponse = await new Promise((resolve) => {
        session.response = resolve;
        plugin.serveraction({
            requestId: 'invalid-assignment', pluginaction: 'update', assetId: asset._id,
            changes: { status: 'Assigned' }
        }, session);
    });
    assert.equal(assignedResponse.ok, false);
    assert.match(assignedResponse.error, /Assign a user before/);
    assert.equal(writes, 0);
});

test('unchanged asset updates do not write or append audit history', async () => {
    const commonManual = { assetTag: 'TAG-1', location: 'Office', purchaseDate: '2025-01-02', warrantyEnd: '2028-01-02', notes: 'Kept' };
    const automatic = {
        _id: 'inventoryasset//unchanged-auto', type: 'inventoryasset', domain: '', assetKind: 'workstation', source: 'automatic',
        nodeid: 'node//unchanged-auto', nodeids: ['node//unchanged-auto'], meshid: 'mesh//group-1', name: 'AUTO-PC', status: 'Available',
        identity: { serial: 'AUTO-001', uuid: '' }, automatic: { nodeExists: true }, manual: Object.assign({}, commonManual),
        assignment: { mode: 'unassigned', assignees: [], pending: [], initialized: false }, history: []
    };
    const manualWorkstation = {
        _id: 'inventoryasset//unchanged-manual', type: 'inventoryasset', domain: '', assetKind: 'workstation', source: 'manual',
        nodeid: '', nodeids: [], name: 'MANUAL-PC', status: 'Assigned',
        identity: { serial: 'MANUAL-001', uuid: '11111111-2222-4333-8444-555555555555' },
        manualHardware: { manufacturer: 'Dell', model: 'Latitude', osName: 'Windows 11' }, manual: Object.assign({}, commonManual),
        assignment: { mode: 'single', assignees: [{ id: 'user@example.test', display: 'user@example.test' }], pending: [], initialized: true },
        reviews: [], identityConflicts: [], duplicateConflicts: [], history: []
    };
    const peripheral = {
        _id: 'inventoryasset//unchanged-peripheral', type: 'inventoryasset', domain: '', assetKind: 'peripheral', source: 'manual',
        nodeid: '', nodeids: [], name: 'Desk mouse', status: 'Assigned', identity: { serial: 'MOUSE-001', uuid: '' },
        peripheral: { type: 'Mouse', manufacturer: 'Logitech', model: 'M100' }, links: {}, scope: { kind: 'domain' }, manual: Object.assign({}, commonManual),
        assignment: { mode: 'single', assignees: [{ id: 'user@example.test', display: 'user@example.test' }], pending: [], initialized: true }, history: []
    };
    const records = new Map([automatic, manualWorkstation, peripheral].map((asset) => [asset._id, asset]));
    let writes = 0;
    const database = {
        Get(id, callback) { callback(null, records.has(id) ? [records.get(id)] : []); },
        GetAllTypeNoTypeField(type, domain, callback) { callback(null, type === 'inventoryasset' ? Array.from(records.values()) : []); },
        Set(document, callback) { writes++; records.set(document._id, JSON.parse(JSON.stringify(document))); callback(null); },
        Remove() {}
    };
    const pluginHandler = {
        parent: { db: database, webserver: { meshes: {}, wsagents: {} }, config: { domains: { '': {} } } },
        registerPermissions() {}, getAccessPermissions() { return Promise.resolve(() => true); }
    };
    const plugin = require('../inventory').inventory(pluginHandler);
    const session = {
        domain: { id: '' }, user: { _id: 'user//admin', domain: '', siteadmin: 0xFFFFFFFF },
        ws: { send(message) { session.response(JSON.parse(message)); } }
    };
    const invoke = (assetId, changes) => new Promise((resolve) => {
        session.response = resolve;
        plugin.serveraction({ requestId: `unchanged-${assetId}`, pluginaction: 'update', assetId, changes }, session);
    });
    const baseChanges = Object.assign({ status: 'Assigned' }, commonManual);

    let response = await invoke(automatic._id, Object.assign({}, commonManual, { status: 'Available' }));
    assert.equal(response.ok, true);
    assert.equal(response.result.unchanged, true);

    response = await invoke(manualWorkstation._id, Object.assign({}, baseChanges, {
        name: 'MANUAL-PC', serial: 'MANUAL-001', uuid: '11111111-2222-4333-8444-555555555555',
        manufacturer: 'Dell', model: 'Latitude', osName: 'Windows 11', assignedUser: 'user@example.test'
    }));
    assert.equal(response.ok, true);
    assert.equal(response.result.unchanged, true);

    response = await invoke(peripheral._id, Object.assign({}, baseChanges, {
        peripheralType: 'Mouse', name: 'Desk mouse', serial: 'MOUSE-001', manufacturer: 'Logitech', model: 'M100',
        assignedUser: 'user@example.test', linkedWorkstation: ''
    }));
    assert.equal(response.ok, true);
    assert.equal(response.result.unchanged, true);
    assert.equal(writes, 0);
    for (const asset of records.values()) assert.deepEqual(asset.history, []);
});

test('device-group removal policy drives stale review and settings need Manage inventory', async () => {
    const now = Date.now();
    const node = { _id: 'node//policy', type: 'node', domain: '', meshid: 'mesh//policy', name: 'POLICY-PC', agent: { id: 4 } };
    const asset = {
        _id: 'inventoryasset//policy', type: 'inventoryasset', domain: '', assetKind: 'workstation', source: 'automatic',
        nodeid: node._id, nodeids: [node._id], meshid: node.meshid, name: node.name, status: 'Available',
        identity: { serial: 'POLICY-SERIAL', uuid: '' }, automatic: { lastSeen: now - 11 * 86400000, nodeExists: true, online: false },
        manual: {}, assignment: { mode: 'unassigned', assignees: [], pending: [{ id: 'example\\serviceaccount', display: 'EXAMPLE\\serviceaccount' }], initialized: true }, history: []
    };
    const records = new Map([[asset._id, asset]]);
    let writes = 0;
    const database = {
        Get(id, callback) { callback(null, records.has(id) ? [records.get(id)] : []); },
        GetAllTypeNoTypeField(type, domain, callback) {
            if (type === 'node') return callback(null, [node]);
            if (type === 'sysinfo') return callback(null, [{ _id: `si${node._id}`, type: 'sysinfo', domain: '', hardware: { identifiers: { chassis_serial: 'POLICY-SERIAL' } } }]);
            if (type === 'lastconnect') return callback(null, [{ _id: `lc${node._id}`, type: 'lastconnect', domain: '', meshid: node.meshid, time: now - 11 * 86400000 }]);
            callback(null, type === 'inventoryasset' ? [records.get(asset._id)] : []);
        },
        Set(document, callback) { writes++; records.set(document._id, JSON.parse(JSON.stringify(document))); callback(null); },
        Remove() {}
    };
    const pluginHandler = {
        parent: {
            db: database,
            webserver: { meshes: { [node.meshid]: { _id: node.meshid, domain: '', name: 'Policy group', expireDevs: 10 } }, wsagents: {} },
            config: { domains: { '': { autoremoveinactivedevices: 40 } } }
        },
        registerPermissions() {},
        getAccessPermissions() { return Promise.resolve(() => true); }
    };
    const plugin = require('../inventory').inventory(pluginHandler);
    const session = {
        domain: { id: '' }, user: { _id: 'user//admin', domain: '', siteadmin: 0xFFFFFFFF },
        ws: { send(message) { session.response(JSON.parse(message)); } }
    };
    const invoke = (pluginaction, extra) => new Promise((resolve) => {
        session.response = resolve;
        plugin.serveraction(Object.assign({ requestId: pluginaction, pluginaction }, extra || {}), session);
    });
    let response = await invoke('rescan');
    assert.equal(response.ok, true);
    assert.deepEqual(records.get(asset._id).reviews.map((item) => item.reason), ['stale-device']);
    const beforeList = writes;
    response = await invoke('list');
    assert.equal(response.ok, true);
    assert.equal(writes, beforeList);
    response = await invoke('settings-update', { settings: { mode: 'custom', days: 12, ignoredUsers: ['ServiceAccount'] } });
    assert.equal(response.ok, true);
    assert.match(response.result.settingsWarning, /may disappear/);
    assert.equal(records.get('inventorysettings/').days, 12);
    assert.deepEqual(records.get('inventorysettings/').ignoredUsers, ['serviceaccount']);
    assert.deepEqual(records.get(asset._id).assignment.pending, []);
    assert.deepEqual(records.get(asset._id).reviews, []);
    response = await invoke('settings-update', { settings: { mode: 'custom', days: 13 } });
    assert.equal(response.ok, true);
    assert.deepEqual(records.get('inventorysettings/').ignoredUsers, ['serviceaccount']);
    response = await invoke('settings-update', { settings: { mode: 'custom', days: 13, ignoredUsers: ['bad,*'] } });
    assert.equal(response.ok, false);
    assert.deepEqual(records.get('inventorysettings/').ignoredUsers, ['serviceaccount']);
    session.user = { _id: 'user//manager', domain: '', siteadmin: 0 };
    response = await invoke('settings-update', { settings: { mode: 'disabled', days: 30 } });
    assert.equal(response.ok, true, 'Manage inventory is enough');
    assert.equal(records.get('inventorysettings/').mode, 'disabled');
});

test('full synchronization consolidates pre-linked automatic records with the same hardware identity', async () => {
    const nodes = [
        { _id: 'node//old', domain: '', meshid: 'mesh//group-1', name: 'DEMO-LAP-003', users: [], agent: { id: 4, ver: 126 } },
        { _id: 'node//new', domain: '', meshid: 'mesh//group-1', name: 'DEMO-LAP-003', users: [], agent: { id: 4, ver: 126 } }
    ];
    const identity = { chassis_serial: 'F2HKMJ2', product_uuid: '4c4c4544-0032-4810-804b-c6c04f4d4a32' };
    const sysinfos = nodes.map((node, index) => ({
        _id: `si${node._id}`, domain: '', type: 'sysinfo', time: 1000 + index,
        hardware: { identifiers: identity }
    }));
    const records = new Map([
        ['inventoryasset//older', {
            _id: 'inventoryasset//older', type: 'inventoryasset', domain: '', assetKind: 'workstation', source: 'automatic',
            createdAt: 1, updatedAt: 10, nodeid: nodes[0]._id, nodeids: [nodes[0]._id], meshid: 'mesh//group-1', name: 'DEMO-LAP-003',
            identity: { serial: 'F2HKMJ2', uuid: identity.product_uuid }, automatic: { online: false }, manual: { location: 'HQ' },
            assignment: { mode: 'single', assignees: [{ id: 'first@example.test', display: 'first@example.test' }], pending: [], resolutions: [], initialized: true },
            reviews: [], observedUsers: [], identityConflicts: [], identityResolutions: [], duplicateConflicts: [], history: []
        }],
        ['inventoryasset//newer', {
            _id: 'inventoryasset//newer', type: 'inventoryasset', domain: '', assetKind: 'workstation', source: 'automatic',
            createdAt: 2, updatedAt: 20, nodeid: nodes[1]._id, nodeids: [nodes[1]._id], meshid: 'mesh//group-1', name: 'DEMO-LAP-003',
            identity: { serial: 'F2HKMJ2', uuid: identity.product_uuid }, automatic: { online: true }, manual: { notes: 'Preserve this note' },
            assignment: { mode: 'single', assignees: [{ id: 'second@example.test', display: 'second@example.test' }], pending: [], resolutions: [], initialized: true },
            reviews: [], observedUsers: [], identityConflicts: [], identityResolutions: [], duplicateConflicts: [], history: []
        }]
    ]);
    const database = {
        Get(id, callback) { callback(null, records.has(id) ? [records.get(id)] : []); },
        GetAllTypeNoTypeField(type, domain, callback) {
            if (type === 'node') return callback(null, nodes);
            if (type === 'sysinfo') return callback(null, sysinfos);
            if (type === 'lastconnect') return callback(null, [{ _id: `lc${nodes[1]._id}`, type: 'lastconnect', time: 5000 }]);
            if (type === 'inventoryasset') return callback(null, Array.from(records.values()).map((record) => {
                const returned = JSON.parse(JSON.stringify(record));
                delete returned.type;
                return returned;
            }));
            callback(null, []);
        },
        Set(document, callback) { if (document.type === 'inventoryasset') records.set(document._id, JSON.parse(JSON.stringify(document))); callback(null); },
        Remove(id, callback) { records.delete(id); callback(null); }
    };
    const pluginHandler = {
        parent: {
            db: database,
            GetConnectivityState(nodeid) { return { connectivity: nodeid === nodes[1]._id ? 1 : 0 }; },
            webserver: { meshes: { 'mesh//group-1': { name: 'Managed PCs' } }, wsagents: {} },
            config: { domains: { '': {} } }
        },
        registerPermissions() {}, getAccessPermissions() { return Promise.resolve(() => true); }
    };
    const plugin = require('../inventory').inventory(pluginHandler);
    const session = {
        domain: { id: '' }, user: { _id: 'user//admin', domain: '', siteadmin: 0xFFFFFFFF },
        ws: { send(message) { session.response(JSON.parse(message)); } }
    };
    const response = await new Promise((resolve) => {
        session.response = resolve;
        plugin.serveraction({ requestId: 'consolidate-duplicates', pluginaction: 'rescan' }, session);
    });
    assert.equal(response.ok, true);
    assert.equal(records.size, 1);
    const consolidated = Array.from(records.values())[0];
    assert.equal(consolidated.type, 'inventoryasset');
    assert.deepEqual(consolidated.nodeids.sort(), nodes.map((node) => node._id).sort());
    assert.deepEqual(consolidated.assignment.assignees.map((user) => user.id).sort(), ['first@example.test', 'second@example.test']);
    assert.equal(consolidated.manual.location, 'HQ');
    assert.equal(consolidated.manual.notes, 'Preserve this note');
    assert.equal(consolidated.mergedRecords.length, 1);
    assert.ok(consolidated.reviews.some((review) => review.reason === 'duplicate-records-consolidated'));
    assert.ok(consolidated.history.some((entry) => entry.action === 'workstation.duplicate-consolidated'));
});

test('full synchronization preserves and flags automatic records when hardware identifiers conflict', async () => {
    const nodes = [
        { _id: 'node//left', domain: '', meshid: 'mesh//group-1', name: 'DEMO-PC-009', users: [], agent: { id: 4, ver: 126 } },
        { _id: 'node//right', domain: '', meshid: 'mesh//group-1', name: 'DEMO-PC-009', users: [], agent: { id: 4, ver: 126 } }
    ];
    const identities = [
        { chassis_serial: 'SERIAL-009', product_uuid: '09000000-0000-4000-8000-000000000001' },
        { chassis_serial: 'SERIAL-009', product_uuid: '09000000-0000-4000-8000-000000000002' }
    ];
    const records = new Map(nodes.map((node, index) => [`inventoryasset//${index}`, {
        _id: `inventoryasset//${index}`, type: 'inventoryasset', domain: '', assetKind: 'workstation', source: 'automatic',
        createdAt: index + 1, updatedAt: 10 + index, nodeid: node._id, nodeids: [node._id], meshid: node.meshid, name: node.name,
        identity: { serial: identities[index].chassis_serial, uuid: identities[index].product_uuid }, automatic: { assetTagReported: 'NO Asset Tag' }, manual: {},
        assignment: { mode: 'unassigned', assignees: [], pending: [], resolutions: [], initialized: true },
        reviews: [], observedUsers: [], identityConflicts: [], identityResolutions: [], duplicateConflicts: [], history: []
    }]));
    const database = {
        Get(id, callback) { callback(null, records.has(id) ? [records.get(id)] : []); },
        GetAllTypeNoTypeField(type, domain, callback) {
            if (type === 'node') return callback(null, nodes);
            if (type === 'sysinfo') return callback(null, nodes.map((node, index) => ({
                _id: `si${node._id}`, domain: '', type: 'sysinfo', time: 1000 + index,
                hardware: { identifiers: identities[index] }
            })));
            if (type === 'lastconnect') return callback(null, []);
            if (type === 'inventoryasset') return callback(null, Array.from(records.values()));
            callback(null, []);
        },
        Set(document, callback) { if (document.type === 'inventoryasset') records.set(document._id, JSON.parse(JSON.stringify(document))); callback(null); },
        Remove(id, callback) { records.delete(id); callback(null); }
    };
    const pluginHandler = {
        parent: {
            db: database,
            webserver: { meshes: { 'mesh//group-1': { name: 'Managed PCs' } }, wsagents: {} },
            config: { domains: { '': {} } }
        },
        registerPermissions() {}, getAccessPermissions() { return Promise.resolve(() => true); }
    };
    const plugin = require('../inventory').inventory(pluginHandler);
    const session = {
        domain: { id: '' }, user: { _id: 'user//admin', domain: '', siteadmin: 0xFFFFFFFF },
        ws: { send(message) { session.response(JSON.parse(message)); } }
    };
    const response = await new Promise((resolve) => {
        session.response = resolve;
        plugin.serveraction({ requestId: 'preserve-conflict', pluginaction: 'rescan' }, session);
    });
    assert.equal(response.ok, true);
    assert.equal(records.size, 2);
    for (const asset of records.values()) {
        assert.equal(asset.duplicateConflicts.length, 1);
        assert.deepEqual(asset.duplicateConflicts[0].matches, ['serial']);
        assert.deepEqual(asset.duplicateConflicts[0].conflicts, ['UUID']);
    }
});

test('full synchronization ignores repeated reported asset tags when hardware identity differs', async () => {
    const nodes = [
        { _id: 'node//tag-left', domain: '', meshid: 'mesh//group-1', name: 'DEMO-LAP-101', users: [] },
        { _id: 'node//tag-right', domain: '', meshid: 'mesh//group-1', name: 'DEMO-LAP-102', users: [] }
    ];
    const identities = [
        { chassis_serial: 'SERIAL-101', product_uuid: '10100000-0000-4000-8000-000000000101', chassis_assettag: 'NO Asset Tag' },
        { chassis_serial: 'SERIAL-102', product_uuid: '10200000-0000-4000-8000-000000000102', chassis_assettag: 'NO Asset Tag' }
    ];
    const records = new Map(nodes.map((node, index) => [`inventoryasset//tag-${index}`, {
        _id: `inventoryasset//tag-${index}`, type: 'inventoryasset', domain: '', assetKind: 'workstation', source: 'automatic',
        createdAt: index + 1, nodeid: node._id, nodeids: [node._id], meshid: node.meshid, name: node.name,
        identity: { serial: identities[index].chassis_serial, uuid: identities[index].product_uuid },
        automatic: { assetTagReported: 'NO Asset Tag' }, manual: {},
        assignment: { assignees: [], pending: [], resolutions: [] }, duplicateConflicts: [], reviews: [], history: []
    }]));
    const database = {
        Get(id, callback) { callback(null, records.has(id) ? [records.get(id)] : []); },
        GetAllTypeNoTypeField(type, domain, callback) {
            if (type === 'node') return callback(null, nodes);
            if (type === 'sysinfo') return callback(null, nodes.map((node, index) => ({
                _id: `si${node._id}`, domain: '', time: 1000 + index, hardware: { identifiers: identities[index] }
            })));
            if (type === 'inventoryasset') return callback(null, Array.from(records.values()));
            callback(null, []);
        },
        Set(document, callback) { if (document.type === 'inventoryasset') records.set(document._id, JSON.parse(JSON.stringify(document))); callback(null); },
        Remove(id, callback) { records.delete(id); callback(null); }
    };
    const pluginHandler = {
        parent: { db: database, webserver: { meshes: {}, wsagents: {} }, config: { domains: { '': {} } } },
        registerPermissions() {}, getAccessPermissions() { return Promise.resolve(() => true); }
    };
    const plugin = require('../inventory').inventory(pluginHandler);
    const session = {
        domain: { id: '' }, user: { _id: 'user//admin', domain: '', siteadmin: 0xFFFFFFFF },
        ws: { send(message) { session.response(JSON.parse(message)); } }
    };
    const response = await new Promise((resolve) => {
        session.response = resolve;
        plugin.serveraction({ requestId: 'ignore-reported-tag', pluginaction: 'rescan' }, session);
    });
    assert.equal(response.ok, true);
    assert.equal(records.size, 2);
    for (const asset of records.values()) assert.deepEqual(asset.duplicateConflicts, []);
});

test('full synchronization restores inventory records hidden by a missing type field', async () => {
    const node = { _id: 'node//hidden', domain: '', meshid: 'mesh//group-1', name: 'DEMO-LAP-103', users: [] };
    const hidden = {
        _id: 'inventoryasset//hidden', domain: '', assetKind: 'workstation', source: 'automatic',
        nodeid: node._id, nodeids: [node._id], meshid: node.meshid, name: node.name,
        identity: { serial: 'SERIAL-103', uuid: '10300000-0000-4000-8000-000000000103' }, automatic: {}, manual: {},
        assignment: { mode: 'single', assignees: [{ id: 'preserved@example.test', display: 'preserved@example.test' }], pending: [], resolutions: [] },
        duplicateConflicts: [{ kind: 'automatic-identity-duplicate', matches: ['asset tag'] }], reviews: [], history: []
    };
    const hiddenPeripheral = {
        _id: 'inventoryasset//old-peripheral', domain: '', assetKind: 'peripheral', source: 'manual',
        nodeid: '', nodeids: [], name: 'OLD-MONITOR', identity: { serial: '', uuid: '' }, peripheral: { type: 'Monitor' },
        assignment: { assignees: [], pending: [] }, history: []
    };
    const records = new Map([[hidden._id, hidden], [hiddenPeripheral._id, hiddenPeripheral]]);
    const database = {
        Get(id, callback) { callback(null, records.has(id) ? [records.get(id)] : []); },
        GetAll(callback) { callback(null, Array.from(records.values())); },
        GetAllTypeNoTypeField(type, domain, callback) {
            if (type === 'node') return callback(null, [node]);
            if (type === 'sysinfo') return callback(null, [{
                _id: `si${node._id}`, domain: '', time: 1000,
                hardware: { identifiers: { chassis_serial: hidden.identity.serial, product_uuid: hidden.identity.uuid } }
            }]);
            if (type === 'inventoryasset') return callback(null, Array.from(records.values()).filter((record) => record.type === 'inventoryasset'));
            callback(null, []);
        },
        Set(document, callback) { records.set(document._id, JSON.parse(JSON.stringify(document))); callback(null); },
        Remove(id, callback) { records.delete(id); callback(null); }
    };
    const pluginHandler = {
        parent: { db: database, webserver: { meshes: {}, wsagents: {} }, config: { domains: { '': {} } } },
        registerPermissions() {}, getAccessPermissions() { return Promise.resolve(() => true); }
    };
    const plugin = require('../inventory').inventory(pluginHandler);
    const session = {
        domain: { id: '' }, user: { _id: 'user//admin', domain: '', siteadmin: 0xFFFFFFFF },
        ws: { send(message) { session.response(JSON.parse(message)); } }
    };
    const response = await new Promise((resolve) => {
        session.response = resolve;
        plugin.serveraction({ requestId: 'restore-untyped', pluginaction: 'rescan' }, session);
    });
    assert.equal(response.ok, true);
    const restored = records.get(hidden._id);
    assert.equal(restored.type, 'inventoryasset');
    assert.equal(restored.assignment.assignees[0].id, 'preserved@example.test');
    assert.deepEqual(restored.duplicateConflicts, []);
    assert.ok(restored.history.some((entry) => entry.action === 'asset.type-restored'));
    assert.equal(records.get(hiddenPeripheral._id).type, undefined);
    assert.equal(records.get('inventorymigration/type-field-v2').complete, true);
    assert.equal(records.get('inventorymigration/type-field-v2').recovered, 1);
});

test('full synchronization waits for type-field recovery before matching a workstation', async () => {
    const node = { _id: 'node//early-agent', type: 'node', domain: '', meshid: 'mesh//group-1', name: 'EARLY-PC', users: [] };
    const sysinfo = {
        _id: `si${node._id}`, type: 'sysinfo', domain: '', time: 1000,
        hardware: { identifiers: { chassis_serial: 'EARLY-001', product_uuid: 'eeeeeeee-0000-4000-8000-000000000001' } }
    };
    const hidden = {
        _id: 'inventoryasset//early-hidden', domain: '', assetKind: 'workstation', source: 'automatic',
        nodeid: node._id, nodeids: [node._id], meshid: node.meshid, name: node.name, status: 'Assigned',
        identity: { serial: 'EARLY-001', uuid: 'eeeeeeee-0000-4000-8000-000000000001' }, automatic: {}, manual: {},
        assignment: { mode: 'single', assignees: [{ id: 'preserved@example.test', display: 'preserved@example.test' }], pending: [], resolutions: [], initialized: true },
        duplicateConflicts: [], reviews: [], history: []
    };
    const records = new Map([[node._id, node], [sysinfo._id, sysinfo], [hidden._id, hidden]]);
    const database = {
        Get(id, callback) { callback(null, records.has(id) ? [records.get(id)] : []); },
        GetAll(callback) { callback(null, Array.from(records.values())); },
        GetAllTypeNoTypeField(type, domain, callback) {
            callback(null, Array.from(records.values()).filter((record) => record.type === type && record.domain === domain));
        },
        Set(document, callback) { records.set(document._id, JSON.parse(JSON.stringify(document))); callback(null); },
        Remove(id, callback) { records.delete(id); callback(null); }
    };
    const pluginHandler = {
        parent: { db: database, webserver: { meshes: {}, wsagents: {} }, config: { domains: { '': {} } } },
        registerPermissions() {}, getAccessPermissions() { return Promise.resolve(() => true); }
    };
    const plugin = require('../inventory').inventory(pluginHandler);
    const response = await runRescan(plugin, 'type-field-recovery-rescan');
    assert.equal(response.ok, true);

    const workstations = Array.from(records.values()).filter((record) => record.type === 'inventoryasset' && record.assetKind === 'workstation');
    assert.equal(workstations.length, 1);
    assert.equal(workstations[0]._id, hidden._id);
    assert.equal(workstations[0].assignment.assignees[0].id, 'preserved@example.test');
    assert.equal(records.get('inventorymigration/type-field-v2').complete, true);
});

test('inventory list overlays live connectivity and reports every current MeshCentral record without writing', async () => {
    const asset = {
        _id: 'inventoryasset//multi-node', type: 'inventoryasset', domain: '', assetKind: 'workstation', source: 'automatic',
        nodeid: 'node//old', nodeids: ['node//old', 'node//new'], meshid: 'mesh//group-1', name: 'DEMO-LAP-027',
        identity: { serial: 'SERIAL-027', uuid: '27000000-0000-4000-8000-000000000027' },
        automatic: { online: false, nodeExists: true, condition: 'Offline' }, manual: {},
        assignment: { mode: 'unassigned', assignees: [], pending: [] }, reviews: [], identityConflicts: [], duplicateConflicts: []
    };
    let writes = 0;
    const database = {
        Get(id, callback) { callback(null, []); },
        GetAllTypeNoTypeField(type, domain, callback) {
            if (type === 'inventoryasset') return callback(null, [asset]);
            if (type === 'node') return callback(null, [
                { _id: 'node//old', domain: '', meshid: 'mesh//group-1', name: 'DEMO-LAP-027 old' },
                { _id: 'node//new', domain: '', meshid: 'mesh//group-1', name: 'DEMO-LAP-027' }
            ]);
            if (type === 'lastconnect') return callback(null, [{ _id: 'lcnode//new', time: 9000 }]);
            callback(null, []);
        },
        Set(document, callback) { writes++; callback(null); }, Remove() {}
    };
    const pluginHandler = {
        parent: {
            db: database,
            GetConnectivityState(nodeid) { return { connectivity: nodeid === 'node//new' ? 1 : 0 }; },
            webserver: { GetAllMeshIdWithRights() { return ['mesh//group-1']; }, meshes: {}, wsagents: {} },
            config: { domains: { '': {} } }
        },
        registerPermissions() {}, getAccessPermissions() { return Promise.resolve(() => true); }
    };
    const plugin = require('../inventory').inventory(pluginHandler);
    const session = {
        domain: { id: '' }, user: { _id: 'user//admin', domain: '', siteadmin: 0xFFFFFFFF },
        ws: { send(message) { session.response(JSON.parse(message)); } }
    };
    const response = await new Promise((resolve) => {
        session.response = resolve;
        plugin.serveraction({ requestId: 'live-list', pluginaction: 'list' }, session);
    });
    assert.equal(response.ok, true);
    assert.equal(writes, 0);
    assert.equal(response.result.assets[0].automatic.online, true);
    assert.equal(response.result.assets[0].automatic.condition, 'Online');
    assert.equal(response.result.assets[0].linkedNodeCount, 2);
    assert.deepEqual(response.result.assets[0].linkedNodes.map((node) => [node.name, node.online]), [['DEMO-LAP-027', true], ['DEMO-LAP-027 old', false]]);
    assert.equal(response.result.summary.review, 1);
});

test('reviews can be cleared and older MeshCentral records deleted, within the user\'s rights', async () => {
    const records = new Map(), nodes = new Set(['node//old', 'node//new']), rights = { value: 0x8000 };
    const put = (id, extra) => records.set(id, Object.assign({
        _id: id, type: 'inventoryasset', domain: '', assetKind: 'workstation', source: 'automatic', meshid: 'mesh//one', nodeid: '', nodeids: [], name: id.split('//')[1],
        status: 'Available', identity: { serial: '', uuid: '' }, automatic: { nodeExists: true }, manual: {}, assignment: { mode: 'unassigned', assignees: [], pending: [] }, reviews: [], identityConflicts: [], duplicateConflicts: [], history: []
    }, extra));
    put('inventoryasset//pc', { nodeid: 'node//old', nodeids: ['node//old', 'node//new'], identity: { serial: 'SERIAL-9', uuid: '' }, duplicateConflicts: [{ kind: 'automatic-identity-duplicate', otherAssetId: 'inventoryasset//x', matches: ['serial'] }] });
    put('inventoryasset//bare', { nodeid: 'node//bare', nodeids: ['node//bare'] });
    put('inventoryasset//hidden', { meshid: 'mesh//two' });
    const database = {
        Get(id, callback) { callback(null, id === 'sinode//old' ? [{ _id: id, hardware: { identifiers: { bios_serial: oldSerial } } }] : id.startsWith('node/') ? (nodes.has(id) ? [{ _id: id }] : []) : records.has(id) ? [JSON.parse(JSON.stringify(records.get(id)))] : []); },
        GetAllTypeNoTypeField(type, domain, callback) {
            if (type === 'node') return callback(null, [...nodes].map((id) => ({ _id: id, domain: '', meshid: 'mesh//one', name: id.slice(6) })));
            if (type === 'lastconnect') return callback(null, [{ _id: 'lcnode//old', time: 5 }]);
            callback(null, type === 'inventoryasset' ? [...records.values()] : []);
        },
        Set(document, callback) { records.set(document._id, JSON.parse(JSON.stringify(document))); callback(null); }, Remove() {}
    };
    let allowed = true, oldSerial = 'OTHER-PC';
    const plugin = require('../inventory').inventory({
        parent: { db: database, GetConnectivityState: (id) => ({ connectivity: id === 'node//new' ? 1 : 0 }), config: { domains: { '': {} } },
            webserver: { GetAllMeshIdWithRights: () => ['mesh//one'], GetNodeRights: () => rights.value, meshes: { 'mesh//one': { name: 'One' } }, wsagents: {} } },
        registerPermissions() {}, getAccessPermissions: () => Promise.resolve((name) => name === 'can_view' || allowed)
    });
    const session = { domain: { id: '' }, user: { _id: 'user//manager', domain: '', siteadmin: 0 }, ws: { send(message) { session.response(JSON.parse(message)); } } };
    const invoke = (pluginaction, extra) => new Promise((resolve) => { session.response = resolve; plugin.serveraction({ requestId: 'r', pluginaction, ...extra }, session); });
    const pc = { assetId: 'inventoryasset//pc' };

    let list = (await invoke('list')).result;
    assert.equal(list.summary.review, 2);
    let response = await invoke('review', { ...pc, reviewAction: 'reviewed', reason: 'multiple-records' });
    assert.deepEqual(response.result.asset.reviewed.map((item) => [item.reason, item.by]), [['multiple-records', 'user//manager']]);
    assert.equal((await invoke('review', { ...pc, reviewAction: 'reviewed', reason: 'identity-missing' })).ok, false, 'a reason that does not apply');
    assert.equal((await invoke('review', { ...pc, reviewAction: 'reopen', reason: 'multiple-records' })).result.asset.reviewed.length, 0);

    response = await invoke('review-bulk', { items: [{ ...pc, reasons: ['multiple-records', 'duplicate-asset'] }, { assetId: 'inventoryasset//bare', reasons: ['identity-missing'] }, { assetId: 'inventoryasset//hidden', reasons: ['identity-missing'] }] });
    assert.equal(response.result.failed, 1, 'a workstation outside the user\'s device groups');
    assert.equal(records.get('inventoryasset//hidden').reviewed, undefined);
    list = (await invoke('list')).result;
    assert.equal(list.summary.review, 0);

    // A change brings the review back.
    records.get('inventoryasset//pc').duplicateConflicts.push({ kind: 'automatic-identity-duplicate', otherAssetId: 'inventoryasset//y', matches: ['serial'] });
    assert.equal((await invoke('list')).result.summary.review, 1);

    const plan = (await invoke('get', pc)).result.asset.oldRecords;
    assert.deepEqual(plan, { keep: 'node//new', remove: ['node//old'] });
    assert.equal((await invoke('old-records-done', pc)).ok, false, 'nothing was confirmed');
    assert.equal((await invoke('old-records-check', { ...pc, keep: 'node//old', nodeids: ['node//new'] })).ok, false, 'never the current record');
    rights.value = 0x100008;
    assert.equal((await invoke('old-records-check', { ...pc, keep: plan.keep, nodeids: plan.remove })).ok, false, 'needs the MeshCentral right');
    rights.value = 0x8000; allowed = false;
    for (const [action, extra] of [['old-records-check', { keep: plan.keep, nodeids: plan.remove }], ['review', { reviewAction: 'reviewed', reason: 'duplicate-asset' }]]) assert.equal((await invoke(action, { ...pc, ...extra })).ok, false, action);
    allowed = true;
    assert.match((await invoke('old-records-check', { ...pc, keep: plan.keep, nodeids: plan.remove })).error, /does not report the same serial number/);
    oldSerial = 'SERIAL-9';
    assert.deepEqual((await invoke('old-records-check', { ...pc, keep: plan.keep, nodeids: plan.remove })).result.nodeids, ['node//old']);
    nodes.delete('node//old');
    response = await invoke('old-records-done', pc);
    assert.equal(response.result.removed, 1);
    assert.equal(response.result.asset.nodeid, 'node//new');
    assert.equal(response.result.asset.linkedNodeCount, 1);
    assert.ok(records.get('inventoryasset//pc').history.some((item) => item.action === 'node.removed' && item.actor === 'user//manager'));
});

test('computers combined by a placeholder serial number and UUID get their own records', async () => {
    const names = ['OLD-A', 'OLD-B', 'PC-KIM', 'PC-SAM'], uuid = '41564E49-494C-0044-0000-000000000000', online = new Set(['node//PC-KIM', 'node//PC-SAM']);
    const users = { 'PC-KIM': ['CORP\\\\kim'], 'PC-SAM': ['CORP\\\\sam'] }, records = new Map();
    const nodes = names.map((name) => ({ _id: `node//${name}`, type: 'node', domain: '', meshid: 'mesh//one', name, users: users[name] || [], agent: { id: 4 } }));
    const sysinfo = nodes.map((node) => ({ _id: `si${node._id}`, type: 'sysinfo', domain: '', time: 1, hardware: { identifiers: { chassis_serial: 'INVALID', bios_serial: 'INVALID', product_uuid: uuid } } }));
    records.set('inventoryasset//all', {
        _id: 'inventoryasset//all', type: 'inventoryasset', domain: '', assetKind: 'workstation', source: 'automatic', nodeid: 'node//PC-SAM', nodeids: ['node//removed', ...nodes.map((node) => node._id)], meshid: 'mesh//one', name: 'PC-SAM', status: 'Assigned',
        identity: { serial: 'INVALID', uuid: uuid.toLowerCase() }, automatic: {}, manual: { location: 'Lab' }, reviews: [], history: [{ at: 1, actor: 'system', action: 'asset.created', details: 'x' }],
        assignment: { mode: 'single', assignees: [{ id: 'corp\\\\kim', display: 'CORP\\\\kim', source: 'agent' }], pending: [{ id: 'corp\\\\sam', display: 'CORP\\\\sam' }], initialized: true }
    });
    const database = {
        Get(id, callback) { callback(null, records.has(id) ? [JSON.parse(JSON.stringify(records.get(id)))] : []); },
        GetAllTypeNoTypeField(type, domain, callback) { callback(null, JSON.parse(JSON.stringify(type === 'node' ? nodes : type === 'sysinfo' ? sysinfo : [...records.values()].filter((record) => record.type === type)))); },
        Set(document, callback) { records.set(document._id, JSON.parse(JSON.stringify(document))); callback(null); }, Remove(id, callback) { records.delete(id); callback(null); }
    };
    const plugin = require('../inventory').inventory({
        parent: { db: database, GetConnectivityState: (id) => ({ connectivity: online.has(id) ? 1 : 0 }), webserver: { meshes: {}, wsagents: {} }, config: { domains: { '': {} } } },
        registerPermissions() {}, getAccessPermissions: () => Promise.resolve(() => true)
    });
    const workstations = () => [...records.values()].filter((record) => record.type === 'inventoryasset');
    assert.equal((await runRescan(plugin)).ok, true);
    const first = workstations().map((asset) => [asset.name, asset.nodeids.join(), asset.status, asset.assignment.assignees.map((user) => user.display).join(), asset.assignment.pending.length]).sort();
    assert.deepEqual(first, [
        ['OLD-A', 'node//OLD-A', 'Discovered', '', 0], ['OLD-B', 'node//OLD-B', 'Discovered', '', 0],
        ['PC-KIM', 'node//PC-KIM', 'Assigned', 'CORP\\\\kim', 0], ['PC-SAM', 'node//PC-SAM', 'Assigned', 'CORP\\\\sam', 0]
    ]);
    const kept = records.get('inventoryasset//all');
    assert.equal(kept.name, 'PC-KIM', 'the record stays with the computer of its assigned user'); assert.equal(kept.manual.location, 'Lab');
    assert.deepEqual(kept.identity, { serial: '', uuid: '' });
    assert.match(kept.history.find((item) => item.action === 'identity.separated').details, /PC-SAM.*OLD-|OLD-.*PC-SAM/);
    assert.equal((await runRescan(plugin, 'again')).ok, true);
    assert.equal(workstations().length, 4, 'they stay separate');
    assert.equal(records.get('inventoryasset//all').history.filter((item) => item.action === 'identity.separated').length, 1);
});

test('the audit log keeps changes, settings and deletions, and needs Manage inventory', async () => {
    const records = new Map([['inventoryasset//pc', {
        _id: 'inventoryasset//pc', type: 'inventoryasset', domain: '', assetKind: 'workstation', source: 'automatic', nodeid: 'node//gone', nodeids: ['node//gone'], meshid: 'mesh//one', name: 'PC-9', status: 'Available',
        identity: { serial: 'SERIAL-9', uuid: '' }, automatic: { nodeExists: false }, manual: { assetTag: 'TAG-9' }, assignment: { mode: 'single', assignees: [{ id: 'kim', display: 'kim' }], pending: [] }, reviews: [],
        history: [{ at: Date.now() - 5 * 86400000, actor: 'agent', action: 'assignment.auto', details: 'Automatically assigned to kim' }]
    }]]);
    const database = {
        Get(id, callback) { callback(null, records.has(id) ? [JSON.parse(JSON.stringify(records.get(id)))] : []); },
        GetAll(callback) { callback(null, [...records.values()]); },
        GetAllTypeNoTypeField(type, domain, callback) { callback(null, [...records.values()].filter((record) => record.type === type).map((record) => JSON.parse(JSON.stringify(record)))); },
        Set(document, callback) { records.set(document._id, JSON.parse(JSON.stringify(document))); callback(null); }, Remove(id, callback) { records.delete(id); callback(null); }
    };
    let granted = ['can_view', 'can_manage'];
    const plugin = require('../inventory').inventory({
        parent: { db: database, webserver: { GetAllMeshIdWithRights: () => ['mesh//one'], meshes: {}, wsagents: {} }, config: { domains: { '': {} } } },
        registerPermissions() {}, getAccessPermissions: () => Promise.resolve((name) => name === '_ALL_' ? granted : granted.includes(name))
    });
    const session = { domain: { id: '' }, user: { _id: 'user//sam', domain: '', siteadmin: 0 }, ws: { send(message) { session.response(JSON.parse(message)); } } };
    const invoke = (pluginaction, extra) => new Promise((resolve) => { session.response = resolve; plugin.serveraction({ requestId: 'r', pluginaction, ...extra }, session); });
    const pc = { assetId: 'inventoryasset//pc' };

    assert.equal((await invoke('update', { ...pc, changes: { status: 'In Repair', location: 'Lab', notes: 'secret note' } })).ok, true);
    assert.equal((await invoke('settings-update', { settings: { mode: 'disabled', days: 30, ignoredUsers: ['svc'], auditDays: 730 } })).ok, true);
    assert.equal((await invoke('settings-update', { settings: { mode: 'disabled', days: 30, auditDays: 3 } })).ok, false);
    const backup = (await invoke('backup-export')).result.backup;
    assert.equal(backup.records.some((record) => record._id.startsWith('inventoryaudit')), false, 'the backup leaves out the log');
    assert.equal((await invoke('delete', { ...pc, confirm: true })).ok, true);
    assert.equal(records.has('inventoryasset//pc'), false);

    let result = (await invoke('audit-list', { by: 'users' })).result;
    assert.deepEqual(result.entries.map((item) => [item.action, item.details]).reverse(), [
        ['lifecycle.changed', 'Status: Available \u2192 In Repair; Location: empty \u2192 Lab; Notes changed'],
        ['settings.changed', 'Stale detection: follows MeshCentral \u2192 off; Ignored accounts added: svc; Audit log kept: 365 days \u2192 730 days'],
        ['backup.downloaded', `${backup.recordCount} records`],
        ['asset.deleted', 'Deleted workstation; Serial number: SERIAL-9; Asset tag: TAG-9; Assigned to: kim']
    ]);
    assert.deepEqual(result.users, ['user//sam']);
    result = (await invoke('audit-list', { search: 'PC-9', by: 'automatic', request: 7 })).result;
    assert.ok(result.entries.some((item) => item.details === 'Automatically assigned to kim' && item.deleted), 'history from before the log stays after deletion');
    assert.equal(result.request, 7);

    assert.equal((await invoke('backup-restore', { backup, confirm: 'RESTORE INVENTORY' })).ok, true);
    result = (await invoke('audit-list', {})).result;
    assert.equal(result.entries[0].action, 'backup.restored', JSON.stringify(result.entries[0]));
    assert.ok(result.entries.some((item) => item.action === 'asset.deleted'), 'a restore does not change the log');
    assert.equal(result.entries.filter((item) => item.details === 'Automatically assigned to kim').length, 1);
    assert.equal((await invoke('audit-export', {})).result.entries.length, result.total);

    granted = ['can_view', 'can_sync'];
    for (const action of ['audit-list', 'audit-export']) assert.equal((await invoke(action, {})).ok, false, action);
});

test('dashboard search is limited to asset name and assigned user', () => {
    const view = fs.readFileSync(path.join(__dirname, '..', 'views', 'inventory.handlebars'), 'utf8');
    const filteredStart = view.indexOf('function filteredAssets()');
    const filteredEnd = view.indexOf('function renderRows()', filteredStart);
    const filteredSource = view.substring(filteredStart, filteredEnd);
    assert.match(filteredSource, /var haystack = \[asset\.name, assignmentText\(asset\)\]/);
    assert.doesNotMatch(filteredSource, /identity\.uuid|identity\.serial|manual\.location|automatic\.model/);
    assert.match(view, /Search device or assigned user/);
});

test('dashboard actions share the inventory tab row, settings have their own tab, and detail saves track dirty state', () => {
    const view = fs.readFileSync(path.join(__dirname, '..', 'views', 'inventory.handlebars'), 'utf8');
    const tabbarStart = view.indexOf('<div class="inv-tabbar">');
    const settingsStart = view.indexOf('id="settingsPage"');
    const tabbar = view.substring(tabbarStart, settingsStart);
    assert.ok(tabbarStart >= 0);
    assert.ok(settingsStart > tabbarStart);
    assert.match(tabbar, /id="inventoryTabs"/);
    for (const id of ['exportButton', 'rescanButton', 'settingsTab', 'addWorkstationButton', 'templateButton', 'importButton', 'addPeripheralButton']) {
        assert.match(tabbar, new RegExp(`id="${id}"`));
    }
    assert.doesNotMatch(view, /inv-dashboard-actions/);
    assert.match(view, /No changes to save\./);
    assert.match(view, /function updateDetailDirty\(\)/);
    assert.match(view, /JSON\.stringify\(detailFormValue\(\)\) !== state\.detailBaseline/);
    assert.match(view, /id="saveButton"[^>]*disabled/);
    assert.match(view, /id="revertButton"[^>]*disabled/);
    assert.doesNotMatch(view, /settingsModal|settingsButton/);
    assert.match(view, /\.inv-modal-backdrop, \.inv-modal-backdrop\.modal \{[^}]*inset: 0;/s);
    assert.doesNotMatch(view, /id="backToInventoryButton"/);
    assert.match(view, /id="activityIndicator"/);
    assert.match(view, /Synchronizing devices… This can take a few minutes\./);
    assert.match(view, /Preparing Inventory backup…/);
    assert.match(view, /Validating and restoring Inventory backup…/);
    assert.match(view, /setAttribute\('aria-busy'/);
    assert.match(view, /id="downloadBackupButton"/);
    assert.match(view, /id="restoreBackupButton"/);
    assert.match(view, /new Blob\(\[text\]/);
    assert.match(view, /confirm: 'RESTORE INVENTORY'/);
});

test('browser application script is valid JavaScript after boot data is rendered', () => {
    const template = fs.readFileSync(path.join(root, 'views', 'inventory.handlebars'), 'utf8');
    assert.match(template, /id="typeFilter"/);
    assert.match(template, /All peripheral types/);
    const blocks = [...template.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)].map((match) => match[1]);
    assert.equal(blocks.length, 3);
    const rendered = blocks.join('\n').replace('{{{boot}}}', JSON.stringify({
        nodeid: '', mode: 'dashboard', user: {}, permissions: ['can_view'], lifecycleStates: []
    }));
    assert.doesNotThrow(() => new vm.Script(rendered, { filename: 'inventory.handlebars.inline.js' }));
});

test('full Inventory backup downloads and restores only Inventory-owned records', async () => {
    const initial = [
        { _id: 'node//device-1', type: 'node', domain: '', name: 'Mesh node' },
        { _id: 'inventoryasset//asset-1', type: 'inventoryasset', domain: '', name: 'Workstation', assignment: { assignees: [] } },
        { _id: 'inventoryasset//legacy-peripheral', domain: '', assetKind: 'peripheral', name: 'Legacy peripheral' },
        { _id: 'inventoryassetbackup//manual-1', type: 'inventoryassetbackup', domain: '', assetId: 'inventoryasset//manual-1', asset: { _id: 'inventoryasset//manual-1' } },
        { _id: 'inventorysettings/', type: 'inventorysettings', domain: '', mode: 'custom', days: 45 },
        { _id: 'inventorymigration/type-field-v2', type: 'inventorymigration', complete: true }
    ];
    const records = new Map(initial.map((record) => [record._id, JSON.parse(JSON.stringify(record))]));
    const database = {
        Get(id, callback) { callback(null, records.has(id) ? [records.get(id)] : []); },
        GetAll(callback) { callback(null, Array.from(records.values())); },
        GetAllTypeNoTypeField(type, domain, callback) {
            callback(null, Array.from(records.values()).filter((record) => record.type === type && record.domain === domain));
        },
        Set(record, callback) { records.set(record._id, JSON.parse(JSON.stringify(record))); callback(null); },
        Remove(id, callback) { records.delete(id); callback(null); }
    };
    const pluginHandler = {
        parent: { db: database, webserver: {}, config: { domains: { '': {} } } },
        registerPermissions() {},
        getAccessPermissions() { return Promise.resolve(() => true); }
    };
    const plugin = require('../inventory').inventory(pluginHandler);
    const session = {
        domain: { id: '' }, user: { _id: 'user//admin', domain: '', siteadmin: 0xFFFFFFFF },
        ws: { send(message) { session.response(JSON.parse(message)); } }
    };
    const invoke = (pluginaction, extra) => new Promise((resolve) => {
        session.response = resolve;
        plugin.serveraction(Object.assign({ requestId: pluginaction, pluginaction }, extra || {}), session);
    });

    const exported = await invoke('backup-export');
    assert.equal(exported.ok, true);
    assert.equal(exported.result.kind, 'backup');
    const backup = exported.result.backup;
    assert.equal(backup.format, 'meshcentral-inventory-backup');
    assert.equal(backup.schemaVersion, 1);
    assert.equal(backup.recordCount, 5);
    assert.equal(backup.counts.untyped, 1);
    assert.equal(backup.records.some((record) => record._id === 'node//device-1'), false);

    records.get('inventoryasset//asset-1').name = 'Changed after backup';
    records.delete('inventorysettings/');
    records.set('inventoryasset//added-later', { _id: 'inventoryasset//added-later', type: 'inventoryasset', domain: '', name: 'Added later' });
    const restored = await invoke('backup-restore', { backup, confirm: 'RESTORE INVENTORY' });
    assert.equal(restored.ok, true);
    assert.equal(restored.result.kind, 'backup-restored');
    assert.equal(restored.result.restored, 5);
    assert.equal(restored.result.removed, 1);
    assert.equal(records.get('inventoryasset//asset-1').name, 'Workstation');
    assert.equal(records.get('inventorysettings/').days, 45);
    assert.equal(records.has('inventoryasset//added-later'), false);
    assert.equal(records.get('node//device-1').name, 'Mesh node');
});

test('Inventory restore rejects non-Inventory records before changing the database', async () => {
    const records = new Map([
        ['inventoryasset//safe', { _id: 'inventoryasset//safe', type: 'inventoryasset', domain: '', name: 'Safe' }],
        ['node//device-1', { _id: 'node//device-1', type: 'node', domain: '', name: 'Node' }]
    ]);
    let writes = 0;
    let removals = 0;
    const database = {
        Get() {},
        GetAll(callback) { callback(null, Array.from(records.values())); },
        GetAllTypeNoTypeField(type, domain, callback) { callback(null, []); },
        Set(record, callback) { writes++; callback(null); },
        Remove(id, callback) { removals++; callback(null); }
    };
    const pluginHandler = {
        parent: { db: database, webserver: {}, config: { domains: { '': {} } } },
        registerPermissions() {},
        getAccessPermissions() { return Promise.resolve(() => true); }
    };
    const plugin = require('../inventory').inventory(pluginHandler);
    const session = {
        domain: { id: '' }, user: { _id: 'user//admin', domain: '', siteadmin: 0xFFFFFFFF },
        ws: { send(message) { session.response(JSON.parse(message)); } }
    };
    const badRecords = [{ _id: 'node//injected', type: 'node', domain: '', name: 'Injected' }];
    const backup = {
        format: 'meshcentral-inventory-backup', schemaVersion: 1, pluginVersion: 'test',
        exportedAt: new Date().toISOString(), recordCount: 1,
        checksum: crypto.createHash('sha256').update(JSON.stringify(badRecords)).digest('hex'), records: badRecords
    };
    const response = await new Promise((resolve) => {
        session.response = resolve;
        plugin.serveraction({ requestId: 'unsafe-restore', pluginaction: 'backup-restore', backup, confirm: 'RESTORE INVENTORY' }, session);
    });
    assert.equal(response.ok, false);
    assert.match(response.error, /outside the Inventory namespace/);
    assert.equal(writes, 0);
    assert.equal(removals, 0);
});

test('failed Inventory restore rolls back overwritten and newly added records', async () => {
    const records = new Map([
        ['inventoryasset//safe', { _id: 'inventoryasset//safe', type: 'inventoryasset', domain: '', name: 'Current value' }],
        ['inventoryasset//obsolete', { _id: 'inventoryasset//obsolete', type: 'inventoryasset', domain: '', name: 'Keep after rollback' }],
        ['node//device-1', { _id: 'node//device-1', type: 'node', domain: '', name: 'Node' }]
    ]);
    let failRemoval = true;
    const database = {
        Get(id, callback) { callback(null, []); },
        GetAll(callback) { callback(null, Array.from(records.values())); },
        GetAllTypeNoTypeField(type, domain, callback) { callback(null, []); },
        Set(record, callback) { records.set(record._id, JSON.parse(JSON.stringify(record))); callback(null); },
        Remove(id, callback) {
            if (id === 'inventoryasset//obsolete' && failRemoval) {
                failRemoval = false;
                callback(new Error('simulated delete failure'));
                return;
            }
            records.delete(id);
            callback(null);
        }
    };
    const pluginHandler = {
        parent: { db: database, webserver: {}, config: { domains: { '': {} } } },
        registerPermissions() {}, getAccessPermissions() { return Promise.resolve(() => true); }
    };
    const plugin = require('../inventory').inventory(pluginHandler);
    const session = {
        domain: { id: '' }, user: { _id: 'user//admin', domain: '', siteadmin: 0xFFFFFFFF },
        ws: { send(message) { session.response(JSON.parse(message)); } }
    };
    const backupRecords = [
        { _id: 'inventoryasset//safe', type: 'inventoryasset', domain: '', name: 'Backup value' },
        { _id: 'inventoryasset//new', type: 'inventoryasset', domain: '', name: 'New from backup' }
    ];
    const backup = {
        format: 'meshcentral-inventory-backup', schemaVersion: 1, pluginVersion: 'test',
        exportedAt: new Date().toISOString(), recordCount: backupRecords.length,
        checksum: crypto.createHash('sha256').update(JSON.stringify(backupRecords)).digest('hex'), records: backupRecords
    };
    const response = await new Promise((resolve) => {
        session.response = resolve;
        plugin.serveraction({ requestId: 'failed-restore', pluginaction: 'backup-restore', backup, confirm: 'RESTORE INVENTORY' }, session);
    });
    assert.equal(response.ok, false);
    assert.match(response.error, /previous Inventory data was restored/);
    assert.equal(records.get('inventoryasset//safe').name, 'Current value');
    assert.equal(records.get('inventoryasset//obsolete').name, 'Keep after rollback');
    assert.equal(records.has('inventoryasset//new'), false);
    assert.equal(records.get('node//device-1').name, 'Node');
});

test('every Inventory action needs only the matching permission, never a full administrator', async () => {
    let granted = [];
    const database = {
        GetAll(callback) { callback(null, []); }, Get(id, callback) { callback(null, []); }, Set(document, callback) { callback(null); }, Remove(id, callback) { callback(null); },
        GetAllTypeNoTypeField(type, domain, callback) { callback(null, []); }
    };
    const pluginHandler = {
        parent: { db: database, webserver: {}, config: { domains: { '': {} } } },
        registerPermissions() {}, getAccessPermissions() { return Promise.resolve((name) => name === '_ALL_' ? granted : granted.includes(name)); }
    };
    const plugin = require('../inventory').inventory(pluginHandler);
    const session = {
        domain: { id: '' }, user: { _id: 'user//manager', domain: '', siteadmin: 0 },
        ws: { send(message) { session.response(JSON.parse(message)); } }
    };
    const invoke = (pluginaction, extra) => new Promise((resolve) => {
        session.response = resolve;
        plugin.serveraction(Object.assign({ requestId: pluginaction, pluginaction }, extra || {}), session);
    });
    const actions = [['backup-export'], ['settings-update', { settings: { mode: 'disabled', days: 30 } }], ['rescan'], ['workstation-create', { workstation: { name: 'PC' } }]];

    granted = ['can_view'];
    for (const [name, extra] of actions.concat([['backup-restore', { confirm: 'RESTORE INVENTORY' }]])) {
        const response = await invoke(name, extra);
        assert.equal(response.ok, false, name);
        assert.match(response.error, /Permission denied/, name);
    }
    assert.equal((await invoke('list')).result.settings, null);

    granted = ['can_view', 'can_manage'];
    for (const [name, extra] of actions) {
        const response = await invoke(name, extra);
        assert.equal(response.ok, true, name + ': ' + response.error);
    }
    assert.ok((await invoke('list')).result.settings);
    assert.doesNotMatch((await invoke('backup-restore', { confirm: 'RESTORE INVENTORY', backup: {} })).error, /administrator|Permission/);

    granted = ['can_view', 'can_sync'];
    assert.equal((await invoke('rescan')).ok, true);
    assert.equal((await invoke('backup-export')).ok, false);
});

test('custom navigation clears all modern and classic selected-state classes', () => {
    const server = fs.readFileSync(path.join(root, 'inventory.js'), 'utf8');
    assert.match(server, /classList\.remove\('active', 'lbbuttonsel', 'lbbuttonsel2'\)/);
    assert.match(server, /classList\.remove\('style3sel', 'fullselect', 'semiselect'\)/);
});

test('plugin works in the UI the user picks and follows its theme', () => {
    const server = fs.readFileSync(path.join(root, 'inventory.js'), 'utf8');
    const template = fs.readFileSync(path.join(root, 'views', 'inventory.handlebars'), 'utf8');
    assert.doesNotMatch(server, /uiViewMode|sitestyle|toggleModernUIMenuItem/, 'no forced modern UI');
    assert.match(template, /getElementById\('theme-stylesheet'\)/);
    // The page copies MeshCentral's own stylesheets and follows its theme.
    assert.match(template, /querySelectorAll\('head link\[rel~="stylesheet"\], head style'\)/);
    assert.match(template, /observe\(theme, \{ attributes: true, attributeFilter: \['href'\] \}\)/);
    assert.doesNotMatch(template, /--inv-accent|--inv-fg/, 'no palette of its own');
});

test('main Inventory navigation clears stale asset detail while refresh restoration preserves it', () => {
    const server = fs.readFileSync(path.join(root, 'inventory.js'), 'utf8');
    const template = fs.readFileSync(path.join(root, 'views', 'inventory.handlebars'), 'utf8');
    assert.match(server, /openInventory\(true\)/);
    assert.match(server, /preserveDetail !== true/);
    assert.match(server, /searchParams\.delete\('inventoryasset'\)/);
    assert.match(template, /showDashboard: function \(\)/);
});

test('Inventory page chrome uses a body class and one stylesheet, not edits to MeshCentral elements', () => {
    const previousDocument = global.document;
    const classes = new Set(['night']);
    const appended = [];
    const page = { insertBefore(node) { appended.push(node); } };
    try {
        global.document = {
            body: { classList: { toggle(name, on) { if (on) classes.add(name); else classes.delete(name); }, remove(name) { classes.delete(name); }, contains(name) { return classes.has(name); } } },
            head: { appendChild(node) { appended.push(node); } },
            createElement(tag) { return { tagName: tag, id: '', className: '', textContent: '' }; },
            getElementById(id) {
                if (id === 'p43') return page;
                return appended.find((node) => node.id === id) || null;
            }
        };
        const pluginHandler = { parent: { db: {}, webserver: {}, config: { domains: { '': {} } } }, registerPermissions() {} };
        const plugin = require('../inventory').inventory(pluginHandler);
        plugin.setInventoryHostChrome(true);
        assert.ok(classes.has('inventory-page'));
        const style = appended.find((node) => node.id === 'InventoryHostStyle');
        assert.match(style.textContent, /body\.inventory-page #p43 > h1/);
        assert.match(style.textContent, /body\.inventory-page #ServerSubMenuSpan/);
        assert.match(style.textContent, /body\.inventory-page:not\(\.inventory-detail\) #p43BackButton/);
        assert.equal(appended.find((node) => node.id === 'p43InventoryTitle').textContent, 'Inventory');
        plugin.setInventoryDetail(true);
        assert.ok(classes.has('inventory-detail'));
        plugin.setInventoryHostChrome(false);
        assert.equal(classes.has('inventory-page'), false);
        assert.equal(classes.has('inventory-detail'), false);
        assert.ok(classes.has('night'), 'MeshCentral classes are untouched');
        assert.equal(appended.filter((node) => node.id === 'InventoryHostStyle').length, 1);
    } finally {
        global.document = previousDocument;
    }
});

test('returning to Inventory reuses its loaded iframe instead of reloading it', () => {
    const previousWindow = global.window;
    const previousDocument = global.document;
    const previousUrlargs = global.urlargs;
    const previousGo = global.go;
    const previousGoPlugin = global.goPlugin;
    let dashboardCalls = 0;
    let goCalls = 0;
    let pluginLoads = 0;
    const location = { href: 'https://mesh.example/?viewmode=3' };
    const frame = {
        getAttribute(name) { return name === 'src' ? '/pluginadmin.ashx?pin=inventory' : null; },
        contentWindow: { InventoryApp: { showDashboard() { dashboardCalls++; } } }
    };
    try {
        global.window = {
            location,
            history: { replaceState(_state, _title, nextUrl) { location.href = new URL(nextUrl, location.href).href; } }
        };
        global.document = { title: 'MeshCentral', getElementById(id) { return id === 'p43iframe' ? frame : null; } };
        global.urlargs = { viewmode: '3' };
        global.go = function (page) { if (page === 43) goCalls++; };
        global.goPlugin = function () { pluginLoads++; };
        const pluginHandler = {
            parent: { db: {}, webserver: {}, config: { domains: { '': {} } } },
            registerPermissions() {}
        };
        const plugin = require('../inventory').inventory(pluginHandler);
        pluginHandler.inventory = plugin;
        plugin.setInventoryUrlMarker = function () {};
        plugin.setInventoryHostChrome = function () {};
        plugin.fitInventoryFrame = function () {};
        plugin.setInventoryHeading = function () {};
        plugin.setInventorySelected = function () {};
        plugin.openInventory(false);
        assert.equal(dashboardCalls, 1);
        assert.equal(goCalls, 1);
        assert.equal(pluginLoads, 0);
    } finally {
        global.window = previousWindow;
        global.document = previousDocument;
        global.urlargs = previousUrlargs;
        if (previousGo === undefined) delete global.go; else global.go = previousGo;
        if (previousGoPlugin === undefined) delete global.goPlugin; else global.goPlugin = previousGoPlugin;
    }
});

test('leaving Inventory removes its route without changing the MeshCentral device route', () => {
    const previousWindow = global.window;
    const previousDocument = global.document;
    const previousUrlargs = global.urlargs;
    const startingUrl = 'https://mesh.example/?viewmode=11&gotonode=device-1&inventoryplugin=1&inventorytab=workstations&inventoryasset=asset-1';
    const location = { href: startingUrl };
    global.window = {
        location,
        history: {
            replaceState(_state, _title, nextUrl) { location.href = new URL(nextUrl, location.href).href; }
        }
    };
    global.document = { title: 'MeshCentral', getElementById() { return null; } };
    global.urlargs = {
        viewmode: '11', gotonode: 'device-1', inventoryplugin: '1',
        inventorytab: 'workstations', inventoryasset: 'asset-1'
    };
    try {
        const pluginHandler = {
            parent: { db: {}, webserver: {}, config: { domains: { '': {} } } },
            registerPermissions() {}
        };
        const plugin = require('../inventory').inventory(pluginHandler);
        plugin.setInventoryUrlMarker(false);
        const url = new URL(location.href);
        assert.equal(url.searchParams.get('viewmode'), '11');
        assert.equal(url.searchParams.get('gotonode'), 'device-1');
        for (const key of ['inventoryplugin', 'inventorytab', 'inventoryasset']) {
            assert.equal(url.searchParams.has(key), false);
            assert.equal(Object.hasOwn(global.urlargs, key), false);
        }
    } finally {
        global.window = previousWindow;
        global.document = previousDocument;
        global.urlargs = previousUrlargs;
    }
});

test('leaving Inventory refreshes the host My Devices panel after navigation completes', () => {
    const previousWindow = global.window;
    const previousDocument = global.document;
    const previousCurrentView = global.xxcurrentView;
    const previousAdjustPanels = global.adjustPanels;
    const previousOnDevicesScrollEx = global.onDevicesScrollEx;
    let panelRefreshes = 0;
    let deviceRefreshes = 0;
    try {
        global.window = { setTimeout(callback) { callback(); } };
        global.document = { getElementById() { return null; }, querySelector() { return null; } };
        global.xxcurrentView = 43;
        global.adjustPanels = function () { panelRefreshes++; };
        global.onDevicesScrollEx = function () { deviceRefreshes++; };
        const pluginHandler = {
            parent: { db: {}, webserver: {}, config: { domains: { '': {} } } },
            registerPermissions() {}
        };
        const plugin = require('../inventory').inventory(pluginHandler);
        pluginHandler.inventory = plugin;
        plugin.fitInventoryFrame = function () {};
        plugin.setInventoryUrlMarker = function () {};
        plugin.setInventoryHeading = function () {};
        plugin.setInventorySelected = function () {};
        plugin.goPageStart(1);
        assert.equal(panelRefreshes, 1);
        assert.equal(deviceRefreshes, 1);
    } finally {
        global.window = previousWindow;
        global.document = previousDocument;
        if (previousCurrentView === undefined) delete global.xxcurrentView;
        else global.xxcurrentView = previousCurrentView;
        if (previousAdjustPanels === undefined) delete global.adjustPanels;
        else global.adjustPanels = previousAdjustPanels;
        if (previousOnDevicesScrollEx === undefined) delete global.onDevicesScrollEx;
        else global.onDevicesScrollEx = previousOnDevicesScrollEx;
    }
});

test('dashboard and per-device iframes only consume their own responses', () => {
    const server = fs.readFileSync(path.join(root, 'inventory.js'), 'utf8');
    const template = fs.readFileSync(path.join(root, 'views', 'inventory.handlebars'), 'utf8');
    assert.match(template, /frameRequestPrefix/);
    assert.match(template, /pendingRequests\[message\.requestId\]/);
    assert.match(template, /return false;/);
    assert.match(template, /delete state\.pendingRequests\[sentRequestId\]/);
    assert.match(server, /InventoryApp\.receive\(message\) === true/);
    assert.match(server, /data-inventory-nodeid/);
    assert.match(server, /!== nodeid/);
});

test('shared plugin page restores Inventory safely and clears its state for another plugin', () => {
    const server = fs.readFileSync(path.join(root, 'inventory.js'), 'utf8');
    assert.match(server, /params\.has\('inventorytab'\)/);
    assert.match(server, /params\.has\('inventoryasset'\)/);
    assert.match(server, /data-inventory-frame-watch/);
    assert.match(server, /source\.indexOf\('pin=inventory'\) < 0/);
    assert.match(server, /delete urlargs\.inventoryasset/);
    assert.match(server, /delete urlargs\.inventorytab/);
    const template = fs.readFileSync(path.join(root, 'views', 'inventory.handlebars'), 'utf8');
    assert.match(template, /window\.parent\.urlargs\.inventoryasset/);
    assert.match(template, /window\.parent\.urlargs\.inventorytab/);
});

test('Inventory owns the remaining viewport without nested page scrolling', () => {
    const server = fs.readFileSync(path.join(root, 'inventory.js'), 'utf8');
    const template = fs.readFileSync(path.join(root, 'views', 'inventory.handlebars'), 'utf8');
    assert.match(server, /fitInventoryFrame\(true\)/);
    assert.match(server, /fitInventoryFrame\(false\)/);
    assert.match(server, /window\.innerHeight - room - Math\.max\(0, top\)/);
    assert.match(server, /data-inventory-original-height/);
    assert.match(template, /html, body \{ height: 100%; min-height: 0; overflow: hidden; \}/);
    assert.match(template, /\.inv-table-wrap \{[\s\S]*?overflow: auto; overscroll-behavior: contain;/);
    assert.match(template, /\.inv-detail\.open \{[\s\S]*?height: 100%; overflow: auto;/);
    assert.doesNotMatch(template, /max-width: 1800px/);
});

test('Inventory frame fitting fills the viewport and restores the shared plugin frame', () => {
    const originalWindow = global.window;
    const originalDocument = global.document;
    const attributes = new Map();
    const frame = {
        style: { height: 'calc(100vh - 245px)', maxHeight: 'calc(100vh - 245px)' },
        hasAttribute(name) { return attributes.has(name); },
        setAttribute(name, value) { attributes.set(name, String(value)); },
        getAttribute(name) { return attributes.has(name) ? attributes.get(name) : null; },
        removeAttribute(name) { attributes.delete(name); },
        getBoundingClientRect() { return { top: 300 }; }
    };
    try {
        global.window = { innerHeight: 900 };
        global.document = { getElementById(id) { return id === 'p43iframe' ? frame : null; } };
        const pluginHandler = {
            parent: { db: { Get() {}, Set() {}, Remove() {}, GetAllTypeNoTypeField() {} }, webserver: {}, config: { domains: { '': {} } } },
            registerPermissions() {}, getAccessPermissions() { return Promise.resolve(() => true); }
        };
        const plugin = require('../inventory').inventory(pluginHandler);
        pluginHandler.inventory = plugin;
        plugin.fitInventoryFrame(true);
        assert.equal(frame.style.height, '600px');
        // MeshCentral's footer covers the bottom of the window in some layouts.
        global.document = { getElementById(id) { return id === 'p43iframe' ? frame : id === 'footer' ? { getBoundingClientRect() { return { height: 54 }; } } : null; } };
        plugin.fitInventoryFrame(true);
        assert.equal(frame.style.height, '546px');
        global.document = { getElementById(id) { return id === 'p43iframe' ? frame : null; } };
        plugin.fitInventoryFrame(true);
        assert.equal(frame.style.height, '600px');
        assert.equal(frame.style.maxHeight, '600px');
        plugin.fitInventoryFrame(false);
        assert.equal(frame.style.height, 'calc(100vh - 245px)');
        assert.equal(frame.style.maxHeight, 'calc(100vh - 245px)');
        assert.equal(attributes.has('data-inventory-original-height'), false);
    } finally {
        global.window = originalWindow;
        global.document = originalDocument;
    }
});

test('Inventory refits the shared plugin frame after MeshCentral rewrites its style', () => {
    const originalWindow = global.window;
    const originalDocument = global.document;
    const originalMutationObserver = global.MutationObserver;
    const originalCurrentView = global.xxcurrentView;
    const attributes = new Map();
    let observedOptions = null;
    let observerCallback = null;
    const frame = {
        style: { height: 'calc(100vh - 245px)', maxHeight: 'calc(100vh - 245px)' },
        hasAttribute(name) { return attributes.has(name); },
        setAttribute(name, value) { attributes.set(name, String(value)); },
        getAttribute(name) {
            if (name === 'src') return '/pluginadmin.ashx?pin=inventory';
            return attributes.has(name) ? attributes.get(name) : null;
        },
        removeAttribute(name) { attributes.delete(name); },
        getBoundingClientRect() { return { top: 300 }; }
    };
    try {
        global.window = {
            innerHeight: 900,
            addEventListener() {},
            setTimeout(callback) { callback(); }
        };
        global.xxcurrentView = 43;
        global.document = { getElementById(id) { return id === 'p43iframe' ? frame : null; } };
        global.MutationObserver = class MutationObserver {
            constructor(callback) { observerCallback = callback; }
            observe(_target, options) { observedOptions = options; }
        };
        const pluginHandler = {
            parent: { db: { Get() {}, Set() {}, Remove() {}, GetAllTypeNoTypeField() {} }, webserver: {}, config: { domains: { '': {} } } },
            registerPermissions() {}, getAccessPermissions() { return Promise.resolve(() => true); }
        };
        const plugin = require('../inventory').inventory(pluginHandler);
        pluginHandler.inventory = plugin;
        plugin.trackPluginFrame();
        assert.deepEqual(observedOptions.attributeFilter, ['src', 'style']);

        frame.style.height = 'calc(100vh - 245px)';
        frame.style.maxHeight = 'calc(100vh - 245px)';
        observerCallback([{ type: 'attributes', attributeName: 'style', target: frame }]);
        assert.equal(frame.style.height, '600px');
        assert.equal(frame.style.maxHeight, '600px');
    } finally {
        global.window = originalWindow;
        global.document = originalDocument;
        global.MutationObserver = originalMutationObserver;
        if (originalCurrentView === undefined) delete global.xxcurrentView;
        else global.xxcurrentView = originalCurrentView;
    }
});

test('Inventory frame watcher stays inactive while My Devices owns the page', () => {
    const originalWindow = global.window;
    const originalDocument = global.document;
    const originalMutationObserver = global.MutationObserver;
    const originalCurrentView = global.xxcurrentView;
    let observerCallback = null;
    const attributes = new Map();
    const frame = {
        style: { height: 'calc(100vh - 245px)', maxHeight: 'calc(100vh - 245px)' },
        hasAttribute(name) { return attributes.has(name); },
        setAttribute(name, value) { attributes.set(name, String(value)); },
        getAttribute(name) {
            if (name === 'src') return '/pluginadmin.ashx?pin=inventory';
            return attributes.has(name) ? attributes.get(name) : null;
        },
        getBoundingClientRect() { return { top: 300 }; }
    };
    try {
        global.window = {
            innerHeight: 900,
            addEventListener() {},
            setTimeout(callback) { callback(); }
        };
        global.xxcurrentView = 1;
        global.document = { getElementById(id) { return id === 'p43iframe' ? frame : null; } };
        global.MutationObserver = class MutationObserver {
            constructor(callback) { observerCallback = callback; }
            observe() {}
        };
        const pluginHandler = {
            parent: { db: { Get() {}, Set() {}, Remove() {}, GetAllTypeNoTypeField() {} }, webserver: {}, config: { domains: { '': {} } } },
            registerPermissions() {}, getAccessPermissions() { return Promise.resolve(() => true); }
        };
        const plugin = require('../inventory').inventory(pluginHandler);
        pluginHandler.inventory = plugin;
        plugin.trackPluginFrame();
        observerCallback([{ type: 'attributes', attributeName: 'style', target: frame }]);
        assert.equal(frame.style.height, 'calc(100vh - 245px)');
        assert.equal(frame.style.maxHeight, 'calc(100vh - 245px)');
    } finally {
        global.window = originalWindow;
        global.document = originalDocument;
        global.MutationObserver = originalMutationObserver;
        if (originalCurrentView === undefined) delete global.xxcurrentView;
        else global.xxcurrentView = originalCurrentView;
    }
});

test('plugin package contains no software-inventory collector', () => {
    const server = fs.readFileSync(path.join(root, 'inventory.js'), 'utf8').toLowerCase();
    const model = fs.readFileSync(path.join(root, 'lib', 'model.js'), 'utf8').toLowerCase();
    assert.equal(server.includes('installedapps'), false);
    assert.equal(model.includes('installedapps'), false);
});

test('release ZIP declares parent directories before nested plugin files', () => {
    const archive = fs.readFileSync(path.join(root, 'release-assets', 'MeshCentral-Inventory.zip'));
    const endSignature = Buffer.from([0x50, 0x4b, 0x05, 0x06]);
    const endOffset = archive.lastIndexOf(endSignature);
    assert.notEqual(endOffset, -1, 'ZIP end-of-central-directory record');

    const entryCount = archive.readUInt16LE(endOffset + 10);
    let offset = archive.readUInt32LE(endOffset + 16);
    const entries = [];
    for (let index = 0; index < entryCount; index++) {
        assert.equal(archive.readUInt32LE(offset), 0x02014b50, `central directory entry ${index}`);
        const nameLength = archive.readUInt16LE(offset + 28);
        const extraLength = archive.readUInt16LE(offset + 30);
        const commentLength = archive.readUInt16LE(offset + 32);
        entries.push(archive.subarray(offset + 46, offset + 46 + nameLength).toString('utf8'));
        offset += 46 + nameLength + extraLength + commentLength;
    }

    for (const directory of ['inventory/', 'inventory/lib/', 'inventory/views/']) {
        assert.ok(entries.includes(directory), `${directory} must be an explicit ZIP entry`);
    }
    assert.ok(entries.indexOf('inventory/lib/') < entries.indexOf('inventory/lib/model.js'));
    assert.ok(entries.indexOf('inventory/views/') < entries.indexOf('inventory/views/inventory.handlebars'));
});
