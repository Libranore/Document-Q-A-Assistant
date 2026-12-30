import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { createServer as vite } from '../target/workbench-build/node_modules/vite/dist/node/index.js'

const seen=[]
const backend=createServer((req,res)=>{
  seen.push(req.method+' '+req.url)
  res.end('ok')
})
await new Promise(resolve=>backend.listen(0,'127.0.0.1',resolve))
process.env.WORKBENCH_BACKEND_PORT=String(backend.address().port)
let app
try {
  app=await vite({root:fileURLToPath(new URL('../target/workbench-build/',import.meta.url)),
    server:{host:'127.0.0.1',port:0,hmr:false,watch:null},optimizeDeps:{noDiscovery:true,include:[]},logLevel:'error'})
  await app.listen()
  const origin='http://127.0.0.1:'+app.httpServer.address().port
  const project=randomUUID(), task=randomUUID()
  const list='/api/workbench/todos', item=list+'/'+project+'/'+task
  const summary='/api/workbench/projects/'+project+'/tasks/'+task+'/summary'
  const status=async(path,method,headers={})=>(await fetch(origin+path,{method,headers})).status
  assert.equal(await status(list,'GET'),200)
  assert.equal(await status(item,'POST',{origin}),200)
  assert.equal(await status(item,'GET'),200)
  assert.equal(await status(summary,'GET'),200)
  assert.equal(await status(summary+'/access','GET'),200)
  assert.equal(await status(summary,'POST',{origin}),403)
  for(const method of ['GET','POST']) assert.equal(await status(item,method,{origin:'https://outside.invalid'}),403)
  assert.equal(await status(item,'POST'),403)
  assert.equal(await status(item,'DELETE',{origin}),403)
  assert.equal(await status(list,'POST',{origin}),403)
  await status(item+'/extra','GET')
  assert.deepEqual(seen,['GET '+list,'POST '+item,'GET '+item,'GET '+summary,'GET '+summary+'/access'])
} finally {
  await app?.close()
  backend.close()
}
