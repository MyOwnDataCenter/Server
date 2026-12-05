// The desktop's window API, in its own module so screens can reach it without pulling the whole
// desktop shell into their bundle. useDesktop() is null outside the desktop (the phone layout).
import {createContext, useContext} from 'react'
import type {UserApp} from '../api'
import type {Kind, Payload} from './Desktop'

export type DesktopApi = {
	open: (kind: Kind, payload?: Payload, opts?: {newWindow?: boolean}) => void
	launch: (app: UserApp) => void
	/** A Desktop window. Machine buttons open it through openRemoteDesktop. */
	openConsole: (machineId: string, name?: string) => void
	openTerminal: (app?: {id: string; name?: string; icon?: string}, input?: string, agent?: {id: string; name: string}) => void
	openItem: (key: string) => void
	close: (id: string) => void
	addIcon: (key: string, at?: {x: number; y: number}) => void
	removeIcon: (key: string) => void
	pin: (key: string) => void
	unpin: (key: string) => void
}
export const DesktopContext = createContext<DesktopApi | null>(null)
export const useDesktop = () => useContext(DesktopContext)
