type Payload = {tab?: string; page?: string; pageNonce?: number; section?: string; agent?: {id?: string}; rail?: {address?: string; title?: string}; store?: {id?: string; kind?: string; name?: string}}
type WinLike = {id: string; kind: string; payload?: Payload}

export function sameWindowContent(a: WinLike, b: WinLike): boolean {
	return (
		a.id === b.id &&
		a.kind === b.kind &&
		a.payload?.tab === b.payload?.tab &&
		a.payload?.page === b.payload?.page &&
		a.payload?.pageNonce === b.payload?.pageNonce &&
		a.payload?.section === b.payload?.section &&
		a.payload?.agent?.id === b.payload?.agent?.id &&
		a.payload?.rail?.address === b.payload?.rail?.address &&
		a.payload?.rail?.title === b.payload?.rail?.title &&
		a.payload?.store?.id === b.payload?.store?.id &&
		a.payload?.store?.kind === b.payload?.store?.kind &&
		a.payload?.store?.name === b.payload?.store?.name
	)
}
