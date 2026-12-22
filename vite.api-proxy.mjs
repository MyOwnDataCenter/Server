export const API_ORIGIN = 'http://127.0.0.1:7780'

function setDevOrigin(proxyReq) {
	proxyReq.setHeader('Origin', API_ORIGIN)
}

export const apiProxy = {
	target: API_ORIGIN,
	ws: true,
	changeOrigin: true,
	configure(proxy) {
		proxy.on('proxyReq', setDevOrigin)
		proxy.on('proxyReqWs', setDevOrigin)
	},
}
