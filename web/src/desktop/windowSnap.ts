export type MaximizeSnap = 'max' | 'left' | 'right' | null

export function nextMaximizeSnap(snap: MaximizeSnap): 'max' | null {
	return snap === 'max' ? null : 'max'
}
