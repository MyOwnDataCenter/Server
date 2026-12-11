# My Own Data Center app

The app for computers connected to a My Own Data Center server. It puts an icon in the system
tray ("Connected to MODC · your server") and has a settings window to choose what the server may
do on this computer, pause the connection, open the server, and support the project.

It doesn't connect to anything itself. The connector (`connector/agent.py`, installed by the
command from Machines → Add a computer) does that, and keeps running without this app. The app
talks to it over `127.0.0.1` with the token the connector writes to `local.json` in its settings
folder, which only this user can read.

Built with [Tauri](https://tauri.app): about 10 MB, the system's own web view, and installers for
Windows (`.msi`, `.exe`), macOS (`.dmg`) and Linux (`.deb`, `.rpm`, AppImage). The "MODC app"
workflow builds them on every change here; download them from that run's artifacts. They're not
signed yet, so Windows and macOS warn before opening them.

```sh
npm install
npm run tauri dev     # run it here
npm run tauri build   # installers for this system
cd src-tauri && cargo test
```

On Linux the tray needs `libayatana-appindicator3` (Waybar, GNOME with the AppIndicator
extension, KDE).
