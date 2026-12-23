'use strict';

module.exports.inventory = function inventoryPlugin(pluginHandler) {
    const crypto = require('crypto');
    const model = require('./lib/model');
    const { createAudit, assetEntry, filterEntries, isUser, RETENTION_DAYS, DEFAULT_RETENTION } = require('./lib/audit');
    const email = require('./lib/email');
    const manifest = require('./config.json');
    const plugin = {};
    const root = pluginHandler.parent;
    const db = root.db;
    const queues = new Map();
    const lastDomainScan = new Map();
    const SCAN_TTL_MS = 5 * 60 * 1000;
    const INVENTORY_BACKUP_FORMAT = 'meshcentral-inventory-backup';
    const INVENTORY_BACKUP_SCHEMA = 1;
    const MAX_BACKUP_BYTES = 25 * 1024 * 1024;
    const MAX_BACKUP_RECORDS = 50000;
    const AUDIT_EXPORT_LIMIT = 50000;
    const MESHRIGHT_UNINSTALL = 0x8000; // The right MeshCentral requires to delete a device.
    const pendingRemovals = new Map(); // user|asset -> { at, nodes }
    let untypedRecoveryPromise = null;
    let inventoryMaintenanceActive = false;

    let permissionsRegistered = false;
    function registerPermissions() {
        if (permissionsRegistered || typeof pluginHandler.registerPermissions !== 'function') return;
        pluginHandler.registerPermissions('inventory', {
            can_view: {
                title: 'View inventory',
                desc: 'View lifecycle and assignment records for accessible devices.',
                default: 'allowed'
            },
            can_manage: {
                title: 'Manage inventory',
                desc: 'Full access to Inventory: add and change records, synchronize, change settings, back up and restore.',
                default: 'denied'
            },
            can_sync: {
                title: 'Synchronize inventory',
                desc: 'Run a full synchronization from MeshCentral device and agent details.',
                default: 'denied'
            }
        });
        permissionsRegistered = true;
    }
    registerPermissions();

    function log(message, error) {
        const suffix = error ? `: ${error.stack || error.message || error}` : '';
        console.log(`[inventory] ${message}${suffix}`);
    }

    function webServer() {
        return root.webserver;
    }

    function dbGet(id) {
        return new Promise((resolve, reject) => {
            db.Get(id, (error, docs) => {
                if (error) return reject(error);
                resolve(Array.isArray(docs) && docs.length > 0 ? docs[0] : null);
            });
        });
    }

    function dbAll(type, domain) {
        return new Promise((resolve, reject) => {
            db.GetAllTypeNoTypeField(type, domain, (error, docs) => {
                if (error) return reject(error);
                // MeshCentral intentionally projects the type field out in
                // GetAllTypeNoTypeField. Put it back before any returned
                // document can be saved, otherwise the record disappears
                // from every later type-scoped query.
                resolve(Array.isArray(docs) ? docs.map((document) => {
                    if (document && typeof document === 'object' && !document.type) document.type = type;
                    return document;
                }) : []);
            });
        });
    }

    function dbGetAll() {
        return new Promise((resolve, reject) => {
            if (typeof db.GetAll !== 'function') return resolve([]);
            db.GetAll((error, docs) => {
                if (error) return reject(error);
                resolve(Array.isArray(docs) ? docs : []);
            });
        });
    }

    function dbSet(document) {
        return new Promise((resolve, reject) => {
            db.Set(document, (error) => error ? reject(error) : resolve(document));
        });
    }

    function dbRemove(id) {
        return new Promise((resolve, reject) => {
            db.Remove(id, (error) => error ? reject(error) : resolve());
        });
    }

    async function domainSettings(domain) {
        const saved = await dbGet(`inventorysettings/${domain}`);
        return saved && saved.type === 'inventorysettings'
            ? { mode: saved.mode, days: saved.days, ignoredUsers: model.normalizeIgnoredUsers(saved.ignoredUsers || []), auditDays: RETENTION_DAYS.includes(saved.auditDays) ? saved.auditDays : DEFAULT_RETENTION, email: email.savedConfig(saved.email) }
            : { mode: 'meshcentral', days: 30, ignoredUsers: [], auditDays: DEFAULT_RETENTION, email: email.savedConfig(null) };
    }

    const audit = createAudit({ dbGet, dbSet, dbRemove, dbAll, log, retention: async (domain) => (await domainSettings(domain)).auditDays });

    function auditEvent(domain, action, actor, details, asset) {
        audit.add(domain, [assetEntry(asset || { _id: '' }, { at: Date.now(), action, actor, details })]);
    }

    function deletionDetails(asset) {
        const users = (asset.assignment && asset.assignment.assignees || []).map((user) => user.display || user.id).join(', ');
        return [`Deleted ${isPeripheral(asset) ? 'peripheral' : 'workstation'}`, asset.identity && asset.identity.serial && `Serial number: ${asset.identity.serial}`,
            asset.manual && asset.manual.assetTag && `Asset tag: ${asset.manual.assetTag}`, users && `Assigned to: ${users}`].filter(Boolean).join('; ');
    }

    function settingsChanges(previous, next) {
        const mode = (settings) => settings.mode === 'custom' ? `after ${settings.days} days` : settings.mode === 'disabled' ? 'off' : 'follows MeshCentral';
        const keep = (settings) => settings.auditDays ? `${settings.auditDays} days` : 'forever', changes = [];
        if (mode(previous) !== mode(next)) changes.push(`Stale detection: ${mode(previous)} \u2192 ${mode(next)}`);
        const added = next.ignoredUsers.filter((user) => !previous.ignoredUsers.includes(user)), removed = previous.ignoredUsers.filter((user) => !next.ignoredUsers.includes(user));
        if (added.length) changes.push(`Ignored accounts added: ${added.join(', ')}`);
        if (removed.length) changes.push(`Ignored accounts removed: ${removed.join(', ')}`);
        if (previous.auditDays !== next.auditDays) changes.push(`Audit log kept: ${keep(previous)} \u2192 ${keep(next)}`);
        return changes.join('; ');
    }

    function removalDays(domain, meshid) {
        const mesh = webServer() && webServer().meshes && webServer().meshes[meshid];
        const groupDays = mesh && Number(mesh.expireDevs);
        if (Number.isInteger(groupDays) && groupDays >= 1 && groupDays <= 2000) return groupDays;
        const configuredDomain = root.config && root.config.domains && root.config.domains[domain];
        const days = configuredDomain && Number(configuredDomain.autoremoveinactivedevices);
        return Number.isInteger(days) && days >= 1 && days <= 2000 ? days : null;
    }

    function policyForAsset(asset, settings) {
        return model.stalePolicy(settings, removalDays(asset.domain, asset.meshid));
    }

    function settingsWarning(domain, settings) {
        if (!settings || settings.mode !== 'custom') return '';
        const thresholds = [removalDays(domain, '')];
        const meshes = webServer() && webServer().meshes || {};
        for (const [meshid, mesh] of Object.entries(meshes)) {
            if (mesh && mesh.domain === domain) thresholds.push(removalDays(domain, meshid));
        }
        if (thresholds.some((days) => days && settings.days >= days)) return 'The custom stale threshold reaches or exceeds a MeshCentral removal threshold. The node may disappear before it is marked stale.';
        return '';
    }

    function withQueue(key, work) {
        if (inventoryMaintenanceActive) return Promise.reject(new Error('Inventory backup or restore is in progress.'));
        const previous = queues.get(key) || Promise.resolve();
        const current = previous.catch(() => {}).then(work);
        queues.set(key, current);
        return current.finally(() => {
            if (queues.get(key) === current) queues.delete(key);
        });
    }

    function assetId(domain, seed) {
        const hash = crypto.createHash('sha256').update(`${domain}\n${seed}`).digest('hex').substring(0, 32);
        return `inventoryasset/${domain}/${hash}`;
    }

    function isPeripheral(asset) {
        return Boolean(asset && asset.assetKind === 'peripheral');
    }

    function isWorkstation(asset) {
        return !isPeripheral(asset);
    }

    function isManualWorkstation(asset) {
        return isWorkstation(asset) && asset && asset.source === 'manual';
    }

    function isManualAsset(asset) {
        return isPeripheral(asset) || isManualWorkstation(asset);
    }

    function manualAssetBackupId(assetId) {
        const id = model.text(assetId, 256);
        if (!id.startsWith('inventoryasset/')) throw new Error('Invalid manual asset identifier.');
        return `inventoryassetbackup/${id.substring('inventoryasset/'.length)}`;
    }

    function cloneDocument(document) {
        return JSON.parse(JSON.stringify(document));
    }

    function inventoryRecordFamily(id) {
        if (typeof id !== 'string') return '';
        for (const family of ['inventoryasset', 'inventoryassetbackup', 'inventorysettings', 'inventorymigration']) {
            if (id.startsWith(`${family}/`)) return family;
        }
        return '';
    }

    function assertSafeBackupValue(value, depth) {
        if (depth > 64) throw new Error('Backup data is nested too deeply.');
        if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
        if (typeof value === 'number') {
            if (!Number.isFinite(value)) throw new Error('Backup contains an invalid number.');
            return;
        }
        if (Array.isArray(value)) {
            for (const item of value) assertSafeBackupValue(item, depth + 1);
            return;
        }
        if (!value || typeof value !== 'object') throw new Error('Backup contains an unsupported value.');
        const prototype = Object.getPrototypeOf(value);
        if (prototype !== Object.prototype && prototype !== null) throw new Error('Backup contains an unsupported object.');
        for (const [key, item] of Object.entries(value)) {
            if (key === '__proto__' || key === 'prototype' || key === 'constructor') throw new Error('Backup contains an unsafe property name.');
            assertSafeBackupValue(item, depth + 1);
        }
    }

    function validateInventoryRecord(record) {
        if (!record || typeof record !== 'object' || Array.isArray(record)) throw new Error('Every backup record must be an object.');
        assertSafeBackupValue(record, 0);
        const id = record._id;
        const family = inventoryRecordFamily(id);
        if (!family || id.length > 512) throw new Error('Backup contains a record outside the Inventory namespace.');
        if (record.type !== undefined && record.type !== family) throw new Error(`Backup record ${id} has an invalid type.`);
        // Older manual peripheral records can intentionally have no type. All
        // other Inventory families have always required one.
        if (record.type === undefined && family !== 'inventoryasset') throw new Error(`Backup record ${id} is missing its type.`);
        if (record.domain !== undefined && typeof record.domain !== 'string') throw new Error(`Backup record ${id} has an invalid domain.`);
        return family;
    }

    function backupChecksum(records) {
        return crypto.createHash('sha256').update(JSON.stringify(records)).digest('hex');
    }

    async function collectInventoryDocuments() {
        if (typeof db.GetAll !== 'function') throw new Error('This MeshCentral database does not support full Inventory backups.');
        const documents = await dbGetAll();
        const records = documents
            .filter((document) => document && inventoryRecordFamily(document._id))
            .map(cloneDocument)
            .sort((left, right) => left._id.localeCompare(right._id));
        for (const record of records) validateInventoryRecord(record);
        return records;
    }

    function createInventoryBackup(records) {
        const counts = { inventoryasset: 0, inventoryassetbackup: 0, inventorysettings: 0, inventorymigration: 0, untyped: 0 };
        for (const record of records) {
            counts[inventoryRecordFamily(record._id)]++;
            if (record.type === undefined) counts.untyped++;
        }
        return {
            format: INVENTORY_BACKUP_FORMAT,
            schemaVersion: INVENTORY_BACKUP_SCHEMA,
            pluginVersion: manifest.version,
            exportedAt: new Date().toISOString(),
            recordCount: records.length,
            counts,
            checksum: backupChecksum(records),
            records
        };
    }

    function validateInventoryBackup(backup) {
        if (!backup || typeof backup !== 'object' || Array.isArray(backup)) throw new Error('The selected file is not an Inventory backup.');
        let serialized;
        try { serialized = JSON.stringify(backup); } catch (error) { throw new Error('The selected backup cannot be read.'); }
        if (Buffer.byteLength(serialized, 'utf8') > MAX_BACKUP_BYTES) throw new Error('Inventory backup files are limited to 25 MB.');
        if (backup.format !== INVENTORY_BACKUP_FORMAT || backup.schemaVersion !== INVENTORY_BACKUP_SCHEMA) throw new Error('The selected file uses an unsupported Inventory backup format.');
        if (!Array.isArray(backup.records) || backup.records.length > MAX_BACKUP_RECORDS) throw new Error('The Inventory backup has an invalid record list.');
        if (backup.recordCount !== backup.records.length) throw new Error('The Inventory backup record count does not match its contents.');
        const ids = new Set();
        for (const record of backup.records) {
            validateInventoryRecord(record);
            if (ids.has(record._id)) throw new Error(`The Inventory backup contains duplicate record ${record._id}.`);
            ids.add(record._id);
        }
        if (typeof backup.checksum !== 'string' || backupChecksum(backup.records) !== backup.checksum.toLowerCase()) throw new Error('The Inventory backup checksum does not match its contents.');
        return backup.records.map(cloneDocument);
    }

    async function waitForInventoryQueues() {
        if (untypedRecoveryPromise) await untypedRecoveryPromise.catch(() => {});
        const pending = Array.from(queues.values());
        if (pending.length > 0) await Promise.all(pending.map((promise) => promise.catch(() => {})));
    }

    async function withInventoryMaintenance(work) {
        if (inventoryMaintenanceActive) throw new Error('Another Inventory backup or restore is already running.');
        inventoryMaintenanceActive = true;
        try {
            await waitForInventoryQueues();
            return await work();
        } finally {
            inventoryMaintenanceActive = false;
        }
    }

    async function restoreInventoryBackup(backup) {
        if (typeof db.Remove !== 'function') throw new Error('This MeshCentral database does not support Inventory restore.');
        const incoming = validateInventoryBackup(backup);
        const existing = await collectInventoryDocuments();
        // Records in every domain are replaced, so their history goes into the audit log first.
        for (const domain of new Set(existing.map((record) => record.domain || ''))) await audit.ready(domain);
        const existingIds = new Set(existing.map((record) => record._id));
        const incomingIds = new Set(incoming.map((record) => record._id));
        const writtenIds = [];
        try {
            for (const record of incoming) {
                await dbSet(record);
                writtenIds.push(record._id);
            }
            for (const record of existing) {
                if (!incomingIds.has(record._id)) await dbRemove(record._id);
            }
        } catch (error) {
            const rollbackErrors = [];
            for (const record of existing) {
                try { await dbSet(record); } catch (rollbackError) { rollbackErrors.push(rollbackError); }
            }
            for (const id of writtenIds) {
                if (!existingIds.has(id)) {
                    try { await dbRemove(id); } catch (rollbackError) { rollbackErrors.push(rollbackError); }
                }
            }
            if (rollbackErrors.length > 0) throw new Error(`Inventory restore failed and rollback was incomplete: ${error.message || error}`);
            throw new Error(`Inventory restore failed; the previous Inventory data was restored: ${error.message || error}`);
        }
        lastDomainScan.clear();
        return { restored: incoming.length, removed: existing.filter((record) => !incomingIds.has(record._id)).length };
    }

    function manualAssetBackup(asset) {
        return {
            _id: manualAssetBackupId(asset._id),
            type: 'inventoryassetbackup',
            domain: asset.domain,
            assetId: asset._id,
            asset: cloneDocument(asset),
            updatedAt: Date.now()
        };
    }

    async function dbSetAsset(asset) {
        await audit.ready(asset.domain);
        await dbSet(email.trackRepair(asset, Date.now()));
        audit.add(asset.domain, model.takeNewHistory(asset).map((item) => assetEntry(asset, item)));
        if (isManualAsset(asset)) await dbSet(manualAssetBackup(asset));
        return asset;
    }

    async function dbRemoveAsset(asset) {
        await audit.ready(asset.domain);
        if (isManualAsset(asset)) await dbRemove(manualAssetBackupId(asset._id));
        await dbRemove(asset._id);
    }

    async function recoverUntypedInventoryAssets() {
        if (untypedRecoveryPromise) return untypedRecoveryPromise;
        untypedRecoveryPromise = (async () => {
            if (typeof db.GetAll !== 'function') return 0;
            const markerId = 'inventorymigration/type-field-v2';
            const marker = await dbGet(markerId);
            if (marker && marker.complete === true) return 0;
            const documents = await dbGetAll();
            const hidden = documents.filter((document) => document && typeof document._id === 'string'
                && document._id.startsWith('inventoryasset/') && !document.type
                && document.assetKind !== 'peripheral' && document.source !== 'manual'
                && Boolean(document.nodeid || (Array.isArray(document.nodeids) && document.nodeids.length > 0)));
            const now = Date.now();
            for (const asset of hidden) {
                asset.type = 'inventoryasset';
                asset.assetKind = 'workstation';
                asset.source = 'automatic';
                asset.duplicateConflicts = [];
                asset.updatedAt = now;
                model.addHistory(asset, 'asset.type-restored', 'synchronizer', 'Restored an Inventory record hidden by a missing database type field.', now);
                await dbSetAsset(asset);
            }
            await dbSet({ _id: markerId, type: 'inventorymigration', complete: true, recovered: hidden.length, completedAt: now });
            if (hidden.length > 0) log(`Restored ${hidden.length} Inventory records with a missing database type field`);
            return hidden.length;
        })().catch((error) => {
            untypedRecoveryPromise = null;
            throw error;
        });
        return untypedRecoveryPromise;
    }

    async function recoverManualAssets(domain, assets, backups, now) {
        const assetsById = new Map((assets || []).map((asset) => [asset._id, asset]));
        const backupsByAssetId = new Map();
        for (const backup of backups || []) {
            const snapshot = backup && backup.asset;
            if (!snapshot || backup.type !== 'inventoryassetbackup' || backup.domain !== domain) continue;
            if (snapshot._id !== backup.assetId || snapshot.type !== 'inventoryasset' || snapshot.domain !== domain || !isManualAsset(snapshot)) continue;
            backupsByAssetId.set(snapshot._id, backup);
            if (assetsById.has(snapshot._id)) continue;
            const restored = cloneDocument(snapshot);
            restored.updatedAt = now;
            model.addHistory(restored, 'asset.restored', 'synchronizer', 'Restored missing manual inventory record from the preservation copy.', now);
            await dbSet(restored);
            audit.add(domain, model.takeNewHistory(restored).map((item) => assetEntry(restored, item)));
            const refreshedBackup = manualAssetBackup(restored);
            await dbSet(refreshedBackup);
            backupsByAssetId.set(restored._id, refreshedBackup);
            assets.push(restored);
            assetsById.set(restored._id, restored);
            log(`Restored preserved manual inventory record ${restored._id}`);
        }
        for (const asset of assets || []) {
            if (!isManualAsset(asset)) continue;
            const backup = backupsByAssetId.get(asset._id);
            if (!backup || !backup.asset || backup.asset.updatedAt !== asset.updatedAt) {
                await dbSet(manualAssetBackup(asset));
            }
        }
        return assets;
    }

    function workstationIdentifiers(asset) {
        return {
            serial: model.normalizeSerial(asset && asset.identity && asset.identity.serial),
            uuid: model.normalizeUuid(asset && asset.identity && asset.identity.uuid),
            assetTag: normalizedKey(asset && asset.manual && asset.manual.assetTag)
        };
    }

    function duplicateKey(conflict) {
        return JSON.stringify({
            kind: conflict.kind,
            otherAssetId: conflict.otherAssetId,
            matches: (conflict.matches || []).slice().sort(),
            conflicts: (conflict.conflicts || []).slice().sort()
        });
    }

    function compareAutomaticIdentity(leftAsset, rightAsset) {
        const left = workstationIdentifiers(leftAsset);
        const right = workstationIdentifiers(rightAsset);
        const matches = [];
        const conflicts = [];
        for (const field of [
            { key: 'uuid', label: 'UUID' },
            { key: 'serial', label: 'serial' }
        ]) {
            if (!left[field.key] || !right[field.key]) continue;
            if (left[field.key] === right[field.key]) matches.push(field.label);
            else conflicts.push(field.label);
        }
        return {
            matches,
            conflicts,
            mergeable: matches.some((label) => label === 'UUID' || label === 'serial') && conflicts.length === 0
        };
    }

    function mergeObjectsByKey(left, right, key) {
        const result = [];
        const positions = new Map();
        for (const value of [].concat(left || [], right || [])) {
            if (!value || typeof value !== 'object') continue;
            const id = key(value);
            if (!id) continue;
            if (positions.has(id)) {
                result[positions.get(id)] = Object.assign({}, result[positions.get(id)], value);
            } else {
                positions.set(id, result.length);
                result.push(Object.assign({}, value));
            }
        }
        return result;
    }

    function preferredAutomaticAsset(left, right) {
        function score(asset) {
            const automatic = asset.automatic || {};
            return (automatic.online === true ? Number.MAX_SAFE_INTEGER : 0)
                + (Number(automatic.lastSeen) || Number(automatic.lastConnectTime) || Number(automatic.sysinfoTime) || Number(asset.updatedAt) || 0);
        }
        return score(right) > score(left) ? right : left;
    }

    function mergeAutomaticAssets(canonical, duplicate, actor, now, identityMatch) {
        const preferred = preferredAutomaticAsset(canonical, duplicate);
        const preferredAutomatic = cloneDocument(preferred.automatic || {});
        const nodeids = Array.from(new Set([canonical.nodeid, duplicate.nodeid]
            .concat(canonical.nodeids || [], duplicate.nodeids || []).filter(Boolean)));
        const canonicalAssignment = canonical.assignment || {};
        const duplicateAssignment = duplicate.assignment || {};
        const assignees = mergeObjectsByKey(canonicalAssignment.assignees, duplicateAssignment.assignees, (item) => normalizedKey(item.id || item.display));
        const assignedIds = new Set(assignees.map((item) => normalizedKey(item.id || item.display)));
        const pending = mergeObjectsByKey(canonicalAssignment.pending, duplicateAssignment.pending, (item) => normalizedKey(item.id || item.display))
            .filter((item) => !assignedIds.has(normalizedKey(item.id || item.display)));
        const resolutions = mergeObjectsByKey(canonicalAssignment.resolutions, duplicateAssignment.resolutions, (item) => `${normalizedKey(item.id || item.display)}\n${item.decision || ''}`);

        canonical.nodeids = nodeids;
        canonical.nodeid = preferred.nodeid || nodeids[0] || '';
        canonical.meshid = preferred.meshid || canonical.meshid || duplicate.meshid || '';
        canonical.meshName = preferred.meshName || canonical.meshName || duplicate.meshName || '';
        canonical.name = preferred.name || canonical.name || duplicate.name || '';
        canonical.automatic = preferredAutomatic;
        canonical.identity = canonical.identity || { serial: '', uuid: '' };
        if (!model.normalizeSerial(canonical.identity.serial)) canonical.identity.serial = model.normalizeSerial(duplicate.identity && duplicate.identity.serial);
        if (!model.normalizeUuid(canonical.identity.uuid)) canonical.identity.uuid = model.normalizeUuid(duplicate.identity && duplicate.identity.uuid);
        canonical.assignment = Object.assign({}, canonicalAssignment, {
            assignees,
            pending,
            resolutions,
            ignored: [],
            initialized: canonicalAssignment.initialized === true || duplicateAssignment.initialized === true,
            mode: assignees.length > 1 ? 'shared' : assignees.length === 1 ? 'single' : 'unassigned'
        });
        canonical.observedUsers = mergeObjectsByKey(canonical.observedUsers, duplicate.observedUsers, (item) => normalizedKey(item.id || item.display));
        canonical.currentUsers = mergeObjectsByKey(canonical.currentUsers, duplicate.currentUsers, (item) => normalizedKey(item.id || item.display));
        canonical.identityConflicts = mergeObjectsByKey(canonical.identityConflicts, duplicate.identityConflicts, (item) => JSON.stringify(item))
            .filter((item) => item.kind !== 'duplicate-match');
        canonical.identityResolutions = mergeObjectsByKey(canonical.identityResolutions, duplicate.identityResolutions, (item) => JSON.stringify(item));
        canonical.reviews = mergeObjectsByKey(canonical.reviews, duplicate.reviews, (item) => item.reason);
        canonical.manual = canonical.manual || {};
        for (const field of ['assetTag', 'location', 'notes', 'purchaseDate', 'warrantyEnd']) {
            if (!canonical.manual[field] && duplicate.manual && duplicate.manual[field]) canonical.manual[field] = duplicate.manual[field];
        }
        if (assignees.length > 0 && ['Discovered', 'Available'].includes(canonical.status)) canonical.status = 'Assigned';
        if (canonical.recordState === 'Archived' && duplicate.recordState !== 'Archived') canonical.recordState = 'Active';
        canonical.createdAt = Math.min(Number(canonical.createdAt) || now, Number(duplicate.createdAt) || now);
        canonical.mergedRecords = [].concat(canonical.mergedRecords || [], duplicate.mergedRecords || [], [{
            id: duplicate._id,
            name: duplicate.name || '',
            identity: cloneDocument(duplicate.identity || {}),
            nodeids: cloneDocument(duplicate.nodeids || []),
            status: duplicate.status || '',
            manual: cloneDocument(duplicate.manual || {}),
            assignment: cloneDocument(duplicate.assignment || {}),
            mergedAt: now
        }]).slice(-50);
        canonical.history = [].concat(canonical.history || [], duplicate.history || [])
            .sort((a, b) => (Number(a.at) || 0) - (Number(b.at) || 0)).slice(-199);
        if (!canonical.reviews.some((item) => item.reason === 'duplicate-records-consolidated')) {
            canonical.reviews.push({
                reason: 'duplicate-records-consolidated',
                createdAt: now,
                details: `Consolidated ${duplicate.name || duplicate._id}; matching ${(identityMatch.matches || []).join(' and ')}.`
            });
        }
        canonical.duplicateConflicts = [];
        canonical.updatedAt = now;
        model.addHistory(canonical, 'workstation.duplicate-consolidated', actor || 'system', `Consolidated ${duplicate.name || duplicate._id} after matching ${(identityMatch.matches || []).join(' and ')}. MeshCentral device records and inventory history were preserved.`, now);
        return canonical;
    }

    async function consolidateAutomaticDuplicates(assets, actor, now) {
        let changed = true;
        while (changed) {
            changed = false;
            const automatic = assets.filter((asset) => isWorkstation(asset) && !isManualWorkstation(asset));
            outer: for (let leftIndex = 0; leftIndex < automatic.length; leftIndex++) {
                for (let rightIndex = leftIndex + 1; rightIndex < automatic.length; rightIndex++) {
                    const left = automatic[leftIndex];
                    const right = automatic[rightIndex];
                    const comparison = compareAutomaticIdentity(left, right);
                    if (!comparison.mergeable) continue;
                    const leftCreated = Number(left.createdAt) || Number.MAX_SAFE_INTEGER;
                    const rightCreated = Number(right.createdAt) || Number.MAX_SAFE_INTEGER;
                    const canonical = leftCreated < rightCreated || (leftCreated === rightCreated && left._id.localeCompare(right._id) <= 0) ? left : right;
                    const duplicate = canonical === left ? right : left;
                    mergeAutomaticAssets(canonical, duplicate, actor, now, comparison);
                    await dbSetAsset(canonical);
                    await dbRemoveAsset(duplicate);
                    const position = assets.findIndex((asset) => asset._id === duplicate._id);
                    if (position >= 0) assets.splice(position, 1);
                    log(`Consolidated duplicate automatic workstation ${duplicate._id} into ${canonical._id}`);
                    changed = true;
                    break outer;
                }
            }
        }
    }

    async function reconcileCrossSourceDuplicates(domain, suppliedAssets, actor, now) {
        const assets = suppliedAssets || await dbAll('inventoryasset', domain);
        await consolidateAutomaticDuplicates(assets, actor, now);
        const workstations = assets.filter(isWorkstation);
        const manual = workstations.filter(isManualWorkstation);
        const automatic = workstations.filter((asset) => !isManualWorkstation(asset));
        const desired = new Map(workstations.map((asset) => [asset._id, []]));

        const automaticByIdentifier = {
            uuid: new Map(),
            serial: new Map()
        };
        function indexAutomatic(field, value, asset) {
            if (!value) return;
            const matches = automaticByIdentifier[field].get(value) || [];
            matches.push(asset);
            automaticByIdentifier[field].set(value, matches);
        }
        for (const automaticAsset of automatic) {
            const identifiers = workstationIdentifiers(automaticAsset);
            indexAutomatic('uuid', identifiers.uuid, automaticAsset);
            indexAutomatic('serial', identifiers.serial, automaticAsset);
        }

        for (const manualAsset of manual) {
            const left = workstationIdentifiers(manualAsset);
            const matchesByAsset = new Map();
            for (const field of [
                { key: 'uuid', label: 'UUID' },
                { key: 'serial', label: 'serial' }
            ]) {
                if (!left[field.key]) continue;
                for (const automaticAsset of automaticByIdentifier[field.key].get(left[field.key]) || []) {
                    const match = matchesByAsset.get(automaticAsset._id) || { asset: automaticAsset, matches: [] };
                    match.matches.push(field.label);
                    matchesByAsset.set(automaticAsset._id, match);
                }
            }
            for (const match of matchesByAsset.values()) {
                const automaticAsset = match.asset;
                desired.get(manualAsset._id).push({
                    kind: 'cross-source-duplicate',
                    otherAssetId: automaticAsset._id,
                    otherName: automaticAsset.name || automaticAsset._id,
                    otherSource: 'automatic',
                    matches: match.matches
                });
                desired.get(automaticAsset._id).push({
                    kind: 'cross-source-duplicate',
                    otherAssetId: manualAsset._id,
                    otherName: manualAsset.name || manualAsset._id,
                    otherSource: 'manual',
                    matches: match.matches
                });
            }
        }

        for (let leftIndex = 0; leftIndex < automatic.length; leftIndex++) {
            for (let rightIndex = leftIndex + 1; rightIndex < automatic.length; rightIndex++) {
                const leftAsset = automatic[leftIndex];
                const rightAsset = automatic[rightIndex];
                const comparison = compareAutomaticIdentity(leftAsset, rightAsset);
                if (comparison.matches.length === 0) continue;
                const leftConflict = {
                    kind: 'automatic-identity-duplicate',
                    otherAssetId: rightAsset._id,
                    otherName: rightAsset.name || rightAsset._id,
                    otherSource: 'automatic',
                    matches: comparison.matches,
                    conflicts: comparison.conflicts
                };
                const rightConflict = Object.assign({}, leftConflict, {
                    otherAssetId: leftAsset._id,
                    otherName: leftAsset.name || leftAsset._id
                });
                desired.get(leftAsset._id).push(leftConflict);
                desired.get(rightAsset._id).push(rightConflict);
            }
        }

        for (const asset of workstations) {
            const next = desired.get(asset._id) || [];
            next.sort((a, b) => duplicateKey(a).localeCompare(duplicateKey(b)));
            const previous = Array.isArray(asset.duplicateConflicts) ? asset.duplicateConflicts : [];
            const previousKeys = previous.map(duplicateKey).sort();
            const nextKeys = next.map(duplicateKey);
            if (JSON.stringify(previousKeys) === JSON.stringify(nextKeys)) continue;
            asset.duplicateConflicts = next;
            asset.updatedAt = now;
            if (next.length > previous.length) {
                model.addHistory(asset, 'workstation.duplicate-detected', actor || 'system', `Potential duplicate workstation record: ${next.map((item) => `${item.otherName} (${item.matches.join(', ')})`).join('; ')}`, now);
            } else if (next.length === 0 && previous.length > 0) {
                model.addHistory(asset, 'workstation.duplicate-cleared', actor || 'system', 'Potential duplicate workstation warning cleared.', now);
            }
            await dbSetAsset(asset);
        }
    }

    function availableAssetId(domain, seed, nodeid, assets, occupiedIds) {
        const occupied = occupiedIds || new Set((assets || []).map((item) => item && item._id).filter(Boolean));
        let id = assetId(domain, seed);
        if (!occupied.has(id)) return id;

        // Old inventory records may have an ID derived from a UUID that was
        // later replaced by another reported UUID. Never overwrite that record
        // when the original UUID is seen again; allocate a stable alternate ID.
        let suffix = 0;
        do {
            const discriminator = suffix === 0 ? nodeid : `${nodeid}\n${suffix}`;
            id = assetId(domain, `${seed}\n${discriminator}`);
            suffix++;
        } while (occupied.has(id));
        return id;
    }

    function addIndexedAsset(map, key, asset) {
        if (!key) return;
        const values = map.get(key) || [];
        if (!values.some((item) => item._id === asset._id)) values.push(asset);
        map.set(key, values);
    }

    function indexSyncAsset(state, asset) {
        if (!asset || !isWorkstation(asset) || isManualWorkstation(asset)) return;
        for (const nodeid of [asset.nodeid].concat(asset.nodeids || [])) {
            if (nodeid) state.byNodeId.set(nodeid, asset);
        }
        addIndexedAsset(state.byUuid, model.normalizeUuid(asset.identity && asset.identity.uuid), asset);
        addIndexedAsset(state.bySerial, model.normalizeSerial(asset.identity && asset.identity.serial), asset);
    }

    function createSyncState(assets) {
        const state = {
            assets: Array.isArray(assets) ? assets : [],
            occupiedIds: new Set(),
            byNodeId: new Map(),
            byUuid: new Map(),
            bySerial: new Map()
        };
        for (const asset of state.assets) {
            if (asset && asset._id) state.occupiedIds.add(asset._id);
            indexSyncAsset(state, asset);
        }
        return state;
    }

    function selectIndexedAsset(state, snapshot) {
        const candidates = new Map();
        for (const asset of state.byUuid.get(snapshot.uuid) || []) candidates.set(asset._id, asset);
        for (const asset of state.bySerial.get(snapshot.serial) || []) candidates.set(asset._id, asset);
        return model.selectAsset(Array.from(candidates.values()), snapshot);
    }

    function meshName(meshid) {
        const server = webServer();
        return server && server.meshes && server.meshes[meshid] ? server.meshes[meshid].name : '';
    }

    function isOnline(nodeid) {
        if (!nodeid) return false;
        if (typeof root.GetConnectivityState === 'function') {
            const state = root.GetConnectivityState(nodeid);
            return Boolean(state && Number(state.connectivity) !== 0);
        }
        const server = webServer();
        return Boolean(server && server.wsagents && server.wsagents[nodeid]);
    }

    function buildLiveContext(nodes, lastConnects) {
        const nodeById = new Map();
        for (const node of nodes || []) {
            if (node && node._id && node.deleted !== true) nodeById.set(node._id, node);
        }
        const lastConnectByNode = new Map();
        for (const record of lastConnects || []) {
            if (record && typeof record._id === 'string' && record._id.startsWith('lcnode/')) {
                lastConnectByNode.set(record._id.substring(2), Number(record.time) || null);
            }
        }
        return { nodeById, lastConnectByNode };
    }

    async function liveContextForDomain(domain) {
        const [nodes, lastConnects] = await Promise.all([dbAll('node', domain), dbAll('lastconnect', domain)]);
        return buildLiveContext(nodes, lastConnects);
    }

    async function liveContextForUser(domain, user) {
        const liveContext = await liveContextForDomain(domain);
        liveContext.accessibleMeshIds = isFullAdmin(user) ? null : new Set(userMeshIds(user));
        return liveContext;
    }

    async function assetResponse(asset, session) {
        return { kind: 'asset', asset: publicAsset(asset, true, session.user, await liveContextForUser(session.domain.id, session.user)) };
    }

    async function syncNodeWithState(node, suppliedSysinfo, source, authoritativeUsers, suppliedLastConnectTime, deferDuplicateReconcile, state, settings) {
            const domain = node.domain;
            const assets = state.assets;
            let sysinfo = suppliedSysinfo;
            if (sysinfo === undefined) sysinfo = await dbGet(`si${node._id}`);

            const snapshot = model.snapshotFrom(node, sysinfo, meshName(node.meshid), isOnline(node._id), suppliedLastConnectTime, settings && settings.ignoredUsers);
            if (typeof authoritativeUsers === 'boolean') snapshot.userReportAuthoritative = authoritativeUsers;
            let asset = state.byNodeId.get(node._id) || null;
            let conflicts = [];

            // Repair legacy false merges caused by firmware placeholder serials.
            // A multi-node asset whose linked node now disagrees on both valid
            // serial and UUID represents different physical hardware. Detach
            // this node and allow the normal identity selector to create/link
            // the correct asset.
            if (asset && Array.isArray(asset.nodeids) && asset.nodeids.length > 1) {
                const storedSerial = model.normalizeSerial(asset.identity && asset.identity.serial);
                const storedUuid = model.normalizeUuid(asset.identity && asset.identity.uuid);
                const legacyPlaceholderMerge = Boolean(asset.identity && asset.identity.serial && !storedSerial);
                if (legacyPlaceholderMerge && !asset.identityMergeRepairAt) {
                    if (!asset.assignment) asset.assignment = {};
                    asset.assignment.pending = [];
                    asset.assignment.resolutions = [];
                    asset.assignment.ignored = [];
                    asset.observedUsers = [];
                    asset.identityConflicts = [];
                    asset.identityResolutions = [];
                    delete asset._lastIdentityConflict;
                    asset.identityMergeRepairAt = Date.now();
                    model.addHistory(asset, 'identity.merge-repaired', 'synchronizer', `Started repair of ${asset.nodeids.length} nodes merged by firmware placeholder serial ${asset.identity.serial}. Pending user reviews were cleared; the primary assignee was retained.`, asset.identityMergeRepairAt);
                }
                const uuidComparable = Boolean(snapshot.uuid && storedUuid);
                const differentHardware = uuidComparable
                    ? snapshot.uuid !== storedUuid
                    : Boolean(snapshot.serial && snapshot.serial !== storedSerial);
                if (differentHardware) {
                    asset.nodeids = asset.nodeids.filter((nodeid) => nodeid !== node._id);
                    if (asset.nodeid === node._id) asset.nodeid = asset.nodeids[0] || '';
                    asset.updatedAt = Date.now();
                    model.addHistory(asset, 'node.unlinked', 'synchronizer', `Unlinked ${node._id} while repairing a legacy placeholder-serial merge.`, asset.updatedAt);
                    await dbSetAsset(asset);
                    state.byNodeId.delete(node._id);
                    asset = null;
                }
            }

            if (!asset) {
                const selection = selectIndexedAsset(state, snapshot);
                asset = selection.asset;
                conflicts = selection.conflicts;
            }

            const now = Date.now();
            if (!asset) {
                const seed = snapshot.uuid || snapshot.serial || snapshot.nodeid;
                asset = model.createAsset(availableAssetId(domain, seed, snapshot.nodeid, assets, state.occupiedIds), domain, snapshot, now);
                assets.push(asset);
                state.occupiedIds.add(asset._id);
            }

            asset.type = 'inventoryasset';
            asset.domain = domain;
            model.applySnapshot(asset, snapshot, now, source || 'system', conflicts, settings && settings.ignoredUsers);
            if (settings) model.evaluateReviews(asset, policyForAsset(asset, settings), now);
            await dbSetAsset(asset);
            indexSyncAsset(state, asset);
            if (deferDuplicateReconcile !== true) {
                await reconcileCrossSourceDuplicates(domain, assets, source || 'system', now);
            }
            return asset;
    }

    // Repairs records that combined several computers with the same placeholder
    // serial number or UUID.
    async function separateUnidentifiedDevices(assets, nodes, lastConnectByNode, settings, now) {
        const nodeById = new Map(nodes.filter((node) => node && node._id && node.deleted !== true).map((node) => [node._id, node]));
        for (const asset of assets) {
            if (isPeripheral(asset) || isManualWorkstation(asset) || hasIdentity(asset)) continue;
            const linked = Array.from(new Set([asset.nodeid].concat(asset.nodeids || []))).map((id) => nodeById.get(id)).filter(Boolean);
            if (linked.length < 2) continue;
            // The record stays with the device its assigned user is signed in to,
            // otherwise with the device that was connected last.
            const assigned = new Set((asset.assignment && asset.assignment.assignees || []).map((user) => user.id));
            const score = (node) => (model.reportedUsers(node, settings.ignoredUsers).some((user) => assigned.has(user.id)) ? 4 : 0) + (isOnline(node._id) ? 2 : 0) + (node._id === asset.nodeid ? 1 : 0);
            linked.sort((left, right) => score(right) - score(left) || (Number(lastConnectByNode.get(right._id)) || 0) - (Number(lastConnectByNode.get(left._id)) || 0));
            model.separateDevices(asset, linked[0]._id, linked.slice(1).map((node) => node.name || node.rname || node._id), now);
            await dbSetAsset(asset);
        }
    }

    async function scanDomain(domain, force) {
        if (inventoryMaintenanceActive) return null;
        await recoverUntypedInventoryAssets();
        const now = Date.now();
        if (!force && lastDomainScan.has(domain) && (now - lastDomainScan.get(domain)) < SCAN_TTL_MS) return;
        return withQueue(`domain:${domain}`, async () => {
            const queuedAt = Date.now();
            if (!force && lastDomainScan.has(domain) && (queuedAt - lastDomainScan.get(domain)) < SCAN_TTL_MS) return;

            const [nodes, sysinfos, lastConnects, assets, backups, settings] = await Promise.all([
                dbAll('node', domain),
                dbAll('sysinfo', domain),
                dbAll('lastconnect', domain),
                dbAll('inventoryasset', domain),
                dbAll('inventoryassetbackup', domain),
                domainSettings(domain)
            ]);
            await recoverManualAssets(domain, assets, backups, now);
            const sysinfoByNode = new Map();
            for (const sysinfo of sysinfos) {
                if (typeof sysinfo._id === 'string' && sysinfo._id.startsWith('sinode/')) {
                    sysinfoByNode.set(sysinfo._id.substring(2), sysinfo);
                }
            }
            const lastConnectByNode = new Map();
            for (const record of lastConnects) {
                if (typeof record._id === 'string' && record._id.startsWith('lcnode/')) {
                    lastConnectByNode.set(record._id.substring(2), Number(record.time) || null);
                }
            }

            await separateUnidentifiedDevices(assets, nodes, lastConnectByNode, settings, now);
            const state = createSyncState(assets);
            const orderedNodes = nodes.filter((node) => node && node.deleted !== true && node._id).sort((left, right) => {
                const leftOnline = isOnline(left._id) ? 1 : 0;
                const rightOnline = isOnline(right._id) ? 1 : 0;
                if (leftOnline !== rightOnline) return leftOnline - rightOnline;
                const leftSeen = Number(lastConnectByNode.get(left._id)) || 0;
                const rightSeen = Number(lastConnectByNode.get(right._id)) || 0;
                return leftSeen - rightSeen;
            });
            for (const node of orderedNodes) {
                if (!node || node.deleted === true || !node._id) continue;
                await syncNodeWithState(node, sysinfoByNode.get(node._id) || null, 'synchronizer', isOnline(node._id), lastConnectByNode.get(node._id), true, state, settings);
            }

            const activeNodeIds = new Set(nodes.filter((node) => node && !node.deleted).map((node) => node._id));
            const assetsById = new Map(state.assets.map((asset) => [asset._id, asset]));
            for (const asset of state.assets) {
                if (isPeripheral(asset)) {
                    if (model.releaseUnassigned(asset, now)) await dbSetAsset(asset);
                    const linkedWorkstation = asset.links && asset.links.workstationAssetId
                        ? assetsById.get(asset.links.workstationAssetId)
                        : null;
                    if (linkedWorkstation) {
                        const linkedScope = assetScopeMeshId(linkedWorkstation) || 'domain';
                        const currentScope = asset.scope && asset.scope.kind === 'domain' ? 'domain' : assetScopeMeshId(asset);
                        if (linkedScope !== currentScope) {
                            applyPeripheralScope(asset, linkedWorkstation);
                            asset.updatedAt = now;
                            await dbSetAsset(asset);
                        }
                    } else if (!asset.scope || (!asset.scope.kind && !asset.scope.meshid)) {
                        // Before explicit scopes were introduced, unlinked
                        // peripherals were domain-visible. Preserve that access
                        // by migrating them to an explicit domain scope.
                        applyPeripheralScope(asset, null);
                        asset.updatedAt = now;
                        await dbSetAsset(asset);
                    }
                    continue;
                }
                if (isManualWorkstation(asset)) {
                    if (model.evaluateReviews(asset, null, now)) await dbSetAsset(asset);
                    continue;
                }
                if (model.applyIgnoredUsers(asset, settings.ignoredUsers, now)) await dbSetAsset(asset);
                const linked = (asset.nodeids || []).some((nodeid) => activeNodeIds.has(nodeid));
                if (!linked && asset.automatic && (asset.automatic.online !== false || asset.automatic.nodeExists !== false)) {
                    asset.type = 'inventoryasset';
                    asset.domain = domain;
                    asset.automatic.online = false;
                    asset.automatic.nodeExists = false;
                    asset.updatedAt = now;
                    model.addHistory(asset, 'node.missing', 'synchronizer', 'MeshCentral node is no longer present; inventory retained.', now);
                    await dbSetAsset(asset);
                } else if (linked && asset.automatic && asset.automatic.nodeExists !== true) {
                    asset.type = 'inventoryasset';
                    asset.domain = domain;
                    asset.automatic.nodeExists = true;
                    await dbSetAsset(asset);
                }
                if (model.evaluateReviews(asset, policyForAsset(asset, settings), now)) await dbSetAsset(asset);
            }
            await reconcileCrossSourceDuplicates(domain, state.assets, 'synchronizer', now);
            audit.purge(domain).then(() => purgeEmails(domain)).catch((error) => log('Unable to remove old audit log entries', error));
            lastDomainScan.set(domain, Date.now());
        });
    }

    function safeJson(value) {
        return JSON.stringify(value).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026');
    }

    async function permissions(user, context) {
        if (!user) return () => false;
        return pluginHandler.getAccessPermissions('inventory', user, context || {});
    }

    function isFullAdmin(user) {
        return Boolean(user && user.siteadmin === 0xFFFFFFFF);
    }

    function assetScopeMeshId(asset) {
        if (!asset) return '';
        if (isWorkstation(asset) && !isManualWorkstation(asset)) return model.text(asset.meshid, 256);
        return model.text(
            (asset.scope && asset.scope.meshid)
            || (asset.links && asset.links.workstationMeshId),
            256
        );
    }

    function userMeshIds(user) {
        const server = webServer();
        if (!server || typeof server.GetAllMeshIdWithRights !== 'function') return [];
        const result = server.GetAllMeshIdWithRights(user);
        return Array.isArray(result) ? result : [];
    }

    function visibleToUser(asset, user, accessibleMeshIds) {
        if (!asset || !user || asset.domain !== user.domain) return false;
        if (isFullAdmin(user)) return true;
        if (asset.scope && asset.scope.kind === 'domain') return true;
        // A manually added workstation has no device group to limit it.
        if (isManualWorkstation(asset) && !assetScopeMeshId(asset)) return true;
        const meshid = assetScopeMeshId(asset);
        // Legacy peripherals without an explicit domain or device-group scope
        // remain visible only to full administrators until a trusted scan can
        // migrate eligible peripheral records.
        const allowed = accessibleMeshIds || new Set(userMeshIds(user));
        return Boolean(meshid && allowed.has(meshid));
    }

    function mayRemoveNode(user, meshid, nodeid) {
        const server = webServer();
        return Boolean(meshid && server && typeof server.GetNodeRights === 'function' && (server.GetNodeRights(user, meshid, nodeid) & MESHRIGHT_UNINSTALL) !== 0);
    }

    function hasIdentity(asset) {
        return Boolean(model.normalizeSerial(asset.identity && asset.identity.serial) || model.normalizeUuid(asset.identity && asset.identity.uuid));
    }

    // What a review reason is about right now. Empty when it does not apply.
    function reviewKeys(asset, reason, linkedNodes) {
        if (!isWorkstation(asset)) return [];
        if (reason === 'identity-missing') return !isManualWorkstation(asset) && !hasIdentity(asset) ? ['missing'] : [];
        if (reason === 'multiple-records') return linkedNodes.length > 1 ? linkedNodes.map((node) => node.id) : [];
        if (reason === 'duplicate-asset') return (asset.duplicateConflicts || []).map(duplicateKey);
        if (reason === 'identity-duplicate-match') return (asset.identityConflicts || []).filter((item) => item.kind === 'duplicate-match').flatMap((item) => item.assetIds || []);
        return [];
    }

    function linkedNodesFor(asset, user, liveContext) {
        const fullAdmin = isFullAdmin(user);
        const allNodeIds = Array.from(new Set([asset.nodeid].concat(asset.nodeids || []).filter(Boolean)));
        let linkedNodes = [];
        if (isWorkstation(asset) && !isManualWorkstation(asset)) {
            linkedNodes = allNodeIds.map((nodeid) => {
                const currentNode = liveContext && liveContext.nodeById ? liveContext.nodeById.get(nodeid) : null;
                if (liveContext && liveContext.nodeById && !currentNode) return null;
                if (!fullAdmin && currentNode && liveContext && liveContext.accessibleMeshIds && !liveContext.accessibleMeshIds.has(currentNode.meshid)) return null;
                return {
                    id: nodeid,
                    name: currentNode && (currentNode.name || currentNode.rname) || '',
                    meshid: currentNode && currentNode.meshid || '',
                    online: isOnline(nodeid),
                    canRemove: Boolean(currentNode) && mayRemoveNode(user, currentNode.meshid, nodeid),
                    lastSeen: liveContext && liveContext.lastConnectByNode ? liveContext.lastConnectByNode.get(nodeid) || null : null
                };
            }).filter(Boolean).sort((left, right) => {
                if (left.online !== right.online) return left.online ? -1 : 1;
                return (Number(right.lastSeen) || 0) - (Number(left.lastSeen) || 0);
            });
        }
        return linkedNodes;
    }

    function publicAsset(asset, includeHistory, user, liveContext) {
        const fullAdmin = isFullAdmin(user);
        const automatic = Object.assign({}, asset.automatic || {});
        const allNodeIds = Array.from(new Set([asset.nodeid].concat(asset.nodeids || []).filter(Boolean)));
        const linkedNodes = linkedNodesFor(asset, user, liveContext);
        const old = liveContext && hasIdentity(asset) ? model.oldRecords(linkedNodes) : null;
        if (isWorkstation(asset) && !isManualWorkstation(asset)) {
            const nodeExists = liveContext && liveContext.nodeById ? linkedNodes.length > 0 : automatic.nodeExists !== false;
            const online = liveContext && liveContext.nodeById ? linkedNodes.some((node) => node.online) : allNodeIds.some(isOnline);
            automatic.nodeExists = nodeExists;
            automatic.online = online;
            if (online) automatic.condition = 'Online';
            else if (!nodeExists) automatic.condition = 'Node missing';
            else if (!automatic.condition || automatic.condition === 'Online') automatic.condition = 'Offline';
        }
        const result = {
            id: asset._id,
            nodeid: asset.nodeid || '',
            nodeids: asset.nodeids || [],
            meshid: asset.meshid || '',
            meshName: asset.meshName || '',
            name: asset.name || '',
            assetKind: isPeripheral(asset) ? 'peripheral' : 'workstation',
            source: asset.source || (isPeripheral(asset) ? 'manual' : 'automatic'),
            status: asset.status || 'Discovered',
            recordState: asset.recordState || 'Active',
            reviews: fullAdmin ? (asset.reviews || []) : (asset.reviews || []).map((review) => review.reason === 'duplicate-records-consolidated'
                ? { reason: review.reason, createdAt: review.createdAt, snoozedUntil: review.snoozedUntil }
                : review),
            identity: asset.identity || {},
            automatic,
            manualHardware: asset.manualHardware || {},
            manual: asset.manual || {},
            peripheral: asset.peripheral || {},
            links: asset.links || {},
            scope: asset.scope || {},
            assignment: asset.assignment || { mode: 'unassigned', assignees: [], pending: [] },
            observedUsers: asset.observedUsers || [],
            identityConflicts: asset.identityConflicts || [],
            duplicateConflicts: fullAdmin ? (asset.duplicateConflicts || []) : (asset.duplicateConflicts || []).map((conflict) => ({
                kind: conflict.kind,
                matches: Array.isArray(conflict.matches) ? conflict.matches : [],
                conflicts: Array.isArray(conflict.conflicts) ? conflict.conflicts : []
            })),
            linkedNodeCount: liveContext && liveContext.nodeById ? linkedNodes.length : (fullAdmin ? allNodeIds.length : (asset.nodeid ? 1 : 0)),
            linkedNodes,
            oldRecords: old ? { keep: old.keep.id, remove: old.remove.map((node) => node.id) } : null,
            reviewed: Object.keys(model.REVIEWABLE).map((reason) => model.reviewedEntry(asset, reason, reviewKeys(asset, reason, linkedNodes)))
                .filter(Boolean).map((entry) => ({ reason: entry.reason, by: entry.by, at: entry.at })),
            identityResolutions: asset.identityResolutions || [],
            repairSince: email.repairStart(asset),
            createdAt: asset.createdAt || null,
            updatedAt: asset.updatedAt || null
        };
        if (includeHistory) {
            result.history = fullAdmin ? (asset.history || []) : (asset.history || []).map((entry) => {
                if (entry.action !== 'workstation.duplicate-detected') return entry;
                return Object.assign({}, entry, { details: 'Potential duplicate workstation record detected.' });
            });
        }
        return result;
    }

    function summary(assets) {
        const result = { total: 0, assigned: 0, available: 0, review: 0, repair: 0, retired: 0, archived: 0 };
        for (const asset of assets) {
            if (asset.recordState === 'Archived') { result.archived++; continue; }
            result.total++;
            if (asset.status === 'Assigned') result.assigned++;
            if (asset.status === 'Available' || asset.status === 'Discovered') result.available++;
            if (asset.status === 'In Repair') result.repair++;
            if (asset.status === 'Retired') result.retired++;
            const open = (reason) => !(asset.reviewed || []).some((item) => item.reason === reason);
            const identityMissing = asset.source !== 'manual' && isWorkstation(asset) && !hasIdentity(asset);
            const identityConflict = (asset.identityConflicts || []).some((item) => item.kind !== 'duplicate-match' || open('identity-duplicate-match'));
            if (asset.status === 'Retired') continue; // Retired devices do not need a review.
            if ((asset.assignment.pending || []).length > 0 || identityConflict || ((asset.duplicateConflicts || []).length > 0 && open('duplicate-asset')) || (Number(asset.linkedNodeCount) > 1 && open('multiple-records')) || (identityMissing && open('identity-missing')) || (asset.reviews || []).some((item) => !item.snoozedUntil || Date.parse(`${item.snoozedUntil}T23:59:59Z`) < Date.now())) result.review++;
        }
        return result;
    }

    function send(session, requestId, ok, result, error) {
        try {
            session.ws.send(JSON.stringify({
                action: 'plugin',
                plugin: 'inventory',
                method: 'receiveInventoryMessage',
                requestId: requestId || null,
                ok: ok,
                result: result || null,
                error: error || null
            }));
        } catch (sendError) {
            log('Unable to send browser response', sendError);
        }
    }

    async function requireAsset(command, session, permissionName) {
        const id = model.text(command.assetId, 256);
        if (!id.startsWith(`inventoryasset/${session.domain.id}/`)) throw new Error('Invalid asset identifier.');
        const asset = await dbGet(id);
        if (!asset || !visibleToUser(asset, session.user)) throw new Error('Asset not found or not accessible.');
        // MeshCentral 1.2.6 attempts to resolve a supplied node id when no mesh id
        // accompanies it. A retained/manual record may not have a live node, and
        // that resolver assumes the database returned at least one row. Only use
        // node-scoped permissions when the complete scope is available; visibility
        // was already checked above for non-administrators.
        const scopeMeshId = assetScopeMeshId(asset);
        const permissionContext = scopeMeshId
            ? { nodeid: asset.nodeid || '', meshid: scopeMeshId }
            : {};
        const check = await permissions(session.user, permissionContext);
        if (!check(permissionName)) throw new Error('Permission denied.');
        return asset;
    }

    function normalizedKey(value) {
        return model.text(value, 256).toLowerCase();
    }

    function resolveWorkstation(reference, workstations) {
        const requested = normalizedKey(reference);
        if (!requested) return { asset: null, error: '' };
        const matches = (workstations || []).filter((asset) => {
            const candidates = [
                asset._id, asset.nodeid, asset.name,
                asset.manual && asset.manual.assetTag,
                asset.identity && asset.identity.serial
            ].map(normalizedKey).filter(Boolean);
            return candidates.includes(requested);
        });
        if (matches.length === 0) return { asset: null, error: `Linked workstation "${reference}" was not found.` };
        if (matches.length > 1) return { asset: null, error: `Linked workstation "${reference}" is ambiguous; use its exact serial number.` };
        return { asset: matches[0], error: '' };
    }

    function preparePeripheralRows(rows, assets, excludedAssetId, user) {
        if (!Array.isArray(rows)) throw new Error('Peripheral rows are required.');
        if (rows.length === 0) throw new Error('No peripheral rows were provided.');
        if (rows.length > 500) throw new Error('A maximum of 500 peripherals can be imported at once.');
        const peripherals = assets.filter((asset) => isPeripheral(asset) && asset._id !== excludedAssetId);
        const accessibleMeshIds = isFullAdmin(user) ? null : new Set(userMeshIds(user));
        const workstations = assets.filter((asset) => isWorkstation(asset) && visibleToUser(asset, user, accessibleMeshIds));
        const serialOwners = new Map();
        const tagOwners = new Map();
        for (const asset of peripherals) {
            const serial = model.normalizeSerial(asset.identity && asset.identity.serial);
            const tag = normalizedKey(asset.manual && asset.manual.assetTag);
            if (serial) serialOwners.set(serial, asset.name || asset._id);
            if (tag) tagOwners.set(tag, asset.name || asset._id);
        }
        return rows.map((row, index) => {
            const rowNumber = Number(row && row.rowNumber) || index + 2;
            const parsed = model.peripheralInput(row);
            const errors = parsed.errors.slice();
            const value = parsed.value;
            if (value.serial) {
                if (serialOwners.has(value.serial)) errors.push('Serial number already exists in inventory.');
                else serialOwners.set(value.serial, `CSV row ${rowNumber}`);
            }
            const tag = normalizedKey(value.assetTag);
            if (tag) {
                if (tagOwners.has(tag)) errors.push('Asset tag already exists in inventory.');
                else tagOwners.set(tag, `CSV row ${rowNumber}`);
            }
            const link = resolveWorkstation(value.linkedWorkstation, workstations);
            if (link.error) errors.push(link.error);
            if (!link.asset && !isFullAdmin(user)) errors.push('A linked workstation in an accessible device group is required.');
            return { rowNumber, value, errors, linkedWorkstation: link.asset };
        });
    }

    function applyPeripheralScope(asset, linkedWorkstation) {
        const meshid = assetScopeMeshId(linkedWorkstation);
        if (meshid) {
            asset.scope = { kind: 'mesh', meshid, meshName: linkedWorkstation.meshName || meshName(meshid) || '' };
            asset.links.workstationMeshId = meshid;
        } else {
            asset.scope = { kind: 'domain' };
            if (asset.links) delete asset.links.workstationMeshId;
        }
        return asset;
    }

    function prepareManualWorkstation(input, assets, excludedAsset, user) {
        const parsed = model.workstationInput(input);
        const errors = parsed.errors.slice();
        const value = parsed.value;
        const original = excludedAsset ? workstationIdentifiers(excludedAsset) : { serial: '', uuid: '', assetTag: '' };
        const candidate = { serial: value.serial, uuid: value.uuid, assetTag: normalizedKey(value.assetTag) };
        const workstations = (assets || []).filter((asset) => isWorkstation(asset) && (!excludedAsset || asset._id !== excludedAsset._id));

        const fields = [
            { key: 'serial', label: 'Serial number' },
            { key: 'uuid', label: 'UUID' },
            { key: 'assetTag', label: 'Asset tag' }
        ];
        for (const field of fields) {
            const requested = candidate[field.key];
            if (!requested || (excludedAsset && requested === original[field.key])) continue;
            const duplicate = workstations.find((asset) => workstationIdentifiers(asset)[field.key] === requested);
            // Do not name a record the user cannot open.
            if (duplicate) errors.push(`${field.label} already belongs to ${visibleToUser(duplicate, user) ? duplicate.name || duplicate._id : 'another workstation'}.`);
        }
        return { value, errors };
    }

    function applyManualWorkstation(asset, value, actor, now) {
        const previousStatus = asset.status, before = model.editableFields(asset);
        const previousAssignee = asset.assignment && asset.assignment.assignees && asset.assignment.assignees[0] && asset.assignment.assignees[0].id;
        asset.name = value.name;
        asset.status = value.status;
        asset.identity = { serial: value.serial, uuid: value.uuid };
        asset.manualHardware = {
            manufacturer: value.manufacturer,
            model: value.model,
            osName: value.osName
        };
        asset.manual = {
            assetTag: value.assetTag,
            location: value.location,
            notes: value.notes,
            purchaseDate: value.purchaseDate,
            warrantyEnd: value.warrantyEnd
        };
        const assignees = value.assignedUser ? [{ id: value.assignedUser.toLowerCase(), display: value.assignedUser, assignedAt: now, source: 'manual' }] : [];
        asset.assignment = asset.assignment || {};
        asset.assignment.mode = assignees.length ? 'single' : 'unassigned';
        asset.assignment.assignees = assignees;
        asset.assignment.pending = [];
        asset.assignment.ignored = [];
        asset.assignment.resolutions = [];
        asset.assignment.initialized = true;
        model.evaluateReviews(asset, null, now);
        asset.updatedAt = now;
        if (assignees.length && assignees[0].id !== previousAssignee) model.addHistory(asset, 'assignment.manual', actor, `Assigned to ${assignees[0].display} (manual)`, now);
        if (!assignees.length && previousAssignee) model.addHistory(asset, 'assignment.cleared', actor, 'Cleared manual assignment', now);
        const changes = model.describeChanges(before, model.editableFields(asset));
        if (changes) model.addHistory(asset, previousStatus !== asset.status ? 'lifecycle.changed' : 'workstation.updated', actor, changes, now);
        return asset;
    }

    function sameUser(left, right) {
        return model.text(left, 256).toLowerCase() === model.text(right, 256).toLowerCase();
    }

    function manualWorkstationUnchanged(asset, value) {
        const identity = asset.identity || {};
        const hardware = asset.manualHardware || {};
        const manual = asset.manual || {};
        const currentUser = asset.assignment && asset.assignment.assignees && asset.assignment.assignees[0];
        return model.text(asset.name, 256) === value.name
            && model.text(asset.status, 64) === value.status
            && model.normalizeSerial(identity.serial) === value.serial
            && model.normalizeUuid(identity.uuid) === value.uuid
            && model.text(hardware.manufacturer, 256) === value.manufacturer
            && model.text(hardware.model, 256) === value.model
            && model.text(hardware.osName, 512) === value.osName
            && model.text(manual.assetTag, 128) === value.assetTag
            && model.text(manual.location, 256) === value.location
            && model.normalizeDate(manual.purchaseDate) === value.purchaseDate
            && model.normalizeDate(manual.warrantyEnd) === value.warrantyEnd
            && model.text(manual.notes, 4000) === value.notes
            && sameUser(currentUser && (currentUser.id || currentUser.display), value.assignedUser);
    }

    function peripheralUnchanged(asset, value, linkedWorkstation) {
        const identity = asset.identity || {};
        const peripheral = asset.peripheral || {};
        const manual = asset.manual || {};
        const currentUser = asset.assignment && asset.assignment.assignees && asset.assignment.assignees[0];
        const linkedId = asset.links && asset.links.workstationAssetId || '';
        return model.text(asset.name, 256) === value.name
            && model.text(asset.status, 64) === value.status
            && model.normalizePeripheralType(peripheral.type) === value.peripheralType
            && model.normalizeSerial(identity.serial) === value.serial
            && model.text(peripheral.manufacturer, 256) === value.manufacturer
            && model.text(peripheral.model, 256) === value.model
            && model.text(manual.assetTag, 128) === value.assetTag
            && model.text(manual.location, 256) === value.location
            && model.normalizeDate(manual.purchaseDate) === value.purchaseDate
            && model.normalizeDate(manual.warrantyEnd) === value.warrantyEnd
            && model.text(manual.notes, 4000) === value.notes
            && sameUser(currentUser && (currentUser.id || currentUser.display), value.assignedUser)
            && linkedId === (linkedWorkstation ? linkedWorkstation._id : '');
    }

    function peripheralPreview(prepared) {
        return prepared.map((row) => ({
            rowNumber: row.rowNumber,
            value: row.value,
            errors: row.errors,
            linkedWorkstation: row.linkedWorkstation ? {
                id: row.linkedWorkstation._id,
                name: row.linkedWorkstation.name,
                serial: row.linkedWorkstation.identity && row.linkedWorkstation.identity.serial
            } : null
        }));
    }

    async function createPeripheralRecords(domain, prepared, actor) {
        const invalid = prepared.filter((row) => row.errors.length > 0);
        if (invalid.length > 0) throw new Error(`Import has ${invalid.length} invalid row${invalid.length === 1 ? '' : 's'}. Correct the preview errors before importing.`);
        const created = [];
        try {
            for (const row of prepared) {
                const seed = `peripheral\n${Date.now()}\n${crypto.randomBytes(16).toString('hex')}`;
                const asset = model.createPeripheral(assetId(domain, seed), domain, row.value, actor, Date.now(), row.linkedWorkstation);
                applyPeripheralScope(asset, row.linkedWorkstation);
                await dbSetAsset(asset);
                created.push(asset);
            }
        } catch (error) {
            if (typeof db.Remove === 'function') {
                for (const asset of created) {
                    try { await dbRemoveAsset(asset); auditEvent(domain, 'asset.deleted', actor, 'The import failed, so this peripheral was removed again.', asset); } catch (rollbackError) { log(`Unable to roll back peripheral ${asset._id}`, rollbackError); }
                }
            }
            throw error;
        }
        return created;
    }

    // ---------- Repair emails ----------
    // What was sent is kept in memory as well, so a failed database write
    // cannot send the same email again.
    const emailStates = new Map(), emailRunning = new Set();
    const EMAIL_RETRY_MS = 30 * 60 * 1000;

    async function emailState(domain) {
        if (!emailStates.has(domain)) {
            const saved = await dbGet(`inventoryemailstate/${domain}`) || {};
            if (!emailStates.has(domain)) emailStates.set(domain, { sent: saved.sent || {}, lastDay: saved.lastDay || '', retryAt: saved.retryAt || 0, failedDay: saved.failedDay || '', error: saved.error || '' });
        }
        return emailStates.get(domain);
    }

    function saveEmailState(domain, state) {
        return dbSet(Object.assign({ _id: `inventoryemailstate/${domain}`, type: 'inventoryemailstate', domain }, state));
    }

    function mailServer(domain) {
        const settings = root.config && root.config.domains && root.config.domains[domain];
        return settings && settings.mailserver || root.mailserver || null;
    }

    async function purgeEmails(domain) {
        const days = (await domainSettings(domain)).auditDays;
        if (!days) return;
        for (const document of await dbAll('inventoryemail', domain)) if (document.at < Date.now() - days * 86400000) await dbRemove(document._id);
    }

    // Sends one email, then adds it to the audit log with a copy of its contents.
    async function sendEmail(domain, audience, message, actor) {
        const rejected = await email.deliver(mailServer(domain), audience, message), at = Date.now(), emailId = crypto.randomUUID();
        const names = message.rows.map((row) => row.name).join(', ');
        audit.add(domain, [Object.assign(assetEntry({ _id: '' }, {
            at, actor, action: 'email.sent',
            details: [message.subject, `To: ${audience.to.join(', ')}`, audience.cc.length && `CC: ${audience.cc.join(', ')}`, rejected.length && `Not accepted: ${rejected.join(', ')}`, `Devices: ${names}`].filter(Boolean).join('; ')
        }), { emailId })]);
        try { await dbSet({ _id: `inventoryemail/${domain}/${emailId}`, type: 'inventoryemail', domain, at, to: audience.to, cc: audience.cc, message }); }
        catch (error) { log('The email was sent, but its copy could not be saved', error); }
        return { to: audience.to, cc: audience.cc, rejected };
    }

    async function checkRepairEmails(domain) {
        if (emailRunning.has(domain) || inventoryMaintenanceActive) return;
        emailRunning.add(domain);
        try {
            const config = (await domainSettings(domain)).email;
            if (!config.enabled) return;
            const now = Date.now(), local = email.localTime(now, config.timeZone), [hour, minute] = config.time.split(':').map(Number), state = await emailState(domain);
            if (state.lastDay === local.day || local.minutes < hour * 60 + minute || state.retryAt > now) return;
            const assets = await withQueue(`domain:${domain}`, async () => {
                const all = await dbAll('inventoryasset', domain);
                // Records without a known repair date are counted from now.
                for (const asset of email.repairAssets(all, true)) if (!asset.repairSince) await dbSetAsset(asset);
                return all;
            });
            const due = email.dueAssets(assets, config, state.sent, now), rows = (list) => list.map((asset) => email.deviceRow(asset, now, config.timeZone));
            // Forget devices that are no longer in this repair. Peripherals are
            // kept when they are switched off, so switching them on again does
            // not repeat an email.
            const kept = {};
            for (const asset of email.repairAssets(assets, true)) { const entry = email.sentFor(asset, state.sent); if (entry) kept[asset._id] = entry; }
            state.sent = kept;
            const errors = [];
            if (due.first.length) {
                try {
                    await sendEmail(domain, email.recipients(config.to, config.cc), email.repairMessage('first', rows(due.first), { timeZone: config.timeZone }), 'system');
                    for (const asset of due.first) state.sent[asset._id] = { since: email.repairStart(asset), first: now, escalated: 0 };
                } catch (error) { errors.push(error); }
            }
            if (due.escalation.length) {
                try {
                    const message = email.repairMessage('escalation', rows(due.escalation), { firstSent: due.escalation.map((asset) => state.sent[asset._id].first), timeZone: config.timeZone });
                    await sendEmail(domain, email.recipients(config.to, config.cc, config.escalateTo), message, 'system');
                    for (const asset of due.escalation) state.sent[asset._id].escalated = now;
                } catch (error) { errors.push(error); }
            }
            if (errors.length) {
                state.retryAt = now + EMAIL_RETRY_MS;
                state.error = errors[0].message;
                if (state.failedDay !== local.day) auditEvent(domain, 'email.failed', 'system', state.error);
                state.failedDay = local.day;
                log(`Repair email for domain "${domain}": ${state.error}`);
            } else Object.assign(state, { lastDay: local.day, retryAt: 0, failedDay: '', error: '' });
            await saveEmailState(domain, state);
        } finally {
            emailRunning.delete(domain);
        }
    }

    async function emailAction(action, command, session, domain) {
        const check = await permissions(session.user, {});
        if (!check('can_manage')) throw new Error('Permission denied.');
        const now = Date.now(), ready = email.mailReady(mailServer(domain));
        const overview = async (config, saved) => {
            const state = await emailState(domain);
            return { kind: 'email', config, saved: saved === true, ready, error: config.enabled ? state.error : '', sent: Object.assign({}, state.sent), checkedToday: state.lastDay === email.localTime(now, config.timeZone).day };
        };

        if (action === 'email-get') return overview((await domainSettings(domain)).email);

        if (action === 'email-save') {
            const next = email.normalizeConfig(command.config);
            if (next.enabled && !ready) throw new Error('No mail server is set up in MeshCentral. Add one to config.json first.');
            await withQueue(`domain:${domain}`, async () => {
                const previous = await domainSettings(domain), changes = email.configChanges(previous.email, next), state = await emailState(domain);
                await dbSet({ _id: `inventorysettings/${domain}`, type: 'inventorysettings', domain, mode: previous.mode, days: previous.days, ignoredUsers: previous.ignoredUsers, auditDays: previous.auditDays, email: next, updatedBy: session.user._id, updatedAt: now });
                if (changes) auditEvent(domain, 'settings.changed', session.user._id, changes);
                // When today's time has passed, the first check is tomorrow.
                const local = email.localTime(now, next.timeZone), [hour, minute] = next.time.split(':').map(Number);
                Object.assign(state, { retryAt: 0, error: '', failedDay: '' });
                if (local.minutes >= hour * 60 + minute) state.lastDay = local.day;
                else if (!previous.email.enabled || previous.email.time !== next.time || previous.email.timeZone !== next.timeZone) state.lastDay = '';
                await saveEmailState(domain, state);
            });
            return overview(next, true);
        }

        const preview = (message, audience) => ({ kind: 'email-preview', request: Number(command.request) || 0, subject: message.subject, to: audience.to, cc: audience.cc, html: email.renderHtml(message, true) });

        if (action === 'email-view') {
            const id = model.text(command.emailId, 64), saved = /^[0-9a-f-]{36}$/.test(id) ? await dbGet(`inventoryemail/${domain}/${id}`) : null;
            if (!saved || saved.type !== 'inventoryemail') throw new Error('The copy of this email is no longer available.');
            return preview(saved.message, saved);
        }

        if (action === 'email-example' || action === 'email-test') {
            const config = email.normalizeConfig(Object.assign({}, command.config, { enabled: false }));
            const escalation = action === 'email-example' && command.example === 'escalation', message = email.exampleMessage(escalation ? 'escalation' : 'first', config, now);
            const audience = email.recipients(config.to, config.cc, escalation ? config.escalateTo : []);
            if (action === 'email-example') return preview(message, audience);
            if (!audience.to.length) throw new Error('Enter at least one address in To.');
            message.subject = `Test: ${message.subject}`;
            message.intro = 'This is a test with example devices.';
            const rejected = await email.deliver(mailServer(domain), audience, message);
            auditEvent(domain, 'email.test', session.user._id, `To: ${audience.to.concat(audience.cc).join(', ')}`);
            return { kind: 'email-tested', to: audience.to.concat(audience.cc), rejected };
        }

        // email-compose shows the email about the selected devices, email-send sends it.
        const ids = [...new Set(Array.isArray(command.assetIds) ? command.assetIds.filter((id) => typeof id === 'string' && id.length <= 512) : [])];
        if (!ids.length) throw new Error('Select at least one device.');
        if (ids.length > email.MAX_DEVICES) throw new Error(`Select up to ${email.MAX_DEVICES} devices for one email.`);
        const timeZone = email.savedConfig({ days: 1, time: '09:00', escalateDays: 1, timeZone: command.timeZone }).timeZone;
        const wanted = new Set(ids), live = await liveContextForUser(domain, session.user);
        const assets = (await dbAll('inventoryasset', domain)).filter((asset) => wanted.has(asset._id) && visibleToUser(asset, session.user, live.accessibleMeshIds));
        if (assets.length !== ids.length) throw new Error('Some of the selected devices no longer exist. Refresh the page and select them again.');
        const rows = assets.map((asset) => email.deviceRow(asset, now, timeZone)).sort((a, b) => (b.days || 0) - (a.days || 0) || a.name.localeCompare(b.name));
        const message = email.manualMessage(rows, { subject: command.subject, note: command.note, sender: session.user.realname || session.user.name || session.user._id, now, timeZone });
        if (action === 'email-compose') return preview(message, { to: [], cc: [] });
        const audience = email.recipients(email.addresses(command.to, 'To'), email.addresses(command.cc, 'CC'));
        if (!audience.to.length) throw new Error('Enter at least one address in To.');
        return Object.assign({ kind: 'email-sent' }, await sendEmail(domain, audience, message, session.user._id));
    }

    async function updateFields(asset, changes, session, domain) {
        const previousStatus = asset.status, before = model.editableFields(asset);
        if (isPeripheral(asset)) {
            const currentUser = asset.assignment && asset.assignment.assignees && asset.assignment.assignees[0];
            const row = {
                peripheralType: changes.peripheralType !== undefined ? changes.peripheralType : asset.peripheral && asset.peripheral.type,
                name: changes.name !== undefined ? changes.name : asset.name,
                assetTag: changes.assetTag !== undefined ? changes.assetTag : asset.manual && asset.manual.assetTag,
                serial: changes.serial !== undefined ? changes.serial : asset.identity && asset.identity.serial,
                manufacturer: changes.manufacturer !== undefined ? changes.manufacturer : asset.peripheral && asset.peripheral.manufacturer,
                model: changes.model !== undefined ? changes.model : asset.peripheral && asset.peripheral.model,
                assignedUser: changes.assignedUser !== undefined ? changes.assignedUser : currentUser && (currentUser.display || currentUser.id),
                linkedWorkstation: changes.linkedWorkstation !== undefined ? changes.linkedWorkstation : asset.links && asset.links.workstationAssetId,
                status: changes.status !== undefined ? changes.status : asset.status,
                location: changes.location !== undefined ? changes.location : asset.manual && asset.manual.location,
                purchaseDate: changes.purchaseDate !== undefined ? changes.purchaseDate : asset.manual && asset.manual.purchaseDate,
                warrantyEnd: changes.warrantyEnd !== undefined ? changes.warrantyEnd : asset.manual && asset.manual.warrantyEnd,
                notes: changes.notes !== undefined ? changes.notes : asset.manual && asset.manual.notes
            };
            const assets = await dbAll('inventoryasset', domain);
            const prepared = preparePeripheralRows([row], assets, asset._id, session.user)[0];
            if (prepared.errors.length > 0) throw new Error(prepared.errors.join(' '));
            const value = prepared.value;
            if (peripheralUnchanged(asset, value, prepared.linkedWorkstation)) {
                return Object.assign(await assetResponse(asset, session), { unchanged: true });
            }
            asset.name = value.name;
            asset.status = value.status;
            asset.identity = { serial: value.serial, uuid: '' };
            asset.peripheral = { type: value.peripheralType, manufacturer: value.manufacturer, model: value.model };
            asset.links = prepared.linkedWorkstation ? {
                workstationAssetId: prepared.linkedWorkstation._id,
                workstationName: prepared.linkedWorkstation.name || '',
                workstationNodeId: prepared.linkedWorkstation.nodeid || ''
            } : {};
            applyPeripheralScope(asset, prepared.linkedWorkstation);
            asset.manual = {
                assetTag: value.assetTag, location: value.location, notes: value.notes,
                purchaseDate: value.purchaseDate, warrantyEnd: value.warrantyEnd
            };
            asset.assignment = asset.assignment || {};
            asset.assignment.assignees = value.assignedUser ? [{ id: value.assignedUser.toLowerCase(), display: value.assignedUser, assignedAt: Date.now(), source: 'manual' }] : [];
            asset.assignment.mode = value.assignedUser ? 'single' : 'unassigned';
            asset.assignment.initialized = true;
            asset.assignment.pending = [];
            asset.updatedAt = Date.now();
            model.addHistory(asset, 'peripheral.updated', session.user._id, model.describeChanges(before, model.editableFields(asset)), asset.updatedAt);
            await dbSetAsset(asset);
            return assetResponse(asset, session);
        }
        if (isManualWorkstation(asset)) {
            const currentUser = asset.assignment && asset.assignment.assignees && asset.assignment.assignees[0];
            const hardware = asset.manualHardware || {};
            const row = {
                name: changes.name !== undefined ? changes.name : asset.name,
                assetTag: changes.assetTag !== undefined ? changes.assetTag : asset.manual && asset.manual.assetTag,
                serial: changes.serial !== undefined ? changes.serial : asset.identity && asset.identity.serial,
                uuid: changes.uuid !== undefined ? changes.uuid : asset.identity && asset.identity.uuid,
                manufacturer: changes.manufacturer !== undefined ? changes.manufacturer : hardware.manufacturer,
                model: changes.model !== undefined ? changes.model : hardware.model,
                osName: changes.osName !== undefined ? changes.osName : hardware.osName,
                assignedUser: changes.assignedUser !== undefined ? changes.assignedUser : currentUser && (currentUser.display || currentUser.id),
                status: changes.status !== undefined ? changes.status : asset.status,
                location: changes.location !== undefined ? changes.location : asset.manual && asset.manual.location,
                purchaseDate: changes.purchaseDate !== undefined ? changes.purchaseDate : asset.manual && asset.manual.purchaseDate,
                warrantyEnd: changes.warrantyEnd !== undefined ? changes.warrantyEnd : asset.manual && asset.manual.warrantyEnd,
                notes: changes.notes !== undefined ? changes.notes : asset.manual && asset.manual.notes
            };
            const assets = await dbAll('inventoryasset', domain);
            const prepared = prepareManualWorkstation(row, assets, asset, session.user);
            if (prepared.errors.length > 0) throw new Error(prepared.errors.join(' '));
            if (manualWorkstationUnchanged(asset, prepared.value)) {
                return Object.assign(await assetResponse(asset, session), { unchanged: true });
            }
            applyManualWorkstation(asset, prepared.value, session.user._id, Date.now());
            await dbSetAsset(asset);
            const currentAssets = assets.filter((item) => item._id !== asset._id).concat([asset]);
            await reconcileCrossSourceDuplicates(domain, currentAssets, session.user._id, asset.updatedAt);
            return assetResponse(asset, session);
        }
        let nextStatus = asset.status;
        if (changes.status !== undefined) {
            if (!model.LIFECYCLE_STATES.includes(changes.status)) throw new Error('Invalid lifecycle state.');
            if (changes.status === 'Assigned' && !(asset.assignment && Array.isArray(asset.assignment.assignees) && asset.assignment.assignees.length > 0)) throw new Error('Assign a user before setting the status to Assigned.');
            nextStatus = changes.status;
        }
        const nextManual = Object.assign({}, asset.manual || {});
        const limits = { assetTag: 128, location: 256, notes: 4000 };
        for (const field of Object.keys(limits)) {
            if (changes[field] !== undefined) nextManual[field] = model.text(changes[field], limits[field]);
        }
        for (const field of ['purchaseDate', 'warrantyEnd']) {
            if (changes[field] === undefined) continue;
            const rawDate = model.text(changes[field], 32);
            const normalizedDate = model.normalizeDate(rawDate);
            if (rawDate && !normalizedDate) throw new Error(`${field === 'purchaseDate' ? 'Purchase date' : 'Warranty end'} must be YYYY-MM-DD or DD/MM/YYYY.`);
            nextManual[field] = normalizedDate;
        }
        const manualChanged = Object.keys(limits).concat(['purchaseDate', 'warrantyEnd']).some((field) => model.text(asset.manual && asset.manual[field], field === 'notes' ? 4000 : 256) !== model.text(nextManual[field], field === 'notes' ? 4000 : 256));
        if (nextStatus === asset.status && !manualChanged) {
            return Object.assign(await assetResponse(asset, session), { unchanged: true });
        }
        asset.status = nextStatus;
        asset.manual = nextManual;
        asset.type = 'inventoryasset';
        asset.updatedAt = Date.now();
        model.addHistory(asset, previousStatus !== asset.status ? 'lifecycle.changed' : 'asset.updated', session.user._id, model.describeChanges(before, model.editableFields(asset)), asset.updatedAt);
        await dbSetAsset(asset);
        return assetResponse(asset, session);
    }

    // Null when the date is the same or the device is not in repair.
    async function updateRepairDate(saved, day, timeZone, session) {
        const asset = await dbGet(saved._id);
        if (!asset || asset.status !== 'In Repair') return null;
        const now = Date.now(), previousStart = email.repairStart(asset), change = email.setRepairDate(asset, day, now, timeZone);
        if (!change) return null;
        asset.type = 'inventoryasset';
        asset.updatedAt = now;
        model.addHistory(asset, 'repair.date-changed', session.user._id, change, now);
        await dbSetAsset(asset);
        // It is still the same repair, so an email that was sent is not repeated.
        const state = await emailState(asset.domain), entry = Object.hasOwn(state.sent, asset._id) ? state.sent[asset._id] : null;
        if (entry && entry.since === previousStart) {
            entry.since = email.repairStart(asset);
            await saveEmailState(asset.domain, state);
        }
        return assetResponse(asset, session);
    }

    async function handleBrowserAction(command, session) {
        const action = model.text(command.pluginaction, 64);
        const domain = session.domain.id;
        if (inventoryMaintenanceActive) throw new Error('Inventory backup or restore is in progress. Try again shortly.');

        if (action === 'list') {
            const check = await permissions(session.user, {});
            if (!check('can_view')) throw new Error('Permission denied.');
            const [storedAssets, liveContext] = await Promise.all([dbAll('inventoryasset', domain), liveContextForUser(domain, session.user)]);
            const assets = storedAssets.filter((asset) => visibleToUser(asset, session.user, liveContext.accessibleMeshIds));
            assets.sort((a, b) => (a.name || '').localeCompare(b.name || ''));
            const output = assets.map((asset) => publicAsset(asset, false, session.user, liveContext));
            const settings = check('can_manage') ? await domainSettings(domain) : null;
            return {
                kind: 'list', assets: output, summary: summary(output), permissions: check('_ALL_'),
                settings, settingsWarning: settingsWarning(domain, settings),
                peripheralTypes: model.PERIPHERAL_TYPES,
                capabilities: {
                    canCreateManualWorkstation: check('can_manage'),
                    canBackupRestore: check('can_manage'),
                    canEmail: check('can_manage') && email.mailReady(mailServer(domain))
                }
            };
        }

        if (action === 'get') {
            return assetResponse(await requireAsset(command, session, 'can_view'), session);
        }

        if (action === 'settings-update') {
            const check = await permissions(session.user, {});
            if (!check('can_manage')) throw new Error('Permission denied.');
            const supplied = command.settings && typeof command.settings === 'object' ? command.settings : {};
            const mode = model.text(supplied.mode, 32);
            if (!['meshcentral', 'custom', 'disabled'].includes(mode)) throw new Error('Invalid stale detection mode.');
            const days = Number(supplied.days);
            if (!Number.isSafeInteger(days) || days < 1 || !Number.isSafeInteger(days * 86400000)) throw new Error('Stale threshold must be a positive whole number of days.');
            const settings = await withQueue(`domain:${domain}`, async () => {
                const previous = await domainSettings(domain);
                const ignoredUsers = supplied.ignoredUsers === undefined ? previous.ignoredUsers : model.normalizeIgnoredUsers(supplied.ignoredUsers);
                const auditDays = supplied.auditDays === undefined ? previous.auditDays : Number(supplied.auditDays);
                if (!RETENTION_DAYS.includes(auditDays)) throw new Error('Choose how long to keep the audit log.');
                await dbSet({ _id: `inventorysettings/${domain}`, type: 'inventorysettings', domain, mode, days, ignoredUsers, auditDays, email: previous.email, updatedBy: session.user._id, updatedAt: Date.now() });
                const next = { mode, days, ignoredUsers, auditDays, email: previous.email }, changes = settingsChanges(previous, next);
                if (changes) auditEvent(domain, 'settings.changed', session.user._id, changes);
                return next;
            });
            await scanDomain(domain, true);
            return { kind: 'settings', settings, settingsWarning: settingsWarning(domain, settings) };
        }

        if (action === 'backup-export') {
            const check = await permissions(session.user, {});
            if (!check('can_manage')) throw new Error('Permission denied.');
            return withInventoryMaintenance(async () => {
                const backup = createInventoryBackup(await collectInventoryDocuments());
                auditEvent(domain, 'backup.downloaded', session.user._id, `${backup.recordCount} records`);
                return { kind: 'backup', backup };
            });
        }

        if (action === 'backup-restore') {
            const check = await permissions(session.user, {});
            if (!check('can_manage')) throw new Error('Permission denied.');
            if (command.confirm !== 'RESTORE INVENTORY') throw new Error('Inventory restore confirmation is required.');
            return withInventoryMaintenance(async () => {
                const restored = await restoreInventoryBackup(command.backup);
                auditEvent(domain, 'backup.restored', session.user._id, `Backup from ${model.text(command.backup.exportedAt, 32) || 'an unknown date'}: ${restored.restored} records restored, ${restored.removed} records removed`);
                log(`Restored ${restored.restored} Inventory records from a full backup for ${session.user._id}`);
                return { kind: 'backup-restored', restored: restored.restored, removed: restored.removed };
            });
        }

        if (action === 'workstation-create') {
            const check = await permissions(session.user, {});
            if (!check('can_manage')) throw new Error('Permission denied.');
            return withQueue(`domain:${domain}`, async () => {
                const assets = await dbAll('inventoryasset', domain);
                const prepared = prepareManualWorkstation(command.workstation || {}, assets, null, session.user);
                if (prepared.errors.length > 0) throw new Error(prepared.errors.join(' '));
                const seed = `manual-workstation\n${Date.now()}\n${crypto.randomBytes(16).toString('hex')}`;
                const asset = model.createManualWorkstation(assetId(domain, seed), domain, prepared.value, session.user._id, Date.now());
                await dbSetAsset(asset);
                return { kind: 'workstation-created', asset: publicAsset(asset, true, session.user) };
            });
        }

        if (action === 'peripheral-preview' || action === 'peripheral-import' || action === 'peripheral-create') {
            const check = await permissions(session.user, {});
            if (!check('can_manage')) throw new Error('Permission denied.');
            const suppliedRows = action === 'peripheral-create' ? [command.peripheral || {}] : command.rows;
            return withQueue(`domain:${domain}`, async () => {
                const assets = await dbAll('inventoryasset', domain);
                const prepared = preparePeripheralRows(suppliedRows, assets, null, session.user);
                if (action === 'peripheral-preview') {
                    return { kind: 'peripheral-preview', rows: peripheralPreview(prepared) };
                }
                const created = await createPeripheralRecords(domain, prepared, session.user._id);
                return {
                    kind: action === 'peripheral-create' ? 'peripheral-created' : 'peripheral-imported',
                    assets: created.map((asset) => publicAsset(asset, true, session.user)),
                    count: created.length
                };
            });
        }

        if (action === 'update') {
            return withQueue(`domain:${domain}`, async () => {
                const asset = await requireAsset(command, session, 'can_manage');
                const changes = command.changes && typeof command.changes === 'object' ? command.changes : {};
                const timeZone = email.validZone(command.timeZone) ? command.timeZone : 'UTC';
                const repairDay = changes.repairDate === undefined ? null : email.checkRepairDate(model.normalizeDate(changes.repairDate), Date.now(), timeZone);
                const response = await updateFields(asset, changes, session, domain);
                return repairDay ? await updateRepairDate(asset, repairDay, timeZone, session) || response : response;
            });
        }

        if (action === 'assignment') {
            return withQueue(`domain:${domain}`, async () => {
                const asset = await requireAsset(command, session, 'can_manage');
                const requestedUser = command.user && typeof command.user === 'object' ? command.user : {};
                model.assignmentAction(asset, model.text(command.assignmentAction, 32), requestedUser, session.user._id, Date.now());
                asset.type = 'inventoryasset';
                await dbSetAsset(asset);
                return assetResponse(asset, session);
            });
        }

        if (action === 'review') {
            return withQueue(`domain:${domain}`, async () => {
                const asset = await requireAsset(command, session, 'can_manage');
                if (isPeripheral(asset)) throw new Error('Review action requires a workstation.');
                const reviewAction = model.text(command.reviewAction, 32), reason = model.text(command.reason, 64);
                if (reviewAction === 'reviewed') {
                    const linkedNodes = linkedNodesFor(asset, session.user, await liveContextForUser(domain, session.user));
                    model.markReviewed(asset, reason, reviewKeys(asset, reason, linkedNodes), session.user._id, Date.now());
                } else if (reviewAction === 'reopen') model.reopenReview(asset, reason, session.user._id, Date.now());
                else model.reviewAction(asset, reviewAction, reason, command.until, session.user._id, Date.now());
                await dbSetAsset(asset);
                return assetResponse(asset, session);
            });
        }

        // Marks several workstations at once. Only the reasons the user was
        // shown are cleared, and each record is checked on its own.
        if (action === 'review-bulk') {
            const items = Array.isArray(command.items) ? command.items : [];
            if (items.length === 0 || items.length > 1000) throw new Error('Select between 1 and 1000 workstations.');
            return withQueue(`domain:${domain}`, async () => {
                const liveContext = await liveContextForUser(domain, session.user), assets = [];
                let failed = 0;
                for (const item of items) {
                    try {
                        const asset = await requireAsset({ assetId: item && item.assetId }, session, 'can_manage');
                        const linkedNodes = linkedNodesFor(asset, session.user, liveContext), now = Date.now();
                        let marked = 0;
                        for (const reason of new Set(Array.isArray(item.reasons) ? item.reasons : [])) {
                            if (reason === 'duplicate-records-consolidated' && (asset.reviews || []).some((review) => review.reason === reason)) model.reviewAction(asset, 'acknowledge', reason, '', session.user._id, now);
                            else {
                                const keys = reviewKeys(asset, reason, linkedNodes);
                                if (keys.length === 0) continue;
                                model.markReviewed(asset, reason, keys, session.user._id, now);
                            }
                            marked++;
                        }
                        if (marked > 0) await dbSetAsset(asset); else failed++;
                        assets.push(publicAsset(asset, false, session.user, liveContext));
                    } catch (error) { failed++; }
                }
                return { kind: 'reviewed', assets, failed };
            });
        }

        // Removing old MeshCentral records takes two steps. MeshCentral itself
        // deletes them, on the user's own connection and with its own rights
        // check. Inventory first confirms the plan, then records the result.
        if (action === 'old-records-check') {
            const asset = await requireAsset(command, session, 'can_manage');
            const old = hasIdentity(asset) && model.oldRecords(linkedNodesFor(asset, session.user, await liveContextForUser(domain, session.user)));
            const requested = Array.isArray(command.nodeids) ? command.nodeids : [];
            if (!old || old.keep.id !== command.keep || old.remove.length !== requested.length || !old.remove.every((node) => requested.includes(node.id))) throw new Error('The MeshCentral records changed. Open the workstation again and check them.');
            // Each device must itself report the serial number or UUID of this record.
            for (const node of old.remove) {
                const sysinfo = await dbGet(`si${node.id}`), snapshot = model.snapshotFrom({}, sysinfo, '', false, null, []);
                if (!model.sameIdentity(asset, snapshot)) throw new Error(`${node.name || 'This device'} does not report the same serial number or UUID as this workstation, so it cannot be deleted here.`);
            }
            for (const [key, entry] of pendingRemovals) if (Date.now() - entry.at > 60000) pendingRemovals.delete(key);
            pendingRemovals.set(`${session.user._id}|${asset._id}`, { at: Date.now(), nodes: old.remove });
            return { kind: 'old-records-confirmed', assetId: asset._id, nodeids: old.remove.map((node) => node.id) };
        }

        if (action === 'old-records-done') {
            const key = `${session.user._id}|${model.text(command.assetId, 256)}`, entry = pendingRemovals.get(key);
            pendingRemovals.delete(key);
            if (!entry) throw new Error('No record removal is in progress.');
            let left = entry.nodes;
            for (let attempt = 0; attempt < 20 && left.length > 0; attempt++) {
                if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 250));
                const found = await Promise.all(left.map((node) => dbGet(node.id)));
                left = left.filter((node, index) => found[index]);
            }
            const removed = entry.nodes.filter((node) => !left.includes(node));
            if (removed.length === 0) throw new Error('MeshCentral did not delete the older record. Check your device rights in MeshCentral.');
            return withQueue(`domain:${domain}`, async () => {
                const asset = await requireAsset(command, session, 'can_manage'), now = Date.now();
                const liveContext = await liveContextForUser(domain, session.user);
                if (removed.some((node) => node.id === asset.nodeid)) {
                    const current = linkedNodesFor(asset, session.user, liveContext)[0];
                    if (current) Object.assign(asset, { nodeid: current.id, meshid: current.meshid, meshName: meshName(current.meshid), name: current.name || asset.name });
                }
                asset.updatedAt = now;
                for (const node of removed) model.addHistory(asset, 'node.removed', session.user._id, `Deleted older MeshCentral record ${node.name || node.id}`, now);
                await dbSetAsset(asset);
                return { kind: 'asset', asset: publicAsset(asset, true, session.user, liveContext), removed: removed.length, left: left.length };
            });
        }

        if (action === 'identity') {
            return withQueue(`domain:${domain}`, async () => {
                const asset = await requireAsset(command, session, 'can_manage');
                const identityAction = model.text(command.identityAction, 32);
                const requestedConflict = command.conflict && typeof command.conflict === 'object' ? command.conflict : {};
                if (identityAction === 'accept') {
                    const field = requestedConflict.kind === 'uuid-mismatch' ? 'uuid' : (requestedConflict.kind === 'serial-mismatch' ? 'serial' : '');
                    const observed = field === 'uuid' ? model.normalizeUuid(requestedConflict.observed) : model.normalizeSerial(requestedConflict.observed);
                    if (!field || !observed) throw new Error('Invalid reported identity value.');
                    const assets = await dbAll('inventoryasset', domain);
                    const duplicate = assets.find((item) => item._id !== asset._id && item.identity && item.identity[field] === observed);
                    if (duplicate) throw new Error(`The reported ${field} already belongs to another inventory record.`);
                }
                model.identityConflictAction(asset, identityAction, requestedConflict, session.user._id, Date.now());
                asset.type = 'inventoryasset';
                await dbSetAsset(asset);
                return assetResponse(asset, session);
            });
        }

        if (action === 'delete') {
            return withQueue(`domain:${domain}`, async () => {
                const asset = await requireAsset(command, session, 'can_manage');
                if (command.confirm !== true) throw new Error('Deletion confirmation is required.');
                if (!isPeripheral(asset) && !isManualWorkstation(asset) && (!asset.automatic || asset.automatic.nodeExists !== false)) {
                    throw new Error('This inventory record can only be deleted after its MeshCentral node is removed and inventory is synchronized.');
                }
                if (typeof db.Remove !== 'function') throw new Error('This MeshCentral database does not support record deletion.');
                await dbRemoveAsset(asset);
                auditEvent(domain, 'asset.deleted', session.user._id, deletionDetails(asset), asset);
                if (isManualWorkstation(asset)) {
                    const assets = (await dbAll('inventoryasset', domain)).filter((item) => item._id !== asset._id);
                    await reconcileCrossSourceDuplicates(domain, assets, session.user._id, Date.now());
                }
                return { kind: 'deleted', assetId: asset._id };
            });
        }

        if (action === 'audit-list' || action === 'audit-export') {
            const check = await permissions(session.user, {});
            if (!check('can_manage')) throw new Error('Permission denied.');
            const all = await audit.read(domain, Number(command.from) || 0, Number(command.to) || 0);
            const entries = filterEntries(all, { by: model.text(command.by, 256), group: model.text(command.group, 32), search: model.text(command.search, 256) });
            if (action === 'audit-export') {
                const rows = entries.slice(0, AUDIT_EXPORT_LIMIT);
                auditEvent(domain, 'audit.exported', session.user._id, `${rows.length} entries`);
                return { kind: 'audit-export', entries: rows, total: entries.length };
            }
            const existing = new Set((await dbAll('inventoryasset', domain)).map((asset) => asset._id));
            const offset = Math.max(0, Math.floor(Number(command.offset)) || 0), limit = Math.min(200, Math.max(10, Math.floor(Number(command.limit)) || 50));
            return {
                kind: 'audit', request: Number(command.request) || 0, total: entries.length, offset,
                users: [...new Set(all.map((entry) => entry.actor).filter(isUser))].sort(),
                entries: entries.slice(offset, offset + limit).map((entry) => Object.assign({ deleted: Boolean(entry.assetId) && !existing.has(entry.assetId) }, entry))
            };
        }

        if (['email-get', 'email-save', 'email-view', 'email-example', 'email-test', 'email-compose', 'email-send'].includes(action)) return emailAction(action, command, session, domain);

        if (action === 'rescan') {
            const check = await permissions(session.user, {});
            if (!check('can_sync') && !check('can_manage')) throw new Error('Permission denied.');
            await scanDomain(domain, true);
            return { kind: 'rescan', completedAt: Date.now() };
        }

        throw new Error('Unsupported inventory action.');
    }

    plugin.serveraction = function serveraction(command, session) {
        const requestId = model.text(command.requestId, 128);
        if (!session || !session.user || !session.domain) return;
        handleBrowserAction(command, session)
            .then((result) => send(session, requestId, true, result, null))
            .catch((error) => send(session, requestId, false, null, error.message || String(error)));
    };

    plugin.handleAdminReq = function handleAdminReq(req, res, user) {
        permissions(user, {}).then((check) => {
            if (!check('can_view')) return res.sendStatus(403);
            const nodeid = model.text(req.query.nodeid, 256);
            if (nodeid && !nodeid.startsWith(`node/${user.domain}/`)) return res.sendStatus(400);
            res.set({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
            res.render('inventory', {
                layout: false,
                boot: safeJson({
                    nodeid: nodeid,
                    mode: nodeid ? 'device' : 'dashboard',
                    user: { id: user._id, name: user.name || user._id },
                    permissions: check('_ALL_'),
                    lifecycleStates: model.LIFECYCLE_STATES,
                    peripheralTypes: model.PERIPHERAL_TYPES
                })
            });
        }).catch((error) => {
            log('Unable to render inventory page', error);
            res.sendStatus(500);
        });
    };

    plugin.server_startup = function serverStartup() {
        // MeshCentral 1.2.5 loads settings.plugins.list entries while its
        // plugin handler is still being constructed. Register here as well so
        // a manual/staging install receives the same permission definitions.
        registerPermissions();
        const timer = setTimeout(() => {
            if (pluginHandler.plugins && pluginHandler.plugins.inventory !== plugin) return;
            const domains = root.config && root.config.domains ? Object.keys(root.config.domains) : [''];
            for (const domain of domains) {
                scanDomain(domain, true).catch((error) => log(`Initial scan failed for domain "${domain}"`, error));
            }
        }, 3000);
        if (timer.unref) timer.unref();
        const reviewTimer = setInterval(() => {
            if (pluginHandler.plugins && pluginHandler.plugins.inventory !== plugin) { clearInterval(reviewTimer); return; }
            const domains = root.config && root.config.domains ? Object.keys(root.config.domains) : [''];
            for (const domain of domains) scanDomain(domain, true).catch((error) => log(`Scheduled scan failed for domain "${domain}"`, error));
        }, 6 * 60 * 60 * 1000);
        if (reviewTimer.unref) reviewTimer.unref();
        const emailTimer = setInterval(() => {
            if (pluginHandler.plugins && pluginHandler.plugins.inventory !== plugin) { clearInterval(emailTimer); return; }
            const domains = root.config && root.config.domains ? Object.keys(root.config.domains) : [''];
            for (const domain of domains) checkRepairEmails(domain).catch((error) => log(`Repair email check failed for domain "${domain}"`, error));
        }, 60 * 1000);
        if (emailTimer.unref) emailTimer.unref();
    };


    // MeshCentral 1.3.2's Plugin Permissions dialog (My Server > Plugins) has
    // hard-coded light colours, so night mode shows light text on white. Map
    // them to the theme's colours. Shared id: added once by whichever plugin loads first.
    plugin.fixPermissionModal = function fixPermissionModal() {
        if (!document.head || document.getElementById('PluginPermissionDialogFix')) return;
        var style = document.createElement('style');
        style.id = 'PluginPermissionDialogFix';
        style.textContent = 'html[data-bs-theme] #pluginPermModal [style*="background:#fff"] { background: var(--bs-body-bg) !important; color: var(--bs-body-color) !important; }' +
            ' html[data-bs-theme] #pluginPermModal [style*="background:#f8f9fa"] { background: var(--bs-tertiary-bg) !important; }' +
            ' html[data-bs-theme] #pluginPermModal [style*="background:#eee"] { background: var(--bs-secondary-bg) !important; }' +
            ' html[data-bs-theme] #pluginPermModal [style*="#dee2e6"] { border-color: var(--bs-border-color) !important; }' +
            ' html[data-bs-theme] #pluginPermModal [style*="color:#666"] { color: var(--bs-secondary-color) !important; }' +
            ' html:not([data-bs-theme]) body.night #pluginPermModal [style*="background:#fff"] { background: #2b2b2b !important; color: #ddd !important; }' +
            ' html:not([data-bs-theme]) body.night #pluginPermModal [style*="background:#f8f9fa"], html:not([data-bs-theme]) body.night #pluginPermModal [style*="background:#eee"] { background: #383838 !important; }' +
            ' html:not([data-bs-theme]) body.night #pluginPermModal [style*="color:#666"] { color: #aaa !important; }';
        document.head.appendChild(style);
    };

    plugin.onWebUIStartupEnd = function onWebUIStartupEnd() {
        pluginHandler.inventory.fixPermissionModal();
        pluginHandler.inventory.installNavigation();
        try {
            var params = new URLSearchParams(window.location.search);
            var lastPage43 = null;
            try { lastPage43 = window.localStorage.getItem('meshcentral.page43plugin'); } catch (error) { /* Storage can be disabled. */ }
            var otherMarker = function (mine) { return ['endpointsecurity', 'inventoryplugin', 'scripttaskplugin', 'inventorytab', 'inventoryasset'].some(function (name) { return name.indexOf(mine) !== 0 && params.has(name); }); };
            var inventoryRoute = params.get('inventoryplugin') === '1' || params.has('inventorytab') || params.has('inventoryasset') || (lastPage43 === 'inventory' && !otherMarker('inventory'));
            if (params.get('viewmode') === '43' && inventoryRoute) {
                // Preserve an explicitly opened asset only while restoring the
                // same Inventory URL after a browser refresh.
                pluginHandler.inventory.openInventory(true);
            }
            // MeshCentral's sign-in redirect keeps viewmode=43 but drops each plugin's
            // own URL parameter. The plugin that was open last reopens itself (see
            // rememberPage43); the shared plugin page is never left empty.
            if (params.get('viewmode') === '43') window.setTimeout(function () {
                var frame = document.getElementById('p43iframe');
                var current = -1;
                try { current = xxcurrentView; } catch (error) { /* Host page state is best effort. */ }
                if (current === 43 && frame && !frame.getAttribute('src') && typeof go === 'function') go(1);
            }, 2500);

        } catch (error) { /* URL restoration is best effort. */ }
    };

    plugin.setInventoryUrlMarker = function setInventoryUrlMarker(enabled) {
        try {
            if (typeof urlargs === 'object' && urlargs != null) {
                if (enabled) urlargs.inventoryplugin = '1';
                else {
                    delete urlargs.inventoryplugin;
                    delete urlargs.inventoryasset;
                    delete urlargs.inventorytab;
                }
            }
            var url = new URL(window.location.href);
            if (enabled) {
                url.searchParams.set('viewmode', '43');
                url.searchParams.set('inventoryplugin', '1');
            } else {
                url.searchParams.delete('inventoryplugin');
                url.searchParams.delete('inventoryasset');
                url.searchParams.delete('inventorytab');
            }
            window.history.replaceState({}, document.title, url.pathname + url.search + url.hash);
        } catch (error) { /* History updates are best effort. */ }
        // MeshCentral only clears selection classes for its built-in menu IDs.
        // Clear the custom item here as well whenever navigation removes the
        // Inventory URL marker. This path is invoked reliably by goPageStart.
        if (!enabled) {
            var top = document.getElementById('MainMenuInventory');
            if (top) top.classList.remove('style3sel', 'fullselect', 'semiselect');
            var left = document.getElementById('LeftMenuInventory');
            if (left) left.classList.remove('active', 'lbbuttonsel', 'lbbuttonsel2');
        }
    };

    plugin.goPageStart = function goPageStart(page) {
        var leavingInventory = false;
        try { leavingInventory = (typeof xxcurrentView !== 'undefined' && xxcurrentView === 43); } catch (error) { /* Host page state is best effort. */ }
        if (page !== 43) {
            pluginHandler.inventory.setInventoryHostChrome(false);
            pluginHandler.inventory.fitInventoryFrame(false);
            pluginHandler.inventory.setInventoryUrlMarker(false);
            pluginHandler.inventory.setInventoryHeading(false);
            pluginHandler.inventory.setInventorySelected(false);
            if (leavingInventory) {
                // The host changes pages after goPageStart returns. Refresh its
                // own panel measurements and virtualized device rows once the
                // destination page is visible; otherwise a previously scrolled
                // My Devices list can retain stale dimensions after UI/footer
                // mode changes made while Inventory was open.
                window.setTimeout(function () {
                    try { if (typeof adjustPanels === 'function') adjustPanels(); } catch (error) { /* Older hosts may not expose it. */ }
                    try { if (page === 1 && typeof onDevicesScrollEx === 'function') onDevicesScrollEx(); } catch (error) { /* Device virtualization is host-owned. */ }
                }, 0);
            }
        }
    };

    // Inventory is shown in MeshCentral's shared plugin page (43). While it is
    // open, the page looks like a top-level page: no "My Server Plugins" header
    // or My Server sub-menu, an "Inventory" heading styled like "My Devices",
    // and the back button only on an asset's detail view. This is done with a
    // class on <body> and one stylesheet, never by editing MeshCentral's
    // elements, because other plugins on page 43 save and restore those.
    plugin.setInventoryHostChrome = function setInventoryHostChrome(enabled) {
        if (!document.body) return;
        if (!document.getElementById('InventoryHostStyle')) {
            var style = document.createElement('style');
            style.id = 'InventoryHostStyle';
            style.textContent = 'body.inventory-page #p43 > h1:not([id$="Title"]), body.inventory-page #ServerSubMenuSpan, body.inventory-page:not(.inventory-detail) #p43BackButton { display: none !important; }' +
                ' body:not(.inventory-page) #InventorySubMenuSpan, body:not(.inventory-page) #p43InventoryTitle { display: none !important; } #InventorySubMenuSpan td.topbar_td { padding-left: 8px; padding-right: 8px; }';
            document.head.appendChild(style);
        }
        var page = document.getElementById('p43');
        if (page && !document.getElementById('p43InventoryTitle')) {
            var modern = Boolean(document.getElementById('theme-stylesheet'));
            var title = document.createElement(modern ? 'div' : 'h1');
            title.id = 'p43InventoryTitle';
            if (modern) title.className = 'fs-4 fw-bold';
            title.textContent = 'Inventory';
            page.insertBefore(title, document.getElementById('p43iframe'));
        }
        document.body.classList.toggle('inventory-page', enabled === true);
        if (enabled !== true) document.body.classList.remove('inventory-detail');
    };

    // Called by the Inventory page when an asset's detail view opens or closes.
    plugin.setInventoryDetail = function setInventoryDetail(open) {
        if (document.body) document.body.classList.toggle('inventory-detail', open === true);
    };

    // Workstations, Peripherals and Audit log appear in a sub-menu row under the main
    // menu, built like MeshCentral's own sub-menus.
    plugin.setInventorySubMenu = function setInventorySubMenu(tabs, active) {
        var span = document.getElementById('InventorySubMenuSpan');
        var server = document.getElementById('ServerSubMenuSpan');
        if (!span) {
            if (!server || !server.parentNode) return false;
            span = document.createElement('div');
            span.id = 'InventorySubMenuSpan';
            span.innerHTML = '<table cellpadding="0" cellspacing="0" class="style1"><tr></tr></table>';
            server.parentNode.insertBefore(span, server.nextSibling);
        }
        var row = span.querySelector('tr');
        while (row.firstChild) row.removeChild(row.firstChild);
        (tabs || []).forEach(function (tab) {
            var cell = document.createElement('td');
            cell.tabIndex = 0;
            cell.className = 'topbar_td ' + (tab.id === active ? 'style3sel' : 'style3x');
            cell.textContent = tab.label;
            var select = function () {
                try { document.getElementById('p43iframe').contentWindow.InventoryApp.selectTab(tab.id); } catch (error) { /* Frame not ready. */ }
            };
            cell.onmouseup = select;
            cell.onkeypress = function (event) { if (event.key === 'Enter') select(); };
            row.appendChild(cell);
        });
        var end = document.createElement('td');
        end.className = 'topbar_td_end style3';
        end.innerHTML = '&nbsp;';
        row.appendChild(end);
        span.style.display = tabs && tabs.length ? '' : 'none';
        window.setTimeout(function () { pluginHandler.inventory.fitInventoryFrame(true); }, 0);
        return true;
    };

    plugin.setInventorySelected = function setInventorySelected(enabled) {
        if (enabled === true) {
            ['MyDevices', 'MyAccount', 'MyEvents', 'MyFiles', 'MyUsers', 'MyServer', 'ScriptTask', 'EndpointSecurity'].forEach(function (name) {
                var m = document.getElementById('MainMenu' + name);
                if (m) m.classList.remove('fullselect', 'semiselect', 'style3sel');
                var l = document.getElementById('LeftMenu' + name);
                if (l) l.classList.remove('lbbuttonsel', 'lbbuttonsel2', 'active');
            });
        }
        var top = document.getElementById('MainMenuInventory');
        if (top) {
            top.classList.toggle('style3sel', enabled === true);
            if (!enabled) top.classList.remove('fullselect', 'semiselect');
        }
        var left = document.getElementById('LeftMenuInventory');
        if (left) {
            left.classList.toggle('active', enabled === true);
            left.classList.toggle('lbbuttonsel', enabled === true);
            if (!enabled) left.classList.remove('lbbuttonsel2');
        }
    };

    plugin.inventoryBack = function inventoryBack(event) {
        try {
            var frame = document.getElementById('p43iframe');
            if (frame && frame.contentWindow && frame.contentWindow.InventoryApp && frame.contentWindow.InventoryApp.back()) {
                if (event) event.preventDefault();
                return false;
            }
        } catch (error) { /* Fall through to My Devices if the frame is unavailable. */ }
        pluginHandler.inventory.setInventoryUrlMarker(false);
        go(1, event);
        return false;
    };

    // The back button returns from an asset's detail view to the list.
    plugin.setInventoryHeading = function setInventoryHeading(enabled) {
        var back = document.querySelector('#p43BackButton .backButton');
        if (!back) return;
        if (enabled) {
            if (!back.hasAttribute('data-inventory-original-mouseup')) {
                back.setAttribute('data-inventory-original-mouseup', back.getAttribute('onmouseup') || '');
                back.setAttribute('data-inventory-original-keypress', back.getAttribute('onkeypress') || '');
            }
            back.removeAttribute('onmouseup');
            back.removeAttribute('onkeypress');
            back.onmouseup = function (event) { return pluginHandler.inventory.inventoryBack(event); };
            back.onkeypress = function (event) {
                if (event.key === 'Enter') return pluginHandler.inventory.inventoryBack(event);
            };
        } else if (back.hasAttribute('data-inventory-original-mouseup')) {
            var originalMouseup = back.getAttribute('data-inventory-original-mouseup');
            var originalKeypress = back.getAttribute('data-inventory-original-keypress');
            back.onmouseup = null;
            back.onkeypress = null;
            if (originalMouseup) back.setAttribute('onmouseup', originalMouseup); else back.removeAttribute('onmouseup');
            if (originalKeypress) back.setAttribute('onkeypress', originalKeypress); else back.removeAttribute('onkeypress');
            back.removeAttribute('data-inventory-original-mouseup');
            back.removeAttribute('data-inventory-original-keypress');
        }
    };

    plugin.installNavigation = function installNavigation() {
        if (!document.getElementById('MainMenuInventory')) {
            var row = document.querySelector('#MainMenuSpan tr');
            if (row) {
                var cell = document.createElement('td');
                cell.id = 'MainMenuInventory';
                cell.tabIndex = 0;
                cell.className = 'topbar_td style3x';
                cell.textContent = 'Inventory';
                cell.onmouseup = function () { return pluginHandler.inventory.openInventory(); };
                cell.onkeypress = function (event) { if (event.key === 'Enter') pluginHandler.inventory.openInventory(); };
                // Menu order: My Devices, Security, Inventory, ScriptTask.
                var anchor = document.getElementById('MainMenuEndpointSecurity') || document.getElementById('MainMenuMyDevices');
                row.insertBefore(cell, anchor && anchor.parentNode === row ? anchor.nextSibling : row.querySelector('.topbar_td_end'));
            }
        }

        if (!document.getElementById('LeftMenuInventory')) {
            var devicesItem = document.getElementById('LeftMenuMyDevices');
            if (devicesItem && devicesItem.parentNode) {
                var item = devicesItem.cloneNode(false);
                item.id = 'LeftMenuInventory';
                item.title = 'Inventory';
                item.className = devicesItem.className.replace(/lbbuttonsel/g, '').replace(/active/g, '');
                item.removeAttribute('data-target');
                item.removeAttribute('onmouseup');
                item.removeAttribute('onkeypress');
                // The classic UI has no icon font.
                item.innerHTML = document.getElementById('theme-stylesheet') ? '<i class="fa-solid fa-boxes-stacked me-2"></i>' : '<svg viewBox="0 0 24 24" width="38" height="38" style="margin:18px" fill="#2f7ed8" aria-hidden="true"><path d="M8 3h8v8H8zM3 13h8v8H3zM13 13h8v8h-8z"/></svg>';
                item.onclick = function (event) { if (event) event.preventDefault(); return pluginHandler.inventory.openInventory(); };
                var leftAnchor = document.getElementById('LeftMenuEndpointSecurity') || devicesItem;
                leftAnchor.parentNode.insertBefore(item, leftAnchor.nextSibling);
            }
        }
        pluginHandler.inventory.trackPluginFrame();
    };

    plugin.trackPluginFrame = function trackPluginFrame() {
        var frame = document.getElementById('p43iframe');
        if (!frame || frame.getAttribute('data-inventory-frame-watch') === '1') return;
        frame.setAttribute('data-inventory-frame-watch', '1');
        window.addEventListener('resize', function () {
            var source = frame.getAttribute('src') || '';
            var active = false;
            try { active = (typeof xxcurrentView !== 'undefined' && xxcurrentView === 43); } catch (error) { /* Host page state is best effort. */ }
            if (active && source.indexOf('pin=inventory') >= 0) pluginHandler.inventory.fitInventoryFrame(true);
        });
        try {
            new MutationObserver(function () {
                var source = frame.getAttribute('src') || '';
                // Page 43 is shared by every server plugin. If another plugin
                // takes ownership of it, remove Inventory's route and visual
                // selection so a later refresh cannot restore the wrong one.
                if (source && source.indexOf('pin=inventory') < 0) {
                    pluginHandler.inventory.setInventoryHostChrome(false);
                    pluginHandler.inventory.fitInventoryFrame(false);
                    pluginHandler.inventory.setInventoryUrlMarker(false);
                    pluginHandler.inventory.setInventoryHeading(false);
                    pluginHandler.inventory.setInventorySelected(false);
                } else if (source.indexOf('pin=inventory') >= 0) {
                    // MeshCentral's adjustPanels() rewrites this shared
                    // iframe's inline height whenever the navigation mode or
                    // footer changes. Reapply Inventory's viewport fit after
                    // that layout update has finished.
                    window.setTimeout(function () {
                        var active = false;
                        try { active = (typeof xxcurrentView !== 'undefined' && xxcurrentView === 43); } catch (error) { /* Host page state is best effort. */ }
                        if (active) {
                            pluginHandler.inventory.setInventoryHostChrome(true);
                            pluginHandler.inventory.fitInventoryFrame(true);
                        }
                    }, 0);
                }
            }).observe(frame, { attributes: true, attributeFilter: ['src', 'style'] });
        } catch (error) { /* Older browsers can operate without the watcher. */ }
    };

    plugin.fitInventoryFrame = function fitInventoryFrame(enabled) {
        var frame = document.getElementById('p43iframe');
        if (!frame) return;
        if (enabled === true) {
            if (!frame.hasAttribute('data-inventory-original-height')) {
                frame.setAttribute('data-inventory-original-height', frame.style.height || '');
                frame.setAttribute('data-inventory-original-max-height', frame.style.maxHeight || '');
            }
            var top = frame.getBoundingClientRect().top;
            // Room for MeshCentral's footer, which some layouts keep at the bottom of the window.
            var footer = document.getElementById('footer'), room = footer ? footer.getBoundingClientRect().height : 0;
            var available = Math.max(240, Math.floor(window.innerHeight - room - Math.max(0, top)));
            var fittedHeight = available + 'px';
            // Avoid a MutationObserver loop when watching for MeshCentral's
            // own style rewrites.
            if (frame.style.height !== fittedHeight) frame.style.height = fittedHeight;
            if (frame.style.maxHeight !== fittedHeight) frame.style.maxHeight = fittedHeight;
            return;
        }
        if (frame.hasAttribute('data-inventory-original-height')) {
            frame.style.height = frame.getAttribute('data-inventory-original-height');
            frame.style.maxHeight = frame.getAttribute('data-inventory-original-max-height');
            frame.removeAttribute('data-inventory-original-height');
            frame.removeAttribute('data-inventory-original-max-height');
        }
    };

    plugin.openInventory = function openInventory(preserveDetail) {
        // A click on the main Inventory navigation is an explicit request for
        // the dashboard. Do not carry a previously opened asset across visits
        // from My Devices or another MeshCentral page. Startup restoration
        // passes true so refreshing an open asset still restores that asset.
        var preservedAsset = '';
        var preservedTab = '';
        if (preserveDetail === true) {
            try {
                var currentUrl = new URL(window.location.href);
                preservedAsset = currentUrl.searchParams.get('inventoryasset') || '';
                preservedTab = currentUrl.searchParams.get('inventorytab') || '';
            } catch (error) { /* Route restoration is best effort. */ }
        }
        if (preserveDetail !== true) {
            try {
                if (typeof urlargs === 'object' && urlargs != null) delete urlargs.inventoryasset;
                var dashboardUrl = new URL(window.location.href);
                dashboardUrl.searchParams.delete('inventoryasset');
                window.history.replaceState({}, document.title, dashboardUrl.pathname + dashboardUrl.search + dashboardUrl.hash);
            } catch (error) { /* URL cleanup is best effort. */ }
        }
        pluginHandler.inventory.setInventoryUrlMarker(true);
        try { window.localStorage.setItem('meshcentral.page43plugin', 'inventory'); } catch (error) { /* Storage can be disabled. */ }
        var frame = document.getElementById('p43iframe');
        var source = frame ? (frame.getAttribute('src') || '') : '';
        var inventoryApp = null;
        try { inventoryApp = frame && frame.contentWindow && frame.contentWindow.InventoryApp; } catch (error) { /* Cross-frame access is best effort. */ }
        if (source.indexOf('pin=inventory') >= 0 && inventoryApp) {
            if (preserveDetail !== true && typeof inventoryApp.showDashboard === 'function') inventoryApp.showDashboard();
            go(43);
        } else {
            goPlugin('inventory', 'Inventory');
        }
        pluginHandler.inventory.setInventoryHostChrome(true);
        // goPlugin rebuilds MeshCentral's query string from its own recognized
        // arguments. Reapply our private route after that rebuild so the iframe
        // can restore the same asset on a full browser refresh.
        if (preserveDetail === true && preservedAsset) {
            try {
                if (typeof urlargs === 'object' && urlargs != null) {
                    urlargs.inventoryasset = preservedAsset;
                    if (preservedTab) urlargs.inventorytab = preservedTab;
                }
                var restoredUrl = new URL(window.location.href);
                restoredUrl.searchParams.set('inventoryasset', preservedAsset);
                if (preservedTab) restoredUrl.searchParams.set('inventorytab', preservedTab);
                window.history.replaceState({}, document.title, restoredUrl.pathname + restoredUrl.search + restoredUrl.hash);
            } catch (error) { /* Route restoration is best effort. */ }
        }
        setTimeout(function () {
            pluginHandler.inventory.setInventoryHostChrome(true);
            pluginHandler.inventory.fitInventoryFrame(true);
            pluginHandler.inventory.setInventoryHeading(true);
            pluginHandler.inventory.setInventorySelected(true);
        }, 0);
        return false;
    };

    plugin.onDeviceRefreshEnd = function onDeviceRefreshEnd(nodeid) {
        pluginHandler.registerPluginTab({ tabId: 'pluginInventory', tabTitle: 'Inventory' });
        var panel = document.getElementById('pluginInventory');
        if (panel) {
            var frame = panel.querySelector('iframe.inventory-plugin-frame');
            var frameSource = '/pluginadmin.ashx?pin=inventory&nodeid=' + encodeURIComponent(nodeid);
            if (!frame) {
                frame = document.createElement('iframe');
                frame.className = 'inventory-plugin-frame';
                frame.setAttribute('frameborder', '0');
                frame.style.width = '100%';
                frame.style.height = 'calc(100vh - 190px)';
                frame.style.minHeight = '560px';
                panel.appendChild(frame);
            }
            // MeshCentral can reuse the plugin tab container while navigating
            // directly from one device to another. Reload the iframe whenever
            // its endpoint identity changes so it cannot show the prior node.
            if (frame.getAttribute('data-inventory-nodeid') !== nodeid) {
                frame.setAttribute('data-inventory-nodeid', nodeid);
                frame.src = frameSource;
            }
        }
    };

    plugin.receiveInventoryMessage = function receiveInventoryMessage(server, message) {
        var frames = [];
        var main = document.getElementById('p43iframe');
        if (main) frames.push(main);
        var embedded = document.querySelectorAll('iframe.inventory-plugin-frame');
        for (var i = 0; i < embedded.length; i++) frames.push(embedded[i]);
        for (var j = 0; j < frames.length; j++) {
            try {
                if (frames[j].contentWindow && frames[j].contentWindow.InventoryApp) {
                    if (frames[j].contentWindow.InventoryApp.receive(message) === true) break;
                }
            } catch (error) { /* Ignore unloaded frames. */ }
        }
    };

    plugin.exports = [
        'onWebUIStartupEnd',
        'fixPermissionModal',
        'installNavigation',
        'trackPluginFrame',
        'fitInventoryFrame',
        'setInventoryHostChrome',
        'setInventoryUrlMarker',
        'setInventoryHeading',
        'setInventoryDetail',
        'setInventorySubMenu',
        'setInventorySelected',
        'inventoryBack',
        'goPageStart',
        'openInventory',
        'onDeviceRefreshEnd',
        'receiveInventoryMessage'
    ];

    return plugin;
};
