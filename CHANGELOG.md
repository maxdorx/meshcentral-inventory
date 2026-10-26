# Changelog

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
