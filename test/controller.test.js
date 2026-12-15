import test from "node:test";
import assert from "node:assert/strict";
import worker,{check} from "../src/index.js";

function fixture(extra={}) {
 const memory=new Map();
 const env={CF_ACCOUNT_ID:"test",CF_API_TOKEN:"secret-api",GUARD_ADMIN_KEY:"secret-admin",GUARD_NAME:"cf-spend-guard-strict",GUARD_SCOPE:"",BILLING_DAY:"1",DRY_RUN:"true",MAINTENANCE_MODE:"false",GUARD_KV:{
  get:async(k)=>memory.has(k)?JSON.parse(memory.get(k)):null,
  put:async(k,v)=>memory.set(k,v),
  delete:async(k)=>memory.delete(k),
  list:async({prefix})=>({list_complete:true,keys:[...memory.keys()].filter(k=>k.startsWith(prefix)).map(name=>({name}))})
 },...extra};
 return {env,memory};
}
const analytics=(rowsRead=0)=>Response.json({data:{viewer:{accounts:[{d1:[{sum:{rowsRead,rowsWritten:0}}],workers:[{sum:{requests:0}}]}]}}});
test("dry-run trips and persists latch across billing rollover without deployment",async()=>{
 const {env,memory}=fixture(); let read=16e9; const old=globalThis.fetch;
 globalThis.fetch=async url=>{assert.ok(url.endsWith("/graphql"));return analytics(read);};
 try {
  const first=await check(env,new Date("2026-12-15T00:00Z"));
  assert.equal(first.latched,true);assert.equal(first.mode,"dry-run");
  assert.deepEqual(first.actions,[]);assert.ok(memory.has("STRICT:LATCH"));
  read=0;
  const next=await check(env,new Date("2027-01-01T00:00Z"));
  assert.equal(next.latched,true);assert.deepEqual(next.result.reasons,[]);
 }finally{globalThis.fetch=old;}
});
test("armed analytics outage triggers emergency inventory, excludes guard, reports errors",async()=>{
 const {env}=fixture({DRY_RUN:"false"});const old=globalThis.fetch;
 const calls=[];
 globalThis.fetch=async(url,init)=>{
  const path=new URL(url).pathname;calls.push(path);
  if(path.endsWith("/graphql"))return Response.json({errors:[{message:"test"}]},{status:503});
  if(path.endsWith("/workers/scripts"))return Response.json({success:true,result:[{id:"cf-spend-guard-strict"},{id:"production"}]});
  return Response.json({success:false},{status:500});
 };
 try{
  const state=await check(env,new Date("2026-12-15T00:00Z"));
  assert.equal(state.latched,true);
  assert.deepEqual(state.result.reasons,["analytics-unavailable"]);
  assert.equal(state.actions[0].name,"production");assert.ok(state.actions[0].error);
  assert.ok(!calls.some(p=>p.includes("cf-spend-guard-strict")));
 }finally{globalThis.fetch=old;}
});
test("status is read-only and requires separate admin key",async()=>{
 const {env}=fixture();
 const req=key=>new Request("https://guard.example/status",{headers:{"x-guard-key":key}});
 assert.equal((await worker.fetch(req("secret-api"),env)).status,403);
 assert.equal((await worker.fetch(req("wrong"),env)).status,403);
 const r=await worker.fetch(req("secret-admin"),env);
 assert.equal(r.status,200);assert.deepEqual(await r.json(),{state:null,restorePoints:[]});
 const restore=new Request("https://guard.example/restore?script=production",{method:"POST",headers:{"x-guard-key":"secret-admin"}});
 assert.equal((await worker.fetch(restore,env)).status,404);
});
