# Scratch space

Date: 2027-01-01

## Intent

The owner designates one scratch place for temporary working files. A create or move can put a download, convert, or copy there only when that place is saved and the step cannot finish without it. A like-kind exchange uses that place when both machines are too full to swap guests directly. A saved scratch place stays unused when the step already fits.

Scratch is configured on Settings, in the same way a backup place is chosen: this server, a joined computer, or a NAS share. S3 and Google Drive are not scratch places, because scratch has to hold a guest copy as files and be scanned like a disk.

## Goals

- Settings, under More settings, next to Resource buffers, has a Scratch fold.
- The owner can choose this server, a joined computer, or a NAS share, and can clear that choice.
- A NAS scratch place uses the same kind of connect sheet as NAS backup: host, account, share, and folder.
- The saved place is separate from the backup NAS. Changing one does not change the other.
- Scratch is scanned like any other disk, including quota-limited free space and the disk buffer.
- With no scratch place chosen, a like-kind exchange stays refused unless both machines already have the working space.
- Scratch on the same pool as the machine being cleared does not count as freeing that machine.
- Scratch is cleared only after the final copy is verified. A failed step keeps scratch and leaves the job unresolved.
- Scratch is used only when a place is designated and a step cannot complete without it.

## Non-goals

- S3, Google Drive, and other object stores are not scratch places.
- Scratch is not a backup and is not listed with backups.
- No change to the backup destination screens.
- Screen copy beyond the Scratch fold stays with the existing Settings style.
- Planner and network-map drawing stay later.

## Approaches

- Put scratch on the Backups screen with NAS, S3, and Drive. Rejected: scratch is not a backup, and S3 and Drive cannot hold it.
- Choose scratch only when a move needs it. Rejected: the owner designates the place ahead of time.
- A Scratch fold on Settings, next to Resource buffers, with this server, a joined computer, or a NAS share. Chosen.

## What the owner sees

Settings, More settings, Scratch. The fold shows the current place, or None. The owner picks:

- This server, and a folder on it.
- A joined computer, and a folder on that computer.
- A NAS share, through the same connect steps used for NAS backup.

Save stores the place. Clear removes it. A place that cannot be scanned stays saved and is treated as missing until a scan succeeds.

## Rules

- Only the owner can read or change the scratch place.
- Passwords for a NAS scratch place are stored apart from the settings record that the screen reads back.
- A like-kind exchange with no scratch place is refused unless both machines already have the working space.
- Each scratch step claims the space that step writes, plus the disk buffer on that pool.
- The machine that keeps the guest still needs the final disk and the buffer.
