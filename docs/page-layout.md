# MODC page layout

A plan for where Profile, Preferences, System and the machine pages should put things, and for how nodes and backups should work once nodes can take over from each other. Written 2026-12-23 against MODC 0.9.171.

## Status

**Built today (0.9.171).** Nodes stage 1 only (see [nodes.md](nodes.md)):

- Another computer running MODC joins this one, the **main**, with a one-time code that works for 10 minutes. The code never crosses the network.
- Each node checks in with the main every 15 seconds. The main shows a node as online if it checked in within the last 45 seconds.
- **Remove** on the main, or **Leave** on the node, ends it. Nothing is deleted on either computer.
- Node traffic uses `/cluster/*` on the server's normal web port. The web server refuses `/cluster/*` requests that arrive through MODC Connect's remote access, with Not found. It does not check where any other request comes from, so a node reachable over Tailscale or a port forward the owner set up can still reach `/cluster/*`. What protects the channel is the cluster itself:
  - The join proof is an HMAC of the code, a nonce and the main's certificate fingerprint as the node sees it. The main proves it knows the code too. A relay in the middle can't complete the join.
  - After joining, the node trusts only the main's own certificate authority.
  - Each node gets its own key at join, kept on the node with owner-only file permissions. The main keeps only a hash of it. Check-ins and Leave must carry the key.
- Nothing is copied between nodes. Nothing takes over by itself. There is no button to make another node the main.

**Proposed in this file.** Everything else. None of the page moves (items 1–48) are built. Of the feature changes, F5–F8 exist in part: stage 1 can join, remove and leave, without copying any state. The rest of F1–F12 is not built. Check a box when one is done. The section [Open questions before stage 2](#open-questions-before-stage-2) lists what must be settled before nodes copy anything or take over.

A **move** relocates an existing control or fact to another page. A **feature change** adds or changes behavior.

**Names.** The app and [nodes.md](nodes.md) call the always-on node the **main**. This plan proposes renaming it **primary** (move 47). The target-design sections below say primary; the "From" side of each move uses the names the app uses today. **Location and link speed** is the current name for what older screens called Place and link speed.

## Rule (target design)

These describe how MODC should be organized once this plan is done. They are not how it works today.

- **Profile** is information about the signed-in person.
- **Preferences** is look and feel for that person.
- **System** is how MODC operates, plus maintenance tasks.
- **Machine detail** is that one computer. The primary, every other node, a joined computer, a virtual machine and a container each have a machine page. A fact or control about one machine lives on that machine's page.
- A **node** is a separate computer that runs the full MODC server. Nodes would stay in sync so one can take over. One node is always primary.
- Backups would go to the primary. The primary would copy them to the other nodes that keep copies (F10), and send them to every configured remote: NAS, Google Drive, and S3-compatible storage such as Cloudflare R2 and Backblaze B2.
- A **joined computer** runs the connector. A joined computer is not a node.

## Proposed layout

Phone tabs stay Home, Apps, Files, Machines and System. The gear opens Profile. Preferences is its own page, opened from Profile. On the desktop, Profile, Preferences and System are separate windows.

The dashboard you sign in to is the primary. After a takeover, the new primary is the dashboard.

| Page | Job |
| --- | --- |
| Profile | The signed-in person |
| Preferences | That person's look and feel |
| System | How MODC operates, including nodes, and maintenance tasks |
| Machines | Every machine, including the primary and every other node |
| Machine detail | That one computer |

## Who can see and change it

Checked against the server's owner checks in 0.9.171. Every server-side change listed here already refuses anyone but the owner; moving it to another page must not loosen that.

- **Profile and Preferences:** each person, for themselves.
- **System:** owner only, for every item listed under System below. That includes backups, the unlock key, MODC Connect, sign-in for apps, the certificate and security settings, who can reach this server, where alerts go, how often machines are checked, machine tab order, desktop keyboard, network boot, software update and release channel, Move from Unraid, Move from Proxmox, factory reset, nodes, and the server's default assistant key. The What's new row is owner only today, inside Settings › Software update. Everyone else sees the same notes once, in the pop-up after an update. Moving the row to System (move 31) keeps both as they are.
- **Nodes:** a member sees only this computer's name and role, and the main's name, address and whether it's online. Everything else about nodes is owner only.
- **Machine detail:** restart, shut down, device name, Wi-Fi, logs, services, location and link speed changes are owner only today, and stay so.

## What each page contains

### Profile

- Name, password, two-factor authentication
- Signed-in devices, sign out of this device, sign out all other devices
- Your own assistant keys, who you share them with, and whether you use the server's default key
- This connection, use the secure address, trust this server on this device
- A row that opens Preferences

### Preferences

- Theme, accent, background, browser icon
- Layout, shape, dock, desktop icons, animations
- Holiday special theme
- Temperature unit
- Restore tutorials
- Assistant look
- The app's own Omarchy theme, when the person keeps the app separate from the desktop

The primary's desktop (Omarchy) theme is a fact about one machine, so it lives on that machine's page, not here (move 45).

### System

How MODC operates:

- Which node is primary
- Each node's sync: in sync, behind, or offline (F4)
- Whether each node that keeps copies holds the same backup copies as the primary (F12)
- Whether the primary has sent those copies to each configured remote (F12)
- The node list: online, last seen
- MODC Connect
- Sign-in for apps
- Certificate, always use the secure address, lock after viewing remotely, who can reach this server
- Alerts
- How often the computers are checked
- Machine tab order
- Desktop keyboard
- Network boot
- The server's default assistant key
- Backup destinations: NAS, Google Drive, S3-compatible storage
- Keep backup copies on the nodes, remove old local copies, local copies to keep
- Encrypted-store schedule and retention
- What the encrypted snapshot includes: apps, pause apps while saving, server settings, VM backups
- Recovery key, save the unlock key, bring the unlock key back
- Last system backup, Back up now, history
- Restore of app snapshots
- Computers' backup status. A row opens that machine's Backups tab.
- Removed computers' leftover backups

System tasks:

- Software update, What's new, reinstall
- Move from Unraid
- Move from Proxmox
- Add a node, remove a node, make this computer a node, leave
- Make another node the primary (F3)
- Factory reset
- Orchestrator
- Clip book, as a shortcut to the clip book on the primary

### Machines

- The primary, marked primary
- Every other node, marked node
- Every joined computer
- Virtual machines and containers, under their host

### Machine detail: a node

Every node uses this page, primary or not.

- Name, address, MODC version, up time
- Primary or standby
- This node's sync with the others
- Whether this node holds the backup copies the primary sent it
- Gauges, disks, temperature, processes
- Restart, shut down
- Device name, Wi-Fi, Tailscale
- Location and link speed
- Desktop (Omarchy) theme, owner only
- Starts after a restart, disk-password wait
- Logs, services
- Operating system update
- Files, apps, storage, terminal, desktop
- How often this machine is checked
- Backups tab: folders on this computer, and this node's copy of the backups
- Leave, on a node that is not primary. The primary can't leave until another node is made primary.

### Machine detail: joined computer

- The same page shape as a node, for the features that computer has
- Location and link speed
- Backups tab: backup place, folders, when, Back up now, that computer's copies

### Machine detail: virtual machine or container

- The same page shape, for the features that guest has
- Location and link speed
- Backups tab: backup place, notes, Back up now, that guest's copies, restore, delete

## Moves

Each item says where the control is today and where it goes. Moves only relocate; they don't change what a control does or who may use it.

### Profile

- [ ] **1. Name, password, two-factor.** From Settings › You. To Profile.
- [ ] **2. Signed-in devices, sign out all other devices.** From Settings › Sign-in. To Profile.
- [ ] **3. Sign out of this device.** From System › This device. To Profile.
- [ ] **4. Your own assistant keys, sharing, and using the server's default key.** From Settings › Assistant. To Profile. The server's default key goes to System (item 21).
- [ ] **5. This connection, use the secure address, trust this server on this device.** From Settings › Connection. To Profile.
- [ ] **6. Settings title and gear.** From Settings. To Profile. Preferences opens from Profile.

### Preferences

- [ ] **7. Appearance.** From Settings › Appearance: theme, background, layout, shape, dock, icons, animations. To Preferences.
- [ ] **8. Holiday special theme.** From Settings › Appearance. To Preferences.
- [ ] **9. Temperature unit.** From Settings › Appearance. To Preferences.
- [ ] **10. Restore tutorials.** From Settings › Appearance. To Preferences.
- [ ] **11. Assistant look.** From Settings › Assistant. To Preferences.
- [ ] **12. The app's own Omarchy theme.** From Settings › Appearance › Themes, when the app is kept separate. To Preferences.

### System: how MODC operates

- [ ] **13. MODC Connect.** From Settings › This server's work. To System.
- [ ] **14. Sign-in for apps.** From Settings › Sign-in. To System.
- [ ] **15. Certificate, always use the secure address, lock after viewing remotely, who can reach this server.** From Settings › Connection. To System.
- [ ] **16. Alerts.** From Settings › This server's work. To System.
- [ ] **17. Checking the computers.** From Settings › More settings. To System.
- [ ] **18. Machine tab order.** From Settings › More settings. To System.
- [ ] **19. Desktop keyboard.** From Settings › More settings. To System.
- [ ] **20. Network boot.** From System › Open, which today opens Settings › Network boot. To System › Network boot, on System itself.
- [ ] **21. The server's default assistant key.** From Settings › Assistant, where the owner marks one of their keys as the default. To System, owner only.
- [ ] **22. Backup destinations.** NAS, Google Drive, S3-compatible storage. From this server's Backups tab. To System.
- [ ] **23. Keep backup copies on the nodes, remove old local copies, local copies to keep.** From this server's Backups tab, where it says Keep on this server. To System. This becomes the per-node setting in open question 9.
- [ ] **24. Encrypted-store schedule and retention.** From this server's Backups tab. To System.
- [ ] **25. Apps, pause apps while saving, server settings, VM backups.** From this server's Backups tab › What's backed up. To System.
- [ ] **26. Recovery key, save the unlock key, bring the unlock key back.** From this server's Backups tab. To System.
- [ ] **27. Last system backup, Back up now, history, restore of app snapshots.** From this server's Backups tab. To System.
- [ ] **28. Computers' backup status list.** From this server's Backups tab › Computers. To System, as status only. A row opens that machine's Backups tab.
- [ ] **29. Removed computers' leftover backups.** From this server's Backups tab. To System.
- [ ] **30. Node list, online, last seen.** From Settings › Nodes. To System.

### System tasks

- [ ] **31. Software update, What's new, reinstall.** From Settings › Software update. To System.
- [ ] **32. Move from Unraid.** From Settings › This server's work. To System.
- [ ] **33. Move from Proxmox.** From Settings › This server's work. To System.
- [ ] **34. Factory reset.** From Settings › Factory reset. To System.

### Machine detail

- [ ] **35. This server's device, address, MODC version, up time.** From System › This server. To this node's machine page.
- [ ] **36. How it's doing.** Processor, memory, disk, temperature. From System. To this node's machine page.
- [ ] **37. Restart server, shut down server.** From System › Power. To this node's machine page. The desktop menu may keep a shortcut with the same words.
- [ ] **38. Location and link speed for this server.** From Settings › More settings. To this node's machine page.
- [ ] **39. Starts after a restart, disk-password wait.** From Settings › This server's work. To this node's machine page.
- [ ] **40. Folders on this server.** From this server's Backups tab › What's backed up › Add folder. To this node's Backups tab, as this machine's folders.
- [ ] **41. This server's Backups tab.** From the current Backups page, which mixes system-wide settings with this server's own. To a machine Backups tab for this node's own folders and its copy of the backups. System-wide backup settings go to System, items 22–29.
- [ ] **42. Joined-computer backup place, folders, when, Back up now, copies.** From that computer's Backups tab, and again from this server's Backups › Computers, and again from Orchestrator › Backup. To that computer's Backups tab only. Orchestrator › Backup may still run the task; editing stays on the machine.
- [ ] **43. Nodes in Machines.** From Settings › Nodes only. To Machines, each node as a machine row. The primary is marked primary.
- [ ] **44. A node's name, online, last seen, address and version.** From Settings › Nodes. To that node's machine page.
- [ ] **45. The main's desktop (Omarchy) theme.** From Settings › Appearance › Themes, and from this server's Manage › Theme. To this node's machine page only, owner only.
- [ ] **46. Welcome copy.** From Welcome, whose Settings step says Settings holds appearance, your account and signed-in devices, and that storage and backups are on each machine. To copy that names Profile, Preferences, System and the machine page.
- [ ] **47. Rename main to primary.** From Settings › Nodes, the home banner and the desktop chip, and [nodes.md](nodes.md), which say main. To the same places, saying primary.
- [ ] **48. Node banner and chip.** From a node's home screen and desktop top bar, which open the main's dashboard. To a way to reach the primary's dashboard, which after a takeover is a different computer.

## Feature changes

These add or change behavior. Each one waits on the open questions below.

### Node sync

- [ ] **F1. Nodes stay in sync.** Every node holds the same settings, accounts and the other state it needs to take over. Open question 3 lists the state, open question 4 the secrets, and open question 5 how it's copied. A node that falls behind says so and catches up before it may take over.
- [ ] **F2. One node is always primary.** Exactly one node serves the dashboard at a time. A standby node shows a way to the primary instead of serving its own dashboard.
- [ ] **F3. Make another node the primary.** By hand, the owner can make another node the primary. Automatic takeover when the primary is down needs a majority (open question 1) and a way to make sure the old primary has stopped (open question 2). After either, the new primary is the dashboard.
- [ ] **F4. Sync status.** System shows which node is primary, and for each node: in sync, behind, or offline.
- [ ] **F5. Add a node.** Built in stage 1 as joining only. Adds: the new node copies the current state, then stays in sync.
- [ ] **F6. Remove a node.** Built in stage 1. Adds: the removed node stops receiving state and backup copies, and every secret it held is rotated, because a copy can't be taken back (open question 4).
- [ ] **F7. Make this computer a node.** Built in stage 1 as joining only. Adds the same as F5, started from the new computer.
- [ ] **F8. Leave.** Built in stage 1. A node that is not primary can leave. The primary can't leave until another node is made primary.

### Backup replication

- [ ] **F9. Backups go to the primary.** Folder backups, joined-computer backups, virtual machine and container backups, and the system backup land on the primary. Joined computers already send theirs to the server they joined; this makes that the primary.
- [ ] **F10. The primary copies backups to nodes that keep copies.** After a backup lands on the primary, it copies it to each node that has Keep backup copies on (item 23), within that node's space limit.
- [ ] **F11. The primary sends backups to remotes.** As today's server does, to NAS, Google Drive and S3-compatible storage. After a takeover, the new primary continues, so it needs the remotes' credentials (open question 4).
- [ ] **F12. Replication status.** System shows whether each node that keeps copies has the same copies, and whether each remote has them. A node's machine page shows whether that node holds them.

## Open questions before stage 2

These must be settled before nodes copy anything or take over. Each says the direction we'd take, or why it's still open. None of this is built.

1. **Who decides the primary is down.** Two computers can't tell "the primary is down" from "the network between us is down". If both decide, both act as primary and the data splits.
   - Direction: automatic takeover only with a majority of voters. With three nodes, two must agree. A node that can't reach a majority stops acting as primary.
   - Two nodes have no majority. Either add a third voter, or have no automatic takeover, only the owner's **Make this the primary** (F3).
   - The third voter can't only vote. With a consensus log (question 5), a voter must hold the log, or it can help elect a node that is missing acknowledged changes. So the third voter is a small full member that stores the log but serves nothing: a joined computer running a lightweight node, not the NAS, which can't run one.
   - Choose, and write down, what two nodes give you. With majority agreement, two nodes can't accept changes while one is off, so two nodes are less available than one. The alternative for two nodes is copying in the background with manual takeover only: the standby may miss the last changes, and the owner accepts that when they take over.
   - Keep the number of voters odd. Adding or removing a voter changes the majority, so it happens one voter at a time, through the same agreement, and a dead node is removed the same way.
2. **Making sure the old primary has stopped.** A primary that is cut off may not know it. Before another node takes over, the old one must be unable to write.
   - Direction: the primary holds a lease from the majority and renews it. It stops serving and writing when the lease runs out. A new primary waits until the old lease has surely expired. Lease timing never uses wall-clock time, and it allows a margin for clocks running at slightly different speeds.
   - Sleep breaks leases. Node's monotonic clock stops while a computer is suspended, so a primary that sleeps and wakes would still think it holds its lease, and suspend is a power action MODC offers. Either time leases with a clock that keeps counting through suspend (CLOCK_BOOTTIME on Linux), or treat any suspend as losing the lease.
   - Every takeover starts a new term number. The primary writes its term with everything it writes elsewhere: backup repositories on the NAS, S3 or Google Drive, and orders to joined computers. Connectors reject a term older than the newest they've seen.
   - Storage can't do that check itself. A plain SMB share or Google Drive has no compare-and-set, and restic's locks are advisory. Restic does allow several backups to one repository at once. The destructive step is deleting old snapshots (`forget --prune`). So that step is what's fenced: only a primary with a current lease runs it, and it checks its term again just before it starts (question 8).
   - A manual takeover with two nodes needs the same protection. The owner confirms the old primary is off, or the old primary must reach the new one and step down before it may write again.
3. **Which state is copied.** Today one server keeps its state in about 60 separate files: accounts and signed-in devices, settings, joined computers, backup lists and places, network boot, alerts, MODC Connect, app and machine records, and more. Takeover needs a defined subset, kept in step.
   - Direction: list each file as copied, kept per node, or rebuilt on the new primary. Per-node facts (this computer's drives, its own Wi-Fi) are never copied. Sign-in sessions are either copied or everyone signs in again after a takeover; that choice is written down.
4. **Which secrets are copied, and how they're kept.** Taking over needs account passwords (stored hashed), two-factor secrets, the encryption unlock key, Google Drive sign-ins, S3/R2/B2 credentials, shared assistant keys, the hashes of joined computers' connector keys, and, for a shared certificate authority (question 6), its private key. Every node that holds them is one more place they can be stolen from.
   - Direction: copy only what takeover needs, only over the certificate-pinned `/cluster` channel from stage 1, never through remote access. Each node stores them encrypted at rest, with the key kept off that disk (in the computer's TPM, or unlocked by the owner at start). A key on the same disk as the secrets protects nothing.
   - The unlock key exists to be kept apart from the backups it opens. Copying it to every node weakens that. Still open: copy it, or have a new primary ask the owner for it.
   - Only the primary uses a remote's sign-in, such as a Google Drive token. Two nodes using one at the same time would race each other, and one revoked or replaced token would break both.
   - A copied secret can't be taken back. Removing a node (F6) or suspecting one was stolen means rotating what it held: new keys and tokens, and re-issued connector keys.
   - MODC Connect device credentials never leave the server they belong to, and MODC never obtains or stores the master Cloudflare API token.
5. **How state is copied.** Today each file is written on its own, atomically. That is not enough for two computers to agree on order.
   - Direction: use a proven consensus log, Raft or an etcd-style store, rather than inventing one. Every change goes through the log, and a change counts once a majority has it.
   - Write down the targets: how much recent change may be lost in a takeover (with the log, none that a majority acknowledged) and how long a takeover takes.
   - "Behind" means how far a node's log is from the primary's. A node that is behind can't become primary.
   - When an old primary comes back, it rejoins as a standby. It throws away anything it wrote that the majority never acknowledged, then catches up.
6. **Joined computers after a takeover.** Each connector is set up with the main's address and trusts only the main's certificate authority. After a takeover, the new primary has a different address and certificate, so every joined computer would lose its server.
   - Direction: the nodes share one address or name and one certificate authority.
   - Still open, with costs: a shared IP that moves with the primary needs every node on the same local network segment. A local name such as modc.lan depends on DNS, and devices cache names, so a switch takes time. Joined computers that reach the server over Tailscale need their own plan.
   - Connectors enrolled today trust today's certificate authority. They need re-enrollment, or the new authority signed by the old one, before any takeover.
   - MODC Connect must also follow the primary, without sharing the tunnel's credentials beyond the server they belong to.
7. **Apps, containers and virtual machines.** A takeover doesn't help a workload whose data lived only on the computer that went down: a virtual machine disk, a container, or an app's volumes and database.
   - Still open: shared storage, copying disks and volumes between nodes, or restoring from the latest backup on the new primary.
   - In every case, one workload runs on one node at a time. The term number (question 2) decides which node may start it. Two copies running at once would clash on MAC and IP addresses, and two writers on one NAS share would damage it.
8. **Backups during a takeover.** Two primaries writing to the same NAS, S3 or Drive repository can corrupt it. A takeover can also happen in the middle of a backup.
   - Direction: each repository has a lock that names the primary and its term. A newer term may break an older lock. Because the lock is advisory (question 2), deleting old snapshots runs only with a current lease and a fresh term check. A backup cut off by a takeover is left unfinished and marked so; the new primary starts it again rather than continuing it.
9. **Disk space.** Every node keeping every backup multiplies the space used by the number of nodes.
   - Direction: keeping copies is a per-node setting with a space limit (item 23), off for nodes that are too small. System shows which nodes keep copies.
10. **Different versions during an update.** Nodes may run different MODC versions while they update.
    - Direction: update one node at a time. The primary hands over to an updated standby before updating itself.
    - Nodes refuse to sync across versions that can't read each other's state. A change to the state format that can't be undone runs only once every node is on the new version, so an update can still be rolled back until then.
11. **Testing.** Failover that has only been tested when everything works isn't tested.
    - Direction: before automatic takeover ships, automated tests cut the network between nodes, stop a primary in the middle of a write and a backup, pause a node past its lease, and bring back an old primary. Each checks that there is never more than one primary and that no acknowledged change is lost.

## Already on the right page

These stay where they are.

- Device name, Wi-Fi, Tailscale: this node's Network tab.
- Location and link speed: joined computer Manage, virtual machine Options, container Options.
- How often this machine is checked: that machine's Summary.
- Virtual machine and container backup place, notes, copies, restore, delete: that guest's Backups tab.
- Storage: this node's Storage tab.
- Clip book: this node's Clip book tab. The System row is a shortcut.
- Orchestrator: already opened from System.
- Files, apps, terminal, desktop, logs, services, operating system update: already on this node's machine page.
- Add a node, remove a node, make this computer a node, and Leave: they stay. F5–F8 add to what they do.

## Changes from the first draft

The first draft was written by calledtoconstruct in #1460. This version keeps its structure and every move, and:

- Adds a status block that separates what's built (Nodes stage 1) from what's proposed, and frames the Rule as the target design.
- Uses the app's current names on the "From" side (main, Location and link speed) and makes the rename to primary its own move.
- Numbers the moves 1–48 with no gaps. The draft skipped 33, 34, 48 and 49.
- Splits assistant providers: your own keys go to Profile, the server's default key to System.
- Moves the main's desktop theme to its machine page instead of Preferences, following the draft's own rule.
- Adds who can see and change each page, checked against the server.
- Makes F1–F12 precise, marks which parts stage 1 already does, and adds the open questions before stage 2: majority and a witness, stopping an old primary, which state and secrets are copied and how, joined computers after a takeover, workloads, backups during a takeover, disk space, versions, and testing.
