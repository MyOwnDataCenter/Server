export function wifiRowValue(wifi: {status: 'connected' | 'disconnected'; ssid?: string} | undefined): string {
	if (!wifi) return ''
	return wifi.status === 'connected' ? (wifi.ssid ?? '') : 'Not connected'
}
