import { closeSync, cpSync, openSync } from 'node:fs'
import { delimiter, resolve } from 'node:path'
import { spawn, execFileSync } from 'node:child_process'

// Run the official CLI against the test's copy of the config and fresh storage.
// Do not attach to a pre-existing daemon or expose a socket beyond loopback.
export function elastic(info, httpPort = 19331, transportPort = 19335) {
  const home = resolve(process.env.KEYWORD_ES_HOME)
  const conf = info.outputPath('config')
  cpSync(resolve(home, 'config'), conf, { recursive: true })
  const windows = process.platform === 'win32'
  const log = openSync(info.outputPath('elastic.log'), 'w')
  try {
    const child = spawn(resolve(home, windows ? 'jdk/bin/java.exe' : 'jdk/bin/java'), [
      '-Xms4m', '-Xmx64m', '-Dcli.name=server', '-Dcli.libs=lib/tools/server-cli',
      '-Des.path.home=' + home, '-Des.path.conf=' + conf, '-Des.distribution.type=' + (windows ? 'zip' : 'tar'),
      '-cp', resolve(home, 'lib/*') + delimiter + resolve(home, 'lib/cli-launcher/*'),
      'org.elasticsearch.launcher.CliToolLauncher', '-Enetwork.host=127.0.0.1',
      '-Ediscovery.type=single-node', '-Ehttp.port=' + httpPort, '-Etransport.port=' + transportPort,
      '-Expack.security.enabled=false', '-Expack.security.autoconfiguration.enabled=false',
      '-Expack.ml.enabled=false', '-Eingest.geoip.downloader.enabled=false',
      '-Epath.data=' + info.outputPath('data'), '-Epath.logs=' + info.outputPath('logs'),
      '-Ecluster.name=keyword-' + process.pid,
    ], { cwd: home, stdio: ['pipe', log, log], windowsHide: true,
      env: { ...process.env, ES_JAVA_HOME: resolve(home, 'jdk'), ES_PATH_CONF: conf,
        ES_JAVA_OPTS: '-Xms384m -Xmx384m -XX:ActiveProcessorCount=2' } })
    return () => {
      if (child.exitCode !== null || child.signalCode !== null) return
      if (windows) execFileSync('taskkill.exe', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true })
      else child.kill()
    }
  } finally { closeSync(log) }
}
