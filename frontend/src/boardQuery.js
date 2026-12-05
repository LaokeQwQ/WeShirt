import { api } from './api'
import { createBoardQuery } from './boardQueryCore'
import { publicBoardReader } from './publicBoardRead.js'
export { filterDormFloors } from '../../packages/core/buildings.js'
export { boardAgeMinutes, formatStaleAge } from './boardQueryCore'

export const loadBoard = createBoardQuery(api, { readDirect: publicBoardReader.read })
