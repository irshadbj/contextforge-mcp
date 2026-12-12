type OAuthEnv = { DB:D1Database; DASHBOARD_PASSWORD:string };
type Client = {client_id:string;client_secret:string|null;redirect_uris:string;token_endpoint_auth_method:string;client_name:string};
const enc=new TextEncoder();
const b64=(b:Uint8Array)=>btoa(String.fromCharCode(...b)).replace(/\+/g,"-").replace(/\//g,"_").replace(/=+$/g,"");
const random=(n=32)=>{const b=new Uint8Array(n);crypto.getRandomValues(b);return b64(b)};
const hash=async(s:string)=>b64(new Uint8Array(await crypto.subtle.digest("SHA-256",enc.encode(s))));
const json=(v:unknown,status=200)=>Response.json(v,{status,headers:{"cache-control":"no-store","access-control-allow-origin":"*"}});
const paths=["/.well-known/oauth-authorization-server","/.well-known/oauth-protected-resource/mcp","/.well-known/oauth-protected-resource","/register","/authorize","/token"];
export const isOAuthPath=(path:string)=>paths.includes(path);
const validRedirect=(s:string)=>{try{const u=new URL(s);return u.protocol==="https:"||u.hostname==="localhost"||u.hostname==="127.0.0.1"}catch{return false}};
const esc=(s:string)=>s.replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]||c));
async function client(env:OAuthEnv,id:string){return env.DB.prepare("SELECT client_id,client_secret,redirect_uris,token_endpoint_auth_method,client_name FROM oauth_clients WHERE client_id=?").bind(id).first<Client>()}
function loginPage(c:string,hidden:Record<string,string>,error=""){
 const fields=Object.entries(hidden).map(([k,v])=>'<input type="hidden" name="'+esc(k)+'" value="'+esc(v)+'">').join("");
 return new Response('<!doctype html><html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>ContextForge authorization</title><body style="font:16px system-ui;max-width:440px;margin:8vh auto;padding:24px"><h1>Authorize '+esc(c)+'</h1><p>This client requests read access to your ContextForge study library.</p>'+(error?'<p style="color:#b42318">'+esc(error)+'</p>':"")+'<form method="post" action="/authorize">'+fields+'<label>Dashboard password</label><input name="password" type="password" required autocomplete="current-password" style="display:block;width:100%;padding:12px;margin:8px 0 18px"><label><input type="checkbox" name="approve" value="yes" required> Allow read access</label><button style="display:block;padding:12px;margin-top:18px">Authorize</button></form></body></html>',{headers:{"content-type":"text/html; charset=utf-8","cache-control":"no-store","x-content-type-options":"nosniff"}});
}
export async function validateOAuthBearer(request:Request,env:OAuthEnv){
 const token=request.headers.get("authorization")?.match(/^Bearer\s+(.+)$/i)?.[1];if(!token)return false;
 const row=await env.DB.prepare("SELECT resource,expires_at FROM oauth_tokens WHERE token_hash=?").bind(await hash(token)).first<{resource:string;expires_at:number}>();
 return !!row&&row.expires_at>Date.now()&&row.resource===new URL(request.url).origin+"/mcp";
}
export async function handleOAuth(request:Request,env:OAuthEnv,path:string){
 const u=new URL(request.url),origin=u.origin,issuer=origin,resource=origin+"/mcp";
 if(request.method==="OPTIONS")return new Response(null,{status:204,headers:{"access-control-allow-origin":"*","access-control-allow-methods":"GET,POST,OPTIONS","access-control-allow-headers":"authorization,content-type"}});
 if(path==="/.well-known/oauth-authorization-server"&&request.method==="GET")return json({issuer,authorization_endpoint:origin+"/authorize",token_endpoint:origin+"/token",registration_endpoint:origin+"/register",response_types_supported:["code"],grant_types_supported:["authorization_code"],code_challenge_methods_supported:["S256"],token_endpoint_auth_methods_supported:["none","client_secret_post"],scopes_supported:["contextforge.read"],authorization_response_iss_parameter_supported:true});
 if((path==="/.well-known/oauth-protected-resource/mcp"||path==="/.well-known/oauth-protected-resource")&&request.method==="GET")return json({resource,authorization_servers:[issuer],scopes_supported:["contextforge.read"],bearer_methods_supported:["header"]});
 if(path==="/register"&&request.method==="POST"){
  const body=await request.json().catch(()=>null) as any,uris=body?.redirect_uris;
  if(!Array.isArray(uris)||!uris.length||uris.length>10||!uris.every((x:unknown)=>typeof x==="string"&&validRedirect(x)))return json({error:"invalid_client_metadata"},400);
  const method=body.token_endpoint_auth_method==="client_secret_post"?"client_secret_post":"none",id="cf_"+random(18),secret=method==="none"?null:random();
  const name=typeof body.client_name==="string"?body.client_name.slice(0,120):"MCP client";
  await env.DB.prepare("INSERT INTO oauth_clients(client_id,client_secret,redirect_uris,token_endpoint_auth_method,client_name) VALUES(?,?,?,?,?)").bind(id,secret,JSON.stringify(uris),method,name).run();
  return json({client_id:id,...(secret?{client_secret:secret,client_secret_expires_at:0}:{}),client_name:name,redirect_uris:uris,grant_types:["authorization_code"],response_types:["code"],token_endpoint_auth_method:method},201);
 }
 if(path==="/authorize"&&request.method==="GET"){
  const p=u.searchParams,c=await client(env,p.get("client_id")||""),redirect=p.get("redirect_uri")||"",challenge=p.get("code_challenge")||"",state=p.get("state")||"";
  if(!c||!(JSON.parse(c.redirect_uris) as string[]).includes(redirect)||!validRedirect(redirect)||p.get("response_type")!=="code"||p.get("code_challenge_method")!=="S256"||!/^[A-Za-z0-9_-]{43,128}$/.test(challenge)||!state||p.get("resource")&&p.get("resource")!==resource)return json({error:"invalid_request"},400);
  return loginPage(c.client_name,{client_id:c.client_id,redirect_uri:redirect,code_challenge:challenge,state,resource});
 }
 if(path==="/authorize"&&request.method==="POST"){
  const p=await request.formData(),id=String(p.get("client_id")||""),c=await client(env,id),redirect=String(p.get("redirect_uri")||""),challenge=String(p.get("code_challenge")||""),state=String(p.get("state")||"");
  if(!c||!(JSON.parse(c.redirect_uris) as string[]).includes(redirect)||!validRedirect(redirect)||!/^[A-Za-z0-9_-]{43,128}$/.test(challenge)||p.get("approve")!=="yes"||!env.DASHBOARD_PASSWORD||p.get("password")!==env.DASHBOARD_PASSWORD)return loginPage(c?.client_name||"MCP client",{client_id:id,redirect_uri:redirect,code_challenge:challenge,state},"Authorization failed. Check the dashboard password and try again.");
  const code=random(),expires=Date.now()+300000;
  await env.DB.prepare("INSERT INTO oauth_codes(code_hash,client_id,redirect_uri,code_challenge,resource,expires_at) VALUES(?,?,?,?,?,?)").bind(await hash(code),id,redirect,challenge,resource,expires).run();
  const target=new URL(redirect);target.searchParams.set("code",code);target.searchParams.set("state",state);target.searchParams.set("iss",issuer);return Response.redirect(target.toString(),302);
 }
 if(path==="/token"&&request.method==="POST"){
  const p=await request.formData(),id=String(p.get("client_id")||""),c=await client(env,id);
  if(!c)return json({error:"invalid_client"},401);
  if(c.token_endpoint_auth_method==="client_secret_post"&&c.client_secret!==String(p.get("client_secret")||""))return json({error:"invalid_client"},401);
  if(p.get("grant_type")!=="authorization_code")return json({error:"unsupported_grant_type"},400);
  const code=String(p.get("code")||""),redirect=String(p.get("redirect_uri")||""),verifier=String(p.get("code_verifier")||"");
  const row=await env.DB.prepare("SELECT code_hash,client_id,redirect_uri,code_challenge,resource,expires_at FROM oauth_codes WHERE code_hash=?").bind(await hash(code)).first<{code_hash:string;client_id:string;redirect_uri:string;code_challenge:string;resource:string;expires_at:number}>();
  if(!row||row.client_id!==id||row.redirect_uri!==redirect||row.expires_at<Date.now()||!verifier||await hash(verifier)!==row.code_challenge)return json({error:"invalid_grant"},400);
  await env.DB.prepare("DELETE FROM oauth_codes WHERE code_hash=?").bind(row.code_hash).run();
  const access=random(),expires=Date.now()+30*24*60*60*1000;
  await env.DB.prepare("INSERT INTO oauth_tokens(token_hash,client_id,resource,expires_at) VALUES(?,?,?,?)").bind(await hash(access),id,row.resource,expires).run();
  return json({access_token:access,token_type:"Bearer",expires_in:30*24*60*60,scope:"contextforge.read"});
 }
 return new Response("Not found",{status:404});
}
