import {ApiError, mutate, query} from './api.ts'

export async function uploadDirectory(): Promise<string> {
	const path = '/Home/Downloads'
	const check = () => query('files.list', {path, limit: 1})
	try {
		await check()
	} catch (e) {
		if (!(e instanceof ApiError) || e.code !== 'NOT_FOUND') throw e
		await mutate('files.createDirectory', {path}).catch((e) => {
			if (!(e instanceof ApiError) || e.code !== 'CONFLICT') throw e
		})
		await check()
	}
	return path
}
