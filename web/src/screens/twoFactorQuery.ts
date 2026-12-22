import type {QueryClient} from '@tanstack/react-query'

export function clearTotpSetupQuery(qc: QueryClient, reason: 'close' | 'success') {
	if (reason !== 'close' && reason !== 'success') return
	qc.removeQueries({queryKey: ['user.generateTotpUri']})
}
