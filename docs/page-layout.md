# MODC page layout

Proposed layout for Profile, Preferences, System, and machine detail. Written 2026-12-23 from the live app 0.9.171. Nothing in this file is implemented. Check a box when that move or feature change is done.

A **move** relocates an existing control or fact to another page or screen. A **feature change** adds or changes behavior.

Live nodes today are stage 1 only: a node checks in, and Add, Remove, and Leave work. Nothing takes over yet, and nothing is copied between nodes yet. This plan records the intended node model.

## Rule

- **Profile** is information about the user.
- **Preferences** is look and feel for that person. The owner also sets look and feel that can exist only once, such as the primary node’s Omarchy theme.
- **System** is how MODC operates, plus system tasks that perform maintenance.
- **Machine detail** is that computer. The primary node, every other node, a joined computer, a virtual machine, and a container each have a machine page. A fact or control about one machine lives on that machine.
- A **node** is a separate computer that runs the full MODC server software. Nodes stay in sync so they can roll or fail over. One node is always primary.
- Backups go to the primary node. The primary replicates them to every other node, and also sends them up to NAS, Google Drive, Cloudflare R2, Backblaze B2, and any other configured remote.
- A **joined computer** runs the connector. A joined computer is not a node.

## Proposed layout

Phone tabs stay Home, Apps, Files, Machines, and System. The chrome gear opens Profile. Preferences is its own page, opened from Profile. On the desktop, Profile, Preferences, and System are separate windows.

The dashboard you sign in to is the primary node. After a roll or fail over, the new primary is that dashboard.

| Page | Job |
| --- | --- |
| Profile | The signed-in person |
| Preferences | Look and feel |
| System | How MODC operates, including the node cluster, and maintenance tasks |
| Machines | Every machine, including the primary node and every other node |
| Machine detail | That one computer |

## What each page contains

### Profile

- Name, password, two-factor authentication
- Signed-in devices, sign out of this device, sign out all other devices
- Assistant providers
- This connection, use the secure address, trust this server on this device
- A row that opens Preferences

### Preferences

Per person:

- Theme, accent, background, browser icon
- Layout, shape, dock, desktop icons, animations
- Holiday special theme
- Temperature unit
- Restore tutorials
- Assistant look
- App’s Omarchy theme, when the person keeps the app separate from the desktop

Owner, one value for the cluster:

- The primary node’s Omarchy theme

### System

How MODC operates:

- Which node is primary
- Every node’s sync: in sync, behind, or offline, so a node can roll or fail over
- Whether the primary has replicated the same backup copies to every other node
- Whether the primary has sent those copies up to each configured remote
- MODC Cloud Connect
- Sign-in for apps
- Certificate, always use the secure address, lock after viewing remotely, who can reach this server
- Alerts
- Checking the computers
- Machine tab order
- Desktop keyboard
- Network boot
- System-wide backup: NAS, Google Drive, Cloudflare R2, Backblaze B2
- Keep backup copies on the nodes, remove old local copies, local copies to keep
- Encrypted-store schedule and retention
- What the encrypted snapshot includes: Apps, pause apps while saving, Server settings, VM backups
- Recovery key, save the unlock key, bring the unlock key back
- Last system backup, Back up now, history
- Restore of app snapshots
- Computers’ backup status. A row opens that machine’s Backups tab.
- Removed computers’ leftover backups

System tasks:

- Software update, What’s new, reinstall
- Move from Unraid
- Move from Proxmox
- Add a node, remove a node, make this computer a node, leave
- Roll or fail over: make another node the primary
- Factory reset
- Orchestrator
- Clip book, as a shortcut to the clip book already on the primary node

### Machines

- The primary node, marked primary
- Every other node, marked node
- Every joined computer
- Virtual machines and containers, from their host

### Machine detail: a node

Every node uses this page, primary or not.

- Name, address, MODC version, up time
- Primary or standby
- This node’s sync with the cluster
- Whether this node holds the backup copies the primary replicated
- Gauges, disks, temperature, processes
- Restart, shut down
- Device name, Wi-Fi, Tailscale
- Place and link speed
- Starts after a restart, disk-password wait
- Logs, services
- Operating system update
- Files, apps, storage, terminal, desktop
- How often this machine is checked
- This machine’s Backups tab: folders on this computer, and this node’s copy of the backups
- Leave, on a node that is not primary. The primary stays until another node is made primary.

### Machine detail: joined computer

- The same machine page shape as a node, for the features that computer has
- Place and link speed
- Backups tab: backup place, folders, when, Back up now, that computer’s copies

### Machine detail: virtual machine or container

- The same machine page shape, for the features that guest has
- Place and link speed
- Backups tab: backup place, notes, Back up now, that guest’s copies, restore, delete

## Moves

Each item names where it is now and where it goes. These relocate existing controls or facts.

### Profile

- [ ] **1. Name, password, two-factor.** From Settings › You. To Profile.
- [ ] **2. Signed-in devices, sign out all other devices.** From Settings › Sign-in. To Profile.
- [ ] **3. Sign out of this device.** From System › This device. To Profile.
- [ ] **4. Assistant providers.** From Settings › Assistant. To Profile.
- [ ] **5. This connection, use the secure address, trust this server on this device.** From Settings › Connection. To Profile.
- [ ] **6. Settings title and gear.** From Settings. To Profile. Preferences opens from Profile.

### Preferences

- [ ] **7. Appearance.** From Settings › Appearance, including theme, background, layout, shape, dock, icons, and animations. To Preferences.
- [ ] **8. Holiday special theme.** From Settings › Appearance. To Preferences.
- [ ] **9. Temperature unit.** From Settings › Appearance. To Preferences.
- [ ] **10. Restore tutorials.** From Settings › Appearance. To Preferences.
- [ ] **11. Assistant look.** From Settings › Assistant. To Preferences.
- [ ] **12. App’s Omarchy theme.** From Settings › Appearance › Themes, when the app is kept separate. To Preferences.
- [ ] **13. The primary node’s Omarchy theme.** From Settings › Appearance › Themes, and from this server’s Manage › Theme. To Preferences, owner only.

### System: how MODC operates

- [ ] **14. MODC Cloud Connect.** From Settings › This server’s work. To System.
- [ ] **15. Sign-in for apps.** From Settings › Sign-in. To System.
- [ ] **16. Certificate, always use the secure address, lock after viewing remotely, who can reach this server.** From Settings › Connection. To System.
- [ ] **17. Alerts.** From Settings › This server’s work. To System.
- [ ] **18. Checking the computers.** From Settings › More settings. To System.
- [ ] **19. Machine tab order.** From Settings › More settings. To System.
- [ ] **20. Desktop keyboard.** From Settings › More settings. To System.
- [ ] **21. Network boot.** From System › Open, which currently opens Settings › Network boot. To System › Network boot, on System itself.
- [ ] **22. Backup destinations.** NAS, Google Drive, Cloudflare R2, Backblaze B2. From this server’s Backups tab. To System.
- [ ] **23. Keep backup copies on the nodes, remove old local copies, local copies to keep.** From this server’s Backups tab, as Keep on this server. To System.
- [ ] **24. Encrypted-store schedule and retention.** From this server’s Backups tab. To System.
- [ ] **25. Apps, pause apps while saving, Server settings, VM backups.** From this server’s Backups tab › What’s backed up. To System.
- [ ] **26. Recovery key, save the unlock key, bring the unlock key back.** From this server’s Backups tab. To System.
- [ ] **27. Last system backup, Back up now, history, restore of app snapshots.** From this server’s Backups tab. To System.
- [ ] **28. Computers’ backup status list.** From this server’s Backups tab › Computers. To System, as status only. The row opens that machine’s Backups tab.
- [ ] **29. Removed computers’ leftover backups.** From this server’s Backups tab. To System.
- [ ] **47. Node list, online, and last seen.** From Settings › Nodes. To System.

### System tasks

- [ ] **30. Software update, What’s new, reinstall.** From Settings › Software update. To System.
- [ ] **31. Move from Unraid.** From Settings › This server’s work. To System.
- [ ] **32. Move from Proxmox.** From Settings › This server’s work. To System.
- [ ] **35. Factory reset.** From Settings › Factory reset. To System.

### Machine detail

- [ ] **36. This server’s device, address, MODC version, up time.** From System › This server. To this node’s machine page.
- [ ] **37. How it’s doing.** Processor, memory, disk, temperature. From System. To this node’s machine page.
- [ ] **38. Restart server, Shut down server.** From System › Power. To this node’s machine page. The desktop menu may keep a shortcut that uses the same words.
- [ ] **39. Place and link speed for this server.** From Settings › More settings. To this node’s machine page.
- [ ] **40. Starts after a restart, disk-password wait.** From Settings › This server’s work. To this node’s machine page.
- [ ] **41. Folders on this server.** From this server’s Backups tab › What’s backed up › Add folder. To this node’s Backups tab, as this machine’s folders.
- [ ] **42. This server’s Backups tab.** From the current Backups page, which is the system-wide backup page. To a machine Backups tab for this node’s own folders and this node’s copy of the backups. System-wide backup settings go to System, items 22–29.
- [ ] **43. Joined-computer backup place, folders, when, Back up now, copies.** From that computer’s Backups tab, and again from this server’s Backups › Computers, and again from Orchestrator › Backup. To that computer’s Backups tab only. Orchestrator › Backup may still run the task; editing stays on the machine.
- [ ] **44. Nodes in Machines.** From Settings › Nodes only. To Machines, each node as a machine row. The primary is marked primary.
- [ ] **45. A node’s name, online, last seen, address, and version.** From Settings › Nodes. To that node’s machine page.
- [ ] **46. Welcome copy.** From Welcome, which says Settings holds appearance, storage, backups, account, and signed-in devices. To Welcome copy that names Profile, Preferences, System, and the machine page.
- [ ] **50. Call the always-on node primary.** From Settings › Nodes, the home banner, and the desktop chip, which say main. To the same places, using primary.
- [ ] **51. Node banner and chip.** From a node’s home screen and desktop top bar, which open the main’s dashboard. To a way to the primary node’s dashboard.

## Feature changes

These add or change behavior. They are not moves of an existing control to another page.

### Node sync

- [ ] **F1. Nodes stay in sync.** Settings, state, and the data a node needs to take over stay the same on every node.
- [ ] **F2. One node is always primary.** The cluster always has one primary. A standby node does not serve as the dashboard until it is made primary.
- [ ] **F3. Roll or fail over.** Another node can become the primary, by a roll or because the primary is down. After that, the new primary is the dashboard.
- [ ] **F4. Sync status.** System shows which node is primary, and whether each node is in sync, behind, or offline.
- [ ] **F5. Add a node.** Adding a node joins that computer to the cluster. The new node then stays in sync and receives the backup copies the primary replicates.
- [ ] **F6. Remove a node.** Removing a node takes that computer out of the cluster. The remaining nodes stay in sync with the primary.
- [ ] **F7. Make this computer a node.** This computer joins the primary, then stays in sync and receives the backup copies the primary replicates.
- [ ] **F8. Leave.** A node that is not primary can leave the cluster. The primary stays until another node is made primary.

### Backup replication

- [ ] **F9. Backups go to the primary node.** Folder backups, joined-computer backups, virtual machine backups, container backups, and the system backup land on the primary.
- [ ] **F10. The primary replicates backups to every other node.** After a backup lands on the primary, the primary copies it to each other node, so every node keeps the same copies.
- [ ] **F11. The primary sends backups up to remotes.** The primary also sends those copies to NAS, Google Drive, Cloudflare R2, Backblaze B2, and any other configured remote.
- [ ] **F12. Replication status.** System shows whether every other node has the same backup copies, and whether each configured remote has them. A node’s machine page shows whether that node holds those copies.

## Already on the right page

These stay where they are.

- Device name, Wi-Fi, Tailscale: this node’s Network tab.
- Place and link speed: joined computer Manage, virtual machine Options, container Options.
- How often this machine is checked: that machine’s Summary.
- Virtual machine and container backup place, notes, copies, restore, delete: that guest’s Backups tab.
- Storage: this node’s Storage tab.
- Clip book: this node’s Clip book tab. The System row is a shortcut.
- Orchestrator: already opened from System.
- Files, apps, terminal, desktop, logs, services, operating system update: already on this node’s machine page.
- Add a node, remove a node, make this computer a node, and Leave: kept. They are feature changes F5–F8, because they join or leave a synced cluster.
