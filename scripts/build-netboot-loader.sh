#!/bin/sh
# Build the My Own Data Center network boot loader: a kernel and a start-up (initramfs) with the
# drivers and tools that netboot-loader/init uses. Run as root on Ubuntu (GitHub Actions does it
# for releases: .github/workflows/netboot-loader.yml).
#
#   sudo sh scripts/build-netboot-loader.sh OUT_DIR [ROOT]
#
# OUT_DIR gets vmlinuz, loader.img and SHA256SUMS. ROOT is an Ubuntu tree with the packages below
# already installed (made with debootstrap when it's left out).
set -eu
OUT="${1:?OUT_DIR}"
ROOT="${2:-}"
HERE="$(cd "$(dirname "$0")/.." && pwd)"
SUITE=noble
MIRROR=https://archive.ubuntu.com/ubuntu
PACKAGES=linux-image-generic,linux-firmware,busybox-static,nbd-client,qemu-utils,gdisk,cloud-guest-utils,e2fsprogs,xfsprogs,btrfs-progs,lvm2,cryptsetup-bin,efibootmgr,kexec-tools,kmod,util-linux,fdisk,dosfstools,zstd,cpio

WORK="$(mktemp -d /tmp/modc-loader.XXXXXX)"
trap 'rm -rf "$WORK"' EXIT
if [ -z "$ROOT" ]; then
	ROOT="$WORK/root"
	debootstrap --variant=minbase --components=main,universe --include="$PACKAGES" "$SUITE" "$ROOT" "$MIRROR"
	KV="$(ls "$ROOT/lib/modules" | sort -V | tail -n1)"
	chroot "$ROOT" apt-get install -y -q "linux-modules-extra-$KV" >/dev/null
fi
KV="$(ls "$ROOT/lib/modules" | sort -V | tail -n1)"
O="$WORK/initramfs"
mkdir -p "$O"/bin "$O"/sbin "$O"/etc "$O"/lib "$O"/lib64 "$O"/usr/bin "$O"/usr/sbin "$O"/mnt "$O"/proc "$O"/sys "$O"/dev "$O"/run "$O"/tmp

# A program and the shared libraries it loads, into the tree at $2.
copy_bin() {
	src="$1"; dest="$2"
	[ -e "$ROOT$src" ] || { echo "missing: $src" >&2; return 1; }
	mkdir -p "$dest$(dirname "$src")"
	# Replace busybox's link of the same name (cp would write through it into busybox).
	rm -f "$dest$src"
	cp -L "$ROOT$src" "$dest$src"
	chroot "$ROOT" ldd "$src" 2>/dev/null | awk '/=> \//{print $3} /^\t\/[^ ]+ \(/{print $1}' | while read -r lib; do
		[ -e "$dest$lib" ] && continue
		mkdir -p "$dest$(dirname "$lib")"
		cp -L "$ROOT$lib" "$dest$lib"
	done
}
busybox_into() {
	mkdir -p "$1/bin" "$1/sbin"
	cp "$ROOT/bin/busybox" "$1/bin/busybox"
	for a in $(chroot "$ROOT" /bin/busybox --list); do
		[ -e "$1/bin/$a" ] || ln -s busybox "$1/bin/$a"
	done
}

# ---- the loader -------------------------------------------------------------------------------------
busybox_into "$O"
for b in /usr/sbin/nbd-client /usr/bin/qemu-img /usr/sbin/sgdisk /usr/sbin/sfdisk /usr/sbin/blkid /usr/bin/lsblk /usr/bin/findmnt \
	/usr/bin/partx /usr/sbin/wipefs /usr/sbin/blkdiscard /usr/bin/flock /usr/sbin/e2fsck /usr/sbin/resize2fs /usr/sbin/xfs_growfs \
	/usr/bin/btrfs /usr/sbin/lvm /usr/sbin/cryptsetup /usr/bin/efibootmgr /usr/sbin/kexec /usr/bin/kmod /usr/bin/growpart \
	/usr/bin/stty /usr/bin/dd /usr/bin/dash /usr/bin/zstd; do
	copy_bin "$b" "$O"
done
# Their usual names, ahead of busybox's smaller versions.
# Their usual names. The scripts run in dash, so these are found on PATH before busybox's applets.
for n in modprobe depmod modinfo insmod lsmod rmmod; do ln -sf /usr/bin/kmod "$O/usr/sbin/$n"; done
for n in vgchange lvs pvresize lvextend vgscan pvs; do ln -sf lvm "$O/usr/sbin/$n"; done
mkdir -p "$O/etc/lvm" && printf 'devices {\n  obtain_device_list_from_udev = 0\n}\nactivation {\n  udev_sync = 0\n  udev_rules = 0\n}\n' > "$O/etc/lvm/lvm.conf"

# Drivers: everything but graphics, sound, wireless and other things a loader never needs.
M="$ROOT/lib/modules/$KV"
mkdir -p "$O/lib/modules/$KV"
cp "$M"/modules.order "$M"/modules.builtin "$M"/modules.builtin.modinfo "$O/lib/modules/$KV/"
(cd "$M" && find kernel -name '*.ko*' \
	! -path 'kernel/drivers/gpu/*' ! -path 'kernel/sound/*' ! -path 'kernel/drivers/media/*' \
	! -path 'kernel/drivers/net/wireless/*' ! -path 'kernel/net/wireless/*' ! -path 'kernel/net/mac80211/*' \
	! -path 'kernel/drivers/bluetooth/*' ! -path 'kernel/net/bluetooth/*' ! -path 'kernel/drivers/staging/*' \
	! -path 'kernel/drivers/infiniband/*' ! -path 'kernel/drivers/iio/*' ! -path 'kernel/drivers/hwmon/*' \
	! -path 'kernel/drivers/comedi/*' ! -path 'kernel/drivers/isdn/*' ! -path 'kernel/drivers/w1/*' \
	! -path 'kernel/drivers/net/can/*' ! -path 'kernel/drivers/input/joystick/*' ! -path 'kernel/drivers/input/touchscreen/*' \
	| cpio -pdm --quiet "$O/lib/modules/$KV")
# Drivers are kept uncompressed. Loaded in a batch at start (every driver this computer's hardware
# asks for), compressed ones were refused as "invalid module format", network cards included, so a
# computer whose card isn't built into the kernel got no network. loader.img is compressed whole.
find "$O/lib/modules/$KV" -name '*.ko.zst' -exec zstd -q -d --rm {} +
find "$O/lib/modules/$KV" -name '*.ko.xz' -exec xz -q -d {} +
mkdir -p "$ROOT/mnt/modc-o"
mount --bind "$O" "$ROOT/mnt/modc-o"
chroot "$ROOT" depmod -b /mnt/modc-o "$KV"
umount "$ROOT/mnt/modc-o"
# Firmware for wired network cards.
for f in rtl_nic bnx2 bnx2x tigon cxgb4 qlogic qed intel/ice intel/e100 liquidio; do
	[ -e "$ROOT/lib/firmware/$f" ] || continue
	mkdir -p "$O/lib/firmware/$(dirname "$f")"
	cp -a "$ROOT/lib/firmware/$f" "$O/lib/firmware/$(dirname "$f")/"
done

# ---- stage 2: the start-up made for an image's own kernel -------------------------------------------
S="$O/stage2"
mkdir -p "$S/etc" "$S/proc" "$S/sys" "$S/dev" "$S/run" "$S/newroot" "$S/lib/modules" "$S/usr/bin" "$S/usr/sbin"
busybox_into "$S"
for b in /usr/sbin/nbd-client /usr/bin/kmod /usr/sbin/lvm /usr/sbin/cryptsetup /usr/sbin/blkid /usr/bin/dash; do copy_bin "$b" "$S"; done
for n in modprobe insmod depmod; do ln -sf /usr/bin/kmod "$S/usr/sbin/$n"; done
ln -sf lvm "$S/usr/sbin/vgchange"
cp "$O/etc/lvm" -r "$S/etc/"
install -m 755 "$HERE/netboot-loader/stage2-init" "$S/init"
install -m 755 "$HERE/netboot-loader/dhcp" "$S/etc/modc-dhcp"

install -m 755 "$HERE/netboot-loader/init" "$O/init"
install -m 755 "$HERE/netboot-loader/dhcp" "$O/etc/modc-dhcp"
echo "modc-netboot-loader kernel $KV built $(date -u +%Y-%m-%d)" > "$O/etc/modc-loader-version"

mkdir -p "$OUT"
install -m 644 "$ROOT/boot/vmlinuz-$KV" "$OUT/vmlinuz"
(cd "$O" && find . | LC_ALL=C sort | cpio -o -H newc --quiet | zstd -q -19 -T0) > "$OUT/loader.img"
(cd "$OUT" && sha256sum vmlinuz loader.img > SHA256SUMS)
ls -la "$OUT"
