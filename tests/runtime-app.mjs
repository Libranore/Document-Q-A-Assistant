import { fixturePolicy } from './model-policy.mjs'
import {spawn,spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {resolve} from 'node:path';

export function startApp(port,redisPort,overrides={}) {
  const env={...process.env,SERVER_PORT:String(port),DELIVERY_JDBC_URL:process.env.DELIVERY_RUNTIME_TEST_JDBC_URL || 'jdbc:h2:mem:runtime;MODE=PostgreSQL;DB_CLOSE_DELAY=-1',
    DELIVERY_DB_USER:process.env.DELIVERY_TEST_DB_USER || '',DELIVERY_DB_PASSWORD:process.env.DELIVERY_TEST_DB_PASSWORD || '',
    DELIVERY_TOKEN_KEY:Buffer.alloc(32,28).toString('base64'),DELIVERY_GITLAB_URL:'http://127.0.0.1:18173',
    DELIVERY_LEGACY_URL:'jdbc:h2:mem:empty-source',DELIVERY_LEGACY_REQUIRED:'false',DELIVERY_REDIS_URL:'redis://127.0.0.1:'+redisPort,
    DELIVERY_MODEL_WINDOW_MS:'20000',DELIVERY_MODEL_LIMIT:'5',...fixturePolicy, MANUAL_MODEL_URL:'http://127.0.0.1:18082/v1/chat/completions',
    MANUAL_MODEL_KEY:'test-only',MANUAL_MODEL_NAME:'test-model',...overrides};
  // The previous JAR and its Python worker share a versioned approval protocol.
  // Only the legacy seed process may use that worker.
  if (process.env.DELIVERY_PREVIOUS_AGENT && process.env.DELIVERY_PREVIOUS_JAR &&
      overrides.MANUAL_TEST_JAR === process.env.DELIVERY_PREVIOUS_JAR &&
      resolve(overrides.MANUAL_TEST_JAR) !== resolve(process.env.MANUAL_TEST_JAR || 'target/manual-workspace-0.1.0.jar')) {
    env.DELIVERY_AGENT = resolve(process.env.DELIVERY_PREVIOUS_AGENT)
  }
  const javaHome=spawnSync('java',['-XshowSettings:properties','-version'],{encoding:'utf8'}).stderr.match(/^\s*java\.home = (.+)$/m)[1].trim();
  return spawn(resolve(javaHome,'bin',process.platform==='win32'?'java.exe':'java'),['-jar',resolve(env.MANUAL_TEST_JAR || 'target/manual-workspace-0.1.0.jar')],{env,stdio:'ignore',windowsHide:true});
}
export async function stop(child) {
  if(child.exitCode===null && child.signalCode===null){const end=once(child,'exit');child.kill();await end;}
}
