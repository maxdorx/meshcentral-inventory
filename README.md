# MeshCentral Inventory

Inventory and lifecycle management for MeshCentral workstations and peripherals.

## Preview

<p align="center">
  <a href="./docs/screenshots/gallery/workstations-dashboard.png">
    <img src="./docs/screenshots/gallery/workstations-dashboard.png" alt="Inventory workstation dashboard" width="100%">
  </a>
</p>

### Screenshot tour

<table>
  <tr>
    <td width="760" valign="top">
      <a href="./docs/screenshots/gallery/workstations-review-filter.png"><img src="./docs/screenshots/gallery/workstations-review-filter.png" alt="Needs review list with actions" width="760"></a>
    </td>
    <td width="760" valign="top">
      <a href="./docs/screenshots/gallery/peripherals-dashboard.png"><img src="./docs/screenshots/gallery/peripherals-dashboard.png" alt="Peripheral inventory dashboard" width="760"></a>
    </td>
    <td width="760" valign="top">
      <a href="./docs/screenshots/gallery/workstation-lifecycle-assignment.png"><img src="./docs/screenshots/gallery/workstation-lifecycle-assignment.png" alt="Workstation lifecycle and assignment details" width="760"></a>
    </td>
    <td width="760" valign="top">
      <a href="./docs/screenshots/gallery/workstation-hardware-identity.png"><img src="./docs/screenshots/gallery/workstation-hardware-identity.png" alt="Workstation hardware identity details" width="760"></a>
    </td>
    <td width="760" valign="top">
      <a href="./docs/screenshots/gallery/peripheral-lifecycle-assignment.png"><img src="./docs/screenshots/gallery/peripheral-lifecycle-assignment.png" alt="Peripheral lifecycle and audit history" width="760"></a>
    </td>
    <td width="760" valign="top">
      <a href="./docs/screenshots/gallery/peripheral-linked-workstation.png"><img src="./docs/screenshots/gallery/peripheral-linked-workstation.png" alt="Peripheral linked workstation details" width="760"></a>
    </td>
    <td width="760" valign="top">
      <a href="./docs/screenshots/gallery/peripheral-actions-menu.png"><img src="./docs/screenshots/gallery/peripheral-actions-menu.png" alt="Inventory actions menu" width="760"></a>
    </td>
    <td width="760" valign="top">
      <a href="./docs/screenshots/gallery/inventory-settings-policy.png"><img src="./docs/screenshots/gallery/inventory-settings-policy.png" alt="Inventory settings, audit log retention and backup" width="760"></a>
    </td>
    <td width="760" valign="top">
      <a href="./docs/screenshots/gallery/audit-log.png"><img src="./docs/screenshots/gallery/audit-log.png" alt="Inventory audit log" width="760"></a>
    </td>
    <td width="760" valign="top">
      <a href="./docs/screenshots/gallery/plugin-installed.png"><img src="./docs/screenshots/gallery/plugin-installed.png" alt="Inventory installed in MeshCentral plugins" width="760"></a>
    </td>
  </tr>
</table>

## Features

- Automatically discovers agent-backed workstations.
- Tracks hardware identity by UUID and serial number. Placeholder values such as "INVALID" or "To be filled by O.E.M." are ignored.
- Shows live agent connectivity and linked MeshCentral records.
- Assigns the first reported user and sends later changes for review.
- Supports manual workstations and peripherals.
- Provides lifecycle states, notes, locations, purchase dates, and warranties.
- Detects missing, stale, duplicate, and conflicting records and lists them under **Needs review**, with the actions to resolve them in the list.
- Deletes older MeshCentral records of the same computer with one button. Online records are never deleted.
- Keeps a central audit log of manual and automatic changes, including deleted records, with search, filters and CSV export.
- Emails workstations, and peripherals if you turn that on, that stay in repair too long, with an escalation to other people. Also sends a list of selected workstations or peripherals by email.
- Exports workstations and peripherals to CSV and imports peripherals from CSV.
- Downloads and restores a full, validated Inventory backup.
- Matches MeshCentral's classic or modern UI, including the selected theme and night mode.

## How it works

- Hardware and user data come from MeshCentral node, system-information, and agent events. No extra endpoint collector is installed.
- Inventory records are stored in MeshCentral's configured database and remain separate from MeshCentral node records.
- Automatic workstations are matched by hardware identity, so replacing a MeshCentral node ID does not create a new physical asset.
- The plugin synchronizes once after startup, every six hours, and when requested manually. It does not synchronize on agent connection or information events.
- Permissions and device-group visibility are enforced on the server.

## Needs review

A workstation can have a status and need a review at the same time, so the **Needs review** count overlaps with the status counts.

| Reason | What you can do |
|---|---|
| New signed-in user | Make them the assignee, mark the workstation as shared, or dismiss |
| Agent stale | Keep active, snooze, archive or retire |
| Missing or incomplete hardware details, several MeshCentral records, possible duplicates | Mark as reviewed. The reason returns only when something new is found |

Workstations with the status **Retired** get no review warnings. The warnings return if you change the status. **Assigned** can only be selected when a user is assigned.

## Email

The **Email** tab needs **Manage inventory** and a mail server in MeshCentral's `config.json`. Repair emails are off until you turn them on.

- **First email**: sent once for each device, when it has had the status **In Repair** for the number of days you set. Inventory checks once a day at the time and in the time zone you choose.
- **Escalation**: sent the number of days you set after the first email if the device is still in repair. It can repeat until the status changes.
- **Also check peripherals**: includes peripherals in the first email and the escalation. It is off by default.
- **Send email**: select devices on the **Workstations** or **Peripherals** tab to send them as a list to any address.

The days start when the status changed to **In Repair**. If the history does not contain that date, they start at the first check. To correct the date, open the device and edit **In repair since**. The next check uses the new date, and an email that was already sent is not sent again. The first emails can include devices from all device groups. Sent emails are kept as long as the audit log.

## Requirements

- MeshCentral 1.2.5 or later
- MeshCentral plugins enabled

## Install

1. Open **My Server → Plugins**.
2. Select **Download Plugin**.
3. Enter:

   ```text
   https://raw.githubusercontent.com/maxdorx/meshcentral-inventory/main/config.json
   ```

4. Install Inventory, refresh MeshCentral, and select **Synchronize** for the first scan.

## Permissions

- **View inventory**: view records within the user's MeshCentral scope.
- **Manage inventory**: full access to Inventory: add and change workstations and peripherals, assignments and reviews, delete older MeshCentral records (this also needs MeshCentral's **Uninstall Agent / Delete Device** right for the device), restore archived records, synchronize, change Inventory settings, and back up or restore Inventory. A backup contains every Inventory record, including devices outside the user's device groups, so grant this only to people you trust with all of them.
- **Synchronize inventory**: only run a full synchronization.

The **Audit log** tab needs **Manage inventory** and lists changes to all records, including devices outside the user's device groups. Entries are kept for 1 year by default; change this in **Settings**, from 90 days to forever. The log is not part of an Inventory backup and restoring a backup does not change it.

Workstations added by hand are visible to everyone who can view Inventory. Workstations with an agent follow the user's MeshCentral device groups.

Permissions are configured from the Inventory entry under **My Server → Plugins**.

## Updates

Use **Upgrade** from the Inventory plugin row when MeshCentral reports a newer version. Updating plugin files does not delete inventory records. Users with **Manage inventory** can download or restore Inventory data from the **Settings** tab.

## Development

```powershell
node --test --test-isolation=none
npm run package
```

## License

Apache-2.0
