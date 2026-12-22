import {peopleCount} from '../../../omarchyd/sign-ins.mjs'

export type SignInKind = 'server' | 'computer' | 'guest' | 'container'

export type SignInSession = {
	machineId: string
	kind: SignInKind
	user: string
}

export type PeopleReading = {
	id: 'people'
	label: 'People'
	count: number
	caption: null
	machineIds: string[]
	target: 'machines'
}

export function peopleReading(sessions: readonly SignInSession[] | null | undefined): PeopleReading | null {
	const counted: {count: number; machineIds: string[]} = peopleCount(sessions)
	if (counted.count === 0) return null
	return {
		id: 'people',
		label: 'People',
		count: counted.count,
		caption: null,
		machineIds: counted.machineIds,
		target: 'machines',
	}
}
