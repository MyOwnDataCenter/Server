export function newlyJoined<T extends {id: string}>(agents: T[], beforeIds: readonly string[]): T | undefined {
	return agents.find((a) => !beforeIds.includes(a.id))
}
