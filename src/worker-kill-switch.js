import {cf,scriptPath,liveVersions,inspect} from "./cloudflare-api.js";
const STUB = 'export default { fetch() { return new Response("Service paused: spending guard", {status:503,headers:{"Retry-After":"3600"}}); }, scheduled() {}, queue(batch) { batch.retryAll({delaySeconds:43200}); } };';
const key = name => "KILLED:"+name;
const exact = (a,b) => a.length===b.length && a.every(v=>b.some(w=>v.version_id===w.version_id && v.percentage===w.percentage));
async function deploy(env,name,versions) {
  await cf(env,scriptPath(name)+"/deployments",{method:"POST",headers:{"Content-Type":"application/json"},
    body:JSON.stringify({strategy:"percentage",versions,annotations:{"workers/message":"strict spend guard"}})});
  if (!exact(await liveVersions(env,name),versions)) throw Error("deployment not verified; retry required");
}
export async function killScript(env,name,reason) {
  const live = await liveVersions(env,name);
  let saved = await env.GUARD_KV.get(key(name),"json");
  if (saved && !saved.stubVersion) throw Error("legacy restore state; migrate manually");
  if (!saved) {
    await inspect(env,name,live);
    const form = new FormData();
    form.append("metadata",JSON.stringify({main_module:"index.js",compatibility_date:"2026-12-01",bindings:[]}));
    form.append("index.js",new Blob([STUB],{type:"application/javascript+module"}),"index.js");
    const v = await cf(env,scriptPath(name)+"/versions",{method:"POST",body:form});
    if (!v.id) throw Error("missing stub version");
    saved = {previous:live,stubVersion:v.id,at:new Date().toISOString(),reason,state:"pending"};
    // Save the rollback point before any deployment. Pending is never treated as killed.
    await env.GUARD_KV.put(key(name),JSON.stringify(saved));
  }
  const target = [{version_id:saved.stubVersion,percentage:100}];
  if (!exact(live,target)) {
    await inspect(env,name,live);
    await deploy(env,name,target);
  }
  // The saved record is a rollback point, not proof of shutdown. Verify live on each check.
  return {name,killed:true,verified:true};
}
export async function restoreScript(env,name) {
  const saved = await env.GUARD_KV.get(key(name),"json");
  if (!saved) return {name,skipped:"no restore point"};
  if (!saved.stubVersion) throw Error("legacy restore state; migrate manually");
  const live = await liveVersions(env,name);
  if (!exact(live,[{version_id:saved.stubVersion,percentage:100}]) && !exact(live,saved.previous)) throw Error("live version changed; manual reconciliation required");
  if (!exact(live,saved.previous)) await deploy(env,name,saved.previous);
  await env.GUARD_KV.delete(key(name));
  return {name,restored:true,verified:true};
}
export async function listKilled(env) {
  const names=[]; let cursor;
  do {
    const page=await env.GUARD_KV.list({prefix:"KILLED:",...(cursor?{cursor}:{})});
    names.push(...page.keys.map(k=>k.name.slice(7)));
    if (page.list_complete) return names;
    if (!page.cursor || page.cursor===cursor) throw Error("invalid KV cursor");
    cursor=page.cursor;
  } while(true);
}
