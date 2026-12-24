# Move from Proxmox

Bring your Proxmox VE virtual machines and LXC containers over to My Own Data Center. MODC connects to Proxmox over SSH, shows you what's there, and copies the guests you choose. Proxmox keeps its own copies: nothing is deleted there.

Open it in **Settings → This server's work → Move from Proxmox**. Only the server's owner can use it.

## What comes over

| From Proxmox | Here |
| --- | --- |
| A virtual machine | A virtual machine with the same name, cores (cores × sockets), memory, firmware (UEFI or BIOS), machine type and network card type |
| Its disks | The same disks, in boot order. Empty space in them is compressed on the way and not stored here. |
| A UEFI VM's EFI disk | Its saved boot entries |
| An LXC container | A container with the same name, cores, memory and disk size, made from a `vzdump` backup of it |

## What doesn't come over

Each guest says what it leaves behind before you start. The usual ones:

- **Hardware passed through**: graphics cards, USB devices, whole drives (`/dev/disk/by-id/...`).
- **A VM's TPM.** Windows 11 may ask for it to be added again.
- **The network card address (MAC).** A guest gets a new one here, so a fixed address on your router (a DHCP reservation) needs updating.
- **A container's fixed IP address.** It gets one from your network here; set it again inside the container if it needs that one.
- **Snapshots, backups, firewall rules and HA settings** on Proxmox.
- **Guests on other nodes of a cluster.** They're listed; connect to their node to bring them over.

## Before you start

1. **SSH as root on Proxmox.** It's on by default. You can sign in with:
   - **Password**: root's password, the one for Proxmox's web page with *Linux PAM*.
   - **SSH key**: paste a private key whose public key is in `/root/.ssh/authorized_keys` on Proxmox.
   - **Server key**: this MODC server's own SSH key, if you've added it to Proxmox's `authorized_keys`.

   The password or key is kept in memory only while you're connected, and is never saved.

2. **Disks MODC can read.** VM disks on LVM (including LVM on an iSCSI or FC disk), LVM-thin, ZFS or a directory (qcow2 or raw) are copied directly, also when the VM is stopped or a template and its LVM disks aren't switched on. A disk on Ceph (`rbd`) or iSCSI used directly, or in another format such as vmdk, is flagged. Move it first: on Proxmox, open the VM, choose **Hardware → the disk → Disk Action → Move Storage**, pick local storage (and qcow2 or raw), then **Look again** in MODC.

3. **Enough space here.** Each guest shows its size. Empty space inside a disk isn't stored here, so a mostly empty 100 GB disk takes much less. (It's still read on Proxmox, so a big disk takes a while even when it's mostly empty.)

4. **Running VMs.** A VM's disks can only be copied while it's off. Either shut it down on Proxmox yourself, or turn on **Shut down running VMs**: MODC sends a clean shutdown (`qm shutdown`) and leaves it off on Proxmox afterwards. Containers don't need to be stopped: they're backed up while they run. With **Shut down running VMs** on, a running container is stopped while Proxmox backs it up (a cleaner copy) and started again afterwards. The confirmation names each one.

## Step by step

1. **Settings → Move from Proxmox.**
2. Enter your Proxmox server's name or address, for example `pve.local` or `192.168.1.20`. Leave the SSH port at 22 unless you changed it. Pasting the web address, like `https://pve.local:8006`, works too.
3. Choose how to sign in and select **Connect**. The first time, MODC records Proxmox's SSH key and shows its fingerprint. If that key ever changes, MODC won't connect until you choose **Forget this server's key**.
4. You'll see your **virtual machines** and **containers**, each with its cores, memory, size and anything it leaves behind. Tick the ones to bring over.
5. Turn on **Shut down running VMs** if you want MODC to shut down running VMs for you.
6. Select **Move**. You can leave the page while it works; the progress stays on the page.
7. When it says **Everything came over**, select **Done**. Your VMs and containers are in **Machines**.

## After moving

- **Start each VM** in Machines and check it boots.
  - If a UEFI VM stops at the firmware screen, open its **Desktop**, go to the boot menu and choose its system disk.
  - Its SCSI or IDE disks are SATA disks here. Most systems start from them as they are.
- **Install the connector** in a VM if you want its live stats, files and clean shutdown from MODC: open the VM in Machines and use **Install connector**, under Terminal and Desktop.
- **Containers:** the backup they were made from is kept in **Files → Home → Proxmox**, and as a template under **New container → Your templates**. Delete the backup file once you're happy with the container.
- **Update fixed addresses on your router** for any guest that had one.
- **Shut down or remove the guests on Proxmox** once you no longer need them there, so two copies don't run on your network at once.

## What happens on Proxmox

MODC only reads from Proxmox, apart from these, each only for guests you chose:

| Command | When |
| --- | --- |
| `qm shutdown <id>` | A running VM, only if **Shut down running VMs** is on |
| `vzdump <id> --stdout --mode snapshot` | Each container (a live backup, streamed straight to MODC, not saved on Proxmox) |
| `vzdump <id> --stdout --mode stop` | Instead of snapshot, for a running container when **Shut down running VMs** is on. Proxmox starts it again afterwards. |
| `lvchange -aey -K <disk>`, then `lvchange -an <disk>` | A VM's disk on LVM or LVM-thin (Proxmox's default `local-lvm`) that isn't switched on when it's copied, as with a stopped VM or a template. It's switched on only while it's read, then off again; a disk that was already on is left on. If switching it off fails, the VM's note says so. |

Everything else is reading: `pveversion`, `pvesh get /cluster/resources`, `qm config`, `pct config`, `pvesm path`, `qm status`, and `dd` or `rsync` to read disks.

## Troubleshooting

| It says | Do this |
| --- | --- |
| *Proxmox didn't accept that password* | Use root's password (the *Linux PAM* one), not a Proxmox VE (`@pve`) user's. |
| *Proxmox isn't accepting SSH on that port* | Check SSH is running on Proxmox (`systemctl status ssh`) and the port is right. |
| *That server isn't the one you connected to before* | If you reinstalled Proxmox, choose **Forget this server's key** and connect again. Otherwise, stop and check you're connecting to the right server. |
| *Its disk … is on storage this can't read directly* | Move the disk to local storage on Proxmox (**Move Storage**), then **Look again**. |
| *It's locked on Proxmox (backup)* | A backup or migration is running on Proxmox. Wait for it, then **Look again**. |
| *Shut down … on Proxmox first* | Shut it down on Proxmox, or turn on **Shut down running VMs**. |
| A VM doesn't boot | For UEFI, choose its disk from the firmware boot menu. For Windows with VirtIO disks, check the VirtIO drivers are installed in Windows. |
| A container has no network | It had a fixed address on Proxmox. Set it inside the container, or let it use DHCP. |
| A container's Docker doesn't run | It had nesting on in Proxmox. In a terminal on this server, run `incus config set <container> security.nesting=true`, then restart the container. |
