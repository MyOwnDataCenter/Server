import {invoke} from '@tauri-apps/api/core'
import {listen} from '@tauri-apps/api/event'
import {openUrl} from '@tauri-apps/plugin-opener'

type Status = {
	version?: string
	server?: string
	serverHost?: string
	computer?: string
	connected?: boolean
	since?: number | null
	paused?: boolean
	error?: string
	abilities?: Record<string, boolean>
}

// What each switch lets your server do here, in the order shown.
export const ABILITIES: [string, string, string][] = [
	['files', 'Files', 'Browse this computer’s files, and send files both ways'],
	['terminal', 'Terminal', 'Open a terminal on this computer'],
	['desktop', 'Desktop', 'See and use this computer’s screen'],
	['manage', 'Manage', 'Restart, update, install, and see what’s running'],
	['backup', 'Backups', 'Back up folders you choose to your server'],
	['storage', 'Disks', 'See this computer’s disks'],
	['services', 'Services', 'Start and stop background services'],
	['vms', 'Virtual machines', 'Run virtual machines here'],
	['containers', 'Containers', 'Run system containers here'],
]

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T
let last: Status | null = null
let busy = false

export function since(ms: number | null | undefined, now = Date.now()) {
	if (!ms) return ''
	const min = Math.max(0, Math.round((now - ms) / 60000))
	if (min < 1) return 'just now'
	if (min < 60) return `for ${min} min`
	const h = Math.round(min / 60)
	return h < 48 ? `for ${h} h` : `for ${Math.round(h / 24)} days`
}

function render(s: Status | {error: string}) {
	const problem = $('problem')
	if ('error' in s && !('abilities' in s)) {
		last = null
		$('state').textContent = 'Not connected'
		$('detail').textContent = ''
		$('where').textContent = 'My Own Data Center'
		$('dot').className = 'dot off'
		$<HTMLButtonElement>('pause').disabled = true
		$<HTMLButtonElement>('open').disabled = true
		problem.textContent = (s as {error: string}).error
		problem.hidden = false
		$('abilities').replaceChildren()
		return
	}
	const st = s as Status
	last = st
	problem.hidden = true
	$('where').textContent = `${st.computer ?? 'This computer'} · ${st.serverHost ?? ''}`
	$('state').textContent = st.paused ? 'Paused' : st.connected ? 'Connected' : 'Connecting…'
	$('detail').textContent = st.paused ? 'Your server can’t reach this computer until you resume.' : st.connected ? `To ${st.serverHost} ${since(st.since)}` : st.error || `Trying ${st.serverHost}…`
	$('dot').className = `dot ${st.paused ? 'paused' : st.connected ? 'on' : 'off'}`
	const pause = $<HTMLButtonElement>('pause')
	pause.disabled = busy
	pause.textContent = st.paused ? 'Resume' : 'Pause'
	$<HTMLButtonElement>('open').disabled = !st.server
	const list = $('abilities')
	const have = st.abilities ?? {}
	const rows = ABILITIES.filter(([k]) => k in have).map(([k, label, sub]) => {
		const row = document.createElement('label')
		row.className = 'row'
		const text = document.createElement('div')
		text.className = 'grow'
		const b = document.createElement('b')
		b.textContent = label
		const p = document.createElement('p')
		p.className = 'muted'
		p.textContent = sub
		text.append(b, p)
		const sw = document.createElement('input')
		sw.type = 'checkbox'
		sw.className = 'switch'
		sw.role = 'switch'
		sw.checked = !!have[k]
		sw.disabled = busy
		sw.setAttribute('aria-label', label)
		sw.addEventListener('change', () => void setAbility(k, sw.checked))
		row.append(text, sw)
		return row
	})
	list.replaceChildren(...rows)
}

async function act<T>(fn: () => Promise<T>) {
	busy = true
	if (last) render(last)
	try {
		render((await fn()) as Status)
	} catch (e) {
		const problem = $('problem')
		problem.textContent = String(e)
		problem.hidden = false
	} finally {
		busy = false
		if (last) render(last)
	}
}

const setAbility = (k: string, on: boolean) => act(() => invoke<Status>('set_abilities', {abilities: {[k]: on}}))

$('pause').addEventListener('click', () => void act(() => invoke<Status>('set_paused', {paused: !last?.paused})))
$('open').addEventListener('click', () => {
	if (last?.server) void openUrl(last.server)
})
$('donate').addEventListener('click', async () => void openUrl(await invoke<string>('donate_url')))

void listen<Status | {error: string}>('status', (e) => {
	if (!busy) render(e.payload)
})
invoke<Status>('status').then(render, (e) => render({error: String(e)}))
