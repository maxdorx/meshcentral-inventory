'use strict';
// Repair emails: when a device gets one, and what the email says.
const DAY = 86400000;
const MAX_RECIPIENTS = 50;
const MAX_DEVICES = 500;
const ADDRESS = /^[^\s@<>()[\]\\,;:"]+@[^\s@<>()[\]\\,;:"]+\.[^\s@<>()[\]\\,;:"]+$/;
const IN_REPAIR = 'In Repair';
const WORKSTATION = 'Workstation';

const DEFAULTS = Object.freeze({
    enabled: false, days: 5, time: '09:00', timeZone: 'UTC', to: [], cc: [], peripherals: false, escalate: false, escalateDays: 5, escalateTo: [], repeat: false
});

function addresses(value, label) {
    const parts = (Array.isArray(value) ? value : [value]).flatMap((part) => String(part === undefined || part === null ? '' : part).split(/[\s,;]+/)).filter(Boolean);
    const list = new Map();
    for (const part of parts) {
        if (part.length > 254 || !ADDRESS.test(part)) throw new Error(`${label}: "${part.slice(0, 100)}" is not a valid email address.`);
        if (!list.has(part.toLowerCase())) list.set(part.toLowerCase(), part);
    }
    if (list.size > MAX_RECIPIENTS) throw new Error(`${label}: enter up to ${MAX_RECIPIENTS} addresses.`);
    return [...list.values()];
}

// An address that is in To is not repeated in CC.
function recipients(to, ...cc) {
    const seen = new Set(to.map((address) => address.toLowerCase()));
    return { to, cc: cc.flat().filter((address) => !seen.has(address.toLowerCase()) && seen.add(address.toLowerCase())) };
}

function wholeDays(value, label) {
    const days = Number(value);
    if (!Number.isInteger(days) || days < 1 || days > 365) throw new Error(`${label} must be a whole number from 1 to 365.`);
    return days;
}

function validZone(zone) {
    try { new Intl.DateTimeFormat('en-US', { timeZone: zone }); return typeof zone === 'string' && zone !== ''; } catch (error) { return false; }
}

function normalizeConfig(input) {
    const source = input && typeof input === 'object' ? input : {};
    const config = {
        enabled: source.enabled === true,
        days: wholeDays(source.days, 'Days in repair'),
        time: String(source.time || ''),
        timeZone: validZone(source.timeZone) ? source.timeZone : 'UTC',
        to: addresses(source.to, 'To'),
        cc: addresses(source.cc, 'CC'),
        peripherals: source.peripherals === true,
        escalate: source.escalate === true,
        escalateDays: wholeDays(source.escalateDays, 'Days after the first email'),
        escalateTo: addresses(source.escalateTo, 'Also send to'),
        repeat: source.repeat === true
    };
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(config.time)) throw new Error('Enter the time to send, for example 09:00.');
    if (config.enabled && !config.to.length) throw new Error('Enter at least one address in To.');
    return config;
}

// Saved settings that cannot be read count as switched off.
function savedConfig(saved) {
    if (!saved) return Object.assign({}, DEFAULTS);
    try { return normalizeConfig(saved); } catch (error) { return Object.assign({}, DEFAULTS); }
}

function configChanges(previous, next) {
    const list = (value) => value.length ? value.join(', ') : 'none', yes = (value) => value ? 'on' : 'off';
    return [['Repair emails', yes(previous.enabled), yes(next.enabled)], ['Days in repair', previous.days, next.days], ['Time to send', previous.time, next.time], ['Time zone', previous.timeZone, next.timeZone],
        ['To', list(previous.to), list(next.to)], ['CC', list(previous.cc), list(next.cc)], ['Peripherals included', yes(previous.peripherals), yes(next.peripherals)], ['Escalation', yes(previous.escalate), yes(next.escalate)],
        ['Days after the first email', previous.escalateDays, next.escalateDays], ['Escalation also sent to', list(previous.escalateTo), list(next.escalateTo)],
        ['Repeat escalation', yes(previous.repeat), yes(next.repeat)]]
        .filter(([, before, after]) => before !== after).map(([label, before, after]) => `${label}: ${before} \u2192 ${after}`).join('; ');
}

// The calendar day and the minutes since midnight in a time zone.
function localTime(time, timeZone) {
    const parts = {};
    for (const part of new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).formatToParts(new Date(time))) parts[part.type] = part.value;
    return { day: `${parts.year}-${parts.month}-${parts.day}`, minutes: Number(parts.hour) * 60 + Number(parts.minute) };
}

function daysBetween(from, to, timeZone) {
    return Math.round((Date.parse(localTime(to, timeZone).day) - Date.parse(localTime(from, timeZone).day)) / DAY);
}

function dateText(time, timeZone) {
    return new Date(time).toLocaleDateString('en-US', { timeZone, year: 'numeric', month: 'short', day: 'numeric' });
}

// The status a history entry changed to, or null. Older versions saved the
// change without "Status:" in front.
function changedStatus(entry) {
    const details = String(entry.details || '');
    const match = /(?:^|; )Status: [^;]* \u2192 ([^;:]+)/.exec(details) || (entry.action === 'lifecycle.changed' && /^[^;:]+ \u2192 ([^;:]+)/.exec(details));
    return match ? match[1].trim() : null;
}

// When the current repair started. The last status change in the history is
// used if it is clearly earlier than the saved time, except when someone
// entered the date. Null when neither is known.
function repairStart(asset) {
    if (asset.status !== IN_REPAIR) return null;
    const saved = Number(asset.repairSince) > 0 ? Number(asset.repairSince) : null;
    if (saved && asset.repairDateEntered) return saved;
    const history = Array.isArray(asset.history) ? asset.history : [];
    for (let index = history.length - 1; index >= 0; index--) {
        const entry = history[index];
        if (!entry || !(Number(entry.at) > 0)) continue;
        const at = Number(entry.at), status = changedStatus(entry);
        if (status === IN_REPAIR) return saved && saved - at < 60000 ? saved : at;
        if (status) return saved;
        if (entry.action === 'workstation.created' || entry.action === 'peripheral.created') return saved || at;
    }
    return saved;
}

// Called before every save, so it covers every way a status can change.
function trackRepair(asset, now) {
    if (asset.status === IN_REPAIR) asset.repairSince = repairStart(asset) || now;
    else { delete asset.repairSince; delete asset.repairDateEntered; }
    return asset;
}

// Checks a date (YYYY-MM-DD) that someone entered as the start of the repair.
function checkRepairDate(day, now, timeZone) {
    if (!day || day < '2000-01-01') throw new Error('Enter a valid date in In repair since.');
    if (day > localTime(now, timeZone).day) throw new Error('In repair since cannot be in the future.');
    return day;
}

// Returns the change for the history, or null when it is the same day. Noon UTC
// is the same calendar day in nearly every time zone.
function setRepairDate(asset, day, now, timeZone) {
    const start = repairStart(asset), before = start ? localTime(start, timeZone).day : '';
    if (before === day) return null;
    asset.repairSince = Math.min(Date.parse(`${day}T12:00:00Z`), now);
    asset.repairDateEntered = true;
    return `In repair since: ${before || 'empty'} \u2192 ${day}`;
}

function repairAssets(assets, peripherals) {
    return assets.filter((asset) => (peripherals || asset.assetKind !== 'peripheral') && asset.recordState !== 'Archived' && asset.status === IN_REPAIR);
}

// `sent` has one entry for each asset: { since, first, escalated }. It only
// counts for the repair it was written for.
function sentFor(asset, sent) {
    const entry = sent && Object.hasOwn(sent, asset._id) ? sent[asset._id] : null;
    return entry && entry.since === repairStart(asset) ? entry : null;
}

function dueAssets(assets, config, sent, now) {
    const due = { first: [], escalation: [] };
    for (const asset of repairAssets(assets, config.peripherals)) {
        const since = repairStart(asset), entry = sentFor(asset, sent);
        if (!since) continue;
        if (!entry) {
            if (daysBetween(since, now, config.timeZone) >= config.days) due.first.push(asset);
        } else if (config.escalate) {
            if (entry.escalated && !config.repeat) continue;
            if (daysBetween(entry.escalated || entry.first, now, config.timeZone) >= config.escalateDays) due.escalation.push(asset);
        }
    }
    return due;
}

function deviceRow(asset, now, timeZone) {
    const peripheral = asset.assetKind === 'peripheral', manual = asset.source === 'manual', hardware = peripheral ? asset.peripheral || {} : manual ? asset.manualHardware || {} : asset.automatic || {};
    const maker = String(hardware.manufacturer || '').trim(), name = String(hardware.model || '').trim(), since = repairStart(asset);
    return {
        name: String(asset.name || 'Unnamed device'), type: peripheral ? String(hardware.type || 'Other') : WORKSTATION, serial: String(asset.identity && asset.identity.serial || ''),
        model: maker && !name.toLowerCase().startsWith(maker.split(/\s+/)[0].toLowerCase()) ? `${maker} ${name}`.trim() : name,
        user: (asset.assignment && asset.assignment.assignees || []).map((user) => user.display || user.id).join(', ') || 'Not assigned',
        status: String(asset.status || ''), since: since ? dateText(since, timeZone) : '', days: since ? Math.max(0, daysBetween(since, now, timeZone)) : null
    };
}

const count = (number) => `${number} ${number === 1 ? 'device' : 'devices'}`;
const dayCount = (number) => `${number} ${number === 1 ? 'day' : 'days'}`;

// A message is plain data. It is saved with the audit log and shown again from there.
function repairMessage(kind, rows, { firstSent = [], timeZone } = {}) {
    const one = rows.length === 1, days = rows.map((row) => row.days), least = Math.min(...days);
    const title = `${count(rows.length)} ${one ? 'has' : 'have'} been in repair for ${dayCount(least)}${Math.max(...days) > least ? ' or more' : ''}`;
    const sorted = rows.slice().sort((a, b) => b.days - a.days || a.name.localeCompare(b.name));
    if (kind === 'escalation') {
        const dates = [...new Set(firstSent.map((time) => dateText(time, timeZone)))];
        return {
            kind, subject: `Escalation: ${title}`, rows: sorted, note: '', footer: 'This is an automatic email from MeshCentral Inventory.',
            intro: `We already sent an email about ${one ? 'this device' : 'these devices'}${dates.length === 1 ? ` on ${dates[0]}` : ''}. ${one ? 'It is' : 'They are'} still marked as In Repair. Please check with the repair shop.`
        };
    }
    return {
        kind: 'first', subject: title, rows: sorted, note: '', footer: 'This is an automatic email from MeshCentral Inventory.',
        intro: `${one ? 'This device is' : 'These devices are'} still marked as In Repair. If ${one ? 'it is' : 'one is'} back, please change its status in Inventory.`
    };
}

function manualSubject(rows) {
    return `${rows.every((row) => row.status === IN_REPAIR) ? 'Devices in repair' : 'Device list'} (${rows.length})`;
}

function manualMessage(rows, { subject, note, sender, now, timeZone }) {
    return {
        kind: 'manual', subject: String(subject || '').replace(/[\x00-\x1f\x7f\u2028\u2029]+/g, ' ').trim().slice(0, 200) || manualSubject(rows),
        note: String(note || '').replace(/\r\n?/g, '\n').replace(/[\x00-\x09\x0b-\x1f\x7f]/g, ' ').trim().slice(0, 4000),
        intro: `List from ${dateText(now, timeZone)}.`, rows, footer: `Sent by ${sender} from MeshCentral Inventory.`
    };
}

function exampleMessage(kind, config, now) {
    const row = (name, serial, model, user, days, type) => ({ name, type: type || WORKSTATION, serial, model, user, status: IN_REPAIR, since: dateText(now - days * DAY, config.timeZone), days });
    if (kind === 'escalation') return repairMessage('escalation', [row('LAPTOP-008', '7H2KQ93', 'Dell Latitude 5420', 'Omar Khan', config.days + config.escalateDays)], { firstSent: [now - config.escalateDays * DAY], timeZone: config.timeZone });
    const rows = [row('LAPTOP-014', '5CG1234ABC', 'HP EliteBook 840 G8', 'Sara Ahmed', config.days), row('LAPTOP-027', 'PF3X9K21', 'Lenovo ThinkPad T14', 'Not assigned', config.days)];
    if (config.peripherals) rows.push(row('MONITOR-011', 'CN0K8TRV', 'Dell P2422H', 'Sara Ahmed', config.days, 'Monitor'));
    return repairMessage('first', rows, { timeZone: config.timeZone });
}

// The type is only shown when the list has peripherals.
function columns(rows) {
    const type = rows.some((row) => row.type && row.type !== WORKSTATION) ? [['Type', 'type']] : [];
    const base = [['Name', 'name'], ...type, ['Serial number', 'serial'], ['Model', 'model'], ['Assigned to', 'user']];
    return rows.every((row) => row.status === IN_REPAIR) ? base.concat([['In repair since', 'since'], ['Days in repair', 'days']]) : base.concat([['Status', 'status']]);
}
const cell = (row, field) => row[field] === null || row[field] === undefined || row[field] === '' ? '-' : String(row[field]);

function escapeHtml(value) {
    return String(value).replace(/[&<>"']/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[character]));
}

// Mail programs ignore style sheets, so every element has its own style. The
// preview adds ids, so the page can show the subject and note while typing.
function renderHtml(message, preview) {
    const font = 'font-family:Segoe UI,Arial,sans-serif;', color = { first: '#c77700', escalation: '#c62828' }[message.kind] || '#0b5cad', fields = columns(message.rows);
    const id = (name) => preview ? ` id="${name}"` : '', align = (field) => field === 'days' ? 'right' : 'left';
    const head = fields.map(([label, field]) => `<th align="${align(field)}" style="${font}font-size:12px;color:#5b6673;font-weight:600;padding:8px 10px;border-bottom:2px solid #d5dbe1;white-space:nowrap">${label}</th>`).join('');
    const body = message.rows.map((row) => `<tr>${fields.map(([, field]) => `<td align="${align(field)}" style="${font}font-size:14px;color:#1f2933;padding:10px;border-bottom:1px solid #e6eaee">${escapeHtml(cell(row, field))}</td>`).join('')}</tr>`).join('');
    const note = message.note || preview ? `<div${id('mail-note')} style="${font}font-size:14px;line-height:1.5;color:#1f2933;background:#f3f5f7;padding:12px 14px;margin:0 0 16px${message.note ? '' : ';display:none'}"><b>Note:</b> <span>${escapeHtml(message.note).replace(/\n/g, '<br>')}</span></div>` : '';
    return `<!DOCTYPE html><html><head><meta charset="utf-8"></head><body style="margin:0;background:#ffffff"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;background:#ffffff"><tr><td style="border-top:4px solid ${color};padding:24px 28px">`
        + `<div${id('mail-title')} style="${font}font-size:20px;font-weight:600;color:#1f2933;margin:0 0 8px">${escapeHtml(message.subject)}</div><div style="${font}font-size:14px;line-height:1.5;color:#3e4c59;margin:0 0 16px">${escapeHtml(message.intro)}</div>${note}`
        + `<table width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse"><tr>${head}</tr>${body}</table><div style="${font}font-size:12px;color:#616e7c;margin:20px 0 0">${escapeHtml(message.footer)}</div></td></tr></table></body></html>`;
}

function renderText(message) {
    const fields = columns(message.rows);
    return [message.subject, message.intro, message.note && `Note: ${message.note}`, ...message.rows.map((row) => fields.map(([label, field]) => `${label}: ${cell(row, field)}`).join('\n')), message.footer].filter(Boolean).join('\n\n');
}

// Sends through the mail server that is set up in MeshCentral's config.json.
// Its own sendMail has no CC and does not report failures.
function mailReady(server) {
    return Boolean(server && (server.sendGridServer || server.smtpServer));
}

async function deliver(server, audience, message) {
    if (!mailReady(server)) throw new Error('No mail server is set up in MeshCentral. Add one to config.json first.');
    const config = server.config || {}, smtp = config.smtp || {};
    const mail = { to: audience.to, from: config.sendgrid ? config.sendgrid.from : smtp.from || smtp.user || (config.sendmail && config.sendmail.from), subject: message.subject, text: renderText(message), html: renderHtml(message) };
    if (audience.cc.length) mail.cc = audience.cc;
    try {
        if (server.sendGridServer) { await server.sendGridServer.send(mail); return []; }
        if (server.smtpServer === 'console') { console.log('Email', mail); return []; }
        const info = await server.smtpServer.sendMail(mail);
        return (info && Array.isArray(info.rejected) ? info.rejected : []).map((address) => typeof address === 'string' ? address : String(address && address.address || ''));
    } catch (error) {
        throw new Error(`The mail server did not accept the email: ${String(error && error.message || error).split('\n')[0].slice(0, 300)}`);
    }
}

module.exports = {
    DEFAULTS, MAX_DEVICES, addresses, recipients, normalizeConfig, savedConfig, configChanges, localTime, validZone, daysBetween, repairStart, trackRepair, checkRepairDate, setRepairDate, repairAssets, sentFor, dueAssets,
    deviceRow, repairMessage, manualMessage, exampleMessage, renderHtml, renderText, mailReady, deliver
};
