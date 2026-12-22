export async function fanoutWake({macs, selfId, onlineIds = [], sendLocal, sendRemote}) {
	if (!macs?.length) throw new Error('No network address remembered yet')
	let local = false
	try {
		await sendLocal(macs)
		local = true
	} catch {
		local = false
	}
	const remote = await Promise.all(
		onlineIds.filter((id) => id !== selfId).map((id) => sendRemote(id, macs).then(() => true, () => false)),
	)
	const from = (local ? 1 : 0) + remote.filter(Boolean).length
	if (!from) throw new Error('Couldn’t send a wake packet')
	return {sent: true, from}
}
