#!/usr/bin/env bash

set -euo pipefail

usage() {
	cat <<'EOF'
My Own Data Center connector installer

  connector/install.sh --server <https://...> --ca <fingerprint> --token <code> [--allow <list>] [--source <url>] [--dial <ip>] [--user-enroll-only]
  connector/install.sh --uninstall
  connector/install.sh -h|--help

Options:
  --server <url>        Server URL (https://...)
  --ca <fingerprint>    64-char hex SHA-256 fingerprint of the server CA
  --token <code>        One-time pairing token from Machines -> + -> Add a computer
  --allow <abilities>   Comma-separated abilities (terminal,desktop,manage,storage,backup,services,files,vms,containers)
  --source <url>        Base URL to download connector files from
  --dial <ip>           TCP address to use when the server name does not hairpin (passt)
  --user-enroll-only    Skip packages, the storage helper and linger (already installed)
  --uninstall           Remove the connector from this computer
  -h, --help            Show this help
EOF
}

need_value() {
	if [ "$2" -lt 2 ]; then
		printf 'Missing value for %s\n\n' "$1" >&2
		usage >&2
		exit 2
	fi
}

SOURCE="https://raw.githubusercontent.com/MyOwnDataCenter/server"
SERVER="" CA="" TOKEN="" ALLOW="" DIAL="" UNINSTALL=0 USER_ENROLL_ONLY=0
while [ $# -gt 0 ]; do
	case "$1" in
		--server) need_value "$1" "$#"; SERVER="$2"; shift 2 ;;
		--server=*) SERVER="${1#--server=}"; shift ;;
		--ca) need_value "$1" "$#"; CA="$2"; shift 2 ;;
		--ca=*) CA="${1#--ca=}"; shift ;;
		--token) need_value "$1" "$#"; TOKEN="$2"; shift 2 ;;
		--token=*) TOKEN="${1#--token=}"; shift ;;
		--allow) need_value "$1" "$#"; ALLOW="$2"; shift 2 ;;
		--allow=*) ALLOW="${1#--allow=}"; shift ;;
		--source) need_value "$1" "$#"; SOURCE="$2"; shift 2 ;;
		--source=*) SOURCE="${1#--source=}"; shift ;;
		--dial) need_value "$1" "$#"; DIAL="$2"; shift 2 ;;
		--dial=*) DIAL="${1#--dial=}"; shift ;;
		--user-enroll-only | --user-enroll-only=*) USER_ENROLL_ONLY=1; shift ;;
		--uninstall) UNINSTALL=1; shift ;;
		-h | --help) usage; exit 0 ;;
		*) printf 'Unknown option: %s\n\n' "$1" >&2; usage >&2; exit 2 ;;
	esac
done

say() { printf '\033[1;34m==>\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m!\033[0m %s\n' "$*" >&2; }
die() { printf '\033[1;31mError:\033[0m %s\n' "$*" >&2; exit 1; }
need_password() { printf '\033[1;31mError:\033[0m %s\n' "$*" >&2; exit 4; }
# curl | bash has no TTY on stdin; the person still has one on stderr. qemu-ga has neither.
noninteractive() {
	[ -n "${OMARCHY_CONNECTOR_NONINTERACTIVE:-}" ] || [ "$USER_ENROLL_ONLY" = 1 ] || { [ ! -t 0 ] && [ ! -t 2 ]; }
}
as_root() {
	if noninteractive; then
		sudo -n "$@"
	else
		sudo "$@"
	fi
}

PY="python3"
python_ok() {

	local py="${PY:-python3}"
	"$py" -c 'import ast,sys; ast.parse(open(sys.argv[1]).read())' "$1"
}

DIR="${XDG_DATA_HOME:-$HOME/.local/share}/omarchy-connector"
CONF="${XDG_CONFIG_HOME:-$HOME/.config}/omarchy-connector"
UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
UNIT="$UNIT_DIR/omarchy-connector.service"

MAC=0
case "$(uname -s)" in
	Linux) ;;
	Darwin) MAC=1 ;;
	*) die "The connector is for Linux and macOS (Windows has its own command)." ;;
esac

in_lxc() {
	if [ -S /dev/incus/sock ] || [ -S /dev/lxd/sock ]; then
		return 0
	fi
	if [ -r /proc/1/environ ] && tr '\0' '\n' < /proc/1/environ | grep -qx 'container=lxc'; then
		return 0
	fi
	return 1
}
if [ "$(id -u)" -eq 0 ]; then
	in_lxc || die "Run this as your normal user, not with sudo (the connector works as you)."
	USER=root
	HOME="${HOME:-/root}"
	export USER HOME
fi
OPENRC=0
SYSV=0
if [ "$MAC" != 1 ]; then
	if command -v systemctl >/dev/null; then
		:
	elif command -v rc-service >/dev/null || command -v openrc >/dev/null; then
		OPENRC=1

	elif { command -v service >/dev/null || [ -x /usr/sbin/service ] || [ -x /sbin/service ]; } && [ -d /etc/init.d ]; then
		SYSV=1
		PATH="$PATH:/usr/sbin:/sbin"
		export PATH
	else
		die "systemd, OpenRC, or SysV init is required."
	fi
fi
PLIST="$HOME/Library/LaunchAgents/org.myowndatacenter.connector.plist"

remove_data_dir() {
	local item kept=""
	for item in "$DIR"/* "$DIR"/.[!.]*; do
		[ -e "$item" ] || [ -L "$item" ] || continue
		case "${item##*/}" in
			vms | vm-images | apps) kept="$kept${kept:+, }${item##*/}" ;;
			*) rm -rf "$item" ;;
		esac
	done
	if [ -n "$kept" ]; then
		say "Kept your virtual machines and apps ($kept) in $DIR. Delete that folder yourself when you no longer need them."
	else
		rmdir "$DIR" 2>/dev/null || true
	fi
}

if [ "$MAC" = 1 ] && [ "$UNINSTALL" = 1 ]; then
	say "Removing the connector"
	launchctl bootout "gui/$(id -u)/org.myowndatacenter.connector" 2>/dev/null || true
	rm -f "$PLIST"
	had_screen=0
	[ -s "$DIR/mac-screen-password" ] && had_screen=1
	remove_data_dir
	rm -rf "$CONF" "${XDG_CACHE_HOME:-$HOME/.cache}/omarchy-connector"
	if [ "$had_screen" = 1 ]; then
		say "Screen Sharing is still on with the connector's password. If you don't use it otherwise, turn it off in System Settings › General › Sharing."
	fi
	say "If you allowed its desktop, you can also remove it (its Python) from System Settings › Privacy & Security › Screen Recording and Accessibility."
	say "Done. If this computer is still listed in Machines, remove it there too: open it, then Manage → Remove this computer."
	exit 0
fi

if [ "$UNINSTALL" = 1 ]; then
	say "Removing the connector"
	if [ "$OPENRC" = 1 ]; then
		rc-service omarchy-connector stop 2>/dev/null || true
		rc-update del omarchy-connector default 2>/dev/null || true
	elif [ "$SYSV" = 1 ]; then
		service omarchy-connector stop 2>/dev/null || true
		update-rc.d omarchy-connector remove 2>/dev/null || true
		rm -f /etc/init.d/omarchy-connector
	else
		systemctl --user disable --now omarchy-connector.service 2>/dev/null || true
		rm -f "$UNIT"
		systemctl --user daemon-reload 2>/dev/null || true
	fi
	remove_data_dir
	rm -rf "$CONF" "${XDG_CACHE_HOME:-$HOME/.cache}/omarchy-connector"
	if [ "$OPENRC" = 1 ]; then
		if ! sudo rm -f /etc/init.d/omarchy-connector /usr/local/libexec/omarchy-connector/helper.py /etc/sudoers.d/omarchy-connector /etc/udev/rules.d/69-omarchy-connector-sleep.rules; then
			warn "The helper, its sudoers rule, the init script and the sleep udev rule could not be removed. Run this yourself:"
			printf '  sudo rm -f /etc/init.d/omarchy-connector /usr/local/libexec/omarchy-connector/helper.py /etc/sudoers.d/omarchy-connector /etc/udev/rules.d/69-omarchy-connector-sleep.rules\n' >&2
			exit 1
		fi
	elif ! sudo rm -f /usr/local/libexec/omarchy-connector/helper.py /etc/sudoers.d/omarchy-connector /etc/udev/rules.d/69-omarchy-connector-sleep.rules; then
		warn "The helper, its sudoers rule and the sleep udev rule could not be removed. Run this yourself:"
		printf '  sudo rm -f /usr/local/libexec/omarchy-connector/helper.py /etc/sudoers.d/omarchy-connector /etc/udev/rules.d/69-omarchy-connector-sleep.rules\n' >&2
		printf '  sudo udevadm control --reload\n' >&2
		exit 1
	fi
	sudo udevadm control --reload >/dev/null 2>&1 || true
	say "Done. If this computer is still listed in Machines, remove it there too: open it, then Manage → Remove this computer."
	exit 0
fi

[ -n "$SERVER" ] && [ -n "$CA" ] && [ -n "$TOKEN" ] || die "Use the command from your server: in Machines, tap + and choose Add a computer."
case "$SERVER" in https://*) ;; *) die "The server address must start with https://" ;; esac
valid_ipv4() {
	local o
	case "$1" in
		*.*.*.*) ;;
		*) return 1 ;;
	esac
	local IFS=.
	# shellcheck disable=SC2086
	set -- $1
	[ "$#" -eq 4 ] || return 1
	for o in "$@"; do
		case "$o" in
			''|*[!0-9]*|0[0-9]*) return 1 ;;
		esac
		[ "$o" -le 255 ] || return 1
	done
}
if [ -n "$DIAL" ] && ! valid_ipv4 "$DIAL"; then
	die "The dial address is not valid"
fi
server_curl() {
	if [ -n "$DIAL" ]; then
		local rest="${SERVER#https://}"
		rest="${rest%/}"
		local host="${rest%:*}"
		local port="${rest##*:}"
		if [ "$port" = "$rest" ]; then
			port=443
		fi
		curl --connect-to "${host}:${port}:${DIAL}:${port}" "$@"
	else
		curl "$@"
	fi
}
[[ "$CA" =~ ^[0-9a-f]{64}$ ]] || die "That command looks cut off (the server fingerprint is missing). Copy it again."
[[ "$ALLOW" =~ ^[a-z,]*$ ]] || die "Bad --allow list"

if [ "$MAC" = 1 ]; then
	keep=""
	for a in ${ALLOW//,/ }; do case "$a" in terminal | files | manage | desktop) keep="$keep${keep:+,}$a" ;; esac; done
	ALLOW="$keep"
fi
has() { [[ ",$ALLOW," == *",$1,"* ]]; }

if [ "$MAC" = 1 ]; then

	py_ssl_ok() {
		[ -n "$1" ] && [ -x "$1" ] || return 1
		"$1" -c 'import ssl, sys
v = ssl.OPENSSL_VERSION
bad = False
if v.startswith("LibreSSL"):
    parts = v.split()
    ver = tuple(int(x) for x in parts[1].split(".")[:2]) if len(parts) > 1 and parts[1].replace(".", "").isdigit() else (0, 0)
    bad = ver < (3, 5)
sys.exit(sys.version_info < (3, 8) or bad)' 2>/dev/null
	}
	find_mac_python() {
		local cand prefix=""
		if py_ssl_ok "$DIR/python/bin/python3"; then printf '%s' "$DIR/python/bin/python3"; return 0; fi
		cand=$(command -v python3 2>/dev/null || true)
		if py_ssl_ok "$cand"; then printf '%s' "$cand"; return 0; fi
		if command -v brew >/dev/null; then
			prefix=$(brew --prefix 2>/dev/null || true)
		fi
		local dirs=()
		[ -n "$prefix" ] && dirs+=("$prefix")
		dirs+=(/opt/homebrew /usr/local)
		for d in "${dirs[@]}"; do
			for cand in "$d/bin/python3" "$d/opt/python/libexec/bin/python3" "$d"/bin/python3.* "$d"/opt/python@*/libexec/bin/python3; do
				case "$cand" in *-config) continue ;; esac
				if py_ssl_ok "$cand"; then printf '%s' "$cand"; return 0; fi
			done
		done
		for cand in /Library/Frameworks/Python.framework/Versions/Current/bin/python3 /Library/Frameworks/Python.framework/Versions/3.*/bin/python3; do
			if py_ssl_ok "$cand"; then printf '%s' "$cand"; return 0; fi
		done
		return 1
	}
	# Apple's own python3 can't check this server's certificate (see py_ssl_ok). A Mac with nothing
	# better gets its own Python, in the connector's folder: no password, nothing system-wide, and
	# uninstalling removes it. python-build-standalone 20261215, CPython 3.12.16, pinned by SHA-256
	# (from pbs-installer 2026.12.15, generated from that release's SHA256SUMS).
	bundled_python() {
		local url sum tmp got
		case "$(uname -m)" in
			arm64) url=https://github.com/astral-sh/python-build-standalone/releases/download/20261215/cpython-3.12.16%2B20261215-aarch64-apple-darwin-install_only_stripped.tar.gz
				sum=608715a9847420a9928bdf8d2fb8138b85fdd688880a5f957c25513160597255 ;;
			x86_64) url=https://github.com/astral-sh/python-build-standalone/releases/download/20261215/cpython-3.12.16%2B20261215-x86_64-apple-darwin-install_only_stripped.tar.gz
				sum=c6383b7e07bfda82bde259e716b1a66b57e794601bc883c4a60a14d5685fa995 ;;
			*) return 1 ;;
		esac
		say "Getting Python for the connector (once, about 20 MB, no password needed)" >&2
		tmp=$(mktemp -d) || return 1
		if ! curl -fsSL --proto '=https' --tlsv1.2 "$url" -o "$tmp/python.tar.gz"; then
			rm -rf "$tmp"
			warn "Couldn't download Python from github.com."
			return 1
		fi
		got=$(shasum -a 256 "$tmp/python.tar.gz" | awk '{print $1}')
		if [ "$got" != "$sum" ]; then
			rm -rf "$tmp"
			warn "The Python download didn't match its checksum, so it wasn't used."
			return 1
		fi
		mkdir -p "$DIR" && rm -rf "$DIR/python.new" && mkdir -p "$DIR/python.new" || return 1
		if ! tar -xzf "$tmp/python.tar.gz" -C "$DIR/python.new" --strip-components 1 || ! py_ssl_ok "$DIR/python.new/bin/python3"; then
			rm -rf "$tmp" "$DIR/python.new"
			warn "The downloaded Python didn't run."
			return 1
		fi
		rm -rf "$tmp" "$DIR/python" && mv "$DIR/python.new" "$DIR/python" || return 1
		printf '%s' "$DIR/python/bin/python3"
	}
	PY=""
	if has desktop; then
		# What you allow for the desktop (Screen Recording, Accessibility) belongs to the Python that runs
		# the connector. Its own Python keeps that to the connector: a shared one would pass it on to every
		# script run with it.
		if py_ssl_ok "$DIR/python/bin/python3"; then PY="$DIR/python/bin/python3"; else PY=$(bundled_python) || { PY=""; tried_own=1; }; fi
		[ -n "$PY" ] || warn "The connector couldn't get its own Python, so the desktop uses this Mac's: what you allow for it, every script run with that Python gets too."
	fi
	if [ -z "$PY" ] && ! PY=$(find_mac_python) && { [ "${tried_own:-0}" = 1 ] || ! PY=$(bundled_python); }; then
		if command -v brew >/dev/null; then
			say "Installing Python (Homebrew)"
			brew install python >/dev/null || die "Couldn't install Python. Run: brew install python"
			PY=$(find_mac_python) || die "Homebrew Python was installed, but no OpenSSL-backed Python 3.8+ was found."
		else
			die "Couldn't get a Python for the connector (Apple's own python3 can't check this server's certificate). Check this Mac can reach github.com and run this again, or install Python from python.org or Homebrew (brew install python)."
		fi
	fi
	if has terminal && ! command -v tmux >/dev/null && command -v brew >/dev/null; then
		brew install tmux >/dev/null || warn "Couldn't install tmux (the terminal works without it)."
	fi
fi

pm=""
[ "$MAC" = 1 ] && pm=mac
for p in apt-get dnf pacman zypper apk; do [ "$MAC" = 1 ] && break; command -v "$p" >/dev/null && { pm="$p"; break; }; done
pkgs=()
command -v python3 >/dev/null || case "$pm" in pacman) pkgs+=(python) ;; *) pkgs+=(python3) ;; esac
has manage && ! command -v git >/dev/null && pkgs+=(git)

has terminal && ! command -v tmux >/dev/null && pkgs+=(tmux)
if has desktop && [ "$MAC" != 1 ]; then
	command -v x11vnc >/dev/null || pkgs+=(x11vnc)
	command -v wayvnc >/dev/null || pkgs+=(wayvnc)
fi

sbin() { PATH="$PATH:/usr/local/sbin:/usr/sbin:/sbin" command -v "$1" >/dev/null; }
if has storage; then
	sbin smartctl || pkgs+=(smartmontools)
	sbin mkfs.ext4 || pkgs+=(e2fsprogs)
	sbin mkfs.exfat || pkgs+=(exfatprogs)
	sbin mkfs.btrfs || pkgs+=(btrfs-progs)
	sbin hdparm || pkgs+=(hdparm)
fi

if has vms; then
	arch=$(uname -m)
	case "$pm" in
		pacman)
			case "$arch" in
				aarch64 | arm64)
					vm_fw=edk2-aarch64
					pacman -Si "$vm_fw" >/dev/null 2>&1 || pacman -Qi "$vm_fw" >/dev/null 2>&1 || vm_fw=qemu-system-arm-firmware
					pkgs+=(qemu-base qemu-system-aarch64 "$vm_fw" libvirt passt libisoburn)
					;;
				*)
					pkgs+=(qemu-base edk2-ovmf libvirt passt libisoburn)
					;;
			esac
			;;
		apt-get)
			case "$arch" in
				aarch64 | arm64)
					pkgs+=(qemu-system-arm qemu-utils libvirt-clients libvirt-daemon passt xorriso qemu-efi-aarch64)
					;;
				*)
					pkgs+=(qemu-system-x86 qemu-utils libvirt-clients libvirt-daemon passt xorriso ovmf)
					;;
			esac
			;;
		dnf)
			pkgs+=(qemu-kvm qemu-img libvirt-client libvirt-daemon passt xorriso edk2-ovmf)
			;;
		zypper)
			pkgs+=(qemu-x86 qemu-tools libvirt-client libvirt-daemon passt xorriso qemu-ovmf-x86_64)
			;;
		apk)
			case "$arch" in
				aarch64 | arm64) pkgs+=(qemu-system-aarch64 qemu-img libvirt libvirt-client passt xorriso qemu-efi-aarch64) ;;
				*) pkgs+=(qemu-system-x86_64 qemu-img libvirt libvirt-client passt xorriso ovmf) ;;
			esac
			;;
		mac) ;;
		*)
			[ "$USER_ENROLL_ONLY" = 1 ] || warn "Install QEMU and libvirt yourself (no package manager found that I know)"
			;;
	esac
fi
if [ "$USER_ENROLL_ONLY" != 1 ] && [ ${#pkgs[@]} -gt 0 ]; then
	say "Installing ${pkgs[*]} (sudo needed)"

	pac_refreshed=""
	pac_refresh() {
		[ -n "$pac_refreshed" ] && return "$pac_refreshed"
		if command -v omarchy >/dev/null; then
			say "Updating Omarchy first (omarchy update), so its package lists are current. This can take a while."
			if omarchy update -y; then pac_refreshed=0; else pac_refreshed=1; fi
		else
			say "Refreshing the package lists and updating this computer first (pacman -Syu)"
			if as_root pacman -Syu --noconfirm >/dev/null; then pac_refreshed=0; else pac_refreshed=1; fi
		fi
		return "$pac_refreshed"
	}

	for p in "${pkgs[@]}"; do
		case "$pm" in
			apt-get) as_root apt-get install -y "$p" >/dev/null || warn "Couldn't install $p" ;;
			dnf) as_root dnf install -y "$p" >/dev/null || warn "Couldn't install $p" ;;
			pacman)

				if command -v omarchy >/dev/null; then
					if ls /var/lib/pacman/sync/*.db >/dev/null 2>&1 && omarchy pkg add "$p"; then :
					elif pac_refresh && omarchy pkg add "$p"; then :
					else warn "Couldn't install $p. Run omarchy update on this computer, then run this command again."
					fi
				elif ls /var/lib/pacman/sync/*.db >/dev/null 2>&1 && as_root pacman -S --needed --noconfirm "$p" >/dev/null; then :
				elif pac_refresh && as_root pacman -S --needed --noconfirm "$p" >/dev/null; then :
				else warn "Couldn't install $p"
				fi
				;;
			zypper) as_root zypper --non-interactive install "$p" >/dev/null || warn "Couldn't install $p" ;;
			apk) as_root apk add --no-cache "$p" >/dev/null || warn "Couldn't install $p" ;;
			mac) ;;
			*) warn "Install $p yourself (no package manager found that I know)" ;;
		esac
	done
fi
command -v "$PY" >/dev/null || die "Python 3 is needed. Install it, then run this again."

mkdir -p "$DIR" "$CONF"
chmod 700 "$CONF"
say "Checking your server ($SERVER)"
tmp=$(mktemp)
trap 'rm -f "$tmp"' EXIT
server_curl -fsSk --max-time 20 "${SERVER%/}/api/tls/ca.crt" -o "$tmp" || die "Couldn't reach $SERVER. Is this computer on the same network (or tailnet) as the server?"
got=$("$PY" -c 'import ssl,sys,hashlib; print(hashlib.sha256(ssl.PEM_cert_to_DER_cert(open(sys.argv[1]).read())).hexdigest())' "$tmp") || die "The server didn't send a certificate."
[ "$got" = "$CA" ] || die "That isn't your server (its certificate doesn't match the fingerprint in the command). Nothing was installed."
install -m 600 "$tmp" "$CONF/server-ca.crt"

connector_url() {
	local name="$1"
	local base="${SOURCE%/}"
	case "$base" in
		*/api/connector) printf '%s/%s' "$base" "$name" ;;
		*) printf '%s/main/connector/%s' "$base" "$name" ;;
	esac
}
fetch_connector() {
	local url="$1" dest="$2"

	case "$url" in
		"$SERVER"*) server_curl -fsSL --cacert "$CONF/server-ca.crt" --max-time 60 "$url" -o "$dest" ;;
		*) curl -fsSL --max-time 60 "$url" -o "$dest" ;;
	esac
}

say "Downloading the connector"
fetch_connector "$(connector_url agent.py)" "$DIR/agent.py.new" || die "Couldn't download the connector."
python_ok "$DIR/agent.py.new" || die "The downloaded connector didn't check out."
mv "$DIR/agent.py.new" "$DIR/agent.py"
chmod 700 "$DIR/agent.py"

if { has storage || { has containers && [ "$MAC" != 1 ]; }; } && [ "$USER_ENROLL_ONLY" != 1 ]; then
	say "Installing the storage helper"
	fetch_connector "$(connector_url helper.py)" "$tmp.helper.py" || die "Couldn't download the storage helper."
	python_ok "$tmp.helper.py" || die "The downloaded storage helper didn't check out."
	as_root install -D -m 755 "$tmp.helper.py" /usr/local/libexec/omarchy-connector/helper.py || need_password "This computer needs a password to finish installing."
	rm -f "$tmp.helper.py"
	as_root tee /etc/sudoers.d/omarchy-connector >/dev/null <<EOF || need_password "This computer needs a password to finish installing."
${USER} ALL=(root) NOPASSWD: /usr/local/libexec/omarchy-connector/helper.py
EOF
	as_root chmod 440 /etc/sudoers.d/omarchy-connector || need_password "This computer needs a password to finish installing."
fi

if has vms && [ "$USER_ENROLL_ONLY" != 1 ] && [ "$MAC" != 1 ]; then
	say "Installing the virtual machine helper"
	fetch_connector "$(connector_url vm-helper.py)" "$tmp.vm-helper.py" || die "Couldn't download the virtual machine helper."
	python_ok "$tmp.vm-helper.py" || die "The downloaded virtual machine helper didn't check out."
	install -m 700 "$tmp.vm-helper.py" "$DIR/vm-helper.py"
	rm -f "$tmp.vm-helper.py"
	fetch_connector "$(connector_url virtio-multi-output)" "$tmp.virtio-multi-output" || die "Couldn't download the monitor helper."
	python_ok "$tmp.virtio-multi-output" || die "The downloaded monitor helper didn't check out."
	install -m 700 "$tmp.virtio-multi-output" "$DIR/virtio-multi-output"
	rm -f "$tmp.virtio-multi-output"
fi

if has containers && [ "$USER_ENROLL_ONLY" != 1 ] && [ "$MAC" != 1 ] && [ "$OPENRC" != 1 ]; then
	say "Installing the container helper"
	fetch_connector "$(connector_url lxc-helper.py)" "$tmp.lxc-helper.py" || die "Couldn't download the container helper."
	python_ok "$tmp.lxc-helper.py" || die "The downloaded container helper didn't check out."
	install -m 700 "$tmp.lxc-helper.py" "$DIR/lxc-helper.py"
	rm -f "$tmp.lxc-helper.py"
fi

if [ "$MAC" != 1 ] && [ "$OPENRC" != 1 ] && [ "$SYSV" != 1 ] && [ "$USER_ENROLL_ONLY" != 1 ]; then
	if ! loginctl show-user "$USER" -p Linger 2>/dev/null | grep -q 'Linger=yes'; then
		if noninteractive; then
			sudo -n loginctl enable-linger "$USER" || need_password "This computer needs a password to finish installing."
		else
			sudo loginctl enable-linger "$USER" 2>/dev/null || true
		fi
	fi
fi

if [ "$MAC" != 1 ] && [ "$USER_ENROLL_ONLY" != 1 ]; then
	REG="${XDG_CONFIG_HOME:-$HOME/.config}/containers/registries.conf"
	if [ ! -f "$REG" ]; then
		mkdir -p "${REG%/*}"
		printf 'unqualified-search-registries = ["docker.io"]\n' >"$REG"
	fi
fi

say "Joining your server"
if [ -n "$DIAL" ]; then
	export OMARCHY_SERVER_DIAL="$DIAL"
fi
name=$("$PY" "$DIR/agent.py" enroll "$SERVER" "$TOKEN" "$ALLOW") || die "Joining didn't work (see above)."

# The Mac's desktop: the connector copies the screen and moves the mouse itself, with Apple's own
# frameworks, and sends it only over its connection to your server. Nothing on this Mac is opened to the
# network, so Screen Sharing isn't needed. macOS lets only you allow it, in Privacy & Security, so this
# shows the steps. The connector itself asks macOS (it adds it to both lists) when it starts.
mac_desktop_steps() {
	local who real place
	place=$("$PY" "$DIR/agent.py" mac-python 2>/dev/null) || place=""
	who=$(printf '%s\n' "$place" | sed -n 1p)
	real=$(printf '%s\n' "$place" | sed -n 2p)
	[ -n "$who" ] || who=python3
	say "One more step for the desktop: allow the connector in two places on this Mac."
	printf '   macOS lists it as \033[1m%s\033[0m. It may also ask you itself, now or when you first open the desktop.\n' "$who"
	printf '   1. System Settings › Privacy & Security › Screen Recording: turn on %s.\n' "$who"
	printf '   2. System Settings › Privacy & Security › Accessibility: turn on %s, for the mouse and keyboard.\n' "$who"
	[ -n "$real" ] && printf '   Not in a list after a few seconds? Add it with + (press ⌘⇧G and paste): %s\n' "$real"
	printf '   On but the desktop still asks? Select it, remove it with −, and add it again.\n'
	open "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture" 2>/dev/null || true
	printf '   On macOS 15 and later, macOS asks now and then whether to keep allowing it. Answer that at the Mac.\n'
	printf '   Screen Sharing isn’t needed: nothing on this Mac is opened to your network. Keep it only to reach the lock or login screen remotely.\n'
	if [ -s "$DIR/mac-screen-password" ]; then
		printf '   Screen Sharing was set up for the desktop before. Once this works, you can turn it off in System Settings › General › Sharing.\n'
	fi
	printf '   Your server shows the desktop as soon as both are on. Run this command again any time to see these steps.\n'
}

if [ "$MAC" = 1 ]; then

	xml() { "$PY" -c 'import sys, xml.sax.saxutils as x; print(x.escape(sys.argv[1]))' "$1"; }
	py=$(xml "$(command -v "$PY")")
	dir_xml=$(xml "$DIR")
	# The desktop runs from the connector: launchd throttles a Background job, which would slow the screen.
	ptype=Background
	if has desktop; then ptype=Standard; fi
	mkdir -p "$(dirname "$PLIST")" "$DIR/log"
	cat >"$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key><string>org.myowndatacenter.connector</string>
	<key>ProgramArguments</key><array><string>$py</string><string>$dir_xml/agent.py</string></array>
	<key>EnvironmentVariables</key><dict><key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string></dict>
	<key>RunAtLoad</key><true/>
	<key>KeepAlive</key><true/>
	<key>ThrottleInterval</key><integer>5</integer>
	<key>ProcessType</key><string>$ptype</string>
	<key>StandardErrorPath</key><string>$dir_xml/log/connector.log</string>
</dict>
</plist>
EOF
	launchctl bootout "gui/$(id -u)/org.myowndatacenter.connector" 2>/dev/null || true
	launchctl bootstrap "gui/$(id -u)" "$PLIST" || die "Couldn't start the connector (launchctl)."
	if has desktop; then mac_desktop_steps; fi
	say "Done. \"$name\" is now in your server's Machines."
	exit 0
fi
if [ "$OPENRC" = 1 ]; then
	if [ "$USER_ENROLL_ONLY" != 1 ]; then
		as_root tee /etc/init.d/omarchy-connector >/dev/null <<EOF || need_password "This computer needs a password to finish installing."
#!/sbin/openrc-run
name="omarchy-connector"
command="/usr/bin/env"
command_args="python3 $DIR/agent.py"
command_user="$USER"
supervisor=supervise-daemon
respawn_delay=5
pidfile="/run/omarchy-connector.pid"
start_pre() {
  uid=\$(id -u $USER)
  mkdir -p "/run/user/\$uid"
  chown $USER "/run/user/\$uid"
}
EOF
		as_root chmod +x /etc/init.d/omarchy-connector || need_password "This computer needs a password to finish installing."
		as_root rc-update add omarchy-connector default || need_password "This computer needs a password to finish installing."
		as_root rc-service omarchy-connector start || die "Couldn't start the connector (OpenRC)."
	fi
	say "Done. \"$name\" is now in your server's Machines."
	exit 0
fi
if [ "$SYSV" = 1 ]; then
	if [ "$USER_ENROLL_ONLY" != 1 ]; then
		as_root tee /etc/init.d/omarchy-connector >/dev/null <<EOF || need_password "This computer needs a password to finish installing."
#!/bin/sh
### BEGIN INIT INFO
# Provides:          omarchy-connector
# Required-Start:    \$network \$remote_fs
# Required-Stop:     \$network \$remote_fs
# Default-Start:     2 3 4 5
# Default-Stop:      0 1 6
# Short-Description: MODC connector
### END INIT INFO
USER=$USER
DIR=$DIR
PIDFILE=/run/omarchy-connector.pid
case "\$1" in
start)
  uid=\$(id -u "\$USER")
  mkdir -p "/run/user/\$uid"
  chown "\$USER" "/run/user/\$uid"
  start-stop-daemon --start --oknodo --background --make-pidfile --pidfile "\$PIDFILE" --chuid "\$USER" --exec /usr/bin/python3 -- "\$DIR/agent.py"
  ;;
stop)
  start-stop-daemon --stop --oknodo --pidfile "\$PIDFILE" --retry 5
  rm -f "\$PIDFILE"
  ;;
restart) "\$0" stop; "\$0" start ;;
esac
exit 0
EOF
		as_root chmod 0755 /etc/init.d/omarchy-connector || need_password "This computer needs a password to finish installing."
		as_root update-rc.d omarchy-connector defaults || need_password "This computer needs a password to finish installing."
		as_root service omarchy-connector restart || die "Couldn't start the connector (SysV)."
	fi
	say "Done. \"$name\" is now in your server's Machines."
	exit 0
fi

nnp=""
has storage || nnp="NoNewPrivileges=yes"
mkdir -p "$UNIT_DIR"
cat >"$UNIT" <<EOF
[Unit]
Description=MODC connector (local swarm)
After=network-online.target
Wants=network-online.target

[Service]
ExecStart=/usr/bin/env python3 $DIR/agent.py
Restart=always
RestartSec=5
# qemu, passt, and containers stay in this cgroup. Kill only this process so they survive a restart.
KillMode=process
$nnp

[Install]
WantedBy=default.target
EOF
systemctl --user daemon-reload
systemctl --user enable --now omarchy-connector.service
systemctl --user restart omarchy-connector.service

if loginctl show-user "$USER" -p Linger 2>/dev/null | grep -q 'Linger=yes'; then
	say "It starts when this computer starts, and keeps running while you're signed out or the screen is locked."
else
	warn "It only runs while you're signed in, and stops when you sign out. To keep it running from startup, run: sudo loginctl enable-linger $USER"
fi

say "Done. \"$name\" is now in your server's Machines."
