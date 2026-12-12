type OAuthEnv = { DB:D1Database; DASHBOARD_PASSWORD:string };
type Client = {client_id:string;client_secret:string|null;redirect_uris:string;token_endpoint_auth_method:string;client_name:string};
const enc=new TextEncoder();
const b64=(b:Uint8Array)=>btoa(String.fromCharCode(...b)).replace(/\+/g,"-").replace(/\//g,"_").replace(/=+$/g,"");
const random=(n=32)=>{const b=new Uint8Array(n);crypto.getRandomValues(b);return b64(b)};
const hash=async(s:string)=>b64(new Uint8Array(await crypto.subtle.digest("SHA-256",enc.encode(s))));
const json=(v:unknown,status=200)=>Response.json(v,{status,headers:{"cache-control":"no-store","access-control-allow-origin":"*"}});
const paths=["/.well-known/oauth-authorization-server","/.well-known/oauth-protected-resource/mcp","/.well-known/oauth-protected-resource","/register","/authorize","/token"];
const GOOGLE_REDIRECT_HOSTS=new Set(["oauth-redirect.googleusercontent.com","oauth-redirect-sandbox.googleusercontent.com","oauth-redirect-test.googleusercontent.com"]);
export const isOAuthPath=(path:string)=>paths.includes(path);
const validRedirect=(s:string)=>{
 try{
  const u=new URL(s);
  if(u.protocol!=="https:"&&u.hostname!=="localhost"&&u.hostname!=="127.0.0.1")return false;
  if(s.includes("*"))return u.protocol==="https:"&&GOOGLE_REDIRECT_HOSTS.has(u.hostname)&&!u.search&&!u.hash&&/^\/(r|a)\/\*$/.test(u.pathname);
  return true;
 }catch{return false}
};
const redirectMatches=(registered:string,actual:string)=>registered===actual||(registered.endsWith("/*")&&actual.startsWith(registered.slice(0,-1))&&(()=>{try{const a=new URL(registered.replace(/\*$/,"placeholder")),b=new URL(actual);return a.origin===b.origin&&!b.hash}catch{return false}})());
const esc=(s:string)=>s.replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]||c));
async function client(env:OAuthEnv,id:string){return env.DB.prepare("SELECT client_id,client_secret,redirect_uris,token_endpoint_auth_method,client_name FROM oauth_clients WHERE client_id=?").bind(id).first<Client>()}
function loginPage(c:string,hidden:Record<string,string>,error=""){
 const fields=Object.entries(hidden).map(([k,v])=>'<input type="hidden" name="'+esc(k)+'" value="'+esc(v)+'">').join("");
 const write=hidden.scope?.split(/\\s+/).includes("contextforge.write");
 const extra=write?'<p><label><input type="checkbox" name="approve_write" value="yes" required> Allow write access (create, upload, edit and delete)</label></p>':"";
 return new Response('<!doctype html><html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>ContextForge authorization</title><body style="font:16px system-ui;max-width:440px;margin:8vh auto;padding:24px"><h1>Authorize '+esc(c)+'</h1><p>This client requests access to your ContextForge study library.</p>'+(error?'<p style="color:#b42318">'+esc(error)+'</p>':"")+'<form method="post" action="/authorize">'+fields+'<label>Dashboard password</label><input name="password" type="password" required autocomplete="current-password" style="display:block;width:100%;padding:12px;margin:8px 0 18px"><label><input type="checkbox" name="approve" value="yes" required> Allow read access</label>'+extra+'<button style="display:block;padding:12px;margin-top:18px">Authorize</button></form></body></html>',{headers:{"content-type":"text/html; charset=utf-8","cache-control":"no-store","x-content-type-options":"nosniff"}});
}
function basicClient(request:Request):{id:string;secret:string}|null{
 const value=request.headers.get("authorization")||"";
 if(!value.startsWith("Basic "))return null;
 try{const decoded=atob(value.slice(6)),i=decoded.indexOf(":");if(i<0)return null;return{id:decodeURIComponent(decoded.slice(0,i)),secret:decodeURIComponent(decoded.slice(i+1))}}catch{return null}
}
export async function validateOAuthBearer(request:Request,env:OAuthEnv):Promise<string|false>{
 const token=request.headers.get("authorization")?.match(/^Bearer\\s+(.+)$/i)?.[1];if(!token)return false;
 const row=await env.DB.prepare("SELECT resource,expires_at,scope FROM oauth_tokens WHERE token_hash=?").bind(await hash(token)).first<{resource:string;expires_at:number;scope:string}>();
 return row&&row.expires_at>Date.now()&&row.resource===new URL(request.url).origin+"/mcp"?row.scope:false;
}
export async function handleOAuth(request:Request,env:OAuthEnv,path:string){
 const u=new URL(request.url),origin=u.origin,issuer=origin,resource=origin+"/mcp";
 if(request.method==="OPTIONS")return new Response(null,{status:204,headers:{"access-control-allow-origin":"*","access-control-allow-methods":"GET,POST,OPTIONS","access-control-allow-headers":"authorization,content-type"}});
 if(path==="/.well-known/oauth-authorization-server"&&request.method==="GET")return json({issuer,authorization_endpoint:origin+"/authorize",token_endpoint:origin+"/token",registration_endpoint:origin+"/register",response_types_supported:["code"],grant_types_supported:["authorization_code"],code_challenge_methods_supported:["S256"],token_endpoint_auth_methods_supported:["none","client_secret_post","client_secret_basic"],scopes_supported:["contextforge.read","contextforge.write"],authorization_response_iss_parameter_supported:true,client_id_metadata_document_supported:false});
 if((path==="/.well-known/oauth-protected-resource/mcp"||path==="/.well-known/oauth-protected-resource")&&request.method==="GET")return json({resource,authorization_servers:[issuer],scopes_supported:["contextforge.read","contextforge.write"],bearer_methods_supported:["header"]});
 if(path==="/register"&&request.method==="POST"){
  const body=await request.json().catch(()=>null) as any,uris=body?.redirect_uris;
  if(!body||!Array.isArray(uris)||!uris.length||uris.length>10||!uris.every((x:unknown)=>typeof x==="string"&&validRedirect(x)))return json({error:"invalid_client_metadata",error_description:"redirect_uris must contain valid HTTPS callback URLs. Google Gemini callback patterns are supported."},400);
  if(body.grant_types&&!Array.isArray(body.grant_types)||Array.isArray(body.grant_types)&&!body.grant_types.includes("authorization_code"))return json({error:"invalid_client_metadata",error_description:"Only authorization_code is supported."},400);
  if(body.response_types&&!Array.isArray(body.response_types)||Array.isArray(body.response_types)&&!body.response_types.includes("code"))return json({error:"invalid_client_metadata",error_description:"Only the code response type is supported."},400);
  const requested=body.token_endpoint_auth_method;
  const method=requested===undefined?"client_secret_basic":requested;
  if(!["none","client_secret_post","client_secret_basic"].includes(method))return json({error:"invalid_client_metadata",error_description:"Supported token endpoint authentication methods are none, client_secret_post, and client_secret_basic."},400);
  const id="cf_"+random(18),secret=method==="none"?null:random();
  const name=typeof body.client_name==="string"?body.client_name.slice(0,120):"Gemini MCP client";
  await env.DB.prepare("INSERT INTO oauth_clients(client_id,client_secret,redirect_uris,token_endpoint_auth_method,client_name) VALUES(?,?,?,?,?)").bind(id,secret,JSON.stringify(uris),method,name).run();
  return json({client_id:id,...(secret?{client_secret:secret,client_secret_expires_at:0}:{}),client_id_issued_at:Math.floor(Date.now()/1000),client_name:name,redirect_uris:uris,grant_types:["authorization_code"],response_types:["code"],token_endpoint_auth_method:method},201);
 }
 if(path==="/authorize"&&request.method==="GET"){
  const p=u.searchParams,c=await client(env,p.get("client_id")||""),redirect=p.get("redirect_uri")||"",challenge=p.get("code_challenge")||"",state=p.get("state")||"";
  const requested=(p.get("scope")||"contextforge.read").trim().split(/\\s+/);
  const scope=[...new Set(requested)].sort().join(" ");
  const registered=c?(JSON.parse(c.redirect_uris) as string[]):[];
  if(!c||!registered.some(x=>redirectMatches(x,redirect))||!validRedirect(redirect)||p.get("response_type")!=="code"||p.get("code_challenge_method")!=="S256"||!/^[A-Za-z0-9_-]{43,128}$/.test(challenge)||!state||!requested.includes("contextforge.read")||requested.some(x=>!["contextforge.read","contextforge.write"].includes(x))||p.get("resource")&&p.get("resource")!==resource)return json({error:"invalid_request"},400);
  return loginPage(c.client_name,{client_id:c.client_id,redirect_uri:redirect,code_challenge:challenge,state,resource,scope});
 }
 if(path==="/authorize"&&request.method==="POST"){
  const p=await request.formData(),id=String(p.get("client_id")||""),c=await client(env,id),redirect=String(p.get("redirect_uri")||""),challenge=String(p.get("code_challenge")||""),state=String(p.get("state")||""),scope=String(p.get("scope")||"contextforge.read");
  const registered=c?(JSON.parse(c.redirect_uris) as string[]):[];
  const scopes=scope.split(/\\s+/);
  if(!c||!registered.some(x=>redirectMatches(x,redirect))||!validRedirect(redirect)||!/^[A-Za-z0-9_-]{43,128}$/.test(challenge)||!state||!scopes.includes("contextforge.read")||scopes.some(x=>!["contextforge.read","contextforge.write"].includes(x))||p.get("approve")!=="yes"||scopes.includes("contextforge.write")&&p.get("approve_write")!=="yes"||!env.DASHBOARD_PASSWORD||p.get("password")!==env.DASHBOARD_PASSWORD)return loginPage(c?.client_name||"MCP client",{client_id:id,redirect_uri:redirect,code_challenge:challenge,state,resource,scope},"Authorization failed. Check the password and approve every requested permission.");
  const code=random(),expires=Date.now()+300000;
  await env.DB.prepare("INSERT INTO oauth_codes(code_hash,client_id,redirect_uri,code_challenge,resource,scope,expires_at) VALUES(?,?,?,?,?,?,?)").bind(await hash(code),id,redirect,challenge,resource,scope,expires).run();
  const target=new URL(redirect);target.searchParams.set("code",code);target.searchParams.set("state",state);target.searchParams.set("iss",issuer);return Response.redirect(target.toString(),302);
 }
 if(path==="/token"&&request.method==="POST"){
  const p=await request.formData(),basic=basicClient(request),id=basic?.id||String(p.get("client_id")||""),c=await client(env,id);
  if(!c)return json({error:"invalid_client"},401);
  if(c.token_endpoint_auth_method==="client_secret_post"&&c.client_secret!==String(p.get("client_secret")||""))return json({error:"invalid_client"},401);
  if(c.token_endpoint_auth_method==="client_secret_basic"&&(!basic||basic.secret!==c.client_secret))return json({error:"invalid_client"},401);
  if(p.get("grant_type")!=="authorization_code")return json({error:"unsupported_grant_type"},400);
  const code=String(p.get("code")||""),redirect=String(p.get("redirect_uri")||""),verifier=String(p.get("code_verifier")||"");
  const row=await env.DB.prepare("SELECT code_hash,client_id,redirect_uri,code_challenge,resource,scope,expires_at FROM oauth_codes WHERE code_hash=?").bind(await hash(code)).first<{code_hash:string;client_id:string;redirect_uri:string;code_challenge:string;resource:string;scope:string;expires_at:number}>();
  if(!row||row.client_id!==id||row.redirect_uri!==redirect||row.expires_at<Date.now()||!verifier||await hash(verifier)!==row.code_challenge)return json({error:"invalid_grant"},400);
  await env.DB.prepare("DELETE FROM oauth_codes WHERE code_hash=?").bind(row.code_hash).run();
  const access=random(),expires=Date.now()+30*24*60*60*1000;
  await env.DB.prepare("INSERT INTO oauth_tokens(token_hash,client_id,resource,scope,expires_at) VALUES(?,?,?,?,?)").bind(await hash(access),id,row.resource,row.scope,expires).run();
  return json({access_token:access,token_type:"Bearer",expires_in:30*24*60*60,scope:row.scope});
 }
 return new Response("Not found",{status:404});
}
