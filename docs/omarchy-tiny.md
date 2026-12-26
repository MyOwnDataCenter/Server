# Tiny desktop

Tiny is Omarchy's low-memory desktop: Hyprland without the bar, notifications, plugins or animations. It suits a server, where that memory is better spent on apps and machines.

Tiny is not in a released Omarchy yet (4.6.3 doesn't have it). It is in Omarchy's development builds. Until your Omarchy has it, My Own Data Center doesn't show the setting.

## Turn it on or off

Settings › This server's work › **Tiny desktop**. Only the owner sees it. The server restarts, and it warns first if it wouldn't come back by itself, as with any restart.

In a terminal, `omarchy system tiny on` and `omarchy system tiny off` do the same. The setting follows what Omarchy says, so it shows changes made there too.

## Your homelab in the launcher

In Tiny, Super+Space opens Omarchy's launcher. While the server runs Tiny, My Own Data Center adds to it:

- each app, virtual machine, container and joined computer, by name
- its own pages: MODC Machines, MODC Files, MODC App Store and so on

Type a name and press Enter to open it in the server's browser. A machine opens its page, where you start, stop and manage it. An app opens in a window on the desktop layout, and its page on the phone layout. Type `modc` or `homelab` to see everything My Own Data Center added. Sign in as usual: the launcher only opens pages and never changes anything by itself.

A new app or machine shows up shortly after you add it, and in 5 minutes at most. The entries are in `~/.local/share/applications/modc-homelab`; the server rewrites that folder and removes it when it no longer runs Tiny.

The same links work in a terminal, on any desktop:

```
modc open machines
modc open app nextcloud
```

## What is different in Tiny

| | In Tiny |
| --- | --- |
| Omarchy plugins | Can't be installed or opened. The ones you have stay on the disk |
| Apps that need X11 | Don't open on the server's desktop. Wayland apps do |
| Locking the screen | Omarchy signs you out, because Tiny has no lock screen |
| Wi-Fi and Bluetooth | Set up from a terminal on the server: `nmtui`, `omarchy bluetooth start` |

## Tiny is not Omarchy Server

Omarchy also has a plan for a server edition with no desktop at all. That is separate, and this page doesn't cover it.
