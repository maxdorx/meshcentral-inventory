'use strict';
// The Inventory audit log. Entries are kept apart from the inventory records,
// so they stay when a record is deleted. Each day is stored in its own
// documents: "n" for new entries, "h" for history that existed before the log.
const DAY = 86400000;
const PART_SIZE = 2000;
const RETENTION_DAYS = [90, 180, 365, 730, 1825, 0]; // 0 keeps entries forever
const DEFAULT_RETENTION = 365;

const GROUPS = {
    assignment: ['assignment.'],
    details: ['lifecycle.', 'repair.', 'asset.updated', 'workstation.updated', 'peripheral.updated'],
    records: ['asset.created', 'asset.deleted', 'asset.restored', 'asset.type-restored', 'workstation.created', 'peripheral.created'],
    review: ['review.'],
    hardware: ['identity.', 'workstation.duplicate-'],
    nodes: ['node.'],
    email: ['email.'],
    system: ['settings.', 'backup.', 'audit.']
};

const dayOf = (time) => new Date(time).toISOString().slice(0, 10);
const dayStart = (day) => Date.parse(`${day}T00:00:00Z`);
const isUser = (actor) => String(actor || '').startsWith('user/');

function assetEntry(asset, item) {
    return {
        at: Number(item.at) || Date.now(), actor: item.actor || 'system', action: item.action, details: item.details || '',
        assetId: asset._id, name: String(asset.name || asset.nodeid || ''), serial: String(asset.identity && asset.identity.serial || '')
    };
}

function createAudit({ dbGet, dbSet, dbRemove, dbAll, retention, log, now = Date.now }) {
    const domains = new Map(); // domain -> { buffer, chain, part, imported }

    function stateFor(domain) {
        if (!domains.has(domain)) domains.set(domain, { buffer: [], chain: Promise.resolve(), part: null, imported: null });
        return domains.get(domain);
    }
    const documentId = (domain, day, kind, part) => `inventoryaudit/${domain}/${day}/${kind}${part}`;
    const stateId = (domain) => `inventoryauditstate/${domain}`;

    async function readParts(domain, day, kind) {
        const documents = [];
        for (;;) {
            const id = documentId(domain, day, kind, documents.length), document = await dbGet(id);
            if (!document || document._id !== id || !Array.isArray(document.entries)) return documents;
            documents.push(document);
        }
    }

    // Copies the history already stored in the records, once per domain, with
    // its original dates. Running it again writes the same documents.
    async function importHistory(domain) {
        const state = await dbGet(stateId(domain));
        if (state && state.importedAt) return;
        const days = await retention(domain), oldest = days ? now() - days * DAY : 0, byDay = new Map();
        for (const asset of await dbAll('inventoryasset', domain)) {
            for (const item of asset.history || []) {
                const entry = assetEntry(asset, item);
                if (entry.at < oldest || entry.at > now()) continue;
                const day = dayOf(entry.at);
                if (!byDay.has(day)) byDay.set(day, []);
                byDay.get(day).push(entry);
            }
        }
        for (const [day, entries] of byDay) {
            entries.sort((a, b) => a.at - b.at);
            for (let part = 0; part * PART_SIZE < entries.length; part++) {
                await dbSet({ _id: documentId(domain, day, 'h', part), type: 'inventoryaudit', domain, entries: entries.slice(part * PART_SIZE, (part + 1) * PART_SIZE) });
            }
        }
        await dbSet({ _id: stateId(domain), type: 'inventoryauditstate', domain, importedAt: now(), firstDay: [...byDay.keys(), dayOf(now() - DAY)].sort()[0] });
    }

    // Waits until the existing history is safely in the log. Called before any
    // record is changed or deleted.
    function ready(domain) {
        const state = stateFor(domain);
        if (!state.imported) {
            state.imported = importHistory(domain).catch((error) => {
                state.imported = null; // Try again with the next change.
                log('Unable to add existing history to the audit log', error);
            });
        }
        return state.imported;
    }

    async function write(domain, state) {
        while (state.buffer.length > 0) {
            const day = dayOf(state.buffer[0].at);
            if (!state.part || state.part.day !== day) {
                const parts = await readParts(domain, day, 'n');
                state.part = { day, index: Math.max(0, parts.length - 1), entries: parts.length ? parts[parts.length - 1].entries : [] };
            }
            const part = state.part;
            if (part.entries.length >= PART_SIZE) { part.index++; part.entries = []; }
            let count = 0;
            while (count < state.buffer.length && part.entries.length + count < PART_SIZE && dayOf(state.buffer[count].at) === day) count++;
            const entries = part.entries.concat(state.buffer.slice(0, count));
            await dbSet({ _id: documentId(domain, day, 'n', part.index), type: 'inventoryaudit', domain, entries });
            part.entries = entries;
            state.buffer.splice(0, count);
        }
    }

    // Entries wait in memory while a write is running, so a large scan becomes
    // a few writes. After an error they stay there for the next attempt.
    function flush(domain) {
        const state = stateFor(domain);
        state.chain = state.chain.then(() => ready(domain)).then(() => write(domain, state)).catch((error) => log('Unable to write the audit log', error));
        return state.chain;
    }

    function add(domain, entries) {
        if (!entries.length) return;
        stateFor(domain).buffer.push(...entries);
        flush(domain);
    }

    async function purge(domain) {
        const days = await retention(domain);
        await flush(domain);
        const state = await dbGet(stateId(domain));
        if (!days || !state || !state.firstDay) return;
        const keepFrom = dayOf(now() - days * DAY);
        if (state.firstDay >= keepFrom) return;
        for (let day = state.firstDay; day < keepFrom; day = dayOf(dayStart(day) + DAY)) {
            for (const kind of ['h', 'n']) {
                const parts = await readParts(domain, day, kind);
                for (let part = parts.length - 1; part >= 0; part--) await dbRemove(documentId(domain, day, kind, part));
            }
        }
        await dbSet({ _id: stateId(domain), type: 'inventoryauditstate', domain, importedAt: state.importedAt, firstDay: keepFrom });
    }

    // Newest first. The same entry can be in both parts of the log when a
    // write was retried, so identical entries are listed once.
    async function read(domain, from, to) {
        await flush(domain);
        const state = await dbGet(stateId(domain)), days = await retention(domain);
        if (!state) return [];
        const oldest = Math.max(from || 0, dayStart(state.firstDay), days ? now() - days * DAY : 0), newest = Math.min(to || now(), now()), list = [];
        for (let day = dayOf(oldest); dayStart(day) <= newest; day = dayOf(dayStart(day) + DAY)) list.push(day);
        const seen = new Set(), entries = [];
        for (let index = 0; index < list.length; index += 40) {
            const parts = await Promise.all(list.slice(index, index + 40).flatMap((day) => [readParts(domain, day, 'h'), readParts(domain, day, 'n')]));
            for (const entry of parts.flat().flatMap((part) => part.entries)) {
                if (entry.at < oldest || entry.at > newest) continue;
                const key = `${entry.at}|${entry.assetId}|${entry.action}|${entry.details}`;
                if (seen.has(key)) continue;
                seen.add(key);
                entries.push(entry);
            }
        }
        // Entries with the same time keep the order they were written in.
        return entries.map((entry, index) => [entry, index]).sort((a, b) => b[0].at - a[0].at || b[1] - a[1]).map((item) => item[0]);
    }

    return { add, ready, flush, purge, read };
}

function filterEntries(entries, { by, group, search }) {
    const prefixes = Object.hasOwn(GROUPS, group) ? GROUPS[group] : null, query = String(search || '').trim().toLowerCase();
    return entries.filter((entry) => {
        if (by === 'users' && !isUser(entry.actor)) return false;
        if (by === 'automatic' && isUser(entry.actor)) return false;
        if (isUser(by) && entry.actor !== by) return false;
        if (prefixes && !prefixes.some((prefix) => entry.action.startsWith(prefix))) return false;
        return !query || [entry.name, entry.serial, entry.details, isUser(entry.actor) ? entry.actor.split('/').slice(2).join('/') : ''].join('\n').toLowerCase().includes(query);
    });
}

module.exports = { createAudit, assetEntry, filterEntries, isUser, RETENTION_DAYS, DEFAULT_RETENTION, PART_SIZE };
