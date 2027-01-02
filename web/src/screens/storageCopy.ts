export const ZFS_INSTALL_COMMAND = 'curl -fsSL https://raw.githubusercontent.com/MyOwnDataCenter/server/main/install.sh | bash -s -- --zfs'

export function poolCreatedToast(name: string, swarm: boolean): string {
	return swarm ? `Pool ${name} is ready. It’s mounted at ~/Pools on this computer.` : `Pool ${name} is ready in Files → Home → Pools`
}

export function poolImportedToast(name: string, swarm: boolean): string {
	return swarm ? `Imported. It’s mounted at ~/Pools on this computer.` : `Imported. It’s in Files → Home → Pools → ${name}`
}

// Where a new pool is, for the Set up drives wizard.
export function poolPlace(name: string, swarm: boolean) {
	return swarm ? `~/Pools/${name} on this computer` : `Files → Home → Pools → ${name}`
}
export function poolFilesLine(name: string, swarm: boolean) {
	return swarm ? `It’s mounted at ~/Pools/${name} on this computer.` : `Your files go in Files → Home → Pools → ${name}.`
}
