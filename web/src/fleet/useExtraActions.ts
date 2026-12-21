import {useLayoutEffect, useRef, useState} from 'react'

import {NAME_CAP, fittedExtras} from './rowFit'

export function useExtraActions(pinned: number, available: number) {
	const rowRef = useRef<HTMLDivElement>(null)
	const nameRef = useRef<HTMLElement>(null)
	const [extra, setExtra] = useState(0)
	useLayoutEffect(() => {
		const row = rowRef.current
		if (!row) return
		const measure = () => {
			const name = nameRef.current
			const rowBox = row.getBoundingClientRect()
			const nameBox = name?.getBoundingClientRect()
			const leading = nameBox ? nameBox.left - rowBox.left : 0
			const nameWidth = name ? name.scrollWidth : NAME_CAP
			const sizeEl = row.querySelector('.ftree-size')
			const sizeW = sizeEl ? sizeEl.getBoundingClientRect().width + 8 : 0
			setExtra(fittedExtras(rowBox.width - sizeW - 8, nameWidth, leading, pinned, available))
		}
		measure()
		const observer = new ResizeObserver(measure)
		observer.observe(row)
		return () => observer.disconnect()
	}, [pinned, available])
	return {rowRef, nameRef, extra}
}
