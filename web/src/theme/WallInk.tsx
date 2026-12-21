import {useEffect} from 'react'

import {startWallInk} from './wallInkWatch.ts'

export function WallInk() {
	useEffect(() => startWallInk(), [])
	return null
}
