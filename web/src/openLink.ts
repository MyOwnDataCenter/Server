import {useEffect, useRef} from 'react'

// #/open/PAGE and #/open/KIND/ID: how `modc open` and Tiny's launcher point at one thing.
export const LINK_PAGES = ['home', 'apps', 'machines', 'files', 'store', 'system', 'settings'] as const
export type LinkPage = (typeof LINK_PAGES)[number]
export type OpenLink = {page: LinkPage} | {app: string} | {member: {kind: 'guest' | 'container' | 'computer'; id: string}}

const MEMBER = {vm: 'guest', container: 'container', computer: 'computer'} as const
const ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/

export function openLinkFrom(hash: string): OpenLink | null {
	const m = /^#\/open\/([a-z]+)(?:\/([^/?#]+))?$/.exec(hash)
	if (!m) return null
	if (m[2] === undefined) return (LINK_PAGES as readonly string[]).includes(m[1]) ? {page: m[1] as LinkPage} : null
	if (!ID.test(m[2])) return null
	if (m[1] === 'app') return {app: m[2]}
	return Object.hasOwn(MEMBER, m[1]) ? {member: {kind: MEMBER[m[1] as keyof typeof MEMBER], id: m[2]}} : null
}

// Runs once for each link. The address goes back to the home page first, so a reload doesn't open it again.
export function useOpenLink(onLink: (link: OpenLink) => void) {
	const handler = useRef(onLink)
	handler.current = onLink
	useEffect(() => {
		const take = () => {
			if (!location.hash.startsWith('#/open/')) return
			const link = openLinkFrom(location.hash)
			history.replaceState(null, '', '#/home')
			if (link) handler.current(link)
		}
		take()
		window.addEventListener('hashchange', take)
		return () => window.removeEventListener('hashchange', take)
	}, [])
}
