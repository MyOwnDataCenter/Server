import {execFile} from 'node:child_process'
import {open} from 'node:fs/promises'
import {dirname, join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {promisify} from 'node:util'

const helper = join(dirname(fileURLToPath(import.meta.url)), '..', 'connector', 'lxc-helper.py')
const exec = promisify(execFile)

export async function scrubInstanceBackup(file, sharePath = null) {
	const fh = await open(file, 'r')
	try {
		const buf = Buffer.alloc(2)
		const {bytesRead} = await fh.read(buf, 0, 2, 0)
		if (bytesRead < 2 || buf[0] !== 0x1f || buf[1] !== 0x8b) return
	} finally {
		await fh.close()
	}
	const pathArg = sharePath ? `, ${JSON.stringify(sharePath)}` : ''
	const script = `import importlib.util\nspec = importlib.util.spec_from_file_location('lxc_helper', ${JSON.stringify(helper)})\nmod = importlib.util.module_from_spec(spec)\nspec.loader.exec_module(mod)\nprint('share' if mod.scrub_instance_backup(${JSON.stringify(file)}${pathArg}) else 'plain')\n`
	const {stdout} = await exec('python3', ['-c', script], {timeout: 60 * 60_000})
	return String(stdout).includes('share')
}

export async function planInstanceImport(file) {
	const fh = await open(file, 'r')
	try {
		const buf = Buffer.alloc(2)
		const {bytesRead} = await fh.read(buf, 0, 2, 0)
		if (bytesRead < 2 || buf[0] !== 0x1f || buf[1] !== 0x8b) return null
	} finally {
		await fh.close()
	}
	const script = `import importlib.util, json\nspec = importlib.util.spec_from_file_location('lxc_helper', ${JSON.stringify(helper)})\nmod = importlib.util.module_from_spec(spec)\nspec.loader.exec_module(mod)\nprint(json.dumps(mod.plan_instance_import(${JSON.stringify(file)})))\n`
	const {stdout} = await exec('python3', ['-c', script], {timeout: 60 * 60_000, maxBuffer: 1024 * 1024})
	const plan = JSON.parse(String(stdout))
	if (!plan || typeof plan.alias !== 'string' || typeof plan.image !== 'string') return null
	return plan
}
