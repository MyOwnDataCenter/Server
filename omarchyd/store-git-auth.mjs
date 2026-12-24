import {chmod, writeFile} from 'node:fs/promises'

import {RpcError} from './rpc.mjs'

const TOKEN_MAX = 512
const USER_MAX = 200
const DEFAULT_GIT_USER = 'git'

const ASKPASS = `#!/bin/sh
# Git asks for a username or a password. The values stay in the environment.
# Match the start of the prompt: a password prompt includes the username and host.
case "$1" in
	Username*) printf '%s\\n' "\${MODC_STORE_GIT_USER:-git}" ;;
	*) printf '%s\\n' "\${MODC_STORE_GIT_TOKEN:-}" ;;
esac
`

export function parseStoreAuth(input) {
	const token = typeof input?.token === 'string' ? input.token.trim() : ''
	const username = typeof input?.username === 'string' ? input.username.trim() : ''
	if (!token && !username) return null
	if (!token) throw new RpcError('BAD_REQUEST', 'Enter the access token as well as the username.')
	if (token.length > TOKEN_MAX || /[\0\r\n]/.test(token)) throw new RpcError('BAD_REQUEST', 'That access token isn’t valid.')
	if (username && (username.length > USER_MAX || /[\0\r\n]/.test(username))) throw new RpcError('BAD_REQUEST', 'That username isn’t valid.')
	return username ? {token, username} : {token}
}

export function storeAuthFromRecord(record) {
	if (!record || typeof record.token !== 'string' || !record.token) return null
	const username = typeof record.username === 'string' && record.username.trim() ? record.username.trim() : ''
	return username ? {token: record.token, username} : {token: record.token}
}

export function storeGitEnv(auth, askpass) {
	if (!auth?.token || !askpass) return undefined
	const env = {
		GIT_ASKPASS: askpass,
		GIT_TERMINAL_PROMPT: '0',
		LC_ALL: 'C',
		LANG: 'C',
		LANGUAGE: 'C',
		MODC_STORE_GIT_USER: auth.username || DEFAULT_GIT_USER,
		MODC_STORE_GIT_TOKEN: auth.token,
	}
	const count = Number(process.env.GIT_CONFIG_COUNT || 0)
	const next = Number.isInteger(count) && count >= 0 ? count : 0
	env.GIT_CONFIG_COUNT = String(next + 1)
	env[`GIT_CONFIG_KEY_${next}`] = 'credential.helper'
	env[`GIT_CONFIG_VALUE_${next}`] = ''
	return env
}

export function redactStoreSecrets(text, auth) {
	let out = String(text ?? '')
	if (auth?.token) out = out.split(auth.token).join('[token]')
	return out
}

export function storeDownloadError(auth) {
	return auth
		? 'Couldn’t download that store. Check the address and the access token.'
		: 'Couldn’t download that store. Check the address. If the repository is private, add an access token.'
}

export async function writeAskpass(file) {
	await writeFile(file, ASKPASS, {mode: 0o700})
	await chmod(file, 0o700)
}
