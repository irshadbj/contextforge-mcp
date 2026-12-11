import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";

interface Env {
  MATERIALS: R2Bucket;
  DB: D1Database;
  ASSETS: Fetcher;
  ADMIN_API_KEY: string;
  DASHBOARD_PASSWORD: string;
  SESSION_SECRET: string;
  APP_NAME?: string;
  MAX_UPLOAD_MB?: string;
}
type Section = { text: string; location: string; page?: number; slide?: number; section?: string };
type Chunk = { id: string; document_id: string; job_id: string; chunk_index: number; content: string; location_label: string; page_number: number | null; slide_number: number | null; section_title: string | null; citation: string };
const allowed = new Set(["pdf","pptx","docx","txt","md","html","htm","csv","xls","xlsx"]);
const mime: Record<string,string> = { pdf:"application/pdf", pptx:"application/vnd.openxmlformats-officedocument.presentationml.presentation", docx:"application/vnd.openxmlformats-officedocument.wordprocessingml.document", xls:"application/vnd.ms-excel", xlsx:"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", csv:"text/csv", txt:"text/plain", md:"text/markdown", html:"text/html", htm:"text/html" };
const json = (data: unknown, status=200) => Response.json(data, { status });
const clean = (s:string) => s.replace(/\r/g,"").replace(/[\t ]+\n/g,"\n").replace(/\n{3,}/g,"\n\n").trim();
function bearer(request:Request, env:Env) { return Boolean(env.ADMIN_API_KEY) && request.headers.get("authorization")?.replace(/^Bearer\s+/i,"") === env.ADMIN_API_KEY; }
async function sign(value:string, secret:string) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), {name:"HMAC",hash:"SHA-256"}, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(value));
  return btoa(String.fromCharCode(...new Uint8Array(sig))).replace(/\+/g,"-").replace(/\//g,"_").replace(/=+$/g,"");
}
async function session(request:Request, env:Env) {
  const token = request.headers.get("cookie")?.split(";").map(x=>x.trim()).find(x=>x.startsWith("contextforge_session="))?.split("=").slice(1).join("=");
  if (!token || !env.SESSION_SECRET) return false;
  const [expiry, signature] = token.split(".");
  if (!expiry || !signature || !/^\d+$/.test(expiry) || Number(expiry) < Date.now()) return false;
  return signature === await sign(expiry, env.SESSION_SECRET);
}
function sessionCookie(value:string, maxAge:number) {
  return "contextforge_session="+value+"; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age="+maxAge;
}
function safeName(name:string) { return name.replace(/[^a-zA-Z0-9._-]/g,"_").slice(0,180); }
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
    const text=clean(section.text);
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
async function search(env:Env, query:string, limit:number): Promise<Record<string,unknown>[]> {
  const tokens=query.normalize("NFKC").match(/[\p{L}\p{N}_]+/gu)||[];
  const unique=[...new Set(tokens)].slice(0,20);
  if(!unique.length) return [];
  const expression=unique.map(token=>'"'+token.replace(/"/g,'""')+'"').join(" OR ");
  const found=await env.DB.prepare("SELECT c.id FROM knowledge_chunks_fts JOIN knowledge_chunks c ON c.id=knowledge_chunks_fts.chunk_id JOIN documents d ON d.id=c.document_id AND d.active_job_id=c.job_id WHERE knowledge_chunks_fts MATCH ? ORDER BY bm25(knowledge_chunks_fts) LIMIT ?").bind(expression,Math.min(50,limit*4)).all<{id:string}>();
  const ids=(found.results||[]).map(row=>row.id);
  if(!ids.length) return [];
  const placeholders=ids.map(()=>"?").join(",");
  const rows=await env.DB.prepare("SELECT c.id AS chunk_id,d.id AS document_id,d.title AS document_title,c.content,c.location_label,c.citation,c.page_number,c.slide_number FROM knowledge_chunks c JOIN documents d ON d.id=c.document_id AND d.active_job_id=c.job_id WHERE c.id IN ("+placeholders+")").bind(...ids).all<Record<string,unknown>>();
  const byId=new Map((rows.results||[]).map(row=>[String(row.chunk_id),row]));
  return ids.slice(0,limit).flatMap((id,rank)=>{const row=byId.get(id);return row?[{...row,rank:rank+1}]:[];});
}
async function indexSections(env:Env,id:string,sections:Section[]) {
  const doc=await env.DB.prepare("SELECT id,title,active_job_id FROM documents WHERE id=?").bind(id).first<{id:string;title:string;active_job_id:string|null}>();
  if(!doc) throw new Error("Document not found.");
  if(!Array.isArray(sections)||sections.length<1||sections.length>5000) throw new Error("No valid extracted sections were supplied.");
  const normalized=sections.map((s)=>({text:typeof s.text==="string"?clean(s.text):"",location:typeof s.location==="string"?s.location.slice(0,200):"Document",page:Number.isInteger(s.page)?s.page:undefined,slide:Number.isInteger(s.slide)?s.slide:undefined,section:typeof s.section==="string"?s.section.slice(0,200):undefined})).filter(s=>s.text);
  const total=normalized.reduce((n,s)=>n+s.text.length,0);
  if(!normalized.length||total>500_000) throw new Error("Extracted text is empty or exceeds the 500,000-character indexing limit.");
  const chunks=makeChunks(normalized,id,crypto.randomUUID(),doc.title);
  if(!chunks.length) throw new Error("No usable text chunks were produced.");
  const job=chunks[0].job_id;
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
    return {document_id:id,status:"indexed",sections:normalized.length,chunks:chunks.length,extracted_characters:total};
  } catch(error) {
    await env.DB.batch([
      env.DB.prepare("DELETE FROM knowledge_chunks_fts WHERE document_id=? AND job_id=?").bind(id,job),
      env.DB.prepare("DELETE FROM knowledge_chunks WHERE document_id=? AND job_id=?").bind(id,job),
      env.DB.prepare("UPDATE documents SET status=CASE WHEN active_job_id IS NULL THEN 'failed' ELSE 'indexed' END,error_message=?,updated_at=datetime('now') WHERE id=?").bind(error instanceof Error?error.message.slice(0,1500):"Indexing failed.",id)
    ]);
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
    const headers=[...legacy.matchAll(/^\\[([^\\]]+)\\]\\n/gm)];
    if(!headers.length) throw new Error("Saved extracted text is in an older format. Re-upload this document to index it.");
    sections=headers.map((match,index)=>{
      const start=(match.index??0)+match[0].length;
      const end=index+1<headers.length?(headers[index+1].index??legacy.length):legacy.length;
      const location=match[1];
      const page=location.match(/^Page (\\d+)$/);
      const slide=location.match(/^Slide (\\d+)$/);
      return {text:legacy.slice(start,end).trim(),location,page:page?Number(page[1]):undefined,slide:slide?Number(slide[1]):undefined,section:location.startsWith("Sheet: ")?location.slice(7):undefined};
    }).filter(section=>section.text);
  }
  return indexSections(env,id,sections);
}
function createMcpServer(env:Env) {
  const server = new McpServer({name:env.APP_NAME||"ContextForge MCP",version:"1.0.0"});
  server.registerTool("search_knowledge",{description:"Search study materials using D1 full-text keyword search. Returns relevant passages with document and page/slide citations.",inputSchema:z.object({query:z.string().min(2).max(1000),limit:z.number().int().min(1).max(20).optional()})},async({query,limit})=>({content:[{type:"text",text:JSON.stringify({query,search_type:"full_text_keyword",results:await search(env,query,limit??8)},null,2)}]}));
  server.registerTool("list_knowledge_documents",{description:"List uploaded study documents and indexing status.",inputSchema:z.object({collection:z.string().optional(),limit:z.number().int().min(1).max(100).optional()})},async({collection,limit})=>{
    const sql="SELECT id,title,file_name,mime_type,file_size_bytes,status,collection,created_at,error_message FROM documents "+(collection?"WHERE collection=? ":"")+"ORDER BY created_at DESC LIMIT ?";
    const stmt=collection?env.DB.prepare(sql).bind(collection,limit??30):env.DB.prepare(sql).bind(limit??30);
    const rows=await stmt.all(); return {content:[{type:"text",text:JSON.stringify(rows.results||[],null,2)}]};
  });
  server.registerTool("get_document",{description:"Get metadata and indexing status for one study document.",inputSchema:z.object({document_id:z.string().uuid()})},async({document_id})=>{
    const row=await env.DB.prepare("SELECT id,title,file_name,mime_type,file_size_bytes,status,collection,description,error_message,created_at FROM documents WHERE id=?").bind(document_id).first();
    return {content:[{type:"text",text:JSON.stringify(row||{},null,2)}]};
  });
  server.registerTool("get_study_context",{description:"Retrieve source-grounded study passages with page/slide locations using full-text keyword search.",inputSchema:z.object({topic:z.string().min(2).max(1000),limit:z.number().int().min(1).max(15).optional()})},async({topic,limit})=>{
    const rows=await search(env,topic,limit??10);
    return {content:[{type:"text",text:JSON.stringify({topic,instruction:"Ground claims in supplied passages. Cite document and page/slide where available. Identify missing evidence rather than inventing details.",sources:rows.map((r,i)=>({source_number:i+1,document:r.document_title,location:r.location_label,passage:r.content,citation:r.citation}))},null,2)}]};
  });
  server.registerTool("list_collections",{description:"List study-material collections.",inputSchema:z.object({})},async()=>{
    const rows=await env.DB.prepare("SELECT id,name,description,created_at FROM collections ORDER BY name").all();
    return {content:[{type:"text",text:JSON.stringify(rows.results||[],null,2)}]};
  });
  server.registerTool("process_document",{description:"Re-index a document from its previously extracted text. Documents uploaded before browser-based indexing may need to be uploaded again.",inputSchema:z.object({document_id:z.string().uuid()})},async({document_id})=>{
    try { const result=await reindexStoredDocument(env,document_id); return {content:[{type:"text",text:JSON.stringify(result)}]}; }
    catch(error) { return {isError:true,content:[{type:"text",text:error instanceof Error?error.message:"Indexing failed."}]}; }
  });
  return server;
}
async function upload(request:Request,env:Env) {
  if(!await session(request,env)) return json({error:"Authentication required."},401);
  const form=await request.formData(); const file=form.get("file") as File|null;
  if(!file) return json({error:"Choose a file."},400);
  const max=(Number(env.MAX_UPLOAD_MB)||25)*1024*1024;
  if(file.size<1||file.size>max) return json({error:"File exceeds upload limit."},413);
  const ext=file.name.split(".").pop()?.toLowerCase()||"";
  if(!allowed.has(ext)) return json({error:"Unsupported file type. Upload PDF, PPTX, DOCX, XLSX, XLS, CSV, TXT, Markdown, or HTML."},415);
  if(!await validFile(file,ext)) return json({error:"File signature does not match its extension."},415);
  const id=crypto.randomUUID(), key="uploads/"+id+"/"+safeName(file.name);
  await env.MATERIALS.put(key,file.stream(),{httpMetadata:{contentType:mime[ext]||"application/octet-stream"},customMetadata:{documentId:id,originalName:file.name}});
  try {
    const collection=String(form.get("collection")||"Unsorted").slice(0,100);
    await env.DB.prepare("INSERT OR IGNORE INTO collections(id,name) VALUES(?,?)").bind(crypto.randomUUID(),collection).run();
    await env.DB.prepare("INSERT INTO documents(id,title,file_name,storage_key,mime_type,file_size_bytes,status,collection) VALUES(?,?,?,?,?,?,?,?)").bind(id,file.name.replace(/\.[^.]+$/,""),file.name,key,mime[ext]||"application/octet-stream",file.size,"uploaded",collection).run();
    const document=await env.DB.prepare("SELECT id,title,file_name,file_size_bytes,status,collection,created_at FROM documents WHERE id=?").bind(id).first();
    return json({document,message:"File stored privately. Extract its text in the dashboard, then index it."},201);
  } catch(error) { await env.MATERIALS.delete(key); throw error; }
}
async function api(request:Request,env:Env,path:string) {
  if(path==="/api/session"&&request.method==="GET") return json({authenticated:await session(request,env)});
  if(path==="/api/session"&&request.method==="POST") {
    const body=await request.json().catch(()=>null) as {password?:string}|null;
    if(!body||typeof body.password!=="string"||!env.DASHBOARD_PASSWORD||body.password!==env.DASHBOARD_PASSWORD) return json({error:"Incorrect password or dashboard password is not configured."},401);
    const expiry=String(Date.now()+7*24*60*60*1000);
    return new Response(JSON.stringify({authenticated:true}),{headers:{"content-type":"application/json","set-cookie":sessionCookie(expiry+"."+await sign(expiry,env.SESSION_SECRET),604800)}});
  }
  if(path==="/api/session"&&request.method==="DELETE") return new Response(JSON.stringify({authenticated:false}),{headers:{"content-type":"application/json","set-cookie":sessionCookie("",0)}});
  if(!await session(request,env)) return json({error:"Authentication required."},401);
  if(path==="/api/documents"&&request.method==="GET") {
    const rows=await env.DB.prepare("SELECT id,title,file_name,file_size_bytes,status,collection,error_message,created_at FROM documents ORDER BY created_at DESC LIMIT 100").all();
    return json(rows.results||[]);
  }
  if(path==="/api/upload"&&request.method==="POST") return upload(request,env);
  if(path==="/api/index"&&request.method==="POST") {
    const body=await request.json().catch(()=>null) as {document_id?:string;sections?:Section[]}|null;
    if(!body?.document_id||!/^[0-9a-f-]{36}$/i.test(body.document_id)) return json({error:"A valid document_id UUID is required."},400);
    try { return json(await indexSections(env,body.document_id,body.sections||[])); }
    catch(error) { return json({error:error instanceof Error?error.message:"Indexing failed."},400); }
  }
  if(path==="/api/process"&&request.method==="POST") {
    const body=await request.json().catch(()=>null) as {document_id?:string}|null;
    if(!body?.document_id||!/^[0-9a-f-]{36}$/i.test(body.document_id)) return json({error:"A valid document_id UUID is required."},400);
    try { return json(await reindexStoredDocument(env,body.document_id)); }
    catch(error) { return json({error:error instanceof Error?error.message:"Indexing failed."},400); }
  }
  return json({error:"Not found"},404);
}
export default {
  async fetch(request:Request,env:Env):Promise<Response>{
    const url=new URL(request.url);
    if(request.method==="GET"&&url.pathname==="/health") return json({status:"ok",service:"ContextForge MCP",version:"1.0.0",platform:"cloudflare",search:"D1 FTS5"});
    if(url.pathname==="/mcp") {
      if(!["POST","GET","DELETE"].includes(request.method)) return json({error:"Method not allowed"},405);
      if(!bearer(request,env)) return json({error:"Unauthorized"},401);
      return createMcpHandler(()=>createMcpServer(env)).fetch(request);
    }
    if(url.pathname.startsWith("/api/")) return api(request,env,url.pathname);
    return env.ASSETS.fetch(request);
  }
};
