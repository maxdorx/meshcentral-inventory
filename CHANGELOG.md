# Changelog

## 1.7.0 - 2026-12-23

- You can change the start of a repair: open a workstation or peripheral with the status **In Repair** and edit **In repair since**. The days in repair and the repair emails follow the new date. An email that was already sent is not sent again.
- The change is in the history of the device and in the audit log.

## 1.6.0 - 2026-12-23

- **Send email** is now also on the **Peripherals** tab, for a list of the selected peripherals.
- Repair emails can include peripherals: turn on **Also check peripherals** in the **Email** tab. It is off by default. Peripherals follow the same days and escalation as workstations and are in the same email.
- The **Email** tab shows the time zone of the time to send, and you can change it. It no longer changes when someone in another time zone saves the settings.
- Emails with peripherals have a **Type** column.
- Peripherals in repair show the date the repair started and the number of days.

## 1.5.1 - 2026-12-23

- Fixed: workstations that were already in repair before the upgrade to 1.5.0 could show the day of the upgrade as the start of the repair, so their emails came too late. The date now comes from the history of the workstation, also for records saved by older versions.

## 1.5.0 - 2026-12-23

- New **Email** tab: Inventory can send an email when a workstation has been in repair for a number of days that you choose. You set the time and the To and CC addresses. Workstations that reach the limit on the same day are in one email.
- **Escalation**: a second email, also to other people such as a manager, if the workstation is still in repair after more days. It can repeat until the workstation is back.
- **Send email** on the Workstations tab sends a list of the selected workstations to the addresses you enter, with your own subject and note and a preview.
- Every email is saved in the audit log with its recipients and devices, and **View email** opens it again. Emails that could not be sent are listed there too.
- Emails use the mail server that is set up in MeshCentral's `config.json`.
- Workstations in repair show the date the repair started and the number of days.
- Fixed: MeshCentral's footer covered the bottom of the Inventory page, including the buttons of tall windows.

## 1.4.20 - 2026-12-23

- The Inventory icon in the side menu was blank in the classic interface.
- README: updated features and screenshots.

## 1.4.19 - 2026-12-23

- Workstations with the status **Retired** no longer appear in **Needs review**. Their warnings return if you change the status.

## 1.4.18 - 2026-12-23

- **Export CSV** is now a button. The **More** menu only appears on the Peripherals tab, where it contains the CSV import and template.
- The **Needs review** box comes last, set apart from the status boxes, because its devices are also counted in those. A **Lost or stolen** box appears when a device has that status, so the status boxes always add up to the total.

## 1.4.17 - 2026-12-23

- The **Needs review** list shows a short detail and the available actions for every reason, so you can resolve them without opening each workstation: assign or dismiss a new user, keep, snooze, archive or retire an inactive device, delete a record whose MeshCentral device is gone, and mark other reasons as reviewed.
- Settings moved from the **More** menu to their own **Settings** tab, next to **Audit log**.

## 1.4.16 - 2026-12-23

- Buttons on the workstation page stay on one line and are no longer covered by the scroll bar.
- **Needs review** now separates devices that never sent hardware details ("No hardware details received") from computers without a valid serial number or UUID.

## 1.4.15 - 2026-12-23

- "INVALID" and similar placeholder text is no longer accepted as a serial number or UUID. Computers whose firmware reports it were combined into one record.
- Records that combined several computers this way are separated at the next synchronization. The record and its history stay with the computer its assigned user is signed in to; the others get their own record.
- **Delete older record** is only offered when the devices share a real serial number or UUID and no more than one of them is online. Each device is checked again before it is deleted.

## 1.4.14 - 2026-12-23

- New **Audit log** tab for users with **Manage inventory**. It lists every change to Inventory in one place, made by users or automatically: assignments, status and details, reviews, added and deleted records, settings, backups and exports. Search it, filter by date, user or type of change, and export it to CSV.
- Entries stay when a record is deleted. The history your records already have is added with its original dates when the plugin starts for the first time after the update.
- Entries are kept for 1 year. Change this in **Inventory settings**, from 90 days to forever.
- The history now shows what changed, for example "Location: empty → Office", instead of only that something changed.

## 1.4.13 - 2026-12-23

- Every reason in **Needs review** can now be cleared. **Mark as reviewed** covers missing hardware details, multiple MeshCentral records and possible duplicates. A reason returns only when something new is found, and **Review again** undoes it.
- In the **Needs review** list, select several workstations to mark them as reviewed together.
- **Delete older record** removes the older MeshCentral records of a workstation and keeps the one that is online or was seen last. Online records are never deleted. It requires **Manage inventory** and MeshCentral's **Uninstall Agent / Delete Device** right.
- **Assigned** can only be selected when a user is assigned. Existing records set to Assigned without a user change to Available at the next synchronization.

## 1.4.12 - 2026-12-22

- The page no longer flashes white or redraws when you open it. It appears once, in the current theme, and opens faster because the theme files are not downloaded again each time.

## 1.4.11 - 2026-12-22

- The menu order no longer depends on which plugin loads first: My Devices, Security, Inventory, ScriptTask.

## 1.4.10 - 2026-12-22

- **Manage inventory** now gives full access to Inventory. Settings, backup and restore, restoring archived records and synchronization no longer need a full administrator.
- Workstations added by hand are visible to everyone who can view Inventory, including those a full administrator added.

## 1.4.9 - 2026-12-22

- Users with the **Manage inventory** permission can add workstations. This no longer needs a full administrator. Inventory settings, backups and restoring archived records still do. Workstations they add are visible to everyone who can view Inventory; those added by a full administrator stay visible only to full administrators.
- An error about a duplicate serial number, UUID or asset tag no longer names a workstation the user cannot open.
- The filters moved to a **Filters** dialog, so the toolbar fits on one line. Active filters are listed under the toolbar and can be removed one at a time.
- Table columns are as wide as their data.

## 1.4.8 - 2026-12-17

- Show a one-line description beside the Synchronize, More and Add buttons, as in ScriptTask, instead of an empty space under the heading.
- Make MeshCentral's Plugin Permissions dialog (My Server > Plugins) readable in night mode. MeshCentral 1.3.2 draws it with fixed light colours; the plugin maps them to the theme's colours.

## 1.4.7 - 2026-12-17

- Remove the grey bar behind the asset name on detail pages; MeshCentral styles every top-level heading as a header bar.
- Audit history shows plain labels for every event ("Assigned manually", "Workstation created") and the user name instead of the MeshCentral user ID.

## 1.4.6 - 2026-12-17

- Follow MeshCentral's own look: the page uses MeshCentral's stylesheets, so headings, buttons, tables, dialogs and fonts match the classic or modern UI, the selected theme and night mode, including live theme changes.
- Stop forcing the modern UI. Inventory works in both the classic and modern UI, and the Modern/Classic switch is available again. A preference saved by earlier versions is left as it is.
- Show a single **Inventory** heading in place of "My Server Plugins - Inventory"; Workstations and Peripherals appear in a MeshCentral sub-menu row. The back button appears only on asset details.
- Reopen Inventory after sign-in when it was the last plugin page open, and open My Devices if the plugin page would otherwise be blank.
- Keep dialog titles and buttons visible; only the form scrolls.

## 1.4.5 - 2026-10-26

- Stop synchronizing inventory on agent connection, `coreinfo`, and `sysinfo` events to avoid destabilizing MeshCentral during agent activity.
- Keep full synchronization at plugin startup, every six hours, and when an authorized user selects **Synchronize**.

## 1.4.4 - 2026-10-22

- Include explicit `inventory/`, `inventory/lib/`, and `inventory/views/` directory entries in the release ZIP so fresh MeshCentral 1.3.0 installations can extract nested plugin files.
- Add regression coverage for the ZIP structure expected by MeshCentral's plugin installer.

## 1.4.3 - 2026-10-21

- Add the `changelogUrl` manifest field required by the MeshCentral plugin loader.
- Add regression coverage for all required plugin manifest fields.

## 1.4.2 - 2026-10-21

- Add visible progress feedback for synchronization, backup download, and backup restore operations.
- Remove the duplicate Inventory back navigation from workstation details.

## 1.4.1 - 2026-10-21

- Fix scrolling and footer overlap on the Inventory settings page.

## 1.4.0 - 2026-10-21

- Refresh the Inventory interface for clearer navigation, actions, status, and responsive layouts.

## 1.3.0 - 2026-10-20

- Add full Inventory backup and restore.
