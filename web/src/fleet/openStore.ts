
export const OPEN_STORE = 'omarchy-open-store'

export type StoreBinding = {id: string; kind: 'server' | 'computer' | 'guest'; name: string; replaceHistory?: boolean}

export function openStore(bound: StoreBinding) {
	window.dispatchEvent(new CustomEvent<StoreBinding>(OPEN_STORE, {detail: bound}))
}
