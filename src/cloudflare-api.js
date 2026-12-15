const API = "https://api.cloudflare.com/client/v4";
export async function cf(env, path, init = {}) {
  const res = await fetch(API + "/accounts/" + env.CF_ACCOUNT_ID + path, {
    ...init, headers: {Authorization: "Bearer " + env.CF_API_TOKEN, ...init.headers},
  });
  const json = await res.json();
  if (!res.ok || json.success !== true || json.result == null) throw Error((init.method || "GET") + " Cloudflare HTTP " + res.status);
  return json.result;
}
export async function graphql(env, query, variables) {
  const res = await fetch(API + "/graphql", {method:"POST", headers:{
    Authorization:"Bearer " + env.CF_API_TOKEN, "Content-Type":"application/json"
  },body:JSON.stringify({query,variables})});
  const json = await res.json();
  if (!res.ok || json.errors?.length || json.data?.viewer?.accounts?.length !== 1) throw Error("analytics unavailable");
  return json.data.viewer.accounts[0];
}
export async function listScripts(env) {
  const scripts = await cf(env, "/workers/scripts");
  if (!Array.isArray(scripts)) throw Error("invalid script inventory");
  return scripts.map(s => {
    if (typeof s.id !== "string" || !s.id) throw Error("invalid script name");
    return {name:s.id};
  });
}
export function scriptPath(name) {
  return "/workers/scripts/" + encodeURIComponent(name);
}
export async function liveVersions(env,name) {
  const result = await cf(env,scriptPath(name)+"/deployments");
  const versions = result.deployments?.[0]?.versions;
  if (!Array.isArray(versions) || !versions.length ||
      versions.some(v => !v.version_id || !Number.isFinite(v.percentage)) ||
      Math.abs(versions.reduce((n,v)=>n+v.percentage,0)-100)>0.001) throw Error("invalid live deployment");
  return versions.map(({version_id,percentage})=>({version_id,percentage}));
}
export async function inspect(env,name,versions) {
  for (const v of versions) {
    const data = await cf(env,scriptPath(name)+"/versions/"+encodeURIComponent(v.version_id));
    const resources = data.resources;
    if (!Array.isArray(resources?.bindings)) throw Error("unknown bindings");
    if (resources.bindings.some(b=>b.type==="durable_object_namespace" && (!b.script_name || b.script_name===name)) ||
        (data.metadata?.has_durable_objects === true) ||
        (resources.script?.handlers || []).includes("queue")) throw Error("unsupported DO or queue worker");
  }
}
