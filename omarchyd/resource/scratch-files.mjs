import {execFile} from 'node:child_process'
import {mkdir, readFile, writeFile} from 'node:fs/promises'
import {basename, join} from 'node:path'
import {promisify} from 'node:util'

const exec = promisify(execFile)

export async function publishScratchFile({place, password, localPath, name, dataDir, putJoined, run}) {
	if (!place || place.kind === 'none' || place.kind === 'server') return localPath
	const file = name || basename(localPath)
	if (place.kind === 'nas') {
		const auth = join(dataDir, 'resource-scratch-smb.auth')
		await writeFile(auth, `username=${place.username}\npassword=${password}\n`, {mode: 0o600})
		const remote = place.folder ? `${place.folder}/${file}` : file
		const args = [`//${place.host}/${place.share}`, '-A', auth, '-c', `put ${localPath} ${remote}`]
		if (run) await run('smbclient', args)
		else await exec('smbclient', args, {timeout: 60_000})
		return remote
	}
	if (place.kind === 'joined') {
		const data = await readFile(localPath)
		await putJoined(place.computerId, join(place.path, file), data)
		return join(place.path, file)
	}
	return localPath
}

export async function ensureScratchDir(place) {
	if (place?.kind === 'server' && place.path) await mkdir(place.path, {recursive: true, mode: 0o700})
}

export async function deleteScratchFile({place, password, name, dataDir, dropJoined, run}) {
	if (!place || place.kind === 'none' || place.kind === 'server' || !name) return
	if (place.kind === 'nas') {
		const auth = join(dataDir, 'resource-scratch-smb.auth')
		await writeFile(auth, `username=${place.username}\npassword=${password}\n`, {mode: 0o600})
		const remote = place.folder ? `${place.folder}/${name}` : name
		const args = [`//${place.host}/${place.share}`, '-A', auth, '-c', `del ${remote}`]
		if (run) await run('smbclient', args)
		else await exec('smbclient', args, {timeout: 60_000})
		return
	}
	if (place.kind === 'joined' && dropJoined) await dropJoined(place.computerId, join(place.path, name))
}
