import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { handleOAuth, isOAuthPath, validateOAuthBearer } from "./oauth";
import { handleDriveApi, handleDriveCallback, scheduledDriveSync } from "./google-drive";
import * as z from "zod/v4";
import { registerPresentationTools } from "./presentations";

interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  ADMIN_API_KEY: string;
  DASHBOARD_PASSWORD: string;
  SESSION_SECRET: string;
  APP_NAME?: string;
  MAX_UPLOAD_MB?: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  GOOGLE_API_KEY?: string;
  GOOGLE_CLOUD_PROJECT_NUMBER?: string;
  GOOGLE_TOKEN_ENCRYPTION_KEY?: string;
}
type ImageAsset = { data_uri: string; mime_type: string; alt: string };
type RichRun = { text: string; bold?: boolean; italic?: boolean; underline?: boolean; fontSize?: number; fontFamily?: string; color?: string };
type RichLine = { runs: RichRun[] };
type Section = { text: string; ocr_text?: string; location: string; page?: number; slide?: number; section?: string; images?: ImageAsset[]; lines?: RichLine[] };
type DuplicateStrategy = "merge" | "replace";
type Chunk = { id: string; document_id: string; job_id: string; chunk_index: number; content: string; location_label: string; page_number: number | null; slide_number: number | null; section_title: string | null; citation: string };
const allowed = new Set(["pdf","pptx","docx","txt","md","html","htm","csv","xls","xlsx","jpg","jpeg","png","webp","gif"]);
const mime: Record<string,string> = { jpg:"image/jpeg", jpeg:"image/jpeg", png:"image/png", webp:"image/webp", gif:"image/gif", pdf:"application/pdf", pptx:"application/vnd.openxmlformats-officedocument.presentationml.presentation", docx:"application/vnd.openxmlformats-officedocument.wordprocessingml.document", xls:"application/vnd.ms-excel", xlsx:"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", csv:"text/csv", txt:"text/plain", md:"text/markdown", html:"text/html", htm:"text/html" };
const json = (data: unknown, status=200) => Response.json(data, { status });
const clean = (s:string) => s.replace(/\r/g,"").replace(/[\t ]+\n/g,"\n").replace(/\n{3,}/g,"\n\n").trim();

type ErrorPayload = { code:string; message:string; category:string; retryable:boolean; request_id:string; action:string };
function describeError(error:unknown,requestId:string):{status:number;payload:ErrorPayload} {
  const raw=error instanceof Error?error.message:String(error);
  const lower=raw.toLowerCase();
  let code="INTERNAL_ERROR",category="internal",status=500,retryable=false;
  let message="ContextForge could not complete this request.";
  let action="Retry the operation. If it happens again, share the request ID with the administrator.";
  if(lower.includes("no such table:")) {
    const table=raw.match(/no such table:\s*([\w]+)/i)?.[1]||"required";
    code="DATABASE_SCHEMA_MISSING_TABLE";category="database";status=503;
    message="The connected D1 database is missing the '"+table+"' table.";
    action="Apply the repository D1 migrations to the database bound to this Worker (binding name DB), then retry.";
  } else if(lower.includes("no such column:")) {
    const column=raw.match(/no such column:\s*([\w.]+)/i)?.[1]||"required";
    code="DATABASE_SCHEMA_MISSING_COLUMN";category="database";status=503;
    message="The D1 database schema is missing the '"+column+"' column.";
    action="Bring the D1 schema up to date by applying the pending migrations.";
  } else if(lower.includes("no such module")||lower.includes("no such tokenizer")||lower.includes("no such function")) {
    code="DATABASE_FEATURE_UNAVAILABLE";category="database";status=503;
    message="A required SQLite/D1 database feature is unavailable.";
    action="Check the D1 database configuration and migration compatibility.";
  } else if(lower.includes("database")&&lower.includes("not configured")||lower.includes("cannot read properties of undefined")&&lower.includes("prepare")) {
    code="DATABASE_BINDING_UNAVAILABLE";category="configuration";status=503;
    message="The Worker cannot access its D1 database binding.";
    action="In Worker Settings → Bindings, add the D1 database as the variable DB and select contextforge-db.";
  } else if(lower.includes("too many sql variables")) {
    code="DATABASE_QUERY_LIMIT_EXCEEDED";category="database";status=413;
    message="This operation exceeded the database query-size limit.";
    action="Reduce the size of the document or split the indexing operation into smaller batches.";
  } else if(lower.includes("fts5: syntax error")||lower.includes("malformed match expression")) {
    code="SEARCH_QUERY_INVALID";category="validation";status=400;
    message="The search expression could not be interpreted by the full-text search engine.";
    action="Simplify the search terms and remove special search operators.";
  } else if(lower.includes("constraint failed")||lower.includes("unique constraint")) {
    code="DATABASE_CONSTRAINT_ERROR";category="database";status=409;
    message="The database rejected this change because it conflicts with an existing record or data constraint.";
    action="Check the document and collection data, then retry. If it persists, share the request ID.";
  } else if(lower.includes("document not found")) {
    code="DOCUMENT_NOT_FOUND";category="not_found";status=404;
    message="The requested document does not exist in the connected library.";
    action="Refresh the library and select an existing document.";
  } else if(lower.includes("no saved extracted text")||lower.includes("older format")) {
    code="DOCUMENT_TEXT_UNAVAILABLE";category="validation";status=422;
    message=raw;
    action="Re-upload the original document and run extraction again.";
  } else if(lower.includes("exceeds the 500,000")||lower.includes("no valid extracted")||lower.includes("no usable text")) {
    code="INVALID_EXTRACTED_CONTENT";category="validation";status=422;
    message=raw;
    action="Check that the file contains selectable text and stays within the indexing limit.";
  } else if(lower.includes("unauthorized")||lower.includes("authentication required")) {
    code="AUTHENTICATION_REQUIRED";category="authentication";status=401;
    message="Your session has expired or is not valid.";
    action="Sign in again, then repeat the operation.";
  }
  return {status,payload:{code,message,category,retryable,request_id:requestId,action}};
}
function errorResponse(message:string,status:number,requestId:string,code="REQUEST_INVALID",action="Review the request and try again.") {
  return json({error:{code,message,category:status>=500?"server":"validation",retryable:false,request_id:requestId,action}},status);
}
function logFailure(error:unknown,request:Request,requestId:string,code:string) {
  const err=error instanceof Error?error:new Error(String(error));
  console.error(JSON.stringify({level:"error",event:"request_failed",service:"contextforge-mcp",request_id:requestId,method:request.method,path:new URL(request.url).pathname,code,error_name:err.name,error_message:err.message,stack:err.stack}));
}
function bearer(request:Request, env:Env) { return Boolean(env.ADMIN_API_KEY) && request.headers.get("authorization")?.replace(/^Bearer\s+/i,"") === env.ADMIN_API_KEY; }
async function sign(value:string, secret:string) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), {name:"HMAC",hash:"SHA-256"}, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(value));
  return btoa(String.fromCharCode(...new Uint8Array(sig))).replace(/\+/g,"-").replace(/\//g,"_").replace(/=+$/g,"");
}
function sessionCookie(value:string, maxAge:number) {
  return "contextforge_session="+value+"; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age="+maxAge;
}
function bytesToBase64(bytes:Uint8Array) { return btoa(String.fromCharCode(...bytes)); }
function base64ToBytes(value:string) { return Uint8Array.from(atob(value),c=>c.charCodeAt(0)); }
async function settingsCryptoKey(env:Env) {
  if(!env.SESSION_SECRET) throw new Error("SESSION_SECRET must be configured before dashboard settings can be encrypted.");
  const material=await crypto.subtle.importKey("raw",new TextEncoder().encode(env.SESSION_SECRET),"HKDF",false,["deriveKey"]);
  return crypto.subtle.deriveKey({name:"HKDF",hash:"SHA-256",salt:new TextEncoder().encode("ContextForge settings encryption v1"),info:new TextEncoder().encode("D1 encrypted application settings")},material,{name:"AES-GCM",length:256},false,["encrypt","decrypt"]);
}
async function encryptSetting(env:Env,value:string) {
  const iv=crypto.getRandomValues(new Uint8Array(12)),key=await settingsCryptoKey(env);
  const cipher=await crypto.subtle.encrypt({name:"AES-GCM",iv},key,new TextEncoder().encode(value));
  return "v1."+bytesToBase64(iv)+"."+bytesToBase64(new Uint8Array(cipher));
}
async function decryptSetting(env:Env,value:string) {
  const [version,iv,cipher]=value.split(".");
  if(version!=="v1"||!iv||!cipher) throw new Error("An encrypted dashboard setting has an unsupported format.");
  const key=await settingsCryptoKey(env);
  const plain=await crypto.subtle.decrypt({name:"AES-GCM",iv:base64ToBytes(iv)},key,base64ToBytes(cipher));
  return new TextDecoder().decode(plain);
}
async function readSettings(env:Env) {
  const rows=await env.DB.prepare("SELECT setting_key,value_cipher FROM app_settings").all<{setting_key:string;value_cipher:string}>();
  const values:Record<string,string>={};
  for(const row of rows.results||[]) values[row.setting_key]=await decryptSetting(env,row.value_cipher);
  return values;
}
async function getSetting(env:Env,key:string) {
  const row=await env.DB.prepare("SELECT value_cipher FROM app_settings WHERE setting_key=?").bind(key).first<{value_cipher:string}>();
  return row?decryptSetting(env,row.value_cipher):null;
}
async function putSetting(env:Env,key:string,value:string) {
  await env.DB.prepare("INSERT INTO app_settings(setting_key,value_cipher) VALUES(?,?) ON CONFLICT(setting_key) DO UPDATE SET value_cipher=excluded.value_cipher,updated_at=datetime('now')").bind(key,await encryptSetting(env,value)).run();
}
async function deleteSetting(env:Env,key:string) { await env.DB.prepare("DELETE FROM app_settings WHERE setting_key=?").bind(key).run(); }
async function loadRuntimeSettings(env:Env):Promise<Env> {
  const values=await readSettings(env),runtime={...env};
  if(values.admin_api_key) runtime.ADMIN_API_KEY=values.admin_api_key;
  if(values.app_name) runtime.APP_NAME=values.app_name;
  if(values.max_upload_mb) runtime.MAX_UPLOAD_MB=values.max_upload_mb;
  if(values.google_client_id) runtime.GOOGLE_CLIENT_ID=values.google_client_id;
  if(values.google_client_secret) runtime.GOOGLE_CLIENT_SECRET=values.google_client_secret;
  if(values.google_api_key) runtime.GOOGLE_API_KEY=values.google_api_key;
  if(values.google_cloud_project_number) runtime.GOOGLE_CLOUD_PROJECT_NUMBER=values.google_cloud_project_number;
  if(!runtime.GOOGLE_TOKEN_ENCRYPTION_KEY&&runtime.SESSION_SECRET) {
    const material=await crypto.subtle.importKey("raw",new TextEncoder().encode(runtime.SESSION_SECRET),"HKDF",false,["deriveBits"]);
    const raw=await crypto.subtle.deriveBits({name:"HKDF",hash:"SHA-256",salt:new TextEncoder().encode("ContextForge Drive token encryption v1"),info:new TextEncoder().encode("Google Drive OAuth token storage")},material,256);
    runtime.GOOGLE_TOKEN_ENCRYPTION_KEY=bytesToBase64(new Uint8Array(raw));
  }
  return runtime;
}
async function authVersion(env:Env) { return (await getSetting(env,"auth_version"))||"0"; }
async function makeSession(env:Env) {
  const expiry=String(Date.now()+7*24*60*60*1000),version=await authVersion(env),signed=expiry+"."+version;
  return sessionCookie(signed+"."+await sign(signed,env.SESSION_SECRET),604800);
}
async function session(request:Request,env:Env) {
  const token=request.headers.get("cookie")?.split(";").map(x=>x.trim()).find(x=>x.startsWith("contextforge_session="))?.split("=").slice(1).join("=");
  if(!token||!env.SESSION_SECRET) return false;
  const parts=token.split("."),expiry=parts[0];
  if(!expiry||!/^\d+$/.test(expiry)||Number(expiry)<Date.now()) return false;
  const currentVersion=await authVersion(env);
  if(parts.length===2) return currentVersion==="0"&&parts[1]===await sign(expiry,env.SESSION_SECRET);
  const version=parts[1],signature=parts[2];
  if(parts.length!==3||version!==currentVersion||!signature) return false;
  return signature===await sign(expiry+"."+version,env.SESSION_SECRET);
}
async function hashPassword(password:string) {
  const salt=crypto.getRandomValues(new Uint8Array(16)),material=await crypto.subtle.importKey("raw",new TextEncoder().encode(password),"PBKDF2",false,["deriveBits"]);
  const bits=await crypto.subtle.deriveBits({name:"PBKDF2",hash:"SHA-256",salt,iterations:210000},material,256);
  return bytesToBase64(salt)+"."+bytesToBase64(new Uint8Array(bits));
}
async function verifyPassword(env:Env,password:string) {
  const saved=await getSetting(env,"dashboard_password_hash");
  if(!saved) return password===(env.DASHBOARD_PASSWORD||"admin");
  const [salt,expected]=saved.split(".");
  if(!salt||!expected) return false;
  const material=await crypto.subtle.importKey("raw",new TextEncoder().encode(password),"PBKDF2",false,["deriveBits"]);
  const bits=await crypto.subtle.deriveBits({name:"PBKDF2",hash:"SHA-256",salt:base64ToBytes(salt),iterations:210000},material,256);
  return bytesToBase64(new Uint8Array(bits))===expected;
}

async function validFile(file:File, ext:string) {
  const b = new Uint8Array(await file.slice(0,8).arrayBuffer());
  const starts = (s:number[]) => s.every((v,i)=>b[i]===v);
  if (ext==="pdf") return new TextDecoder().decode(b.slice(0,5))==="%PDF-";
  if (["pptx","docx","xlsx"].includes(ext)) return starts([80,75,3,4]);
  if (ext==="xls") return starts([208,207,17,224,161,177,26,225]);
  if (ext==="png") return starts([137,80,78,71,13,10,26,10]);
  return !b.includes(0);
}
function makeChunks(sections:Section[],docId:string,job:string,title:string):Chunk[] {
  const out:Chunk[]=[];
  for(const section of sections) {
    const text=clean([section.text,section.ocr_text?"[OCR text]\n"+section.ocr_text:""].filter(Boolean).join("\n\n"));
    let start=0;
    while(start<text.length) {
      let end=Math.min(start+1400,text.length);
      if(end<text.length) { const boundary=text.lastIndexOf("\n",end); if(boundary>start+840) end=boundary; }
      const content=text.slice(start,end).trim();
      if(content.length>20) out.push({id:crypto.randomUUID(),document_id:docId,job_id:job,chunk_index:out.length,content,location_label:section.location,page_number:section.page??null,slide_number:section.slide??null,section_title:section.section??null,citation:title+" — "+section.location});
      if(end>=text.length) break;
      start=Math.max(start+1,end-140);
    }
  }
  return out;
}
async function search(env:Env, query:string, limit?:number): Promise<Record<string,unknown>[]> {
  const tokens=query.normalize("NFKC").match(/[\p{L}\p{N}_]+/gu)||[];
  const unique=[...new Set(tokens)];
  if(!unique.length) return [];
  const expression=unique.map(token=>'"'+token.replace(/"/g,'""')+'"').join(" OR ");
  const candidateSql="SELECT c.id FROM knowledge_chunks_fts JOIN knowledge_chunks c ON c.id=knowledge_chunks_fts.chunk_id JOIN documents d ON d.id=c.document_id AND d.active_job_id=c.job_id WHERE knowledge_chunks_fts MATCH ? ORDER BY bm25(knowledge_chunks_fts)"+(limit?" LIMIT ?":"");
  const found=limit?await env.DB.prepare(candidateSql).bind(expression,limit).all<{id:string}>():await env.DB.prepare(candidateSql).bind(expression).all<{id:string}>();
  const ids=(found.results||[]).map(row=>row.id);
  if(!ids.length) return [];
  const byId=new Map<string,Record<string,unknown>>();
  for(let i=0;i<ids.length;i+=80) {
    const batch=ids.slice(i,i+80), placeholders=batch.map(()=>"?").join(",");
    const rows=await env.DB.prepare("SELECT c.id AS chunk_id,d.id AS document_id,d.title AS document_title,c.content,c.location_label,c.citation,c.page_number,c.slide_number FROM knowledge_chunks c JOIN documents d ON d.id=c.document_id AND d.active_job_id=c.job_id WHERE c.id IN ("+placeholders+")").bind(...batch).all<Record<string,unknown>>();
    for(const row of rows.results||[]) byId.set(String(row.chunk_id),row);
  }
  return ids.flatMap((id,rank)=>{const row=byId.get(id);return row?[{...row,rank:rank+1}]:[];});
}
async function indexSections(env:Env,id:string,sections:Section[]) {
  const doc=await env.DB.prepare("SELECT id,title,active_job_id FROM documents WHERE id=?").bind(id).first<{id:string;title:string;active_job_id:string|null}>();
  if(!doc) throw new Error("Document not found.");
  if(!Array.isArray(sections)||sections.length<1||sections.length>5000) throw new Error("No valid extracted sections were supplied.");
  const normalized=sections.map((s)=>({
    text:typeof s.text==="string"?clean(s.text):"",
    ocr_text:typeof s.ocr_text==="string"?clean(s.ocr_text).slice(0,100000):undefined,
    location:typeof s.location==="string"?s.location.slice(0,200):"Document",
    page:Number.isInteger(s.page)?s.page:undefined,
    slide:Number.isInteger(s.slide)?s.slide:undefined,
    section:typeof s.section==="string"?s.section.slice(0,200):undefined,
    images:Array.isArray(s.images)?s.images.slice(0,20).filter((image)=>image&&typeof image.data_uri==="string"&&/^data:image\/(jpeg|png|webp|gif);base64,/i.test(image.data_uri)&&image.data_uri.length<=210_000).map((image)=>({data_uri:image.data_uri,mime_type:typeof image.mime_type==="string"&&/^image\/(jpeg|png|webp|gif)$/i.test(image.mime_type)?image.mime_type.toLowerCase():(image.data_uri.match(/^data:(image\/(?:jpeg|png|webp|gif));/i)?.[1]||"image/jpeg"),alt:typeof image.alt==="string"?image.alt.slice(0,200):"Document image"})):undefined,
    lines:Array.isArray(s.lines)?s.lines.slice(0,20000).map((line)=>({runs:Array.isArray(line.runs)?line.runs.slice(0,500).filter((run)=>run&&typeof run.text==="string").map((run)=>({text:run.text.slice(0,20000),bold:Boolean(run.bold),italic:Boolean(run.italic),underline:Boolean(run.underline),fontSize:typeof run.fontSize==="number"&&Number.isFinite(run.fontSize)?Math.min(200,Math.max(1,run.fontSize)):undefined,fontFamily:typeof run.fontFamily==="string"?run.fontFamily.slice(0,100):undefined,color:typeof run.color==="string"&&/^#[0-9a-f]{6}$/i.test(run.color)?run.color:undefined})):[]})).filter((line)=>line.runs.length):undefined
  })).filter(s=>s.text || s.ocr_text || s.images?.length);
  const total=normalized.reduce((n,s)=>n+s.text.length+(s.ocr_text?.length||0),0);
  const imageBytes=normalized.reduce((n,s)=>n+(s.images||[]).reduce((m,image)=>m+image.data_uri.length,0),0);
  if(!normalized.length||total>500_000) throw new Error("Extracted text is empty or exceeds the 500,000-character indexing limit.");
  if(imageBytes>1_700_000) throw new Error("Embedded images exceed the 1.7 MB per-document D1 storage budget.");
  if(sections.some((section)=>section.images?.some((image)=>image.data_uri.length>210_000))) throw new Error("An image exceeds the 150 KB compressed image limit.");
  const job=crypto.randomUUID();
  const chunks=makeChunks(normalized,id,job,doc.title);
  if(!chunks.length && !normalized.some(section=>section.images?.length)) throw new Error("No usable text chunks or images were produced.");
  await env.DB.prepare("UPDATE documents SET status='processing',error_message=NULL,updated_at=datetime('now') WHERE id=?").bind(id).run();
  try {
    for(let i=0;i<chunks.length;i+=50) {
      const batch=chunks.slice(i,i+50);
      await env.DB.batch(batch.flatMap(c=>[
        env.DB.prepare("INSERT INTO knowledge_chunks(id,document_id,job_id,chunk_index,content,location_label,page_number,slide_number,section_title,citation) VALUES(?,?,?,?,?,?,?,?,?,?)").bind(c.id,c.document_id,c.job_id,c.chunk_index,c.content,c.location_label,c.page_number,c.slide_number,c.section_title,c.citation),
        env.DB.prepare("INSERT INTO knowledge_chunks_fts(chunk_id,document_id,content) VALUES(?,?,?)").bind(c.id,c.document_id,c.content)
      ]));
    }
    await env.DB.prepare("UPDATE documents SET active_job_id=?,status='indexed',extracted_text=?,error_message=NULL,updated_at=datetime('now') WHERE id=?").bind(job,JSON.stringify(normalized),id).run();
    if(doc.active_job_id) {
      const old=await env.DB.prepare("SELECT id FROM knowledge_chunks WHERE document_id=? AND job_id=?").bind(id,doc.active_job_id).all<{id:string}>();
      const oldIds=(old.results||[]).map(row=>row.id);
      for(let i=0;i<oldIds.length;i+=80) {
        const part=oldIds.slice(i,i+80), marks=part.map(()=>"?").join(",");
        await env.DB.batch([
          env.DB.prepare("DELETE FROM knowledge_chunks_fts WHERE chunk_id IN ("+marks+")").bind(...part),
          env.DB.prepare("DELETE FROM knowledge_chunks WHERE id IN ("+marks+")").bind(...part)
        ]);
      }
    }
    return {document_id:id,status:"indexed",sections:normalized.length,chunks:chunks.length,extracted_characters:total,images:normalized.reduce((n,section)=>n+(section.images?.length||0),0),image_characters:imageBytes};
  } catch(error) {
    try {
      await env.DB.batch([
        env.DB.prepare("DELETE FROM knowledge_chunks_fts WHERE document_id=? AND job_id=?").bind(id,job),
        env.DB.prepare("DELETE FROM knowledge_chunks WHERE document_id=? AND job_id=?").bind(id,job),
        env.DB.prepare("UPDATE documents SET status=CASE WHEN active_job_id IS NULL THEN 'failed' ELSE 'indexed' END,error_message=?,updated_at=datetime('now') WHERE id=?").bind(error instanceof Error?error.message.slice(0,1500):"Indexing failed.",id)
      ]);
    } catch(cleanupError) {
      const cleanup=cleanupError instanceof Error?cleanupError:new Error(String(cleanupError));
      console.error(JSON.stringify({level:"error",event:"index_cleanup_failed",document_id:id,error_name:cleanup.name,error_message:cleanup.message,stack:cleanup.stack}));
    }
    throw error;
  }
}
async function reindexStoredDocument(env:Env,id:string) {
  const doc=await env.DB.prepare("SELECT extracted_text FROM documents WHERE id=?").bind(id).first<{extracted_text:string|null}>();
  if(!doc?.extracted_text) throw new Error("This document has no saved extracted text. Re-upload it and index it from the dashboard.");
  let sections:Section[];
  try {
    const parsed=JSON.parse(doc.extracted_text);
    if(!Array.isArray(parsed)) throw new Error("Invalid saved section data.");
    sections=parsed as Section[];
  } catch {
    const legacy=doc.extracted_text;
    const headers=[...legacy.matchAll(/^\[([^\]]+)\]\n/gm)];
    if(!headers.length) throw new Error("Saved extracted text is in an older format. Re-upload this document to index it.");
    sections=headers.map((match,index)=>{
      const start=(match.index??0)+match[0].length;
      const end=index+1<headers.length?(headers[index+1].index??legacy.length):legacy.length;
      const location=match[1];
      const page=location.match(/^Page (\d+)$/);
      const slide=location.match(/^Slide (\d+)$/);
      return {text:legacy.slice(start,end).trim(),location,page:page?Number(page[1]):undefined,slide:slide?Number(slide[1]):undefined,section:location.startsWith("Sheet: ")?location.slice(7):undefined};
    }).filter(section=>section.text);
  }
  return indexSections(env,id,sections);
}
async function deleteDocument(env:Env,id:string) {
  const row=await env.DB.prepare("SELECT id,file_name FROM documents WHERE id=?").bind(id).first<{id:string;file_name:string}>();
  if(!row) throw new Error("Document not found.");
  await env.DB.batch([
    env.DB.prepare("DELETE FROM knowledge_chunks_fts WHERE document_id=?").bind(id),
    env.DB.prepare("DELETE FROM documents WHERE id=?").bind(id)
  ]);
  return {deleted:true,document_id:id,file_name:row.file_name};
}
async function deleteCollection(env:Env,id:string) {
  const row=await env.DB.prepare("SELECT id,name FROM collections WHERE id=?").bind(id).first<{id:string;name:string}>();
  if(!row) throw new Error("Collection not found.");
  if(row.name.toLowerCase()==="unsorted") throw new Error("The Unsorted collection is protected and cannot be deleted.");
  const count=await env.DB.prepare("SELECT COUNT(*) AS count FROM documents WHERE collection_id=? OR collection=?").bind(id,row.name).first<{count:number}>();
  const documentsDeleted=count?.count||0;
  // Remove search-index entries first, then the documents (including their saved text and image data), and finally the collection itself.
  // D1 batch executes these statements transactionally.
  await env.DB.batch([
    env.DB.prepare("DELETE FROM knowledge_chunks_fts WHERE document_id IN (SELECT id FROM documents WHERE collection_id=? OR collection=?)").bind(id,row.name),
    env.DB.prepare("DELETE FROM documents WHERE collection_id=? OR collection=?").bind(id,row.name),
    env.DB.prepare("DELETE FROM collections WHERE id=?").bind(id)
  ]);
  return {deleted:true,collection_deleted:true,collection_id:id,name:row.name,documents_deleted:documentsDeleted,content_deleted:true};
}
type StoredDocument = { id:string; title:string; file_name:string; mime_type:string; file_size_bytes:number; status:string; collection:string; description?:string|null; checksum?:string|null; error_message?:string|null; created_at:string; active_job_id?:string|null; extracted_text?:string|null };
function parseSections(value:unknown):Section[] {
  if(typeof value!=="string"||!value) return [];
  try { const parsed=JSON.parse(value); return Array.isArray(parsed)?parsed as Section[]:[]; } catch { return []; }
}
async function readDocument(env:Env,id:string) {
  const row=await env.DB.prepare("SELECT id,title,file_name,mime_type,file_size_bytes,status,collection,description,checksum,error_message,created_at,active_job_id,extracted_text FROM documents WHERE id=?").bind(id).first<StoredDocument>();
  if(!row) return null;
  const sections=parseSections(row.extracted_text);
  const passages=await env.DB.prepare("SELECT COUNT(*) AS count FROM knowledge_chunks WHERE document_id=? AND job_id=?").bind(id,row.active_job_id||"").first<{count:number}>();
  const imageCount=sections.reduce((n,s)=>n+(Array.isArray(s.images)?s.images.length:0),0);
  const ocrSections=sections.filter(s=>Boolean(s.ocr_text?.trim())).length;
  const slides=sections.filter(s=>Number.isInteger(s.slide)).length;
  const pages=sections.filter(s=>Number.isInteger(s.page)).length;
  const textSections=sections.filter(s=>Boolean(s.text?.trim()||s.ocr_text?.trim())).length;
  const imageOnlySections=sections.filter(s=>!s.text?.trim()&&!s.ocr_text?.trim()&&Boolean(s.images?.length)).length;
  const manifest=sections.map((s,index)=>({
    section_index:index,location:s.location||"Document",page:s.page??null,slide:s.slide??null,section:s.section??null,
    text_available:Boolean(s.text?.trim()),ocr_available:Boolean(s.ocr_text?.trim()),
    text_preview:(s.text||s.ocr_text||"").slice(0,360),
    images:(s.images||[]).map((image,imageIndex)=>({image_index:imageIndex,mime_type:image.mime_type||"image/jpeg",alt:image.alt||null,available:Boolean(image.data_uri),data_uri_characters:image.data_uri?.length||0,estimated_bytes:image.data_uri?Math.floor(image.data_uri.length*0.75):0}))
  }));
  return {row,sections,content_summary:{total_sections:sections.length,total_slides:slides,total_pages:pages,text_sections:textSections,image_only_sections:imageOnlySections,total_text_passages:passages?.count||0,total_images:imageCount,documents_with_images:imageCount>0,ocr_sections:ocrSections,ocr_available:ocrSections>0},manifest};
}
function imageContentBlocks(sections:Section[],includeImages:boolean,imageLimit:number) {
  if(!includeImages) return [] as Array<{type:"image";data:string;mimeType:string}>;
  const blocks:Array<{type:"image";data:string;mimeType:string}>=[];
  for(const section of sections) for(const image of section.images||[]) {
    if(blocks.length>=imageLimit) return blocks;
    const match=image.data_uri.match(/^data:(image\/(?:jpeg|png|webp|gif));base64,([A-Za-z0-9+/=\s]+)$/i);
    if(!match) continue;
    blocks.push({type:"image",data:match[2].replace(/\s/g,""),mimeType:match[1].toLowerCase()});
  }
  return blocks;
}
function imageLimitSchema() { return z.number().int().min(0).max(8).optional(); }
function createMcpServer(env:Env,writable=false) {
  const server = new McpServer({name:env.APP_NAME||"ContextForge MCP",version:"1.0.0"});
  registerPresentationTools(server,env,writable);
  server.registerTool("list_knowledge_documents",{description:"List study documents with metadata, searchable passage counts, slide/page inventory and embedded-image metadata. Image payloads are not included in listings.",inputSchema:z.object({collection:z.string().optional(),limit:z.number().int().positive().max(100).optional()})},async({collection,limit})=>{
    const sql="SELECT id,title,file_name,mime_type,file_size_bytes,status,collection,checksum,created_at,error_message,active_job_id,extracted_text FROM documents "+(collection?"WHERE collection=? ":"")+"ORDER BY created_at DESC LIMIT ?";
    const stmt=collection?env.DB.prepare(sql).bind(collection,Math.min(100,limit||50)):env.DB.prepare(sql).bind(Math.min(100,limit||50));
    const rows=await stmt.all<StoredDocument>();
    const documents=[];
    for(const row of rows.results||[]) {
      const sections=parseSections(row.extracted_text);
      const passage=await env.DB.prepare("SELECT COUNT(*) AS count FROM knowledge_chunks WHERE document_id=? AND job_id=?").bind(row.id,row.active_job_id||"").first<{count:number}>();
      documents.push({id:row.id,title:row.title,file_name:row.file_name,mime_type:row.mime_type,file_size_bytes:row.file_size_bytes,status:row.status,collection:row.collection,checksum:row.checksum,created_at:row.created_at,error_message:row.error_message,content_summary:{total_sections:sections.length,total_slides:sections.filter(s=>Number.isInteger(s.slide)).length,total_pages:sections.filter(s=>Number.isInteger(s.page)).length,text_sections:sections.filter(s=>Boolean(s.text?.trim()||s.ocr_text?.trim())).length,image_only_sections:sections.filter(s=>!s.text?.trim()&&!s.ocr_text?.trim()&&Boolean(s.images?.length)).length,total_text_passages:passage?.count||0,total_images:sections.reduce((n,s)=>n+(s.images?.length||0),0),ocr_sections:sections.filter(s=>Boolean(s.ocr_text?.trim())).length},image_manifest:sections.slice(0,20).map((s,index)=>({section_index:index,location:s.location,slide:s.slide??null,page:s.page??null,images:(s.images||[]).map((im,i)=>({image_index:i,mime_type:im.mime_type||"image/jpeg",alt:im.alt||null,available:Boolean(im.data_uri)}))})),image_manifest_truncated:sections.length>20});
    }
    return {content:[{type:"text",text:JSON.stringify({count:documents.length,documents},null,2)}]};
  });
  server.registerTool("get_document",{description:"Get document metadata and a complete slide/page content manifest. Optionally return full section text and native MCP image blocks using bounded pagination.",inputSchema:z.object({document_id:z.string().uuid(),include_content:z.boolean().optional(),include_images:z.boolean().optional(),start_section:z.number().int().min(0).optional(),limit:z.number().int().positive().max(30).optional(),image_limit:imageLimitSchema()})},async(args)=>{
    const data=await readDocument(env,args.document_id);
    if(!data) return {content:[{type:"text",text:JSON.stringify({error:"Document not found",document_id:args.document_id})}],isError:true};
    const start=args.start_section||0,limit=Math.min(30,args.limit||30),selected=data.sections.slice(start,start+limit);
    const payload={...data.row,extracted_text:undefined,content_summary:data.content_summary,sections:data.manifest.slice(start,start+limit).map((item,index)=>({...item,...(args.include_content?{text:selected[index].text||"",ocr_text:selected[index].ocr_text||""}:{})})),pagination:{start_section:start,returned_sections:selected.length,total_sections:data.sections.length,has_more:start+selected.length<data.sections.length},image_payloads_included:Boolean(args.include_images)};
    const blocks=imageContentBlocks(selected,args.include_images??false,args.image_limit??4);
    return {content:[{type:"text",text:JSON.stringify(payload,null,2)},...blocks]};
  });
  server.registerTool("search_knowledge",{description:"Search indexed text and OCR passages. Returns matching text with its source slide/page and associated embedded images as native MCP image content blocks.",inputSchema:z.object({query:z.string().min(2),limit:z.number().int().positive().max(30).optional(),include_images:z.boolean().optional(),image_limit:imageLimitSchema()})},async(args)=>{
    const rows=await search(env,args.query,Math.min(30,args.limit||10));
    const contentSections:Section[]=[];const attached=[];const seen=new Set<string>();
    for(const row of rows) {
      const doc=await readDocument(env,String(row.document_id));if(!doc) continue;
      const index=doc.sections.findIndex(s=>(row.slide_number!=null&&s.slide===row.slide_number)||(row.page_number!=null&&s.page===row.page_number)||s.location===row.location_label);
      const section=index>=0?doc.sections[index]:null;
      const key=String(row.document_id)+":"+index;
      const images=section?.images||[];
      attached.push({...row,associated_images:images.map((im,i)=>({image_index:i,mime_type:im.mime_type||"image/jpeg",alt:im.alt||null,available:Boolean(im.data_uri)}))});
      if(section&&images.length&&!seen.has(key)){contentSections.push(section);seen.add(key);}
    }
    const blocks=imageContentBlocks(contentSections,args.include_images??true,args.image_limit??4);
    return {content:[{type:"text",text:JSON.stringify({query:args.query,search_type:"full_text_keyword_and_ocr",results:attached,image_payloads_included:blocks.length},null,2)},...blocks]};
  });
  server.registerTool("get_study_context",{description:"Retrieve relevant source-grounded text and OCR passages together with associated slide/page images as native MCP image content blocks.",inputSchema:z.object({topic:z.string().min(2),limit:z.number().int().positive().max(30).optional(),include_images:z.boolean().optional(),image_limit:imageLimitSchema()})},async(args)=>{
    const rows=await search(env,args.topic,Math.min(30,args.limit||12));
    const sources=[];const sections:Section[]=[];const seen=new Set<string>();
    for(let i=0;i<rows.length;i++) {
      const row=rows[i];const doc=await readDocument(env,String(row.document_id));if(!doc) continue;
      const index=doc.sections.findIndex(s=>(row.slide_number!=null&&s.slide===row.slide_number)||(row.page_number!=null&&s.page===row.page_number)||s.location===row.location_label);
      const section=index>=0?doc.sections[index]:null;const key=String(row.document_id)+":"+index;
      const images=section?.images||[];
      sources.push({source_number:sources.length+1,document:row.document_title,location:row.location_label,passage:row.content,citation:row.citation,associated_images:images.map((im,j)=>({image_index:j,mime_type:im.mime_type||"image/jpeg",alt:im.alt||null,available:Boolean(im.data_uri)}))});
      if(section&&images.length&&!seen.has(key)){sections.push(section);seen.add(key);}
    }
    const blocks=imageContentBlocks(sections,args.include_images??true,args.image_limit??6);
    return {content:[{type:"text",text:JSON.stringify({topic:args.topic,instruction:"Ground claims in supplied passages and visual content. Cite document and page/slide where available. Distinguish what is visible in images from extracted text; identify missing evidence rather than inventing details.",sources,image_payloads_included:blocks.length},null,2)},...blocks]};
  });
  server.registerTool("list_collections",{description:"List collections with document counts, searchable passage counts and embedded-image/OCR statistics.",inputSchema:z.object({})},async()=>{
    const rows=await env.DB.prepare("SELECT id,name,description,created_at FROM collections ORDER BY name").all<Record<string,unknown>>();
    const docs=await env.DB.prepare("SELECT id,collection,active_job_id,extracted_text FROM documents").all<{id:string;collection:string;active_job_id:string|null;extracted_text:string|null}>();
    const summaries=await Promise.all((rows.results||[]).map(async collection=>{
      const members=(docs.results||[]).filter(doc=>doc.collection===collection.name);
      let totalImages=0,ocrDocuments=0,documentsWithImages=0,totalPassages=0;
      for(const doc of members){const sections=parseSections(doc.extracted_text);const count=sections.reduce((n,s)=>n+(s.images?.length||0),0);totalImages+=count;if(count)documentsWithImages++;if(sections.some(s=>Boolean(s.ocr_text?.trim())))ocrDocuments++;if(doc.active_job_id){const p=await env.DB.prepare("SELECT COUNT(*) AS count FROM knowledge_chunks WHERE document_id=? AND job_id=?").bind(doc.id,doc.active_job_id).first<{count:number}>();totalPassages+=p?.count||0;}}
      return {...collection,document_count:members.length,total_text_passages:totalPassages,total_images:totalImages,documents_with_images:documentsWithImages,documents_with_ocr:ocrDocuments};
    }));
    return {content:[{type:"text",text:JSON.stringify(summaries,null,2)}]};
  });
  if(writable) {
  server.registerTool("create_collection",{description:"Create a study-material collection.",inputSchema:z.object({name:z.string().trim().min(1).max(100),description:z.string().max(500).optional()})},async({name,description})=>{
    const id=crypto.randomUUID();
    try { await env.DB.prepare("INSERT INTO collections(id,name,description) VALUES(?,?,?)").bind(id,name,description||null).run(); }
    catch(error) { if(error instanceof Error&&/unique constraint/i.test(error.message)) return {isError:true,content:[{type:"text",text:"A collection with this name already exists."}]}; throw error; }
    return {content:[{type:"text",text:JSON.stringify({id,name,description:description||null})}]};
  });
  server.registerTool("upload_document",{description:"Create and index a study document from browser-extracted text and compressed image sections. Supply a SHA-256 checksum of the original file. If the checksum already exists, choose merge or replace explicitly.",inputSchema:z.object({file_name:z.string().min(1).max(180),mime_type:z.string().min(1).max(120),file_size_bytes:z.number().int().positive().max(52428800),checksum:z.string().regex(/^[a-f0-9]{64}$/i),collection:z.string().max(100).optional(),description:z.string().max(1000).optional(),sections:z.array(z.object({text:z.string().max(500000),location:z.string().max(200),page:z.number().int().optional(),slide:z.number().int().optional(),section:z.string().max(200).optional(),ocr_text:z.string().max(100000).optional(),images:z.array(z.object({data_uri:z.string().max(280000),mime_type:z.string(),alt:z.string().max(200)})).max(20).optional()})).min(1).max(5000),duplicate_strategy:z.enum(["merge","replace"]).optional()})},async(args)=>{
    const collection=(args.collection||"Unsorted").trim().slice(0,100);
    const existing=await env.DB.prepare("SELECT id,title,file_name,file_size_bytes,status,collection,extracted_text FROM documents WHERE checksum=?").bind(args.checksum.toLowerCase()).first<any>();
    if(existing) {
      if(!args.duplicate_strategy) return {isError:true,content:[{type:"text",text:JSON.stringify({code:"DUPLICATE_CHECKSUM",message:"This exact file already exists. Retry with duplicate_strategy set to merge or replace.",existing_document_id:existing.id})}]};
      let sections=args.sections as Section[];
      if(args.duplicate_strategy==="merge"&&existing.extracted_text) {
        let previous:Section[]=[]; try { previous=JSON.parse(existing.extracted_text); } catch {}
        const seen=new Set(previous.map(section=>section.location+"|"+section.text));
        sections=[...previous,...sections.filter(section=>!seen.has(section.location+"|"+section.text))];
      }
      await indexSections(env,existing.id,sections);
      await env.DB.prepare("UPDATE documents SET title=?,file_name=?,mime_type=?,file_size_bytes=?,collection=?,description=?,checksum=?,updated_at=datetime('now') WHERE id=?").bind(args.file_name.replace(/\.[^.]+$/,""),args.file_name,args.mime_type,args.file_size_bytes,collection,args.description||null,args.checksum.toLowerCase(),existing.id).run();
      return {content:[{type:"text",text:JSON.stringify({document_id:existing.id,duplicate:true,strategy:args.duplicate_strategy,status:"indexed"})}]};
    }
    const collectionRow=await env.DB.prepare("SELECT id FROM collections WHERE name=?").bind(collection).first<{id:string}>();
    if(!collectionRow) await env.DB.prepare("INSERT INTO collections(id,name) VALUES(?,?)").bind(crypto.randomUUID(),collection).run();
    const id=crypto.randomUUID();
    await env.DB.prepare("INSERT INTO documents(id,title,file_name,storage_key,mime_type,file_size_bytes,status,collection,description,checksum) VALUES(?,?,?,?,?,?,?,?,?,?)").bind(id,args.file_name.replace(/\.[^.]+$/,""),args.file_name,"local-only:"+id,args.mime_type,args.file_size_bytes,"uploaded",collection,args.description||null,args.checksum.toLowerCase()).run();
    try { const result=await indexSections(env,id,args.sections as Section[]); return {content:[{type:"text",text:JSON.stringify({duplicate:false,...result})}]}; }
    catch(error) { await env.DB.prepare("DELETE FROM documents WHERE id=?").bind(id).run(); throw error; }
  });
  server.registerTool("update_document",{description:"Update document metadata and optionally replace its indexed text and images.",inputSchema:z.object({document_id:z.string().uuid(),title:z.string().min(1).max(180).optional(),file_name:z.string().min(1).max(180).optional(),collection:z.string().max(100).optional(),description:z.string().max(1000).nullable().optional(),sections:z.array(z.object({text:z.string().max(500000),location:z.string().max(200),page:z.number().int().optional(),slide:z.number().int().optional(),section:z.string().max(200).optional(),ocr_text:z.string().max(100000).optional(),images:z.array(z.object({data_uri:z.string().max(280000),mime_type:z.string(),alt:z.string().max(200)})).max(20).optional()})).min(1).max(5000).optional()})},async(args)=>{
    const row=await env.DB.prepare("SELECT id FROM documents WHERE id=?").bind(args.document_id).first();
    if(!row) return {isError:true,content:[{type:"text",text:"Document not found."}]};
    if(args.sections) await indexSections(env,args.document_id,args.sections as Section[]);
    const sets:string[]=[];const values:any[]=[];
    for(const key of ["title","file_name","collection","description"] as const) if(args[key]!==undefined){sets.push(key+"=?");values.push(args[key]);}
    if(sets.length){sets.push("updated_at=datetime('now')");values.push(args.document_id);await env.DB.prepare("UPDATE documents SET "+sets.join(",")+" WHERE id=?").bind(...values).run();}
    return {content:[{type:"text",text:JSON.stringify({document_id:args.document_id,updated:true,text_replaced:Boolean(args.sections)})}]};
  });
  server.registerTool("delete_document",{description:"Permanently delete a study document and its indexed passages.",inputSchema:z.object({document_id:z.string().uuid()})},async({document_id})=>{
    const result=await deleteDocument(env,document_id);return {content:[{type:"text",text:JSON.stringify(result)}]};
  });
  server.registerTool("delete_collection",{description:"Permanently delete a collection and all documents inside it, including their indexed passages and stored extracted content. Deletes document search-index entries and documents first, then deletes the collection. The Unsorted collection cannot be deleted.",inputSchema:z.object({collection_id:z.string().min(1)})},async({collection_id})=>{
    const result=await deleteCollection(env,collection_id);return {content:[{type:"text",text:JSON.stringify(result)}]};
  });
  server.registerTool("process_document",{description:"Re-index a document from its previously extracted text. Documents uploaded before browser-based indexing may need to be uploaded again.",inputSchema:z.object({document_id:z.string().uuid()})},async({document_id})=>{
    try { const result=await reindexStoredDocument(env,document_id); return {content:[{type:"text",text:JSON.stringify(result)}]}; }
    catch(error) { return {isError:true,content:[{type:"text",text:error instanceof Error?error.message:"Indexing failed."}]}; }
  });
  }
  return server;
}
async function upload(request:Request,env:Env,requestId:string) {
  if(!await session(request,env)) return errorResponse("Your session has expired or is not valid.",401,requestId,"AUTHENTICATION_REQUIRED","Sign in again, then repeat the operation.");

  const body=await request.json().catch(()=>null) as {file_name?:string;file_size_bytes?:number;collection?:string;checksum?:string;description?:string}|null;
  if(!body||typeof body.file_name!=="string"||!body.file_name.trim()) return errorResponse("A file name is required.",400,requestId,"FILE_NAME_REQUIRED","Choose a supported file and try again.");
  const fileName=body.file_name.trim().slice(0,180);
  if(fileName.includes("/")||fileName.includes(String.fromCharCode(92))||fileName==="."||fileName==="..") return errorResponse("The supplied file name is invalid.",400,requestId,"INVALID_FILE_NAME","Rename the file without path separators and retry.");
  const fileSize=Number(body.file_size_bytes);
  const max=(Number(env.MAX_UPLOAD_MB)||50)*1024*1024;
  if(!Number.isSafeInteger(fileSize)||fileSize<1||fileSize>max) return errorResponse("The file size is invalid or exceeds the configured upload limit.",413,requestId,"FILE_SIZE_LIMIT_EXCEEDED","Choose a file smaller than the configured maximum upload size.");
  const ext=fileName.split(".").pop()?.toLowerCase()||"";
  if(!allowed.has(ext)) return errorResponse("Unsupported file type. Use PDF, PPTX, DOCX, XLSX, XLS, CSV, TXT, Markdown, HTML, JPG, PNG, WEBP, or GIF.",415,requestId,"UNSUPPORTED_FILE_TYPE","Convert the file to one of the supported formats.");
  const checksum=typeof body.checksum==="string"&&/^[a-f0-9]{64}$/i.test(body.checksum)?body.checksum.toLowerCase():null;
  if(!checksum) return errorResponse("A valid SHA-256 file checksum is required.",400,requestId,"CHECKSUM_REQUIRED","Re-select the file so the browser can calculate its SHA-256 checksum.");
  const duplicate=await env.DB.prepare("SELECT id,file_name,title,collection,status FROM documents WHERE checksum=?").bind(checksum).first();
  if(duplicate) return json({error:{code:"DUPLICATE_CHECKSUM",message:"This exact file is already in the library.",duplicate}},409);
  const id=crypto.randomUUID();
  const collection=String(body.collection||"Unsorted").slice(0,100);
  await env.DB.prepare("INSERT OR IGNORE INTO collections(id,name) VALUES(?,?)").bind(crypto.randomUUID(),collection).run();
  await env.DB.prepare("INSERT INTO documents(id,title,file_name,storage_key,mime_type,file_size_bytes,status,collection,description,checksum) VALUES(?,?,?,?,?,?,?,?,?,?)").bind(id,fileName.replace(/\.[^.]+$/,""),fileName,"local-only:"+id,mime[ext]||"application/octet-stream",fileSize,"uploaded",collection,typeof body.description==="string"?body.description.slice(0,1000):null,checksum).run();
  const document=await env.DB.prepare("SELECT id,title,file_name,file_size_bytes,status,collection,created_at FROM documents WHERE id=?").bind(id).first();
  return json({document,message:"Document details saved. The original file stayed in your browser; only extracted text will be sent to ContextForge."},201);
}
async function api(request:Request,env:Env,path:string,requestId:string) {
  if(path==="/api/session"&&request.method==="GET") { const authenticated=await session(request,env); const saved=await getSetting(env,"dashboard_password_hash"); return json({authenticated,password_is_default:!saved&&(env.DASHBOARD_PASSWORD||"admin")==="admin"}); }
  if(path==="/api/session"&&request.method==="POST") {
    const body=await request.json().catch(()=>null) as {password?:string}|null;
    if(!body||typeof body.password!=="string"||!await verifyPassword(env,body.password)) return errorResponse("The password is incorrect or dashboard authentication is not configured.",401,requestId,"LOGIN_FAILED","Verify the dashboard password or reset the Worker secret.");
    const saved=await getSetting(env,"dashboard_password_hash"); return new Response(JSON.stringify({authenticated:true,password_is_default:!saved&&(env.DASHBOARD_PASSWORD||"admin")==="admin"}),{headers:{"content-type":"application/json","cache-control":"no-store","set-cookie":await makeSession(env)}});
  }
  if(path==="/api/session"&&request.method==="DELETE") return new Response(JSON.stringify({authenticated:false}),{headers:{"content-type":"application/json","set-cookie":sessionCookie("",0)}});
  if(!await session(request,env)) return errorResponse("Your session has expired or is not valid.",401,requestId,"AUTHENTICATION_REQUIRED","Sign in again, then repeat the operation.");

  if(path==="/api/settings"&&request.method==="GET") {
    const values=await readSettings(env);
    const google={client_id:Boolean(values.google_client_id||env.GOOGLE_CLIENT_ID),client_secret:Boolean(values.google_client_secret||env.GOOGLE_CLIENT_SECRET),api_key:Boolean(values.google_api_key||env.GOOGLE_API_KEY),project_number:Boolean(values.google_cloud_project_number||env.GOOGLE_CLOUD_PROJECT_NUMBER)};
    return json({app_name:env.APP_NAME||"ContextForge MCP",max_upload_mb:Number(env.MAX_UPLOAD_MB)||50,admin_api_key_configured:Boolean(env.ADMIN_API_KEY),dashboard_password_configured:Boolean(values.dashboard_password_hash||env.DASHBOARD_PASSWORD),session_secret_configured:Boolean(env.SESSION_SECRET),google_drive:google,google_drive_configured:Object.values(google).every(Boolean)});
  }
  if(path==="/api/settings"&&request.method==="POST") {
    const body=await request.json().catch(()=>null) as Record<string,unknown>|null;
    if(!body) return errorResponse("A settings object is required.",400,requestId,"SETTINGS_REQUIRED");
    if(body.app_name!==undefined) { if(typeof body.app_name!=="string"||!body.app_name.trim()||body.app_name.trim().length>80) return errorResponse("Application name must contain 1–80 characters.",400,requestId,"INVALID_APP_NAME"); await putSetting(env,"app_name",body.app_name.trim()); }
    if(body.max_upload_mb!==undefined) { const limit=Number(body.max_upload_mb); if(!Number.isInteger(limit)||limit<1||limit>100) return errorResponse("Maximum upload size must be a whole number from 1 to 100 MB.",400,requestId,"INVALID_UPLOAD_LIMIT"); await putSetting(env,"max_upload_mb",String(limit)); }
    if(body.admin_api_key!==undefined&&body.admin_api_key!=="") { if(typeof body.admin_api_key!=="string"||body.admin_api_key.length<32||body.admin_api_key.length>512) return errorResponse("Admin API keys must be 32–512 characters.",400,requestId,"INVALID_ADMIN_API_KEY"); await putSetting(env,"admin_api_key",body.admin_api_key); }
    if(body.clear_admin_api_key===true) await deleteSetting(env,"admin_api_key");
    const googleFields=["google_client_id","google_client_secret","google_api_key","google_cloud_project_number"];
    for(const key of googleFields) if(body[key]!==undefined&&body[key]!=="") { if(typeof body[key]!=="string"||(body[key] as string).length>2000) return errorResponse("Google Drive settings contain an invalid value.",400,requestId,"INVALID_GOOGLE_SETTING"); await putSetting(env,key,body[key] as string); }
    if(Array.isArray(body.clear_google_fields)) for(const key of body.clear_google_fields) if(typeof key==="string"&&googleFields.includes(key)) await deleteSetting(env,key);
    const refreshed=await loadRuntimeSettings(env);
    return json({saved:true,settings:{app_name:refreshed.APP_NAME||"ContextForge MCP",max_upload_mb:Number(refreshed.MAX_UPLOAD_MB)||50,admin_api_key_configured:Boolean(refreshed.ADMIN_API_KEY),google_drive_configured:Boolean(refreshed.GOOGLE_CLIENT_ID&&refreshed.GOOGLE_CLIENT_SECRET&&refreshed.GOOGLE_API_KEY&&refreshed.GOOGLE_CLOUD_PROJECT_NUMBER)}});
  }
  if(path==="/api/settings/password"&&request.method==="POST") {
    const body=await request.json().catch(()=>null) as {current_password?:string;new_password?:string}|null;
    if(!body||typeof body.current_password!=="string"||typeof body.new_password!=="string") return errorResponse("Current and new passwords are required.",400,requestId,"PASSWORD_FIELDS_REQUIRED");
    if(!await verifyPassword(env,body.current_password)) return errorResponse("Current password is incorrect.",401,requestId,"CURRENT_PASSWORD_INVALID");
    if(body.new_password.length===0) return errorResponse("New password cannot be empty.",400,requestId,"EMPTY_NEW_PASSWORD","Enter a new password.");
    const passwordHash=await encryptSetting(env,await hashPassword(body.new_password));
    const nextVersion=await encryptSetting(env,String(Number(await authVersion(env))+1));
    await env.DB.batch([
      env.DB.prepare("INSERT INTO app_settings(setting_key,value_cipher) VALUES(?,?) ON CONFLICT(setting_key) DO UPDATE SET value_cipher=excluded.value_cipher,updated_at=datetime('now')").bind("dashboard_password_hash",passwordHash),
      env.DB.prepare("INSERT INTO app_settings(setting_key,value_cipher) VALUES(?,?) ON CONFLICT(setting_key) DO UPDATE SET value_cipher=excluded.value_cipher,updated_at=datetime('now')").bind("auth_version",nextVersion)
    ]);
    return new Response(JSON.stringify({changed:true,authenticated:true}),{headers:{"content-type":"application/json","cache-control":"no-store","set-cookie":await makeSession(env)}});
  }
  if(path.startsWith("/api/drive/")) return handleDriveApi(request,env,path);
  if(path==="/api/diagnostics"&&request.method==="GET") {
    const required=["app_settings","collections","documents","knowledge_chunks","knowledge_chunks_fts","ingestion_jobs","google_drive_connections","google_drive_oauth_states","google_drive_sources","google_drive_sync_state","presentations","presentation_slides"];
    const rows=await env.DB.prepare("SELECT name FROM sqlite_master WHERE type IN ('table','view') ORDER BY name").all<{name:string}>();
    const present=(rows.results||[]).map(row=>row.name);
    const missing=required.filter(name=>!present.includes(name));
    const inventoryRows=await env.DB.prepare("SELECT id,active_job_id,extracted_text FROM documents").all<{id:string;active_job_id:string|null;extracted_text:string|null}>();
    let totalSections=0,totalImages=0,textSections=0,imageOnlySections=0,ocrSections=0,documentsWithImages=0,documentsWithOcr=0,skippedImageNotes=0;
    for(const doc of inventoryRows.results||[]) {
      const sections=parseSections(doc.extracted_text);
      const imageCount=sections.reduce((n,section)=>n+(section.images?.length||0),0);
      totalSections+=sections.length;totalImages+=imageCount;
      if(imageCount)documentsWithImages++;
      if(sections.some(section=>Boolean(section.ocr_text?.trim())))documentsWithOcr++;
      for(const section of sections) {
        if(section.text?.trim()||section.ocr_text?.trim())textSections++;
        else if(section.images?.length)imageOnlySections++;
        if(section.ocr_text?.trim())ocrSections++;
        skippedImageNotes+=Number(section.text?.match(/Note: (\d+) embedded image\\(s\\) were skipped/)?.[1]||0);
      }
    }
    const passageCount=await env.DB.prepare("SELECT COUNT(*) AS count FROM knowledge_chunks c JOIN documents d ON d.id=c.document_id AND d.active_job_id=c.job_id").first<{count:number}>();
    return json({status:missing.length?"degraded":"ok",service:"ContextForge MCP",database_binding:"DB",database_accessible:true,required_tables:required,present_tables:present,missing_tables:missing,content_inventory:{documents:(inventoryRows.results||[]).length,total_sections:totalSections,text_sections:textSections,image_only_sections:imageOnlySections,total_images:totalImages,documents_with_images:documentsWithImages,ocr_sections:ocrSections,documents_with_ocr:documentsWithOcr,searchable_passages:passageCount?.count||0,skipped_image_notes:skippedImageNotes},migration_file:"apps/worker/migrations/0005_presentations.sql",action:missing.length?"Apply pending D1 migrations to the database bound as DB.":"No missing required tables detected.",request_id:requestId},missing.length?503:200);
  }
  if(path==="/api/presentations"&&request.method==="POST") {
    const body=await request.json().catch(()=>null) as {title?:string;description?:string;presentation_type?:string;source_document_ids?:string[];design?:Record<string,unknown>;slides?:Array<{slide_id?:string;title?:string;layout?:string;content?:Record<string,unknown>;speaker_notes?:string;citations?:Record<string,unknown>[]}>}|null;
    if(!body||typeof body.title!=="string"||!body.title.trim()||!Array.isArray(body.slides)||body.slides.length<1||body.slides.length>200) return errorResponse("A presentation title and between 1 and 200 slides are required.",400,requestId,"INVALID_PRESENTATION_JSON","Choose a valid ContextForge presentation JSON export.");
    if(body.title.trim().length>200||typeof body.description==="string"&&body.description.length>2000||typeof body.presentation_type==="string"&&body.presentation_type.length>120) return errorResponse("Presentation metadata exceeds the allowed length.",400,requestId,"PRESENTATION_METADATA_TOO_LONG");
    const sources=Array.isArray(body.source_document_ids)?[...new Set(body.source_document_ids)]:[];
    if(sources.length>100||sources.some(id=>typeof id!=="string"||!/^[0-9a-f-]{36}$/i.test(id))) return errorResponse("Source document references must be valid UUIDs (maximum 100).",400,requestId,"INVALID_SOURCE_REFERENCES");
    for(let i=0;i<sources.length;i+=80) {
      const batch=sources.slice(i,i+80);
      const found=await env.DB.prepare("SELECT id FROM documents WHERE id IN ("+batch.map(()=>"?").join(",")+")").bind(...batch).all<{id:string}>();
      const existing=new Set((found.results||[]).map(row=>row.id));
      if(batch.some(id=>!existing.has(id))) return errorResponse("One or more referenced source documents do not exist in this library.",422,requestId,"SOURCE_DOCUMENT_NOT_FOUND","Remove unavailable source references or import a presentation without them.");
    }
    const design=body.design&&typeof body.design==="object"&&!Array.isArray(body.design)?body.design:{};
    const ids=new Set<string>();
    const slides=body.slides.map((slide,i)=>{
      if(!slide||typeof slide!=="object"||!slide.content||typeof slide.content!=="object"||Array.isArray(slide.content)) throw new Error("Slide "+(i+1)+" must contain a content object.");
      const slideId=typeof slide.slide_id==="string"&&slide.slide_id.trim()?slide.slide_id.trim():crypto.randomUUID();
      if(slideId.length>100||ids.has(slideId)) throw new Error("Slide IDs must be unique and no longer than 100 characters.");
      ids.add(slideId);
      if(typeof slide.title==="string"&&slide.title.length>300||typeof slide.layout==="string"&&slide.layout.length>100||typeof slide.speaker_notes==="string"&&slide.speaker_notes.length>20000) throw new Error("Slide "+(i+1)+" exceeds a field length limit.");
      const citations=Array.isArray(slide.citations)?slide.citations:[];
      if(citations.length>50||citations.some(item=>!item||typeof item!=="object"||Array.isArray(item))) throw new Error("Slide "+(i+1)+" has invalid citations (maximum 50).");
      const contentJson=JSON.stringify(slide.content),citationsJson=JSON.stringify(citations);
      if(contentJson.length>200000) throw new Error("Slide "+(i+1)+" content exceeds 200,000 characters.");
      return {slide_id:slideId,position:i,title:typeof slide.title==="string"?slide.title.trim()||null:null,layout:typeof slide.layout==="string"&&slide.layout?slide.layout:"default",content_json:contentJson,speaker_notes:typeof slide.speaker_notes==="string"?slide.speaker_notes:null,citations_json:citationsJson};
    });
    const designJson=JSON.stringify(design);
    const total=designJson.length+slides.reduce((sum,slide)=>sum+slide.content_json.length+slide.citations_json.length+(slide.speaker_notes?.length||0),0);
    if(total>900000) return errorResponse("The complete presentation exceeds the 900,000-character storage limit.",413,requestId,"PRESENTATION_TOO_LARGE","Reduce the JSON file size or split the presentation.");
    const id=crypto.randomUUID();
    await env.DB.batch([
      env.DB.prepare("INSERT INTO presentations(id,title,description,presentation_type,source_document_ids_json,design_json) VALUES(?,?,?,?,?,?)").bind(id,body.title.trim(),body.description||null,body.presentation_type||null,JSON.stringify(sources),designJson),
      ...slides.map(slide=>env.DB.prepare("INSERT INTO presentation_slides(slide_id,presentation_id,position,title,layout,content_json,speaker_notes,citations_json) VALUES(?,?,?,?,?,?,?,?)").bind(slide.slide_id,id,slide.position,slide.title,slide.layout,slide.content_json,slide.speaker_notes,slide.citations_json))
    ]);
    return json({presentation_id:id,title:body.title.trim(),slide_count:slides.length,revision:1,imported:true},201);
  }
  if(path==="/api/presentations"&&request.method==="GET") {
    const url=new URL(request.url);
    const query=(url.searchParams.get("q")||"").trim().slice(0,200);
    const requestedLimit=Number(url.searchParams.get("limit")||100);
    const limit=Number.isInteger(requestedLimit)?Math.min(100,Math.max(1,requestedLimit)):100;
    const sql="SELECT p.id,p.title,p.description,p.presentation_type,p.revision,p.created_at,p.updated_at,(SELECT COUNT(*) FROM presentation_slides s WHERE s.presentation_id=p.id) AS slide_count FROM presentations p "+(query?"WHERE p.title LIKE ? OR p.description LIKE ? OR p.presentation_type LIKE ? ":"")+"ORDER BY p.updated_at DESC LIMIT ?";
    const stmt=env.DB.prepare(sql);
    const rows=await (query?stmt.bind("%"+query+"%","%"+query+"%","%"+query+"%",limit):stmt.bind(limit)).all();
    return json({presentations:rows.results||[]});
  }
  const presentationMatch=path.match(/^\/api\/presentations\/([0-9a-f-]{36})$/i);
  if(presentationMatch&&request.method==="GET") {
    const presentation=await env.DB.prepare("SELECT id,title,description,presentation_type,source_document_ids_json,design_json,revision,created_at,updated_at FROM presentations WHERE id=?").bind(presentationMatch[1]).first<Record<string,unknown>>();
    if(!presentation) return errorResponse("The requested presentation was not found.",404,requestId,"PRESENTATION_NOT_FOUND","Refresh the presentation library and select an existing presentation.");
    const slides=await env.DB.prepare("SELECT slide_id,position,title,layout,content_json,speaker_notes,citations_json FROM presentation_slides WHERE presentation_id=? ORDER BY position").bind(presentationMatch[1]).all<Record<string,unknown>>();
    const parseStored=(value:unknown,fallback:unknown)=>{try{return JSON.parse(String(value||""));}catch{return fallback;}};
    return json({
      id:presentation.id,title:presentation.title,description:presentation.description,presentation_type:presentation.presentation_type,
      source_document_ids:parseStored(presentation.source_document_ids_json,[]),design:parseStored(presentation.design_json,{}),
      revision:presentation.revision,created_at:presentation.created_at,updated_at:presentation.updated_at,
      slides:(slides.results||[]).map(slide=>({slide_id:slide.slide_id,position:slide.position,title:slide.title,layout:slide.layout,content:parseStored(slide.content_json,{}),speaker_notes:slide.speaker_notes,citations:parseStored(slide.citations_json,[])}))
    });
  }
  if(presentationMatch&&request.method==="DELETE") {
    const deleted=await env.DB.prepare("DELETE FROM presentations WHERE id=?").bind(presentationMatch[1]).run();
    if(!deleted.meta.changes) return errorResponse("The requested presentation was not found.",404,requestId,"PRESENTATION_NOT_FOUND","Refresh the presentation library and select an existing presentation.");
    return json({deleted:true,presentation_id:presentationMatch[1]});
  }
  if(path==="/api/collections"&&request.method==="GET") {
    const rows=await env.DB.prepare("SELECT id,name,description,created_at FROM collections ORDER BY name COLLATE NOCASE").all();
    return json(rows.results||[]);
  }
  const collectionMatch=path.match(/^\/api\/collections\/([0-9a-f-]{36})$/i);
  if(collectionMatch&&request.method==="DELETE") return json(await deleteCollection(env,collectionMatch[1]));
  if(path==="/api/collections"&&request.method==="POST") {
    const body=await request.json().catch(()=>null) as {name?:string;description?:string}|null;
    const name=typeof body?.name==="string"?body.name.trim().replace(/\s+/g," ").slice(0,100):"";
    if(!name) return errorResponse("A collection name is required.",400,requestId,"COLLECTION_NAME_REQUIRED","Enter a name for the new collection.");
    const id=crypto.randomUUID();
    try {
      await env.DB.prepare("INSERT INTO collections(id,name,description) VALUES(?,?,?)").bind(id,name,typeof body?.description==="string"?body.description.trim().slice(0,500):null).run();
    } catch(error) {
      if(error instanceof Error && /unique constraint/i.test(error.message)) return errorResponse("A collection with this name already exists.",409,requestId,"COLLECTION_ALREADY_EXISTS","Choose a different collection name or select the existing collection.");
      throw error;
    }
    return json({id,name,description:typeof body?.description==="string"?body.description.trim().slice(0,500):null},201);
  }
  if(path==="/api/documents"&&request.method==="GET") {
    const rows=await env.DB.prepare("SELECT d.id,d.title,d.file_name,d.file_size_bytes,d.status,d.collection,d.description,d.checksum,d.error_message,d.created_at,(SELECT COUNT(*) FROM knowledge_chunks c WHERE c.document_id=d.id AND c.job_id=d.active_job_id) AS passage_count FROM documents d ORDER BY d.created_at DESC").all();
    return json(rows.results||[]);
  }
  const documentMatch=path.match(/^\/api\/documents\/([0-9a-f-]{36})$/i);
  if(documentMatch&&request.method==="DELETE") return json(await deleteDocument(env,documentMatch[1]));
  if(documentMatch&&request.method==="PATCH") {
    const body=await request.json().catch(()=>null) as {title?:string;file_name?:string;collection?:string;description?:string|null}|null;
    if(!body) return errorResponse("A JSON document update is required.",400,requestId);
    const fields:string[]=[];const values:any[]=[];
    for(const key of ["title","file_name","collection","description"] as const) if(body[key]!==undefined){fields.push(key+"=?");values.push(body[key]);}
    if(!fields.length) return errorResponse("No document fields were supplied.",400,requestId);
    fields.push("updated_at=datetime('now')");values.push(documentMatch[1]);
    const result=await env.DB.prepare("UPDATE documents SET "+fields.join(",")+" WHERE id=?").bind(...values).run();
    if(!result.meta.changes) return errorResponse("The requested document was not found.",404,requestId,"DOCUMENT_NOT_FOUND");
    return json({updated:true,document_id:documentMatch[1]});
  }
  const duplicateMatch=path.match(/^\/api\/documents\/([0-9a-f-]{36})\/duplicate$/i);
  if(duplicateMatch&&request.method==="POST") {
    const body=await request.json().catch(()=>null) as {sections?:Section[];strategy?:"merge"|"replace";file_name?:string;file_size_bytes?:number;checksum?:string;collection?:string;description?:string}|null;
    if(!body||!Array.isArray(body.sections)||!["merge","replace"].includes(body.strategy||"")) return errorResponse("Duplicate handling requires sections and a merge or replace strategy.",400,requestId,"DUPLICATE_STRATEGY_REQUIRED","Choose merge or replace and retry.");
    const existing=await env.DB.prepare("SELECT id,extracted_text FROM documents WHERE id=?").bind(duplicateMatch[1]).first<{id:string;extracted_text:string|null}>();
    if(!existing) return errorResponse("The duplicate document no longer exists.",404,requestId,"DOCUMENT_NOT_FOUND");
    let sections=body.sections;
    if(body.strategy==="merge"&&existing.extracted_text) {
      let previous:Section[]=[];try{previous=JSON.parse(existing.extracted_text);}catch{}
      const seen=new Set(previous.map(section=>section.location+"|"+section.text));
      sections=[...previous,...body.sections.filter(section=>!seen.has(section.location+"|"+section.text))];
    }
    const result=await indexSections(env,existing.id,sections);
    await env.DB.prepare("UPDATE documents SET file_name=COALESCE(?,file_name),title=COALESCE(?,title),file_size_bytes=COALESCE(?,file_size_bytes),checksum=COALESCE(?,checksum),collection=COALESCE(?,collection),description=COALESCE(?,description),updated_at=datetime('now') WHERE id=?").bind(body.file_name||null,body.file_name?body.file_name.replace(/\.[^.]+$/,""):null,body.file_size_bytes||null,body.checksum||null,body.collection||null,typeof body.description==="string"?body.description.slice(0,1000):null,existing.id).run();
    return json({...result,duplicate:true,strategy:body.strategy});
  }
  const documentContentMatch=path.match(/^\/api\/documents\/([0-9a-f-]{36})\/content$/i);
  if(documentContentMatch&&request.method==="GET") {
    const document=await env.DB.prepare("SELECT id,file_name,extracted_text,status FROM documents WHERE id=?").bind(documentContentMatch[1]).first<{id:string;file_name:string;extracted_text:string|null;status:string}>();
    if(!document) return errorResponse("The requested document was not found.",404,requestId,"DOCUMENT_NOT_FOUND","Refresh the library and open an existing document.");
    if(!document.extracted_text) return errorResponse("No extracted text is available for this document.",422,requestId,"DOCUMENT_TEXT_UNAVAILABLE","Re-upload the original file and run extraction again.");
    let sections:Section[];
    try {
      const parsed=JSON.parse(document.extracted_text);
      if(!Array.isArray(parsed)) throw new Error("Invalid saved document content.");
      sections=parsed as Section[];
    } catch(error) {
      throw new Error("The saved extracted content could not be read. Re-upload this document to rebuild its preview.");
    }
    return json({document_id:document.id,file_name:document.file_name,status:document.status,sections});
  }
  if(path==="/api/upload"&&request.method==="POST") return upload(request,env,requestId);
  if(path==="/api/index"&&request.method==="POST") {
    const body=await request.json().catch(()=>null) as {document_id?:string;sections?:Section[]}|null;
    if(!body?.document_id||!/^[0-9a-f-]{36}$/i.test(body.document_id)) return errorResponse("A valid document_id UUID is required.",400,requestId,"INVALID_DOCUMENT_ID","Refresh the library and select a valid document.");
    return json(await indexSections(env,body.document_id,body.sections||[]));
  }
  if(path==="/api/process"&&request.method==="POST") {
    const body=await request.json().catch(()=>null) as {document_id?:string}|null;
    if(!body?.document_id||!/^[0-9a-f-]{36}$/i.test(body.document_id)) return errorResponse("A valid document_id UUID is required.",400,requestId,"INVALID_DOCUMENT_ID","Refresh the library and select a valid document.");
    return json(await reindexStoredDocument(env,body.document_id));
  }
  return errorResponse("The requested API route or HTTP method does not exist.",404,requestId,"API_ROUTE_NOT_FOUND","Check the API path and HTTP method.");
}
export default {
  async fetch(request:Request,env:Env):Promise<Response>{
    const requestId=crypto.randomUUID();
    const startedAt=Date.now();
    let response:Response;
    try {
      const url=new URL(request.url);
      if(request.method==="GET"&&url.pathname==="/health") response=json({status:"ok",service:"ContextForge MCP",version:"1.1.0",platform:"cloudflare",search:"D1 FTS5",request_id:requestId});
      else {
        const runtimeEnv=await loadRuntimeSettings(env);
        if(url.pathname==="/mcp") {
          if(!["POST","GET","DELETE"].includes(request.method)) response=json({error:{code:"METHOD_NOT_ALLOWED",message:"This HTTP method is not supported for the MCP endpoint.",category:"request",retryable:false,request_id:requestId,action:"Use POST, GET, or DELETE."}},405);
          else {
            const admin=bearer(request,runtimeEnv);
            const scope=admin?"contextforge.read contextforge.write":await validateOAuthBearer(request,runtimeEnv);
            if(!scope) response=new Response(JSON.stringify({error:{code:"AUTHENTICATION_REQUIRED",message:"A valid bearer token is required.",category:"authentication",retryable:false,request_id:requestId,action:"Complete OAuth authorization or configure the legacy API key."}}),{status:401,headers:{"content-type":"application/json","www-authenticate":'Bearer resource_metadata="'+url.origin+'/.well-known/oauth-protected-resource/mcp"'}});
            else response=await createMcpHandler(()=>createMcpServer(runtimeEnv,admin||scope.includes("contextforge.write"))).fetch(request);
          }
        } else if(url.pathname==="/drive/callback"&&request.method==="GET") response=await handleDriveCallback(request,runtimeEnv);
        else if(isOAuthPath(url.pathname)) response=await handleOAuth(request,runtimeEnv,url.pathname);
        else if(url.pathname.startsWith("/api/")) response=await api(request,runtimeEnv,url.pathname,requestId);
        else response=await runtimeEnv.ASSETS.fetch(request);
      }
    } catch(error) {
      const mapped=describeError(error,requestId);
      logFailure(error,request,requestId,mapped.payload.code);
      response=json({error:mapped.payload},mapped.status);
    }
    console.log(JSON.stringify({level:response.status>=500?"error":"info",event:"request_complete",service:"contextforge-mcp",request_id:requestId,method:request.method,path:new URL(request.url).pathname,status:response.status,duration_ms:Date.now()-startedAt}));
    const headers=new Headers(response.headers);
    headers.set("x-request-id",requestId);
    headers.set("x-content-type-options","nosniff");
    return new Response(response.body,{status:response.status,statusText:response.statusText,headers});
  },
  async scheduled(_event:ScheduledController,env:Env,ctx:ExecutionContext) {
    ctx.waitUntil(loadRuntimeSettings(env).then(runtime=>scheduledDriveSync(runtime)).catch(error=>console.error(JSON.stringify({event:"google_drive_scheduled_sync_failed",message:error instanceof Error?error.message:"Unknown error"}))));
  }
};
