import {query} from '../api.ts'

import type {Stats} from './api.ts'

export const statsQueryKey = (id: string) => ['machines.stats', id] as const
export const fetchStats = (id: string) => query<Stats>('machines.stats', {id})
