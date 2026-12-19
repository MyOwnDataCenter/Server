# Intel Optane persistent memory support

My Own Data Center now recognises Intel Optane persistent memory (PMem) and Intel Optane SSDs automatically. A PMem module appears in Settings - Storage as a normal drive with its real name, serial and health, ready to format, mount or pool like any other disk.

## What you see

An Intel Optane PMem 200 series module (256 GB, id `8089-a2-2214-00005529`) is reported as:

```
name   pmem0
model  Intel Optane DC persistent memory 200 Series
serial 8089-a2-2214-00005529
kind   pmem
health ok, 41 C, 100% spares
```

Without ndctl (or on a machine where the module id cannot be read), the same drive still appears, as `Intel Optane persistent memory`. Intel Optane SSDs get their product name too: a model string `INTEL SSDPE21K375GA` shows as `Intel Optane SSD DC P4800X`.

## How recognition works

- `lsblk` reports a PMem namespace as a plain `pmemN` disk with no model or serial, so it used to look like an unnamed SSD.
- The server asks the root helper for `ndctl list -DRNH` (modules, regions, namespaces, health). The helper is the only part that runs as root, and it takes no arguments.
- Each `/dev/pmemN` is mapped to its region and then to its module. The module id `8089-a2-...` is the Intel Optane PMem 200 series; other `8089-...` ids are earlier Optane PMem. Unreadable ids keep the generic name.
- Health comes from the module itself (`ndctl -H`): health state, media temperature, spares and life used.
- `Storage.tsx` shows a new drive kind `pmem` ("Optane PMem") with a 85 C hot threshold (the module throttles at 82 C media temperature).
- Formatting and mounting work as usual. ext4 and XFS filesystems on a pmem drive are mounted with the `dax` option, so reads and writes go straight to the media, no page cache.
- `install.sh` now installs `ndctl` with the other storage tools.
- The desktop connector's root helper (`connector/helper.py`) has the same support.

Optane SSD model strings are mapped with a small table (`SSDPE21K` = P4800X, `SSDPF21Q` = P5800X, `SSDPED1D` = 900P, `SSDPE21D` = 905P); every other model string is left alone.

## Verification

Unit tests cover the whole path, including a fixture captured from a real four-module Optane PMem 200 system (`test/fixtures/pmem-200.json`): the 200 series label, the generic fallback without ndctl, health mapping, formatting, and the dax mount option.

It was also run for real on a Proxmox host with four 256 GB Optane PMem 200 modules (Ice Lake Xeon Gold 5318Y, DDR4-3200): MODC 0.9.147 ran in a VM whose `/dev/pmem0` was a 128 GiB device backed by one of the modules, and reported it correctly over `storage.disks`:

```json
{
  "path": "/dev/pmem0",
  "name": "pmem0",
  "model": "Intel Optane persistent memory",
  "size": 137438953472,
  "kind": "pmem",
  "role": "blank"
}
```

Formatting it through `storage.format`, mounting through `storage.mount` (which added `dax=always`), and unmounting through `storage.unmount` all worked.

It was also run on the host itself, where the module is real: the backend reported the drive as

```json
{
  "name": "pmem0",
  "model": "Intel Optane DC persistent memory 200 Series",
  "serial": "8089-a2-2214-00005529",
  "kind": "pmem",
  "size": 267409948672,
  "mounted": true,
  "health": {"passed": true, "temperature": 42}
}
```

matching `ndctl list -DH` on the same box (all four modules: health ok, 37-42 C, 100% spares). Note: health comes from the physical module, so a virtual pmem device inside a VM reports "Not available" until MODC runs on the machine that owns the modules.

## Measured performance

fio 3.39, libaio, O_DIRECT. All three targets on the same machine (homelon, Proxmox VE 9.1.1, 2x Xeon Gold 5318Y, 4x 32 GB DDR4-3200, 4x 256 GB Optane PMem 200): the PMem module as an ext4 fsdax filesystem (dax=always), the boot Intel SATA SSD (pve-root), and the 2x 14 TB Seagate Exos mirror (ZFS). Random reads ran against written data (populate first). 2 GiB files, 10 s runs; the 8 GiB sequential read is listed separately.

| Test | Optane PMem 200 | Intel SATA SSD | 2x HDD mirror |
| --- | --- | --- | --- |
| Sequential read 1M | 8.53 GB/s (8 GiB file) | 467 MB/s | 205 MB/s |
| Sequential write 1M | 1.10 GB/s | 515 MB/s | 115 MB/s |
| Random read 4K, qd1 | 1.23M IOPS, 3.0 us | 33.4K IOPS, 119.5 us | 413 IOPS, 9.7 ms |
| Random read 4K, qd32 | 1.21M IOPS, 105.8 us | 86.1K IOPS, 1.49 ms | 422 IOPS, 299 ms |
| Random write 4K, qd1 | 575K IOPS, 6.7 us | 56.0K IOPS, 71.0 us | 3.6K IOPS, 1.1 ms |
| Random write 4K, qd32 | 575K IOPS, 222.3 us | 82.5K IOPS, 1.55 ms | 38.5K IOPS, 3.3 ms |

Against the SSD: about 18x sequential read bandwidth, 37x random-read IOPS at 40x lower latency, 10x random-write IOPS. Against the HDD mirror: roughly 42x sequential reads, 3,000x random-read IOPS, and 160x random-write IOPS.

The same module through the VM (128 GiB virtio-pmem device passed to a test VM) kept nearly all of it: 3.75 GB/s sequential read, 1.11M random-read IOPS at 3.3 us, 0.77M random-write IOPS, versus 23K IOPS at 172 us for the VM's virtio SSD.

## Specs: Intel Optane PMem 200 series

- 128, 256 and 512 GB modules in a standard DDR4 slot (DDR-T interface, 3D XPoint media).
- Runs beside ordinary DDR4 in the same memory channels; up to 6 TB of total memory per socket on 3rd gen Xeon Scalable.
- Byte-addressable, power-fail safe, in-place writes with no write amplification.
- Average bandwidth about 25-32% above the previous (100 series) generation; 12-15 W per module.
- 5 year warranty, annualised failure rate at or below 0.44% (Intel product brief).

Sources: [Intel Optane PMem 200 series product brief](https://www.intel.com/content/www/us/en/products/details/memory-storage/optane-dc-persistent-memory.html), [Intel Optane PMem DSM interface specification](https://pmem.io/documents/IntelOptanePMem_DSM_Interface-V3.0.pdf), [HPE Optane PMem 200 series user guide](https://support.hpe.com/hpesc/public/docDisplay?docId=a00113042en_us).

## Why it matters for a home server

- One 256 GB module is more fast storage than most homelab SSDs, at byte-addressable latency, in a memory slot that is otherwise free on a used Xeon platform.
- Latency: about 3 us random reads against 170 us for a SATA-class SSD in the same box, and 1M+ IOPS without tuning.
- Endurance: PMem is rated for continuous full-capacity writes; no flash wear curve to watch.
- MODC turns it into something usable from the browser: it is listed with its health, formats, mounts with DAX, and joins Btrfs or ZFS pools like any other drive.

## Getting the most out of the modules

Based on Intel's support article, the [PMem 200 series product brief](https://colfax-intl.com/downloads/intel-optane-persistent-memory-200-series-brief.pdf), the [pmem.io](https://pmem.io/) ndctl/ipmctl guides and the kernel [DAX documentation](https://docs.kernel.org/filesystems/dax.html):

- Per-module bandwidth (256 GB SKU): 8.10 GB/s all-read (256 B), 3.15 GB/s all-write; 64 B accesses are much slower (2.03 / 0.79 GB/s), so 2 MB-aligned, 256 B+ access patterns matter. Endurance 74-497 PBW depending on access size; AFR 0.44 or less, 5-year warranty.
- Interleave sets multiply bandwidth: one region per DIMM caps at ~8.1 GB/s; a per-socket interleave goal (ipmctl, applied at next boot) roughly doubles it.
- Keep media temperature at or below 83 C (shutdown at 85 C): throttling cuts bandwidth directly.
- DAX mounts: prefer `dax=always`, keep everything 2 MB aligned, and remember media errors surface as SIGBUS to applications.
- ZFS: the modules make ideal SLOG devices (sync-heavy datasets) and a mirrored special vdev for metadata and small blocks on an HDD pool.
- Applications: PMDK's libpmemobj gives power-fail-safe transactions and libpmem2 gives direct flush control; the upstream pmem/pmdk repo is archived and the actively maintained PMDK is [daos-stack/pmdk](https://github.com/daos-stack/pmdk) (2.1.4, Aug 2026).
- Monitor with `ndctl monitor` (spares, temperature, health, unclean shutdowns) and `ndctl start-scrub`; secure the modules with `ndctl setup-passphrase` (AES-256 hardware encryption, locked at power loss until unlocked).
- Lifecycle: Intel ended Optane development in July 2022; the PMem 200 series went EOL June 26, 2024. No new firmware will ship; warranty support runs through 2030, and ndctl remains actively maintained as the long-term management path.

The full research with citations lives beside the measurements in this change's test record: `Projects/x-posts/2026-12-16-modc-optane-pmem/pmem-max-capability-research.md`.

## Try it

1. Boot a machine with Optane PMem in App Direct mode (a module or an interleaved set with a namespace; `ndctl list` shows it).
2. Run the MODC installer once more (it adds `ndctl`).
3. Open Settings - Storage: the module is there as `Optane PMem` with its model, serial, size and health.
