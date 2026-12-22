import {StrictMode, Suspense, lazy} from 'react'
import {createRoot} from 'react-dom/client'
import {QueryClient, QueryClientProvider} from '@tanstack/react-query'

import {App} from './App'

const AddPage = lazy(() => import('./AddPage').then((m) => ({default: m.AddPage})))
const addPage = location.pathname === '/add' || location.pathname === '/add/'
import {ApiError} from './api'
import {Providers, applyPrefs, readPrefs, watchKeyboardViewport} from './ui'
import './styles.css'

applyPrefs(readPrefs())
watchKeyboardViewport()

const noRetry = (error: unknown) =>
	error instanceof ApiError &&
	((error.status >= 400 && error.status < 500) || error.code === 'TIMEOUT' || error.code === 'OFFLINE' || error.code === 'ABORTED')

const client = new QueryClient({
	defaultOptions: {
		queries: {
			retry: (count, error) => !noRetry(error) && count < 2,
			refetchOnWindowFocus: true,
			staleTime: 2000,
		},
		mutations: {
			networkMode: 'always',
		},
	},
})

createRoot(document.getElementById('root')!).render(
	<StrictMode>
		<QueryClientProvider client={client}>
			<Providers>
				{addPage ? (
					<Suspense fallback={null}>
						<AddPage />
					</Suspense>
				) : (
					<App />
				)}
			</Providers>
		</QueryClientProvider>
	</StrictMode>,
)

async function reloadIfUpdated() {
	try {
		const r = await fetch('/api/bootstrap', {credentials: 'same-origin', cache: 'no-store'})
		const v = (await r.json())?.touch?.version
		if (!v || v === __TOUCH_BUILD__) return
		const key = `touch.reloadedFor.${v}`
		if (sessionStorage.getItem(key)) return
		sessionStorage.setItem(key, '1')
		location.reload()
	} catch {}
}
window.addEventListener('vite:preloadError', (e) => {
	const key = 'touch.reloadedForStaleChunk'
	const last = Number(sessionStorage.getItem(key) ?? 0)
	if (Date.now() - last < 30_000) return
	e.preventDefault()
	sessionStorage.setItem(key, String(Date.now()))
	location.reload()
})
document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && void reloadIfUpdated())
window.addEventListener('pageshow', (e) => e.persisted && void reloadIfUpdated())
void reloadIfUpdated()

if ('serviceWorker' in navigator && location.protocol !== 'file:') {
	window.addEventListener('load', () => navigator.serviceWorker.register('/sw.js').catch(() => {}))
}
