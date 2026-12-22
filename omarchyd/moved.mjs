export const GITHUB_OWNER = 'MyOwnDataCenter'
const RENAMED = {'omarchy-server': 'server'}

export function movedGithubUrl(url) {
	const text = String(url ?? '').trim()
	const m = /^(https:\/\/(?:www\.)?github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)touchworkstation\/([A-Za-z0-9_.-]+?)(\.git)?(\/?)$/i.exec(text)
	if (!m) return null
	const repo = RENAMED[m[2].toLowerCase()] ?? m[2]
	return `${m[1].replace(/www\./i, '')}${GITHUB_OWNER}/${repo}${m[3] ?? ''}${m[4]}`
}
