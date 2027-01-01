# Scratch Space Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let the owner designate one scratch place on Settings, scan it like a disk, and use it for working files and a like-kind exchange.

**Architecture:** Scratch configuration lives beside resource buffers. Facts gain a scratch machine record. The evaluator already walks ordered steps, so a like-kind exchange is a stored sequence whose scratch steps claim that record. Create and move may place working files on scratch only when a place is saved and it is not the same pool as the machine being cleared.

**Tech Stack:** Node omarchyd modules, existing Settings folds, Node test runner.

**Spec:** `docs/superpowers/specs/2027-01-01-scratch-space-design.md`

## Global Constraints

- Work only in `/home/joseph/.worktrees/omarchy-server-resource-evaluator`. Do not edit `/home/joseph/code/omarchy-server` or `/home/joseph/.local/share/omarchy-server/app`.
- Do not bump the version or edit `web/src/changelog.ts`. Do not deploy.
- Do not commit unless Joseph asks.
- Scratch places are a folder on this server, a folder on a joined computer, or a NAS share. S3 and Google Drive are refused.
- The scratch NAS is separate from the backup NAS. Passwords stay out of the record the screen reads.
- Only the owner can read or change scratch.
- With no scratch place, a like-kind exchange stays refused unless both machines already have the working space.
- Scratch is cleared only after the final copy is verified. A failed step keeps scratch.
- Tests run as uid 1000: `node scripts/modc.mjs test test/FILE.test.mjs`.
- Do not invent a shared-pool identity beyond the scanned pool already used for a machine disk.

## Review Focus

- A NAS password must not appear in `resource.scratch.get` or in the settings file the screen reads.
- Choosing S3 or Google Drive as scratch is refused.
- Scratch on the same pool as the machine being cleared does not make a like-kind exchange fit.
- Clearing scratch while a job still holds the only verified copy is refused.
- A member cannot read or change the scratch place.

---

### Task 1: Save and read the scratch place

**Files:**
- Create: `omarchyd/resource/scratch.mjs`
- Modify: `omarchyd/resource/service.mjs`
- Modify: `omarchyd/server.mjs`
- Test: `test/resource-scratch.test.mjs`

**Interfaces:**
- Produces: `createScratch({file, secretsFile})` with `load()`, `get()`, `set(input)`, `clear()`.
- `get()` returns `{kind: 'none'}` or `{kind: 'server'|'joined'|'nas', path?, computerId?, host?, share?, folder?, username?}` and never a password.
- `set(input)` accepts those kinds. `s3` and `gdrive` throw `BAD_REQUEST`.
- Procedures: `resource.scratch.get`, `resource.scratch.set`, `resource.scratch.clear`, owner-only.

- [ ] **Step 1: Write the failing test**

In `test/resource-scratch.test.mjs`, save a NAS place with a password, then assert `get()` has host, share, folder, and username, and that the settings file text does not contain the password. Assert `set({kind: 's3'})` rejects. Assert `clear()` returns `{kind: 'none'}`.

- [ ] **Step 2: Run the test and confirm it fails**

Run: `node scripts/modc.mjs test test/resource-scratch.test.mjs`
Expected: FAIL, module or procedure missing.

- [ ] **Step 3: Implement scratch storage and owner procedures**

Store the public record in `dataDir/resource-scratch.json`. Store a NAS password in a separate private file. Wire the three procedures next to the buffer procedures in `createResourceService` and `server.mjs`.

- [ ] **Step 4: Run the test and confirm it passes**

Run: `node scripts/modc.mjs test test/resource-scratch.test.mjs`
Expected: PASS.

### Task 2: Settings fold

**Files:**
- Create: `web/src/ResourceScratch.tsx`
- Modify: `web/src/screens/ServerSettings.tsx`
- Modify: `test/settings-system-layout.test.mjs`

**Interfaces:**
- Consumes: `resource.scratch.get`, `resource.scratch.set`, `resource.scratch.clear`.
- Produces: a Scratch fold after Resource buffers.

- [ ] **Step 1: Write the failing layout test**

In `test/settings-system-layout.test.mjs`, require `label="Scratch"` after `label="Resource buffers"` and before `label="Machine tab order"`, and require `<ResourceScratch />`.

- [ ] **Step 2: Run the test and confirm it fails**

Run: `node scripts/modc.mjs test test/settings-system-layout.test.mjs`
Expected: FAIL, Scratch fold missing.

- [ ] **Step 3: Add the fold**

`ResourceScratch` shows the saved place or None. The owner can pick this server and a folder, a joined computer and a folder, or a NAS share using the same host, username, password, share, and folder fields as NAS backup. Save and Clear call the scratch procedures.

- [ ] **Step 4: Run the layout test and typecheck**

Run: `node scripts/modc.mjs test test/settings-system-layout.test.mjs`
Run: `npx tsc --noEmit -p web`
Expected: both pass.

### Task 3: Scan scratch

**Files:**
- Modify: `omarchyd/resource/facts.mjs`
- Modify: `omarchyd/resource/service.mjs`
- Test: `test/resource-scratch-facts.test.mjs`

**Interfaces:**
- Consumes: `scratch.get()`.
- Produces: facts machine id `scratch` with disk capacity, quota-limited free space, and scan state `current`, `suspect`, or `missing`.
- No scratch place leaves `scratch` absent. A saved place that cannot be read is `missing`.

- [ ] **Step 1: Write the failing test**

Save a server folder, scan, and assert `facts.snapshot().machines.scratch.state === 'current'` and that free space is the quota-limited reading for that folder. Point scratch at a missing folder and assert `missing`.

- [ ] **Step 2: Run the test and confirm it fails**

Run: `node scripts/modc.mjs test test/resource-scratch-facts.test.mjs`
Expected: FAIL.

- [ ] **Step 3: Scan the designated place**

For this server, `statfs` the folder and apply the existing quota reading. For a joined computer, read that computer’s disk facts for the folder. For a NAS share, read free space on the share. A failed read marks scratch `missing` or `suspect` and does not reuse an old number as current.

- [ ] **Step 4: Run the test and confirm it passes**

Run: `node scripts/modc.mjs test test/resource-scratch-facts.test.mjs`
Expected: PASS.

### Task 4: Like-kind exchange uses scratch

**Files:**
- Modify: `omarchyd/resource/claims.mjs`
- Modify: `omarchyd/machines.mjs`
- Modify: `omarchyd/containers.mjs`
- Test: `test/resource-scratch-exchange.test.mjs`

**Interfaces:**
- Produces: `likeKindClaims({guestBytes, scratchId: 'scratch', firstHost, secondHost})` returning the six steps in the resource plan.
- With no scratch place, the exchange is refused unless both hosts already have the working space.
- A scratch step on the same pool as the host being cleared is refused.
- Scratch files are removed only after the final copy is verified. A failed step leaves them.

- [ ] **Step 1: Write the failing tests**

Cover the five cases named in the resource plan: same pool does not free the machine; a failed exchange keeps scratch; scratch is removed only after the final copy is verified; with no scratch, an exchange is refused unless both machines have the working space; an exchange whose final placement fits and whose first scratch write does not is rejected, and the reason names that step.

- [ ] **Step 2: Run the tests and confirm they fail**

Run: `node scripts/modc.mjs test test/resource-scratch-exchange.test.mjs`
Expected: FAIL.

- [ ] **Step 3: Build the sequence and gate the exchange**

Add `likeKindClaims`. A move or exchange that needs scratch evaluates that sequence. The executor writes and verifies on the designated place, and deletes that job’s scratch files only after the final copy is verified.

- [ ] **Step 4: Run the exchange tests and the resource evaluate tests**

Run: `node scripts/modc.mjs test test/resource-scratch-exchange.test.mjs`
Run: `node scripts/modc.mjs test test/resource-evaluate.test.mjs`
Expected: both pass.

### Task 5: Create and move may use scratch

**Files:**
- Modify: `omarchyd/machines.mjs`
- Modify: `omarchyd/containers.mjs`
- Test: `test/resource-scratch-work.test.mjs`

**Interfaces:**
- When scratch is designated and is a different pool, a create or move may claim the download, convert, or copy on `scratch`, and still claims the final disk on the machine that keeps the guest.
- When no scratch is designated, create and move keep today’s claims.

- [ ] **Step 1: Write the failing test**

With scratch designated on another pool, a create proposal includes a scratch disk claim for the download or convert, and a disk claim on the destination for the final disk. With no scratch, the proposal has no scratch claim.

- [ ] **Step 2: Run the test and confirm it fails**

Run: `node scripts/modc.mjs test test/resource-scratch-work.test.mjs`
Expected: FAIL.

- [ ] **Step 3: Route working files to scratch when it is designated**

Use the saved place for those working files. Leave the final disk claim on the machine that keeps the guest.

- [ ] **Step 4: Run the work test, claims test, and Settings typecheck**

Run: `node scripts/modc.mjs test test/resource-scratch-work.test.mjs`
Run: `node scripts/modc.mjs test test/resource-claims.test.mjs`
Run: `npx tsc --noEmit -p web`
Expected: all pass.
