import {rm} from 'node:fs/promises'

import {RpcError} from '../rpc.mjs'

export async function keepScratch(dir) {
	return dir
}

export async function clearScratchAfterVerify(dir, {verified} = {}) {
	if (!verified) throw new RpcError('PRECONDITION_FAILED', 'Scratch stays until the final copy is verified.')
	await rm(dir, {recursive: true, force: true})
}
