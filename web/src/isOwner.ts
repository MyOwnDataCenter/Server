export type RoleLike = {role?: string | null} | null | undefined
export function isOwner(user: RoleLike): boolean {
	return user?.role === 'owner'
}
