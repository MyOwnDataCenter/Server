import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {test} from 'node:test'

// The connector's disk list feeds the Storage gauge, which shows the disk mounted on "/".
const AGENT = fileURLToPath(new URL('../connector/agent.py', import.meta.url))
const disksFor = (mounts) => {
	const code = `import importlib.util, sys, json, types
spec = importlib.util.spec_from_file_location("agent", sys.argv[1])
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
m.IS_WINDOWS = m.IS_MAC = False
mounts = json.loads(sys.argv[2])
m.read = lambda path, default="": mounts if path == "/proc/mounts" else default
sizes = {"/": 4, "/media/root-ro": 30, "/home": 200, "/var/lib/docker/overlay2/abc/merged": 50}
def fake_stat(mount):
    gib = sizes.get(mount, 10) * 1024 ** 3
    return None, {"st": types.SimpleNamespace(f_blocks=gib // 4096, f_frsize=4096, f_bfree=gib // 8192)}
m._begin_stat = fake_stat
print(json.dumps([d["mount"] for d in m.disks()]))`
	const r = spawnSync('python3', ['-c', code, AGENT, JSON.stringify(mounts)], {encoding: 'utf8'})
	assert.equal(r.status, 0, r.stderr)
	return JSON.parse(r.stdout)
}

test('an overlayroot system shows its / and still lists the read-only disk under it', () => {
	const got = disksFor(
		[
			'/dev/sda1 /media/root-ro ext4 ro,relatime 0 0',
			'tmpfs-root /media/root-rw tmpfs rw,relatime 0 0',
			'overlayroot / overlay rw,relatime,lowerdir=/media/root-ro,upperdir=/media/root-rw/overlay,workdir=/media/root-rw/overlay-workdir 0 0',
		].join('\n'),
	)
	assert.ok(got.includes('/'), `the system disk "/" is listed: ${JSON.stringify(got)}`)
	assert.ok(got.includes('/media/root-ro'))
	assert.equal(got.filter((x) => x === '/').length, 1)
})

test('other overlays (Docker, Podman) and snaps stay out of the list, as before', () => {
	const got = disksFor(
		[
			'/dev/nvme0n1p2 / ext4 rw 0 0',
			'/dev/nvme0n1p3 /home ext4 rw 0 0',
			'overlay /var/lib/docker/overlay2/abc/merged overlay rw,lowerdir=/x 0 0',
			'overlay /run/user/1000/containers/overlay overlay rw 0 0',
			'/dev/loop3 /snap/core22/1380 squashfs ro 0 0',
		].join('\n'),
	)
	assert.deepEqual(got, ['/', '/home'])
})

test('a composefs / (no writable layer) stays out; its real disk is shown instead', () => {
	const got = disksFor(
		[
			'/dev/vda4 /sysroot xfs ro,relatime 0 0',
			'composefs / overlay ro,relatime,lowerdir+=/run/ostree/.private/cfsroot-lower,datadir+=/sysroot/ostree/repo/objects,redirect_dir=on,metacopy=on 0 0',
			'/dev/vda4 /var xfs rw,relatime 0 0',
		].join('\n'),
	)
	assert.deepEqual(got, ['/sysroot'])
})
