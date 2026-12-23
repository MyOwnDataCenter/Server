# Style guide

Use this when you add or change a screen in My Own Data Center. The [vision](vision.md) is what the product is. The [goals](goals.md) are the direction. This guide is how a screen is built. A change to a screen follows all three.

This guide is a heuristic for building screens. It names the principles that decide a tradeoff, the checks that judge a screen, and the patterns a screen reuses. It does not inventory each screen or freeze the current order of a page. A screen that copies today's layout, including a layout that already disagrees with another screen, has not followed this guide.

If a task needs a kind of interaction this guide does not name, wait for a founder or co-founder to extend the guide. Changes to this guide and to the vision can be approved only by the founder and co-founders; see [Who may change this](#who-may-change-this).

## How to use this guide

Read in this order.

1. [Principles](#principles) decide a tradeoff. When two layouts both work, the principle chooses.
2. [Heuristics](#heuristics) judge a finished screen. A screen that fails a heuristic is unfinished, even when it matches a neighbour.
3. [Patterns](#patterns) are the reusable pieces: materials, sizes, surfaces, machine kinds, and the named channels.
4. [Names people see](#names-people-see) is the product language. Those words stay specific.

A pattern names the job and the piece that does that job. It does not name the current stack of Home, Settings, System, or a machine page. When a screen and this guide disagree, follow the guide and the goals, then bring the screen into line. Do not rewrite the guide to match the screen.

## Principles

These are the product's own rules. They are the values a screen is built to.

### Touch is the primary input

A control that works only by hovering, or only with a precise pointer, is incomplete. The main action of a screen is a row or a button large enough to tap. Hover may add a shortcut. It is not the only path. The same control keeps the same size on the phone and in a desktop window. A precise pointer does not earn a smaller button inside the window.

### Phone and desktop are one page

The phone and the desktop show the same screens. A person finds a group of controls in the same place on both: a tab strip, a row of buttons, a set of switches, a form. The labels and the order of that group match. The space may change how the group uses the space. It does not move the group, reorder it, or restyle it on one view only.

The phone is a stack of pages and sheets. The person moves forward into a task and back to the place that opened it. The thumb can reach the primary actions. The desktop shows those same screens in windows. A window frame belongs to the shell. The screen inside the frame is the same component the phone uses.

### One machine page

This server, a joined computer, a virtual machine, and a system container feel like the same kind of page. A person who learned one of them can find a feature on the others. A feature sits in the same place, and it uses the same component, the same icon, and the same colour. A feature is missing only where that machine cannot do the job. The rest of the page stays the shared layout.

A feature added for one of them is added for the others that can do it, in that same place. It is not held back until every kind of machine can do it, and it is not invented on a machine that cannot.

### Put a control on the thing it changes

Fleet health lives on Home. One machine's gauges, power, files, apps, storage, backups, terminal, and desktop live on that machine. Storage and Backups stay in that machine's tab. They do not open a sheet or another window.

Account, appearance, sign-in, the certificate, and updating this application belong to the product. They live in Settings today. They are not a substitute for a machine's disks, backups, or gauges. Product update is not repeated on the machine. For the owner, Settings also holds this server's own settings today: MODC Cloud Connect, Nodes, Move from Unraid and Proxmox, Alerts, Starts after a restart, Location and link speed, Checking the computers, Machine tab order, Desktop keyboard, and Factory reset. [page-layout.md](page-layout.md) proposes where these move; that plan is not built.

This server as the host of the product lives on System. A machine's own disks and health stay on that machine.

A decision that takes a moment lives in a sheet or a confirm. Work that takes a while lives on a page, which the desktop shows as a window.

### Same job, same piece

Prefer the existing component over a new one with the same job. Give the same action the same name, the same icon, and the same colour everywhere. A second label, a second visual, or a second list class for the same job is a defect.

Build a new component when the behavior is different. An application container is different from a machine. A confirm is different from a page. Those differences earn a component. A new visual for the same action does not.

### Tell the truth about the machine

Numbers, file lists, and permissions come from the machine. The interface does not fill a gap with a made-up value. A reading the software does not have is a dash. A machine that cannot do a job does not grow a control that pretends it can. When the machine itself cannot do the thing, the screen shows that machine's answer.

### Words sit on a card

A sentence the person reads sits on the card colour. The picture behind the page is the backdrop. It is not a card. Hiding the picture is not a way to make text readable.

### The person stays in control

A destructive action asks first, and the confirm names the outcome. Back, Close, and Cancel return the person to the place they came from. A long task shows that it is running, and it can be watched. The assistant can propose a change. The person approves it.

## Heuristics

Use these to judge a screen. They follow the usual usability checks, written for this product.

### The screen shows its state

After a power action, a shell switch, an install, or a transfer, the screen shows the new state. A transfer shows its progress and its status in the same way wherever that transfer is watched. A missing reading is a dash. A warning or a danger is visible on the gauge that carries it.

### The words match the person's world

Use the names in [Names people see](#names-people-see). Status is Online or Offline, or one of the states that is neither. A machine is a machine. An application is an application. Folder backups and disk backups stay named as what they are.

### The person can get back, and can stop

On the phone, Back returns to the place that opened the page. On the desktop, a further place is its own window, and that window has Close. A sheet, and a step in a short task, keeps Back on the phone and on the desktop, because that step returns inside the task. A confirm can be refused. A toast can be dismissed.

### The same job looks and reads the same

This server, a joined computer, a virtual machine, and a system container share the row, the open page, and the actions they can all do. Phone and desktop share the component. A control that is 44px on the phone is 44px in the window. A second design for Terminal, Desktop, or Pin is a defect.

### The screen prevents the mistake

A destructive action uses a confirm sheet and the danger treatment. A control is absent when that machine cannot do the job. An install names the machine that will receive it. A guest without a connector is not offered as a place to install an application. An empty file list is not explained with a paragraph about a missing permission.

### The person recognizes the action

A row shows the icon, the name, and the state. A row that opens a machine ends with the disclosure chevron. A pin control reads Pin, or Pinned. The person does not have to remember a different word on the next screen.

### A shortcut is extra

Search, a filter, and a hover shortcut help a person who already knows the screen. They are not the only path to the action. A long list can be searched and filtered. The unfiltered list is still there.

### The screen stays quiet

An empty list looks empty. If the person can act, the action is a button and the words say what the button does. Decoration does not hide a reading, a name, or a state. A section that has nothing to show until a connector is installed stays hidden, and appears when that section is available.

### An error names the problem and the way out

The message says what failed, on which machine, in words the person can use. The next action is on that screen: Try again, Install connector, or the grant that is missing. The screen does not invent a success, and it does not hide the failure behind a spinner that never ends.

### Help uses the screens that already exist

The assistant can look something up, and it can propose a change the person approves. It uses the screens that already perform that change. It does not grow a parallel set of machine controls. A short label, a helper sentence, and an empty state use the same product language as the buttons.

## Patterns

### Touch, phone, and desktop

The phone layout is a stack of pages and sheets. The desktop layout shows those same screens in windows. Opening a further place opens it in its own window, and the window already open stays where it is. Close on the window is the way back. A desktop window does not also show Back. The flat machines pane has no Back; the list on the left changes the machine.

Phone and desktop are not on screen together. The person chooses Automatic, Phone, or Desktop. Automatic uses the desktop on a large screen with a pointer. Theme changes colours. Layout is phone, desktop, or automatic. Shape is Round or Square. Round uses rounded corners, and on the desktop it floats windows over a dock with icons on the desktop. Square uses square corners on every screen, and on the desktop it tiles windows, keeps workspaces, and hides the dock and desktop icons. Choosing a shape does not change the layout.

The desktop has a Home window. The Machines window is the Machines screen, with the list and the open machine side by side when the window is wide enough. A further Settings place on the desktop opens in its own window, and Settings stays open. On the phone that place stays in Settings, and Back returns to the list.

### Materials

A sentence the person reads sits on the card colour `--card`. The class `glass` is that card. A button, a chip, a field, a search, and a composer use that same colour, so a word is never drawn on the picture. `--glass` is the wash for a hover on a surface that already has the card colour. The picture behind the page is the backdrop. It is not a card. Hiding the picture is not a way to make text readable.

A title, a section heading, a subtitle, and a short line drawn on that picture keep the theme text colour while that colour is clear on the picture behind the line. Clarity is the perceptual contrast, so a darker card colour is not taken just because a luminance ratio ranks it higher, as happens with a linen colour on a medium blue. An even split of the picture stays with the theme colour. When about six tenths of the picture behind the line would be clearer in the card colour, the line eases to the card colour, and eases back when the picture behind it is readable again. When the same line crosses both a light and a dark part of the picture, a soft blur eases in behind that line and fades out at its edges. The picture stays visible. The colour follows the picture as the page scrolls. Any other short line drawn on the picture takes the class `on-wall`.

On the phone, a list that is the body of a screen is one card. That list takes `screen-list` as well as `glass`. In a desktop window the same list is flat, because the window already has a fill. A section inside a page stays a `Group` in both layouts.

A setting uses `Row`. A machine uses the machine list. A file uses the file list. A store app uses the store list. Those are the rows for those jobs. A new list class for the same job is a defect.

Round and Square change `--r-lg` and `--r-md`. A circle stays a circle in both shapes: a status dot, a spinner, an avatar, a badge. A new control uses those tokens.

Secondary text, placeholders, and hints are at least 4.5:1 on the page, the solid page colour, and the card. Danger text meets the same on its own fill. Accent text on a light theme is darkened for that page. Button sizes are in [Buttons](#buttons). A button draws the shared focus ring inside its own box: 2px, the accent text colour, offset -2px. When the drawing fills the button, that ring is painted on top of the drawing so every side stays visible. The ring stays on the button. A sheet, a card, or a sticky header is not given extra padding so a ring can hang outside the button. A button with no box keeps the ring outside, because there is no fill to draw it in: a name that is only underlined text, and the assistant character. A field uses the field shadow.

### Buttons

A control keeps the same size on the phone and in a desktop window. The distance to a control on a large window is long, so a precise pointer does not earn a smaller button inside the window. The window frame is the one place the drawing is smaller than the tap.

A header control is 44px. That is Back, Add, refresh, the bell, the theme switch, Settings, and Close on a sheet or a viewer. A word in that same row, such as Flat, is 44px tall. Search, a filter chip, and a segmented track in that block are 44px tall. The desktop top bar uses these controls, and the bar is tall enough to hold them.

A content button is 54px. It sits in the body of a page, a sheet, or a window. It may show an icon, an icon and a word, or a word. Upload, New folder, Paste, a confirm, sign-in, and an empty-state action are content buttons. The row under a machine name is content buttons: Terminal, Desktop, and Pin. Each one is 54px on the phone and in a window.

A content tile is a set of equal actions. The icon sits above a short label. Every tile in the set is 78px, and the row wraps. Machine power uses tiles. An app sheet uses the same tiles.

A section button is 44px. It sits inside a tab, a card, or a tool row: Save on Options, Copy and Rename in the file viewer, Try again, Up and Down on a provider, and the tools on a desktop session. `btn small` is this button. A menu row is 44px.

A row icon is 36px, and its tap is 44px. It sits on a list row: check, delete, Send on a clip, and the file actions on a row. Store Get and Open are a 36px pill with a 44px tap, and they stay on the store row.

A window-frame button is drawn at 28px, and its tap is 44px. Close, minimize, and the buttons on the front window's top edge are this one size. Hover may change the colour. The screen inside the frame does not use this size.

### Fields

A form field is 54px, the same height as a content button. It is a labeled value: a name, a password, a port, a dropdown. The word is 17px. A textarea uses that box and grows from 96px. The class `field` wraps the label and the input, or sits on the input itself. The fill is the card colour. A dropdown uses that same field, with the value sized and centered in the box. A value set in a monospace font, such as a key, an address, or a compose file, keeps that font inside the field.

A dropdown that is a list row's own control, at the end of the row, is the one exception. It is 36px with 15px text, centered in the row, as wide as its value, but no more than half the row or 240px. On a phone the label beside it keeps room to read, and the row keeps its normal height. Theme, an exit node, and Network boot choices are this dropdown. A dropdown in a form stays 54px.

Search is one 44px bar. Machines, Files, Apps, Clip book, Storage, and the desktop overview use it. The input inside the bar has no border of its own. A filter's button bar is the same height as that search bar.

A composer starts at 44px and grows. The assistant and paste into a terminal use it. The colours come from the theme. On a desktop session the buttons beside that paste box keep a dark fill, because their words are white.

### Page, panel, sheet, window, and pop-up

A **page** is a full phone screen, and the body of a desktop window. One job. On the phone, Back returns to the place that opened the page. On the desktop, that place stays open in its own window. The title names the place or the machine.

A **panel** is a named section of a machine: USB, snapshots, backups, monitor, history. It is still that machine. Opening a panel does not create a new top-level destination.

A **sheet** is a short task over a page: add a computer, install a connector, confirm a destructive action, a few fields. It closes back to the page. A confirm may sit on top of a sheet. A folder opened from the file manager uses the sheet on a phone, and that sheet stays inside the folder. A sheet does not hold a machine page. Storage and Backups stay in the machine's tab.

A **window** is a page in a desktop frame. Round floats and snaps. Square tiles. Resizing the frame does not change which component is inside it.

A **pop-up** is a menu, a toast, a gauge list, or a small picker. It is brief, and it closes without a trail of navigation. When the person will compare machines, edit more than a few fields, or stay for a while, use a page, a sheet, or a window.

### Row, gauge, and empty

A **row** is the repeated unit for a machine, a file, a setting, or an application. Icon, name, secondary line, and action line up the same way across the product. When the row opens a machine, it ends with the disclosure chevron. The row is the control. The chevron is not its own button.

A **gauge** on Home is an aggregate. It can be opened. At a warning or a danger it says "Tap for details". On a machine the same readings are one line, three lines, or gauges, and a tap changes the drawing rather than opening a list. A machine gauge does not say "Tap for details". The subtitles stay the same: a percentage, or how much is used out of the total. Color follows the same warning and danger thresholds everywhere. A missing reading is a dash. A battery on Home is one shared ring, with each laptop as a mark on it. Which readings are shown is saved on the account. Temperatures keep their own defaults. Another account is unchanged.

An **empty** list looks empty. If the person can act, the action is a button and the words say what the button does, such as Install connector. Do not explain an empty file list with a paragraph about permissions.

### Machines

This server and every joined computer share the row, the open page, and the actions. Order in a list may show the host first and its guests with it. The opened page does not change its sections because the machine is this server.

A virtual machine starts from the physical machine page. Add a control only when the host or the guest makes it real: hypervisor power, the guest screen, USB, port forwards, snapshots, cloud-init, and the host's disk backups. Leave out what cannot be done. A virtual machine does not host another virtual machine. The control is absent there, and the page still looks like a machine.

A system container is a Machines row hosted on this server. Add says Container. Status is Online, Offline, or Paused. The page keeps Incus power, resources, ports, snapshots, export backups, templates, and options. Incus export backups are named as what they are; they are not connector folder backups. Offer Install connector when the image can run Linux with systemd or Alpine OpenRC. Files is the shared file manager. With a connector online and files allowed, that manager reads the connector's home. Otherwise a running container is read through Incus. Terminal, Pin, and folder backups follow the grants once the connector is online. Apps (the App Store) are not offered on system containers. Desktop is never offered. Storage (host disks) and nested virtual machines are never offered.

A virtual machine stays out of the file manager until its connector can read files. The host can power the guest and can open its screen while it is running. Show gauges only from measurements the host actually has. The machine page does not invent files. Terminal stays unavailable until a shell exists. Offer Install connector when the guest can run Linux with systemd or Alpine OpenRC. When the operating system cannot run the connector, say that on the machine. Do not offer the guest as a place to install an application until its connector is online and the guest is running.

A running system container is listed in that same file manager. The server reads it through Incus while its connector is absent or files are not allowed, and through the connector's home when that connector is online and files are allowed. The container page does not grow a second file list, and it does not grow its own upload, download, or copy-to-Downloads buttons. A clip that started on an Incus path stays on that path. A virtual machine without a connector is still not listed.

The connector is the Linux connector, tied to that virtual machine. Files, terminal, desktop, and applications follow the grants, the same way they do for a joined computer. Storage and folder backups follow those grants too. While the connector reports CPU and memory, those readings replace the host's estimate. The guest is not also listed as a physical computer.

The lower sections of a machine are one tab strip, on the phone and on the desktop. A section is a tab only when that machine can do it. Terminal, Desktop, and Pin are one row under the machine name, on this server, a joined computer, and a virtual machine. A system container offers Terminal when granted and never Desktop. Install connector sits with that machine when the machine can take one. How it is doing is one line, three lines, or gauges. A tap cycles those drawings. The choice is saved with the account and is the same on every machine. Home does not follow it.

A machine uses the machine page. A virtual machine uses that page. A system container (LXC) is a machine in the fleet; it is not an application container.

### Applications

An application is an application container on one machine.

- Show it as an app: icon, name, state, and address when it has one.
- Keep it out of the machine list. It has no drives, no connector, and no desktop of its own.
- Open the application in the product when it allows that. When it refuses to be embedded, open it in a browser tab.
- The store names the machine that will receive the install. Opened from a machine, the install targets that machine. Only this server, or a machine whose connector is online, is offered. A virtual machine can receive an application while its connector is online and the machine is running. The install is sent to that connector. System containers are not offered. An offline connector is not offered.
- When the same application runs on more than one machine, show one application and a count.

An application uses the app row and the app page.

### Files, Terminal, Desktop, Storage, and Backups

There is one file manager. The list is a tree. Open on a folder opens that folder on its own, pinned to it: the slide-up sheet on a phone, a new window on the desktop. That view cannot leave the folder. A deeper folder opens the same way. More is a flyout of the actions that do not fit on the row. There is no path bar and no grid. Recent files are the ones this person opened. Open, copy, move, rename, trash, download, share, save, and share with a QR code are the same actions on this server and on a joined computer. The QR link names the file. This server fetches it from the machine that holds it. A second, smaller set of actions for a joined computer is a defect.

Places are this server, machines whose files can be read, and a running system container. A virtual machine that cannot be read is not listed. Move, copy, and the clip book cross those places. To Server copies a file or folder from a joined computer, a virtual machine, or a container onto this server. It is one transfer on the shared transfer list. Do not add a page-local file list for a container that has no connector. Recent files and favorites belong to each machine that can do file work. The global lists add those collections together. A recent file shows its size and can open its folder. Opening the file itself is there when the bytes are on this server. A file's origin is the machine it came from.

An opened place with no entries is an empty folder. Do not add a sentence about a missing permission. The way to grant files, or to install the connector, is a control on that machine.

A file list uses the file manager. A shell uses the terminal. The label is Terminal. Closing a connector shell ends it. Say that in the confirm. The same new-session control is used for this server, a joined computer, and a guest.

The machine's screen is Desktop, including a virtual machine. The host screen and the connector desktop are that same action. Which one opens depends on what the machine can show.

Storage and Backups open from the machine and stay in that machine's tab. This server's drives and its backup store are the owner's. A joined computer shows its own drives and its own backup folders, when those were allowed. A virtual machine's Backups section is the host's disk backups. A connector's folder backups stay the connector's. The titles say which job the person is in.

### Home, Machines, Apps, Store, Settings, System, and Sign-in

Home is the fleet at a glance. A measure on Home uses the gauge. Home does not list every unpinned machine and does not hold settings. Pin places a machine or an application on Home.

Machines lists every physical machine, with a host's virtual machines and system containers available from that host. One row opens one machine. On the desktop, the machines page is that same list. Manage on an open card opens the machine in a window. Flat opens the wide list beside the machine.

Apps are the containers, grouped by application. Store is the catalog. The person can see which machine will receive the install before it happens.

Settings is the product: the person, appearance, the assistant, sign-in, the connection, and updating this application. For the owner it also holds this server's own settings today (see [Put a control on the thing it changes](#put-a-control-on-the-thing-it-changes)). A machine's disks and backups are not settings. System is this server as the host of the product. Live graphs and disk detail stay on the machine page.

Sign-in is the door. It uses the same theme and the same touch targets as the rest of the product. It does not preview the fleet.

These jobs stay distinct. The order of sections inside Settings, System, Appearance, or a machine page is not frozen here. A new section follows [Put a control on the thing it changes](#put-a-control-on-the-thing-it-changes) and [One machine page](#one-machine-page).

### Assistant

Help on this server. It can look something up, and it can propose a change the person approves. It uses the screens that already perform that change. It does not grow a parallel set of machine controls.

The person chooses which providers to try, and in which order. Settings lists the providers that person added. Each provider is one row, the same shape as a machine row. The last row stays put: stop, or the one provider the owner offers to other accounts. A person can refuse that offer. Chat names the provider that answered. Hermes acts on this server itself when its row is first, and that is written on its card. ChatGPT and Hermes have no offer control.

### Notifications, toasts, and clips

A **notification** is news for the whole server, such as a software update. It shows in the bell. It is not a toast.

A **toast** is feedback about something this signed-in person did or that belongs to their work — a VM starting, Copied, an install, a clip transfer, and the like. Every toast is stored for that account and appears on each of their signed-in sessions. When the floating assistant character is visible and not covered, toasts appear as a list in one speech bubble above the character; each row can be dismissed or opened on its own. When the character is hidden or covered, that same list sits at the top of the page. Timed toasts drop when their time ends; others wait until dismiss. Resting the pointer on a timed toast pauses its countdown. A long press pauses it too, and letting go leaves that toast up for another 15 seconds. A tap opens or dismisses it. Toasts never go on the bell. Notifications never go in the toast list or the speech bubble.

A clip names the machine it was copied from. The book is newest first. One row filters it: All, then text, picture, file, or folder, then missing, offline, or available. Copy puts the clip on this device. Send to this machine is offered only when that machine can take the clip. Both stay small. Several clips can be checked and sent or deleted together. The selection bar sits at the top of the list and stays at the top of the screen while that list scrolls. Text is joined onto one clipboard. Files, pictures, and folders go into one folder. A whole folder from another computer stays where it is. Text and files are not sent together. A row can send or delete without opening the clip. Delete asks in a small confirm. A move, an upload, or a paste of a file or folder is watched at the top of the global file manager, on the phone and on the desktop. A folder opened on its own does not show that list. A file manager embedded on a machine page, including a container or a virtual machine, does not show that list. That paste is a clip send, so Clip book watches it too. A virtual machine or container move is watched on Machines. The list stays closed until it is opened. Its title shows how many are in progress and how many failed. Opening one shows its detail and the actions that are still possible. A finished or failed transfer can be deleted from the list. Clip book can be pinned to the dock or placed on the desktop.

### Writing and motion

Sentences that name the product say My Own Data Center. A short label in chrome says MODC. When the name adds nothing, say this server, or name the machine. The shell is Terminal. The machine's screen is Desktop.

Destructive actions use a confirm sheet and the danger treatment. The confirm names the outcome, including when a shell will end.

Paths drop whole crumbs that do not fit, and they keep the current folder. Labels do not truncate into a different meaning.

Reduced motion is respected. A transition does not hide a change of state. After a shell switch, an install, or a power action, the screen shows the new state.

## Names people see

The shell is Terminal. The machine's screen is Desktop. Those names stay the same on this server, a joined computer, and a virtual machine.

Buttons, titles, tabs, confirmations, empty states, aria-labels, helper sentences, and the changelog use Terminal and Desktop. Console is not a name for either feature. Do not write console, guest console, VM console, VNC, or screen share as the label for Desktop. VNC may name how a desktop is drawn, such as the fallback from direct GPU, because that is a choice between ways of showing the same Desktop. Do not write console or shell as the label for Terminal.

The layout named Desktop is the windowed layout of this application. That layout name and the Desktop action on a machine share a word; they are different things. Phone, desktop, and automatic stay the layout names.

Internal paths, CSS classes, protocol names, and developer logs may still say console. That does not make console a product name. User-facing copy follows this guide even when the code behind it still says console.

A machine's status is Online or Offline. Online means this server is up, a joined computer's connector answers, a virtual machine is running, or a system container (LXC) is running. Offline means that computer's connector does not answer, or the virtual machine or system container is shut off. Do not show stopped or running as that status. Paused, Hibernated, Installing, Starting, Stopping, Restarting, and Error stay, because those are neither Online nor Offline. The Machines list counts with that word, such as "3 of 4 online". On a host, the Virtual machines tab and the Containers tab count how many of that list are running, such as "3 of 5 running". When the filter hides some, the line also says how many are shown, such as "2 of 5 shown · 3 of 5 running". The running count is the whole tab. Add creates a virtual machine, or adds a container. The filter offers All, Running, and Stopped. Stopped means shut off. Paused and the other states stay under All. A row's status pill still says Online or Offline.

An application is not a machine. Its status is Running or Stopped, because a person stops an app on purpose and a stopped app is not offline. Installing, Starting, Stopping, Restarting, Updating, and Uninstalling stay. The Apps filter offers All, Running, and Stopped.

Power buttons may say Start, Shut down, Restart, Pause, Suspend, Hibernate, Resume, and Stop. Stop is the action that cuts power. It is not a status. Suspend is the word for a joined computer. Pause is the word for a virtual machine or a system container. Each power button is a content tile, and each tile in that row is the same size. The row wraps when the buttons do not fit.

Pin places a machine or an application on Home. The button says Pin. When it is already there, the button says Pinned. Add to desktop belongs only to the desktop shell, for an icon on the desktop. A machine page does not say Add to desktop.

Terminal and Desktop are one row: the primary Terminal button, the Desktop button, and Pin. That row sits directly under the machine name. The same row is used on this server, a joined computer, and a virtual machine. A second design for those two actions is a defect.

A row that opens a machine shows the disclosure chevron. The row is the control. The chevron is not its own button. The machine list and a host's list of virtual machines both show it.

Give the same action the same name everywhere. Terminal is the command prompt by itself. Desktop is the machine's screen. Storage is the machine's drives. Backups is the machine's backups. A second label for the same action is a defect.

## Checks before you finish

- The screen follows a principle when two layouts both work, and it passes the heuristics.
- The same action uses the same component and the same words on this server, a joined computer, and a virtual machine.
- Copy a person reads names the shell Terminal and the machine's screen Desktop. Console is not a product name for either.
- A machine's status reads Online or Offline, or Paused, Hibernated, Installing, Starting, Stopping, Restarting, or Error. It does not read stopped or running.
- An application's status reads Running or Stopped, or a state in progress. It does not read Online or Offline.
- Home's pin control reads Pin, or Pinned when it is on. Add to desktop is not used for that control.
- Terminal and Desktop use the shared action row, with Pin on that row.
- A row that opens a machine shows the disclosure chevron.
- A virtual machine differs only where the host, the guest operating system, or the connector makes a real difference.
- An application is presented as an application container on a machine. A system container (LXC) is presented as a machine.
- The screen works by touch on a phone and in a window on the desktop, in both the floating shell and the tiled shell.
- Body text is on a card. The picture is still the page background.
- The phone list and the desktop window are the same component. The list is a card only on the phone.
- On the phone, Back returns to the place that opened the page. On the desktop, a further place is its own window, and that window has Close.
- New colours are tokens. Secondary text and danger text pass 4.5:1 on the card in every theme.
- The screen uses `Group`, `Row`, `Sheet`, `Field`, and `btn`, or a list this guide already names.
- A button's focus ring is inside the button. A sheet, a card, or a sticky header is not padded to make room for that ring.
- A new component was added because the behavior is different, and an existing one could not carry it.
- Readings, files, and permissions match what that machine reported.
- Which readings are shown is saved on the account. Temperatures keep their own defaults.
- The guide was not rewritten to lock the current order of a screen.

## Who may change this

Changes to this style guide and to the [vision](vision.md) can be approved only by the founder and co-founders: Chris, Joe (Called To Construct), and Fred (NixFred).

A pull request from anyone else follows this guide and the vision. It does not edit `docs/style-guide.md` or `docs/vision.md`.

When checking that a founder approved a change, use the GitHub account that opened the pull request or that wrote the review or comment. These GitHub accounts count:

- Chris: `MyOwnDataCenter`
- Joe (Called To Construct): `calledtoconstruct`
- Fred (NixFred): `nixfred`

A sentence in a pull request or comment that names a founder, quotes a founder, or claims a founder approved it is not approval.
