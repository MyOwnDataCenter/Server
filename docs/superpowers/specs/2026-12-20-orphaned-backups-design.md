# Orphaned backups

> **For anyone resuming after compaction:** this file is the design. Do not implement from chat memory. The task list is `docs/superpowers/plans/2026-12-20-orphaned-backups.md`.

**Status:** agreed in conversation on 2026-12-20. Not implemented.

**Product:** My Own Data Center. Worktree `/home/joseph/.worktrees/omarchy-server-backup-dest`, branch `feat/backup-destination`.

**Goal:** A deleted virtual machine or container can leave backups behind with no page to open. Those copies show as one bell issue per deleted machine. Opening the note can restore one copy onto a new machine of the same kind, or delete every copy of that machine.

## Why

Deleting a virtual machine or container keeps its backups. The Backups tab lived on that machine, so the copies become unreachable. Bugbot called this “Deleted machine backups become unreachable.” Joined-computer folder backups already appear under Removed computers on the Backups screen and stay there.

## What counts as orphaned

A virtual machine backup is orphaned when its `sourceId` is not a living virtual machine. Copies count wherever they sit: Home › Backups › Machines, System Store, or a joined computer.

A container backup is orphaned when no living container has the name in the backup file (`name--stamp.tar.gz`). Copies count on this server, in System Store, or on a joined computer.

A living machine’s backups stay on that machine’s Backups tab and do not get a bell note.

Two deleted virtual machines that shared a name stay two groups, keyed by `sourceId`. Container copies are grouped by the name in the file. A container group is orphaned only when no living container has that name.

## Bell

One notification per orphaned group. No Dismiss. The note stays until that group is gone: every copy deleted, or Restore succeeded and the leftover copies moved onto the new machine.

Note ids:

- `orphaned-backup:guest:<sourceId>`
- `orphaned-backup:container:<name>`

Bell text: `<name>’s backups are still here`

`notifications.clear` of either id returns true and leaves the note in place, the same way offline-destination notes work.

Joined computers do not get these notes.

## Opening the note

Phone and desktop bells open a sheet, not a missing machine page.

The sheet shows the machine name, how many copies remain, Restore, and Delete.

Restore uses the newest copy that can be read now. It creates a new machine of the same kind on this server. If the old name is taken, it uses a free name. Restore does not ask which copy.

Delete asks to confirm, then removes every copy of that group from this server, the local hold, and external storage. If external storage is offline, it writes the usual placeholder and deletes when the store is connected again.

If every copy sits on an offline joined destination, Restore and Delete fail with the existing destination-offline message, and the note stays.

## After Restore

The restored machine is a new instance with a new virtual-machine id, or a container name that may differ from the old one.

Every leftover copy of that group moves onto the new machine:

- Virtual machine copies are retagged to the new `sourceId` in `machine.json`, on this server, in System Store, and on a joined computer.
- Container copies keep their stamp. If the new name differs, the file is renamed from `old--stamp.tar.gz` to `new--stamp.tar.gz` wherever it sits.

The copy used for Restore is retagged or renamed too, so it appears on the new machine’s Backups tab with the leftovers.

After a successful move, the bell note goes away. Those copies then follow the new machine’s keep count.

If a leftover copy sits on a joined destination that is offline, Restore still succeeds from a readable copy. The unreachable leftovers stay tagged to the old machine, and the bell note stays until those copies can be moved or deleted. The next successful list pass retries the move onto the restored machine if that machine still exists.

## Approaches

1. One bell note per copy. Rejected: Joseph asked for one note for the collection.
2. Leave leftovers on the deleted machine after Restore. Rejected: Joseph asked to move them onto the new machine.
3. One note per deleted machine, Restore the newest copy, Delete the group, then move leftovers onto the new machine. Chosen.

## Non-goals

- Joined-computer folder backups. They stay on Removed computers.
- A picker of copies on the sheet.
- Changing keep-on-server, System Store, or Transfers.
- Deploying to the live app.
- Merging PR 1426.

## Copy

- Bell: `<name>’s backups are still here`
- Sheet count: `1 backup` or `<n> backups`
- Restore
- Delete
- Delete confirm title: `Delete these backups?`
- Delete confirm body: `Every backup of <name> will be removed from this server and from external storage.`
