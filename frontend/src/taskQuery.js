import { api } from './api'
import { createTaskQuery } from './taskQueryCache'

export { taskSessionKey } from './taskQueryCache'
export const taskQuery = createTaskQuery(() => api('/api/tasks'))
