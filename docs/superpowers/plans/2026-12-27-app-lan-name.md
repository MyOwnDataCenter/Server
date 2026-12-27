# App LAN name Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** App install with Own address on the network lets the owner choose the `.local` name, stores it on the app, and keeps it across a move.

**Architecture:** `chosenAppLanName` sanitizes the owner’s name or falls back to `appLanHostname`. Install stores `lanName` on the app, compose, `lan.json`, and the remote record. The install page shows the field only when the switch is on.

**Tech Stack:** Node omarchyd, connector `agent.py`, React Store install page, `node scripts/modc.mjs test`.

**Spec:** `docs/superpowers/specs/2026-12-27-app-lan-name-design.md`

## Global Constraints

- Name field only on app install, and only when Own address on the network is on.
- Field label `Name on your network`. Prefill with the generated name. Hint `Other devices can open this name with .local`.
- Store the hostname without `.local`. The sheet shows `name.local`.
- Empty name uses the generated name from the app id.
- Refuse a name that matches the computer hostname, or another LAN app on that computer.
- Same rules on this server and a joined computer.
- Move keeps the saved name.
- Do not change VMs, containers, Open, or PR 1335’s DNS work.
- Work in `/home/joseph/.worktrees/omarchy-server-app-lan-name`. Do not edit the live app or the dirty clone.
- Targeted tests only, as uid 1000.

## Review Focus

- `HA.local` stores and publishes `ha`.
- Switch off ignores `lanName`.
- A second LAN app cannot take `ha` on the same computer.
- A joined-computer install uses the forwarded `lanName`.
- A moved app still lists the saved `lanName`.

---

### Task 1: Chosen name helper and compose hostname

**Files:**
- Modify: `omarchyd/apps.mjs`
- Test: `test/guest-lan.test.mjs`

**Interfaces:**
- Produces: `chosenAppLanName(appId, lanName, serverHost)`

- [ ] Write failing tests for sanitize, empty fallback, and rewrite hostname `ha`
- [ ] Implement `chosenAppLanName` and pass `lanName` into `rewriteAppLanCompose`

### Task 2: Install, list, uniqueness, move

**Files:**
- Modify: `omarchyd/apps.mjs`, `omarchyd/connector.mjs`
- Test: `test/apps.test.mjs`

- [ ] Write failing install/list/refuse/move tests
- [ ] Store `lanName`, refuse collisions, keep it on move and remote records

### Task 3: Joined computer

**Files:**
- Modify: `connector/agent.py`
- Test: `connector/test_agent_swarm.py`

- [ ] Write failing connector tests for chosen hostname and stored `lanName`
- [ ] Use forwarded `lanName` in rewrite, `lan.json`, and import

### Task 4: Install field and sheet

**Files:**
- Modify: `web/src/screens/Store.tsx`
- Test: `test/guest-lan.test.mjs`

- [ ] Write failing UI source tests
- [ ] Show the field when the switch is on and send `lanName`
