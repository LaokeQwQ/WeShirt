import cloudbase from '@cloudbase/node-sdk'
import { createApiPreviewHandler } from './handler.mjs'

let handler
export function main(event) {
  if (!handler) {
    const app = cloudbase.init({ env: process.env.CLOUDBASE_ENV_ID || cloudbase.SYMBOL_CURRENT_ENV })
    handler = createApiPreviewHandler({ rdb: app.rdb(), env: process.env })
  }
  return handler(event)
}
