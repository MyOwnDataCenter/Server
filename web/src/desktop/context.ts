import {createContext, useContext} from 'react'
import type {UserApp} from '../api'
import type {Kind, Payload} from './Desktop'

export type OpenOpts = {newWindow?: boolean; rect?: {x: number; y: number; w: number; h: number}; float?: boolean; workspace?: number}
export type DesktopApi = {
	open: (kind: Kind, payload?: Payload, opts?: OpenOpts) => void
	launch: (app: UserApp) => void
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
