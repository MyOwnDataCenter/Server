# App LAN name

Date: 2026-12-27

## Intent

When an app is installed with Own address on the network, the owner chooses the `.local` name. That name is stored on the app and stays with it if the app moves.

Today the LAN name is made from the app id, so Home Assistant is `home-assistant.local`. The owner should be able to use `ha` instead.

## Goals

- App install with Own address on the network shows a name field, filled with today’s generated name.
- The owner can leave that name or type another, such as `ha`.
- The chosen name is saved on the app record and used as the compose hostname and the `.local` name on the app sheet.
- The name is refused when it matches the computer the app runs on, or another LAN app on that computer.
- A move keeps the saved name.
- The same rule applies on this server and on a joined computer.

## Non-goals

- No name field for VMs or containers. They already take a name at creation.
- No name field when Own address on the network is off.
- No later rename on the app sheet.
- No change to Open, which still uses this server’s host and port.
- No DNS server, port-less 80/443, or names list. PR 1335 stays open.
- Existing LAN apps keep the name made from the app id until they are installed again.

## Anti-goals

- A chosen name must not be the computer’s hostname.
- An install with the switch off must not store or publish a chosen LAN name.

## Approaches

- Keep generating the name from the app id. The owner cannot pick `ha`.
- Let the owner rename later on the app sheet. Useful, and outside this change.
- Ask for the name at install, only when Own address is on, and store it on the app. Chosen.

## What the owner sees

On app install, when Own address on the network is on:

- Label: Name on your network
- The field starts as the current generated name, such as `home-assistant`
- Hint: Other devices can open this name with `.local`

The app sheet LAN address row shows the saved name, such as `ha.local`.

## Behavior

- `apps.install` accepts `lanName` only when `lanIdentity` is true.
- The name is lowercased and kept to letters, digits, and hyphens, the same way app LAN hostnames are made today.
- An empty name uses the generated name from the app id.
- The stored value is the hostname without `.local`. The sheet still shows `name.local`.
- Compose hostname for the LAN service is the stored name.
- Joined-computer install forwards the same `lanName`.
- Move copies `lanName` with the rest of the app record.

## Constraints

- Work from fetched MyOwnDataCenter/server main in an isolated worktree.
- Do not edit `/home/joseph/code/omarchy-server` or `/home/joseph/.local/share/omarchy-server/app`.
- Do not deploy unless asked.
- Tests first. Targeted tests only.

## Calls made while writing this

- The field is prefilled with the generated name so a skipped edit keeps today’s name.
- Uniqueness is checked on the computer that will run the app.
- PR 1335 is commented, not closed.

## Left to the builder

- Exact field placement on the install page, as long as it appears only when the switch is on.
- How a joined computer reports a taken name, as long as the install is refused with a clear message.
