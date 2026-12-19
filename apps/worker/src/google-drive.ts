type DriveEnv = {
  DB: D1Database;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  GOOGLE_API_KEY?: string;
  GOOGLE_CLOUD_PROJECT_NUMBER?: string;
  GOOGLE_TOKEN_ENCRYPTION_KEY?: string;
};
type Connection = { access_token_cipher:string; refresh_token_cipher:string; token_expires_at:number; granted_scopes:string; google_email:string|null };
const enc = new TextEncoder();
const b64 = (bytes:Uint8Array) => btoa(String.fromCharCode(...bytes));
const unb64 = (value:string) => Uint8Array.from(atob(value), c=>c.charCodeAt(0));
const random = (n=32) => { const bytes=new Uint8Array(n); crypto.getRandomValues(bytes); return b64(bytes).replace(/\+/g,"-").replace(/\//g,"_").replace(/=+$/g,""); };
const digest = async (value:string) => b64(new Uint8Array(await crypto.subtle.digest("SHA-256",enc.encode(value))));
const json = (value:unknown,status=200) => Response.json(value,{status,headers:{"cache-control":"no-store"}});
const redirectUri = (request:Request) => new URL("/drive/callback",new URL(request.url).origin).toString();
async function encryptionKey(env:DriveEnv) {
  if(!env.GOOGLE_TOKEN_ENCRYPTION_KEY) throw new Error("GOOGLE_TOKEN_ENCRYPTION_KEY is not configured.");
  const raw=unb64(env.GOOGLE_TOKEN_ENCRYPTION_KEY);
  if(raw.length!==32) throw new Error("GOOGLE_TOKEN_ENCRYPTION_KEY must be base64-encoded 32 random bytes.");
  return crypto.subtle.importKey("raw",raw,{name:"AES-GCM"},false,["encrypt","decrypt"]);
}
async function encrypt(env:DriveEnv,value:string) {
  const iv=crypto.getRandomValues(new Uint8Array(12)),key=await encryptionKey(env);
  const cipher=await crypto.subtle.encrypt({name:"AES-GCM",iv},key,enc.encode(value));
  return b64(iv)+"."+b64(new Uint8Array(cipher));
}
async function decrypt(env:DriveEnv,value:string) {
  const [iv,cipher]=value.split(".");
  if(!iv||!cipher) throw new Error("Stored Google Drive credentials are invalid.");
  const key=await encryptionKey(env);
  const plain=await crypto.subtle.decrypt({name:"AES-GCM",iv:unb64(iv)},key,unb64(cipher));
  return new TextDecoder().decode(plain);
}
async function connection(env:DriveEnv) {
  return env.DB.prepare("SELECT access_token_cipher,refresh_token_cipher,token_expires_at,granted_scopes,google_email FROM google_drive_connections WHERE id='primary'").first<Connection>();
}
async function accessToken(env:DriveEnv) {
  const row=await connection(env);
  if(!row) throw new Error("Google Drive is not connected.");
  if(row.token_expires_at>Date.now()+60_000) return decrypt(env,row.access_token_cipher);
  const refresh=await decrypt(env,row.refresh_token_cipher);
  const body=new URLSearchParams({client_id:env.GOOGLE_CLIENT_ID||"",client_secret:env.GOOGLE_CLIENT_SECRET||"",refresh_token:refresh,grant_type:"refresh_token"});
  const response=await fetch("https://oauth2.googleapis.com/token",{method:"POST",headers:{"content-type":"application/x-www-form-urlencoded"},body});
  const data=await response.json() as {access_token?:string;expires_in?:number;error?:string};
  if(!response.ok||!data.access_token) throw new Error("Google token refresh failed: "+(data.error||response.status));
  const expiry=Date.now()+(Number(data.expires_in)||3600)*1000;
  await env.DB.prepare("UPDATE google_drive_connections SET access_token_cipher=?,token_expires_at=?,updated_at=datetime('now') WHERE id='primary'").bind(await encrypt(env,data.access_token),expiry).run();
  return data.access_token;
}
async function driveFetch(env:DriveEnv,path:string,init:RequestInit={}) {
  const token=await accessToken(env);
  const response=await fetch("https://www.googleapis.com/drive/v3/"+path,{...init,headers:{...(init.headers||{}),authorization:"Bearer "+token}});
  if(!response.ok) {
    const detail=await response.text().catch(()=>"");
    throw new Error("Google Drive API request failed ("+response.status+"): "+detail.slice(0,500));
  }
  return response;
}
export async function handleDriveCallback(request:Request,env:DriveEnv) {
  const url=new URL(request.url),state=url.searchParams.get("state")||"",code=url.searchParams.get("code")||"";
  if(!state||!code) return new Response("Google authorization was cancelled or incomplete.",{status:400});
  const stateHash=await digest(state);
  const saved=await env.DB.prepare("SELECT state_hash FROM google_drive_oauth_states WHERE state_hash=? AND expires_at>?").bind(stateHash,Date.now()).first<{state_hash:string}>();
  if(!saved) return new Response("The Google authorization state expired. Return to ContextForge and connect again.",{status:400});
  await env.DB.prepare("DELETE FROM google_drive_oauth_states WHERE state_hash=?").bind(stateHash).run();
  const tokenResponse=await fetch("https://oauth2.googleapis.com/token",{method:"POST",headers:{"content-type":"application/x-www-form-urlencoded"},body:new URLSearchParams({code,client_id:env.GOOGLE_CLIENT_ID||"",client_secret:env.GOOGLE_CLIENT_SECRET||"",redirect_uri:redirectUri(request),grant_type:"authorization_code"})});
  const tokens=await tokenResponse.json() as {access_token?:string;refresh_token?:string;expires_in?:number;scope?:string;error?:string};
  if(!tokenResponse.ok||!tokens.access_token) return new Response("Google token exchange failed: "+(tokens.error||tokenResponse.status),{status:502});
  const profileResponse=await fetch("https://www.googleapis.com/oauth2/v2/userinfo",{headers:{authorization:"Bearer "+tokens.access_token}});
  const profile=profileResponse.ok?await profileResponse.json() as {email?:string}: {};
  const previous=await connection(env);
  const refresh=tokens.refresh_token || (previous&&previous.google_email===profile.email?await decrypt(env,previous.refresh_token_cipher):"");
  if(!refresh) return new Response("Google did not return a refresh token for this account. Revoke the existing ContextForge grant in your Google Account and connect again.",{status:400});
  const expiry=Date.now()+(Number(tokens.expires_in)||3600)*1000;
  await env.DB.prepare("INSERT INTO google_drive_connections(id,google_email,access_token_cipher,refresh_token_cipher,token_expires_at,granted_scopes) VALUES('primary',?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET google_email=excluded.google_email,access_token_cipher=excluded.access_token_cipher,refresh_token_cipher=excluded.refresh_token_cipher,token_expires_at=excluded.token_expires_at,granted_scopes=excluded.granted_scopes,updated_at=datetime('now')").bind(profile.email||null,await encrypt(env,tokens.access_token),await encrypt(env,refresh),expiry,tokens.scope||"https://www.googleapis.com/auth/drive.file").run();
  const start=await driveFetch(env,"changes/startPageToken").then(r=>r.json() as Promise<{startPageToken:string}>);
  await env.DB.prepare("UPDATE google_drive_sync_state SET start_page_token=?,last_error=NULL,updated_at=datetime('now') WHERE id='primary'").bind(start.startPageToken).run();
  return Response.redirect(new URL("/?drive=connected",url.origin).toString(),302);
}
export async function handleDriveApi(request:Request,env:DriveEnv,path:string) {
  // Google Drive is optional. When configuration is absent or partial, do not touch Drive D1 tables.
  const configured=Boolean(env.GOOGLE_CLIENT_ID&&env.GOOGLE_CLIENT_SECRET&&env.GOOGLE_API_KEY&&env.GOOGLE_CLOUD_PROJECT_NUMBER&&env.GOOGLE_TOKEN_ENCRYPTION_KEY);
  if(!configured) {
    if(path==="/api/drive/status"&&request.method==="GET") return json({configured:false,connected:false,google_email:null,scopes:null,source_count:0,stale_count:0,missing_count:0});
    if(path==="/api/drive/sources"&&request.method==="GET") return json([]);
    if(path==="/api/drive/connect"||path==="/api/drive/picker-config") return json({error:"Google Drive is optional. Configure its OAuth and Picker credentials in Dashboard → Settings to enable it."},503);
    return json({error:"Google Drive is not configured. Local uploads and indexing are unaffected."},503);
  }
  if(path==="/api/drive/connect"&&request.method==="GET") {
    if(!env.GOOGLE_CLIENT_ID||!env.GOOGLE_CLIENT_SECRET||!env.GOOGLE_TOKEN_ENCRYPTION_KEY) return json({error:"Google Drive integration is not configured. Add its credentials in Dashboard → Settings first."},503);
    const state=random(32);
    await env.DB.prepare("DELETE FROM google_drive_oauth_states WHERE expires_at<?").bind(Date.now()).run();
    await env.DB.prepare("INSERT INTO google_drive_oauth_states(state_hash,expires_at) VALUES(?,?)").bind(await digest(state),Date.now()+10*60*1000).run();
    const params=new URLSearchParams({client_id:env.GOOGLE_CLIENT_ID,redirect_uri:redirectUri(request),response_type:"code",scope:"https://www.googleapis.com/auth/drive.file https://www.googleapis.com/auth/userinfo.email",access_type:"offline",prompt:"consent",include_granted_scopes:"true",state});
    return json({authorization_url:"https://accounts.google.com/o/oauth2/v2/auth?"+params.toString()});
  }
  if(path==="/api/drive/status"&&request.method==="GET") {
    const row=await connection(env);
    const sources=await env.DB.prepare("SELECT COUNT(*) AS total,SUM(CASE WHEN sync_status='stale' THEN 1 ELSE 0 END) AS stale,SUM(CASE WHEN sync_status='missing' THEN 1 ELSE 0 END) AS missing FROM google_drive_sources").first<{total:number;stale:number;missing:number}>();
    return json({configured:true,connected:Boolean(row),google_email:row?.google_email||null,scopes:row?.granted_scopes||null,source_count:sources?.total||0,stale_count:sources?.stale||0,missing_count:sources?.missing||0});
  }
  if(path==="/api/drive/picker-config"&&request.method==="GET") {
    if(!env.GOOGLE_API_KEY||!env.GOOGLE_CLOUD_PROJECT_NUMBER) return json({error:"Google Picker API key or Cloud project number is not configured."},503);
    return json({api_key:env.GOOGLE_API_KEY,app_id:env.GOOGLE_CLOUD_PROJECT_NUMBER});
  }
  if(path==="/api/drive/picker-token"&&request.method==="GET") return json({access_token:await accessToken(env)});
  if(path==="/api/drive/sources"&&request.method==="GET") {
    const rows=await env.DB.prepare("SELECT id,drive_file_id,name,mime_type,parent_folder_id,web_view_link,modified_time,revision_id,document_id,sync_status,last_synced_at,last_error FROM google_drive_sources ORDER BY name COLLATE NOCASE").all();
    return json(rows.results||[]);
  }
  if(path==="/api/drive/select"&&request.method==="POST") {
    const body=await request.json().catch(()=>null) as {file_ids?:string[]}|null;
    const ids=[...new Set((body?.file_ids||[]).filter(id=>typeof id==="string"&&id.length<=200))].slice(0,100);
    if(!ids.length) return json({error:"Select at least one file."},400);
    const token=await accessToken(env);
    for(const id of ids) {
      const response=await fetch("https://www.googleapis.com/drive/v3/files/"+encodeURIComponent(id)+"?fields=id,name,mimeType,parents,webViewLink,modifiedTime,version,md5Checksum,trashed",{headers:{authorization:"Bearer "+token}});
      if(!response.ok) throw new Error("Could not read selected Google Drive file "+id+" ("+response.status+").");
      const file=await response.json() as {id:string;name:string;mimeType:string;parents?:string[];webViewLink?:string;modifiedTime?:string;version?:string;md5Checksum?:string;trashed?:boolean};
      if(file.trashed) continue;
      let candidates=[file];
      if(file.mimeType==="application/vnd.google-apps.folder") {
        const q=new URLSearchParams({q:"'"+file.id+"' in parents and trashed=false",pageSize:"100",fields:"files(id,name,mimeType,parents,webViewLink,modifiedTime,version,md5Checksum,trashed),nextPageToken"});
        const listing=await fetch("https://www.googleapis.com/drive/v3/files?"+q.toString(),{headers:{authorization:"Bearer "+token}});
        if(!listing.ok) throw new Error("The selected folder is visible, but its authorized child files could not be listed ("+listing.status+").");
        const children=await listing.json() as {files?:typeof candidates};
        candidates=(children.files||[]).filter(child=>!child.trashed&&child.mimeType!=="application/vnd.google-apps.folder");
      }
      for(const candidate of candidates) {
        await env.DB.prepare("INSERT INTO google_drive_sources(id,drive_file_id,name,mime_type,parent_folder_id,web_view_link,modified_time,revision_id,md5_checksum) VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(drive_file_id) DO UPDATE SET name=excluded.name,mime_type=excluded.mime_type,parent_folder_id=excluded.parent_folder_id,web_view_link=excluded.web_view_link,modified_time=excluded.modified_time,revision_id=excluded.revision_id,md5_checksum=excluded.md5_checksum,sync_status=CASE WHEN google_drive_sources.modified_time<>excluded.modified_time THEN 'stale' ELSE google_drive_sources.sync_status END,updated_at=datetime('now')").bind(crypto.randomUUID(),candidate.id,candidate.name,candidate.mimeType,candidate.parents?.[0]||null,candidate.webViewLink||null,candidate.modifiedTime||null,candidate.version||null,candidate.md5Checksum||null).run();
      }
    }
    return json({selected:ids.length});
  }
  if(path==="/api/drive/sync"&&request.method==="POST") {
    const state=await env.DB.prepare("SELECT start_page_token FROM google_drive_sync_state WHERE id='primary'").first<{start_page_token:string|null}>();
    if(!state?.start_page_token) return json({error:"Drive change tracking is not initialized. Reconnect Google Drive."},409);
    let pageToken=state.start_page_token,changed=0,deleted=0,staleIds:string[]=[];
    for(let page=0;page<10;page++) {
      const params=new URLSearchParams({pageToken, pageSize:"100",fields:"nextPageToken,newStartPageToken,changes(fileId,removed,file(id,name,mimeType,parents,webViewLink,modifiedTime,version,md5Checksum,trashed))"});
      const data=await driveFetch(env,"changes?"+params.toString()).then(r=>r.json() as Promise<any>);
      for(const change of data.changes||[]) {
        const source=await env.DB.prepare("SELECT id,document_id FROM google_drive_sources WHERE drive_file_id=?").bind(change.fileId).first<{id:string;document_id:string|null}>();
        if(!source) continue;
        changed++;
        if(change.removed||change.file?.trashed) {
          deleted++;
          await env.DB.prepare("UPDATE google_drive_sources SET sync_status='missing',last_error='The file was deleted or access was revoked.',updated_at=datetime('now') WHERE id=?").bind(source.id).run();
          if(source.document_id) await env.DB.prepare("UPDATE documents SET active_job_id=NULL,status='failed',error_message='The Google Drive source was deleted or access was revoked.',updated_at=datetime('now') WHERE id=?").bind(source.document_id).run();
        } else {
          await env.DB.prepare("UPDATE google_drive_sources SET name=?,mime_type=?,modified_time=?,revision_id=?,md5_checksum=?,web_view_link=?,sync_status='stale',last_error=NULL,updated_at=datetime('now') WHERE id=?").bind(change.file.name,change.file.mimeType,change.file.modifiedTime,change.file.version,change.file.md5Checksum,change.file.webViewLink,source.id).run();
          if(source.document_id) await env.DB.prepare("UPDATE documents SET active_job_id=NULL,status='uploaded',error_message='The Google Drive source changed. Import / refresh it to update the index.',updated_at=datetime('now') WHERE id=?").bind(source.document_id).run();
          staleIds.push(change.fileId);
        }
      }
      if(data.nextPageToken) pageToken=data.nextPageToken;
      else if(data.newStartPageToken) {
        await env.DB.prepare("UPDATE google_drive_sync_state SET start_page_token=?,last_sync_at=datetime('now'),last_error=NULL,updated_at=datetime('now') WHERE id='primary'").bind(data.newStartPageToken).run();
        break;
      } else break;
    }
    return json({checked:true,changed,deleted,stale_file_ids:staleIds,notice:"Changed files are marked for re-import. Refresh their content from the dashboard to update the index."});
  }
  if(path==="/api/drive/attach"&&request.method==="POST") {
    const body=await request.json().catch(()=>null) as {drive_file_id?:string;document_id?:string}|null;
    if(!body?.drive_file_id||!body.document_id) return json({error:"drive_file_id and document_id are required."},400);
    const source=await env.DB.prepare("SELECT drive_file_id,revision_id,web_view_link FROM google_drive_sources WHERE drive_file_id=?").bind(body.drive_file_id).first<{drive_file_id:string;revision_id:string|null;web_view_link:string|null}>();
    if(!source) return json({error:"The selected Drive source was not found."},404);
    const doc=await env.DB.prepare("SELECT id FROM documents WHERE id=?").bind(body.document_id).first<{id:string}>();
    if(!doc) return json({error:"The indexed document was not found."},404);
    const previous=await env.DB.prepare("SELECT document_id FROM google_drive_sources WHERE drive_file_id=?").bind(body.drive_file_id).first<{document_id:string|null}>();
    const statements=[];
    if(previous?.document_id&&previous.document_id!==body.document_id) statements.push(env.DB.prepare("UPDATE documents SET active_job_id=NULL,status='uploaded',error_message='A newer version of this Google Drive source was imported.',updated_at=datetime('now') WHERE id=?").bind(previous.document_id));
    statements.push(
      env.DB.prepare("UPDATE google_drive_sources SET document_id=?,sync_status='indexed',last_synced_at=datetime('now'),last_error=NULL,updated_at=datetime('now') WHERE drive_file_id=?").bind(body.document_id,body.drive_file_id),
      env.DB.prepare("UPDATE documents SET source_type='google_drive',source_provider='google_drive',source_file_id=?,source_revision=?,source_url=?,updated_at=datetime('now') WHERE id=?").bind(body.drive_file_id,source.revision_id,source.web_view_link,body.document_id)
    );
    await env.DB.batch(statements);
    return json({attached:true,document_id:body.document_id});
  }
  const downloadMatch=path.match(/^\/api\/drive\/download\/([A-Za-z0-9_-]{5,200})$/);
  if(downloadMatch&&request.method==="GET") {
    const source=await env.DB.prepare("SELECT drive_file_id,name,mime_type FROM google_drive_sources WHERE drive_file_id=? AND sync_status<>'missing'").bind(downloadMatch[1]).first<{drive_file_id:string;name:string;mime_type:string}>();
    if(!source) return json({error:"Selected Google Drive file was not found or is no longer available."},404);
    const exports:Record<string,{mime:string;ext:string}> = {
      "application/vnd.google-apps.document":{mime:"application/vnd.openxmlformats-officedocument.wordprocessingml.document",ext:".docx"},
      "application/vnd.google-apps.spreadsheet":{mime:"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",ext:".xlsx"},
      "application/vnd.google-apps.presentation":{mime:"application/vnd.openxmlformats-officedocument.presentationml.presentation",ext:".pptx"}
    };
    const native=exports[source.mime_type];
    const path=native
      ?"files/"+encodeURIComponent(source.drive_file_id)+"/export?mimeType="+encodeURIComponent(native.mime)
      :"files/"+encodeURIComponent(source.drive_file_id)+"?alt=media";
    const file=await driveFetch(env,path);
    const name=source.name.replaceAll("/","_").replaceAll("\\","_").replaceAll('"',"_").replaceAll("\r","_").replaceAll("\n","_")+(native?.ext||"");
    return new Response(file.body,{headers:{"content-type":native?.mime||source.mime_type,"content-disposition":'attachment; filename="'+name.replace(/"/g,"_")+'"',"cache-control":"no-store"}});
  }
  if(path==="/api/drive/disconnect"&&request.method==="POST") {
    const row=await connection(env);
    if(row) {
      const token=await decrypt(env,row.refresh_token_cipher).catch(()=> "");
      if(token) await fetch("https://oauth2.googleapis.com/revoke?token="+encodeURIComponent(token),{method:"POST",headers:{"content-type":"application/x-www-form-urlencoded"}}).catch(()=>undefined);
    }
    await env.DB.prepare("UPDATE documents SET active_job_id=NULL,status='failed',error_message='Google Drive connection was disconnected.',updated_at=datetime('now') WHERE id IN (SELECT document_id FROM google_drive_sources WHERE document_id IS NOT NULL)").run();
    await env.DB.batch([
      env.DB.prepare("DELETE FROM google_drive_connections WHERE id='primary'"),
      env.DB.prepare("UPDATE google_drive_sources SET sync_status='missing',last_error='Google Drive disconnected.',updated_at=datetime('now')"),
      env.DB.prepare("UPDATE google_drive_sync_state SET start_page_token=NULL,last_sync_at=NULL,last_error=NULL,updated_at=datetime('now') WHERE id='primary'")
    ]);
    return json({disconnected:true});
  }
  return json({error:"Google Drive route not found."},404);
}
export async function scheduledDriveSync(env:DriveEnv) {
  // No credentials (or only a partial configuration) means Drive is disabled; skip all D1 work.
  if(!env.GOOGLE_CLIENT_ID||!env.GOOGLE_CLIENT_SECRET||!env.GOOGLE_API_KEY||!env.GOOGLE_CLOUD_PROJECT_NUMBER||!env.GOOGLE_TOKEN_ENCRYPTION_KEY) return;
  const row=await connection(env);
  if(!row) return;
  const state=await env.DB.prepare("SELECT start_page_token FROM google_drive_sync_state WHERE id='primary'").first<{start_page_token:string|null}>();
  if(!state?.start_page_token) return;
  let pageToken=state.start_page_token;
  for(let page=0;page<10;page++) {
    const params=new URLSearchParams({pageToken,pageSize:"100",fields:"nextPageToken,newStartPageToken,changes(fileId,removed,file(id,name,mimeType,modifiedTime,version,md5Checksum,webViewLink,trashed))"});
    const response=await driveFetch(env,"changes?"+params.toString());
    const data=await response.json() as any;
    for(const change of data.changes||[]) {
      const source=await env.DB.prepare("SELECT id,document_id FROM google_drive_sources WHERE drive_file_id=?").bind(change.fileId).first<{id:string;document_id:string|null}>();
      if(!source) continue;
      if(change.removed||change.file?.trashed) {
        await env.DB.prepare("UPDATE google_drive_sources SET sync_status='missing',last_error='The file was deleted or access was revoked.',updated_at=datetime('now') WHERE id=?").bind(source.id).run();
        if(source.document_id) await env.DB.prepare("UPDATE documents SET active_job_id=NULL,status='failed',error_message='The Google Drive source was deleted or access was revoked.',updated_at=datetime('now') WHERE id=?").bind(source.document_id).run();
      } else {
        await env.DB.prepare("UPDATE google_drive_sources SET name=?,mime_type=?,modified_time=?,revision_id=?,md5_checksum=?,web_view_link=?,sync_status='stale',updated_at=datetime('now') WHERE id=?").bind(change.file.name,change.file.mimeType,change.file.modifiedTime,change.file.version,change.file.md5Checksum,change.file.webViewLink,source.id).run();
        if(source.document_id) await env.DB.prepare("UPDATE documents SET active_job_id=NULL,status='uploaded',error_message='The Google Drive source changed. Import / refresh it to update the index.',updated_at=datetime('now') WHERE id=?").bind(source.document_id).run();
      }
    }
    if(data.nextPageToken) { pageToken=data.nextPageToken; continue; }
    if(data.newStartPageToken) await env.DB.prepare("UPDATE google_drive_sync_state SET start_page_token=?,last_sync_at=datetime('now'),last_error=NULL,updated_at=datetime('now') WHERE id='primary'").bind(data.newStartPageToken).run();
    break;
  }
}
