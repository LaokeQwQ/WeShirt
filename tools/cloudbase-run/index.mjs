import { resolve } from 'node:path'
import cloudbase from '@cloudbase/node-sdk'
import { serveCloudBaseRun } from './service.mjs'
import { cloudBaseStorageMode } from './storage.mjs'
import { cloudBaseRuntimeEnv } from './runtime-env.mjs'

try {
  const env = cloudBaseRuntimeEnv(process.env)
  const rdb = cloudBaseStorageMode(env) === 'cloudbase-direct'
    ? cloudbase.init({ env: env.CLOUDBASE_ENV_ID || cloudbase.SYMBOL_CURRENT_ENV }).rdb()
    : undefined
  const port = Number(process.env.PORT || 9000)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT is invalid')
  const { server, close } = serveCloudBaseRun({ env, rdb, staticRoot: resolve('dist') }, { port })
  server.once('error', () => {
    console.error('[weshirt-run] listen_failed')
    process.exitCode = 1
  })
  const shutdown = () => {
    const deadline = setTimeout(() => {
      console.error('[weshirt-run] shutdown_timeout')
      process.exit(1)
    }, 25_000)
    deadline.unref()
    void close().then(() => clearTimeout(deadline), () => {
      console.error('[weshirt-run] shutdown_failed')
      process.exit(1)
    })
  }
  process.once('SIGTERM', shutdown)
  process.once('SIGINT', shutdown)
} catch {
  console.error('[weshirt-run] startup_failed')
  process.exitCode = 1
}
