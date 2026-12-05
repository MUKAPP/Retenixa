import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import {trackProcess} from './process-lifecycle.mjs';
const root=path.resolve(process.argv[2]??'.');
const binary=path.resolve(process.argv[3]??path.join(root,'target/debug',process.platform==='win32'?'retenixa.exe':'retenixa'));
const child=spawn(binary,['serve','--data-dir',path.join(root,'target/raw-probe',randomUUID())],{stdio:['pipe','pipe','pipe'],windowsHide:true});
let buffer='';let next=1;let invalid=null;const pending=new Map();
const rejectPending=error=>{for(const p of pending.values()){clearTimeout(p.timer);p.reject(error);}pending.clear();};
const lifecycle=trackProcess(child,rejectPending);
child.stdout.setEncoding('utf8');child.stderr.setEncoding('utf8');
child.stderr.on('data',d=>process.stderr.write(d));
child.stdout.on('data',d=>{buffer+=d;let i;while((i=buffer.indexOf('\n'))>=0){const raw=buffer.slice(0,i);buffer=buffer.slice(i+1);try{const message=JSON.parse(raw);const p=pending.get(message.id);if(p){clearTimeout(p.timer);pending.delete(message.id);message.error?p.reject(Error(JSON.stringify(message.error))):p.resolve(message.result);}}catch(error){invalid=error;rejectPending(error);}}});
function request(method,params){if(lifecycle.failure)return Promise.reject(lifecycle.failure);const id=next++;return new Promise((resolve,reject)=>{const timer=setTimeout(()=>{pending.delete(id);reject(Error('timeout '+method));},10000);pending.set(id,{resolve,reject,timer});child.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n');});}
try {
  const initialized=await request('initialize',{protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name:'retenixa-probe',version:'0.1.0'}});
  assert(initialized.serverInfo);
  child.stdin.write(JSON.stringify({jsonrpc:'2.0',method:'notifications/initialized'})+'\n');
  const listed=await request('tools/list',{});
  assert(Array.isArray(listed.tools)&&listed.tools.length>0,'tools/list 未返回工具列表');
  const exit=await lifecycle.close();
  assert.equal(invalid,null);
  assert.equal(buffer.trim(),'','stdout 末尾包含未完成协议行');
  assert.equal(exit.code,0,'MCP 进程非正常退出');
  console.log('passed',listed.tools.map(t=>t.name));
} catch(error) {console.error(error.message);process.exitCode=1;}
finally {try{await lifecycle.close();}catch(error){console.error(error.message);process.exitCode=1;}}
