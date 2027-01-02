// An isolated cluster on loopback. Do not target the running application or its indexes.
import { elastic } from './30-elastic.mjs'
import { mkdirSync, mkdtempSync } from 'node:fs'
import { resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'

if (!process.env.KEYWORD_ES_HOME || !process.env.PG_BIN || !process.argv[2])
  throw new Error('Set KEYWORD_ES_HOME, PG_BIN and pass the JAR path')
mkdirSync('target', { recursive: true })
const root = mkdtempSync(resolve('target/rebuild-'))
const stop = elastic({ outputPath: name => resolve(root, name) }, 24514, 24515)
try {
  for (let i = 0; i < 120; i++) {
    const cluster = await fetch('http://127.0.0.1:24514/', { signal: AbortSignal.timeout(1000) })
      .then(response => response.json()).catch(() => null)
    if (cluster?.cluster_name === 'keyword-' + process.pid) break
    if (i === 119) throw new Error('Test ES unavailable: ' + root)
    await delay(500)
  }
  const result = spawnSync(process.env.DELIVERY_PYTHON || 'python', ['-u', 'tests/51-rebuild.py', process.argv[2]], {
    env: { ...process.env, REBUILD_FIXTURE_PID: String(process.pid) }, windowsHide: true, stdio: 'inherit'
  })
  if (result.status !== 0) process.exitCode = 1
} finally {
  stop()
}
