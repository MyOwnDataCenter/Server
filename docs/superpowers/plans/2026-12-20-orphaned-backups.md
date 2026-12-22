# Orphaned backups Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Show one bell note per deleted virtual machine or container that still has backups, and from that note restore the newest copy onto a new machine or delete the whole group.

**Architecture:** Machines and containers each list orphaned groups by scanning every reachable store. `notifications.get` turns those groups into bell ids. Restore and delete of a group live next to the existing backup RPCs. After restore, leftover copies are retagged or renamed onto the new machine. The phone and desktop bells open one shared sheet.

**Tech Stack:** Node `omarchyd`, React bell UI, connector Python helpers, Node test runner.

**Spec:** `docs/superpowers/specs/2026-12-20-orphaned-backups-design.md`

## Global Constraints

- The spec is the authority. If this plan and the spec disagree, follow the spec and record the mismatch.
- Work only in `/home/joseph/.worktrees/omarchy-server-backup-dest` on `feat/backup-destination`. Do not edit `/home/joseph/code/omarchy-server` or `/home/joseph/.local/share/omarchy-server/app`.
- Do not merge PR 1426. Do not deploy to the live app. Do not bump the product version.
- Tests run as uid 1000: `node --experimental-strip-types --import ./test/retry-rm.mjs --test --test-concurrency=1 test/FILE.test.mjs`. Do not run the full suite.
- When web files change, also run `npx tsc --noEmit -p web`.
- Locate large-file symbols with `node scripts/modc.mjs where NAME`. Do not read `machines.mjs`, `containers.mjs`, `backups.mjs`, `Desktop.tsx`, or `agent.py` whole.
- Joined-computer folder backups stay on Removed computers. Do not add bell notes for them.
- Note ids, exact: `orphaned-backup:guest:<sourceId>` and `orphaned-backup:container:<name>`.
- Bell text, exact: `<name>’s backups are still here`.
- Delete confirm, exact: title `Delete these backups?`, body `Every backup of <name> will be removed from this server and from external storage.`
- Commit subjects are sentence case, with no `feat:` prefix. End each commit with `Co-Authored-By: Grok 4.7 <grok@x.ai>`. Commit only when the owner asks.
- Push only when the owner asks, to `https://github.com/calledtoconstruct/Server.git` without `-u`.

## Review Focus

1. A living machine’s backups appear as an orphaned bell note. Task 1 asserts a living virtual machine and a living container produce no orphaned group.
2. Restore uses an older copy while a newer readable copy exists. Task 3 asserts Restore picks the newest readable copy.
3. After Restore, leftover copies still carry the old `sourceId` or old container name, so they stay orphaned. Task 3 asserts leftovers show on the new machine and the bell note is gone.
4. Group Delete removes the local copy and leaves the System Store copy. Task 4 asserts local, server hold, and remote copies are gone, and an offline remote writes the existing placeholder.
5. Dismiss clears the orphaned note. Task 2 asserts `notifications.clear` leaves the note, matching offline-destination notes.
6. A container backup whose name a living container still uses is treated as orphaned. Task 1 asserts that group is absent while the container lives.

## File ownership

| Task | Owns |
| --- | --- |
| 1 | `omarchyd/machines.mjs` list, `omarchyd/containers.mjs` list, `test/orphaned-backups.test.mjs` |
| 2 | `omarchyd/server.mjs` notifications, `test/orphaned-backups.test.mjs` bell cases |
| 3 | restore and retag in machines, containers, backups, connector helpers, `test/orphaned-backups.test.mjs` |
| 4 | group delete in machines and containers, `test/orphaned-backups.test.mjs` |
| 5 | `web/src/fleet/openMember.ts`, `web/src/App.tsx`, `web/src/desktop/Desktop.tsx`, `web/src/fleet/OrphanedBackupSheet.tsx`, `test/orphaned-backups-ui.test.mjs` |

`machines.mjs` and `containers.mjs` are shared across tasks 1, 3, and 4. Do not run those tasks in parallel.

---

### Task 1: List orphaned groups

**Files:**
- Modify: `omarchyd/machines.mjs`
- Modify: `omarchyd/containers.mjs`
- Test: `test/orphaned-backups.test.mjs`

**Interfaces:**
- Produces: `machines.orphanedBackups()` → `[{kind:'guest', id, name, count, newestId, newestAt}]`
- Produces: `containers.orphanedBackups()` → `[{kind:'container', name, count, newestFile, newestAt}]`
- Produces: `machines.orphanedBackupNotes()` and `containers.orphanedBackupNotes()` returning the same rows, used by the bell.

- [ ] **Step 1: Write the failing test**

In `test/orphaned-backups.test.mjs`, plant two Home VM backups with `sourceId: 'gonevm01'` and name `Alpine`, and one container file `web--20261220T120000Z.tar.gz`. Assert `machines.orphanedBackups` returns one guest group `{id:'gonevm01', name:'Alpine', count:2}` and `containers.orphanedBackups` returns one container group `{name:'web', count:1}`. Assert a living machine with that `sourceId` or container name yields no group. Assert a System Store guest row whose `sourceId` is gone is counted. Assert a joined-destination VM copy whose host is online is counted.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --experimental-strip-types --import ./test/retry-rm.mjs --test --test-concurrency=1 test/orphaned-backups.test.mjs`

Expected: FAIL because `orphanedBackups` is missing.

- [ ] **Step 3: Implement the lists**

`machines.orphanedBackups` scans `localBackupRows()`, System Store `listGuestBackups({kind:'vm'})`, and `vm-backup-list` on each online joined computer with VMs on. Keep rows whose `sourceId` is not in `machines`. Group by `sourceId`. `name` is the newest row’s name. `newestId` and `newestAt` come from that row.

`containers.orphanedBackups` scans server `container-backups`, System Store `listGuestBackups({kind:'container'})`, and `lxc-backups` on each online joined computer with containers on. Keep files whose name is not a living container. Group by name.

Skip a store that throws. Do not treat a skipped store as empty proof that no copies exist on a later Restore or Delete.

- [ ] **Step 4: Run test to verify it passes**

Run: `node --experimental-strip-types --import ./test/retry-rm.mjs --test --test-concurrency=1 test/orphaned-backups.test.mjs`

Expected: PASS

---

### Task 2: Bell notes

**Files:**
- Modify: `omarchyd/server.mjs` (`notifications.get`, `notifications.clear`)
- Test: `test/orphaned-backups.test.mjs`

**Interfaces:**
- Consumes: `machines.orphanedBackupNotes()`, `containers.orphanedBackupNotes()`
- Produces: note ids `orphaned-backup:guest:<sourceId>` and `orphaned-backup:container:<name>`

- [ ] **Step 1: Write the failing test**

Start omarchyd with a planted orphaned VM backup. Assert `notifications.get` includes `orphaned-backup:guest:<sourceId>`. Call `notifications.clear` with that id and assert `notifications.get` still includes it. Repeat for a container note `orphaned-backup:container:web`. Assert a living machine produces no such note.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --experimental-strip-types --import ./test/retry-rm.mjs --test --test-concurrency=1 test/orphaned-backups.test.mjs`

Expected: FAIL, note id missing from `notifications.get`.

- [ ] **Step 3: Wire the bell**

In `notifications.get`, after the offline-destination notes, push one id per orphaned group. In `notifications.clear`, if the input starts with `orphaned-backup:`, return true without removing it.

- [ ] **Step 4: Run test to verify it passes**

Run: `node --experimental-strip-types --import ./test/retry-rm.mjs --test --test-concurrency=1 test/orphaned-backups.test.mjs`

Expected: PASS

---

### Task 3: Restore the newest copy and move leftovers

**Files:**
- Modify: `omarchyd/machines.mjs`
- Modify: `omarchyd/containers.mjs`
- Modify: `omarchyd/backups.mjs`
- Modify: `connector/vm-helper.py`, `connector/agent.py`, `connector/lxc-helper.py`
- Test: `test/orphaned-backups.test.mjs`, `connector/test_vm_helper.py`, connector LXC helper tests

**Interfaces:**
- Consumes: Task 1 groups
- Produces: `machines.restoreOrphaned({id})` restores newest readable VM copy of that `sourceId` onto this server
- Produces: `containers.restoreOrphaned({name})` restores newest readable container copy of that name onto this server
- Produces: `retagGuestBackup({kind:'vm', id, sourceId})` rewrites local and remote `machine.json`
- Produces: `renameGuestBackup({from, to})` renames a container copy locally and on the remote store
- Produces: connector `vm-backup-retag` `{backupId, sourceId}` and `lxc-rename-backup` `{file, as}`

- [ ] **Step 1: Write the failing test**

Plant two VM backups for `gonevm01`, newer and older. Call `machines.restoreOrphaned({id:'gonevm01'})`. Assert a new living VM exists, Restore used the newer backup id, both leftover `machine.json` files now have the new VM id, and `machines.orphanedBackups` no longer lists `gonevm01`.

Plant two container files for `web`. Call `containers.restoreOrphaned({name:'web'})` after creating a living container named `web` so restore must pick a free name. Assert leftover files are renamed to the new name and the container group is gone.

Python: `backup-retag` changes `sourceId` and leaves the rest of `machine.json`. `rename-backup` renames `web--stamp.tar.gz` to `shop--stamp.tar.gz` and refuses a path outside the backup folder.

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --experimental-strip-types --import ./test/retry-rm.mjs --test --test-concurrency=1 test/orphaned-backups.test.mjs`

Run: `python3 -m unittest connector.test_vm_helper`

Expected: FAIL, restore/retag missing.

- [ ] **Step 3: Implement restore and move**

`restoreOrphaned` finds the newest readable copy of the group, fetches a System Store copy first when the local path is missing, then uses the existing restore path that already works from a Home folder (`restoreFromHostCopy('server', ...)`) or the container restore that accepts `as`.

After the new machine exists, retag or rename every remaining copy of the old group, including the copy used for Restore. Local VM: rewrite `sourceId` in `machine.json`. System Store VM: `retagGuestBackup`. Joined VM: `vm-backup-retag`. Container: rename the file locally, on System Store, and on a joined computer.

If a leftover dest is offline, leave that copy tagged to the old group. Keep a pending move record `{kind, from, to}` under `dataDir`. The next `orphanedBackups` pass retries pending moves when the dest is online and the new machine still exists.

Newest readable means: sort by `createdAt` descending and skip a copy whose store cannot be read.

- [ ] **Step 4: Run tests to verify they pass**

Run the same Node and Python commands as Step 2.

Expected: PASS

---

### Task 4: Delete the group

**Files:**
- Modify: `omarchyd/machines.mjs`
- Modify: `omarchyd/containers.mjs`
- Test: `test/orphaned-backups.test.mjs`

**Interfaces:**
- Consumes: Task 1 groups, existing `deleteGuestBackup`
- Produces: `machines.deleteOrphaned({id})` and `containers.deleteOrphaned({name})`

- [ ] **Step 1: Write the failing test**

Plant two VM copies for one gone `sourceId`, one local and one only on the fake NAS System Store. Call `machines.deleteOrphaned`. Assert both are gone and the bell group is gone. Repeat with the NAS offline and assert `guest-deletes.json` holds the pending id. Repeat for a container group.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --experimental-strip-types --import ./test/retry-rm.mjs --test --test-concurrency=1 test/orphaned-backups.test.mjs`

Expected: FAIL, `deleteOrphaned` missing.

- [ ] **Step 3: Implement group delete**

For each copy in the group, delete the local or joined copy with the existing stored-delete path, then `systemStore.deleteGuestBackup` for System Store copies. If a joined destination that holds a copy is offline, throw the existing destination-offline error and leave the note. External offline uses the existing guest-delete placeholder.

- [ ] **Step 4: Run test to verify it passes**

Run: `node --experimental-strip-types --import ./test/retry-rm.mjs --test --test-concurrency=1 test/orphaned-backups.test.mjs`

Expected: PASS

---

### Task 5: Bell sheet

**Files:**
- Create: `web/src/fleet/OrphanedBackupSheet.tsx`
- Modify: `web/src/fleet/openMember.ts`
- Modify: `web/src/App.tsx`
- Modify: `web/src/desktop/Desktop.tsx`
- Test: `test/orphaned-backups-ui.test.mjs`

**Interfaces:**
- Consumes: note ids from Task 2, RPCs from Tasks 1, 3, and 4
- Produces: `orphanedBackupNote(id)` and `openOrphanedBackupNote(id)`

- [ ] **Step 1: Write the failing test**

Read `App.tsx`, `Desktop.tsx`, and `openMember.ts` as source. Assert both bells treat `orphaned-backup:` notes as openable, with no Dismiss button. Assert the sheet source contains Restore, Delete, `machines.restoreOrphaned`, `machines.deleteOrphaned`, `containers.restoreOrphaned`, and `containers.deleteOrphaned`. Assert bell text uses `’s backups are still here`.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --experimental-strip-types --import ./test/retry-rm.mjs --test --test-concurrency=1 test/orphaned-backups-ui.test.mjs`

Expected: FAIL, sheet missing.

- [ ] **Step 3: Implement the sheet**

`orphanedBackupNote` parses the two id shapes. Opening a note loads `machines.orphanedBackups` or `containers.orphanedBackups`, shows the name and `1 backup` or `<n> backups`, then Restore and Delete. Delete uses the confirm copy from the spec. Restore and Delete call the matching RPC, then close the sheet. No Dismiss on the bell row.

- [ ] **Step 4: Run tests and typecheck**

Run: `node --experimental-strip-types --import ./test/retry-rm.mjs --test --test-concurrency=1 test/orphaned-backups-ui.test.mjs test/orphaned-backups.test.mjs test/offline-dest-notify.test.mjs`

Run: `npx tsc --noEmit -p web`

Expected: PASS, typecheck exit 0
