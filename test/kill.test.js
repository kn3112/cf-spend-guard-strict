import test from "node:test";
import assert from "node:assert/strict";
import {killScript,restoreScript} from "../src/worker-kill-switch.js";
test("failed deployment retains restore point; retries; re-kills CI drift; verified restore",async()=>{
 const mem=new Map(); let live=[{version_id:"original",percentage:100}], fail=true, uploads=0;
 const env={CF_ACCOUNT_ID:"test",CF_API_TOKEN:"test",GUARD_KV:{
  get:async(k)=>mem.has(k)?JSON.parse(mem.get(k)):null,put:async(k,v)=>mem.set(k,v),delete:async k=>mem.delete(k)}};
 const originalFetch=globalThis.fetch;
 globalThis.fetch=async(url,init)=>{
  const path=new URL(url).pathname;
  const ok=result=>Response.json({success:true,result});
  if(path.endsWith("/deployments") && init.method==="POST"){
   if(fail){fail=false;return Response.json({success:false},{status:500});}
   live=JSON.parse(init.body).versions;return ok({});
  }
  if(path.endsWith("/deployments")) return ok({deployments:[{versions:live}]});
  if(path.endsWith("/versions")){uploads++;return ok({id:"stub"});}
  if(path.includes("/versions/")) return ok({resources:{bindings:[]}});
  throw Error("unexpected request");
 };
 try{
  await assert.rejects(killScript(env,"app","test"));
  assert.equal(JSON.parse(mem.get("KILLED:app")).state,"pending");
  assert.equal(live[0].version_id,"original");
  assert.equal((await killScript(env,"app","test")).verified,true);
  assert.equal(live[0].version_id,"stub");
  live=[{version_id:"ci",percentage:100}];
  await killScript(env,"app","latched");
  assert.equal(live[0].version_id,"stub");
  assert.equal(uploads,1);
  await restoreScript(env,"app");
  assert.equal(live[0].version_id,"original");
  assert.equal(mem.size,0);
 }finally{globalThis.fetch=originalFetch;}
});
