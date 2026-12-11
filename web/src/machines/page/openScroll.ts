/** Opening a machine page starts at the top. Choosing another tab keeps the scroll where it is. */
export function keepPageAtTop(opening: boolean, port: {scrollTop: number} | null): void {
	if (opening && port) port.scrollTop = 0
}
