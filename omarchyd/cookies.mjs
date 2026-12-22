import {fromLocalProxy} from './tls.mjs'

export function deploymentHttps(req, {env = process.env, tlsOn = false} = {}) {
	if (env?.OMARCHY_SERVER_SECURE_COOKIES === '1') return true
	if (req?.socket?.encrypted) return true
	if (tlsOn) return true
	if (!fromLocalProxy(req)) return false
	const proto = String(req?.headers?.['x-forwarded-proto'] ?? '')
		.split(',')[0]
		.trim()
		.toLowerCase()
	return proto === 'https'
}

export function browserSessionCookie(value, {secure = false} = {}) {
	return `OMARCHY_BROWSER_SESSION=${value}; Path=/; HttpOnly; SameSite=Strict${secure ? '; Secure' : ''}`
}

export function appSessionCookie(token, {maxAge, secure = false, name = 'OMARCHY_APP_SESSION'} = {}) {
	return `${name}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? '; Secure' : ''}`
}
