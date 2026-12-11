import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { Buffer } from "node:buffer";
import { PDFParse } from "pdf-parse";
import mammoth from "mammoth";
import JSZip from "jszip";
import * as XLSX from "xlsx";

interface Env {
  MATERIALS: R2Bucket;
  DB: D1Database;
  VECTORIZE: VectorizeIndex;
  AI: Ai;
  INGESTION_QUEUE: Queue<{ document_id: string }>;
  ASSETS: Fetcher;
  ADMIN_API_KEY: string;
  DASHBOARD_PASSWORD: string;
  SESSION_SECRET: string;
  APP_NAME?: string;
  MAX_UPLOAD_MB?: string;
  EMBEDDING_MODEL?: string;
}
type Section = { text: string; location: string; page?: number; slide?: number; section?: string };
type Chunk = { id: string; document_id: string; job_id: string; chunk_index: number; content: string; location_label: string; page_number: number | null; slide_number: number | null; section_title: string | null; citation: string };
const model = "@cf/baai/bge-base-en-v1.5";
const allowed = new Set(["pdf","pptx","docx","txt","md","html","htm","csv","xls","xlsx","jpg","jpeg","png","ppt","doc"]);
const mime: Record<string,string> = { pdf:"application/pdf", ppt:"application/vnd.ms-powerpoint", pptx:"application/vnd.openxmlformats-officedocument.presentationml.presentation", doc:"application/msword", docx:"application/vnd.openxmlformats-officedocument.wordprocessingml.document", xls:"application/vnd.ms-excel", xlsx:"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", csv:"text/csv", txt:"text/plain", md:"text/markdown", html:"text/html", htm:"text/html", jpg:"image/jpeg", jpeg:"image/jpeg", png:"image/png" };
const json = (data: unknown, status=200) => Response.json(data, { status });
const clean = (s:string) => s.replace(/\r/g,"").replace(/[\t ]+\n/g,"\n").replace(/\n{3,}/g,"\n\n").trim();
function bearer(request:Request, env:Env) { return request.headers.get("authorization")?.replace(/^Bearer\s+/i,"") === env.ADMIN_API_KEY; }
async function sign(value:string, secret:string) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), {name:"HMAC",hash:"SHA-256"}, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(value));
  return btoa(String.fromCharCode(...new Uint8Array(sig))).replace(/\+/g,"-").replace(/\//g,"_").replace(/=+$/g,"");
}
async function session(request:Request, env:Env) {
  const token = request.headers.get("cookie")?.split(";").map(x=>x.trim()).find(x=>x.startsWith("contextforge_session="))?.split("=").slice(1).join("=");
  if (!token) return false;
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
  if (["ppt","doc","xls"].includes(ext)) return starts([208,207,17,224,161,177,26,225]);
  if (ext==="png") return starts([137,80,78,71,13,10,26,10]);
  if (ext==="jpg"||ext==="jpeg") return starts([255,216,255]);
  return !b.includes(0);
}
async function embed(env:Env, texts:string[]) {
  const out = await env.AI.run(model, { text:texts }) as { data:number[][] };
  if (!out?.data || out.data.length!==texts.length || out.data.some(v=>v.length!==768)) throw new Error("Workers AI returned an unexpected embedding shape.");
  return out.data;
}
async function search(env:Env, query:string, limit:number): Promise<Record<string,unknown>[]> {
  const vector = (await embed(env,[query]))[0];
  const semantic = await env.VECTORIZE.query(vector,{topK:Math.min(50,limit*4),returnMetadata:"all"});
  const terms = query.replace(/[^\p{L}\p{N}_ ]/gu," ").trim().split(/\s+/).filter(Boolean).join(" OR ");
  let lexical: {id:string}[] = [];
  if (terms) {
    const found = await env.DB.prepare("SELECT c.id FROM knowledge_chunks_fts f JOIN knowledge_chunks c ON c.id=f.chunk_id JOIN documents d ON d.id=c.document_id AND d.active_job_id=c.job_id WHERE knowledge_chunks_fts MATCH ? ORDER BY bm25(knowledge_chunks_fts) LIMIT ?").bind(terms,Math.min(50,limit*4)).all<{id:string}>();
    lexical = found.results || [];
  }
  const ids = new Map<string,number>();
  lexical.forEach((r,i)=>ids.set(r.id,(ids.get(r.id)||0)+1/(60+i+1)));
  for (const [i,match] of (semantic.matches||[]).entries()) {
    const chunkId = String(match.id);
    ids.set(chunkId,(ids.get(chunkId)||0)+1/(60+i+1));
  }
  const ranked = [...ids.entries()].sort((a,b)=>b[1]-a[1]).slice(0,limit);
  if (!ranked.length) return [];
  const placeholders = ranked.map(()=>"?").join(",");
  const rows = await env.DB.prepare("SELECT c.id AS chunk_id,d.id AS document_id,d.title AS document_title,c.content,c.location_label,c.citation,c.page_number,c.slide_number FROM knowledge_chunks c JOIN documents d ON d.id=c.document_id AND d.active_job_id=c.job_id WHERE c.id IN ("+placeholders+")").bind(...ranked.map(x=>x[0])).all<Record<string,unknown>>();
  const byId = new Map((rows.results||[]).map(r=>[String(r.chunk_id),r]));
  return ranked.flatMap(([id,score])=>{const row=byId.get(id);return row?[{...row,rank:score}]:[];});
}
function createMcpServer(env:Env) {
  const server = new McpServer({name:env.APP_NAME||"ContextForge MCP",version:"1.0.0"});
  server.registerTool("search_knowledge",{description:"Search indexed study materials using semantic and full-text retrieval. Returns passages with document and page/slide citations.",inputSchema:z.object({query:z.string().min(2).max(1000),limit:z.number().int().min(1).max(20).optional()})},async({query,limit})=>({content:[{type:"text",text:JSON.stringify({query,results:await search(env,query,limit??8)},null,2)}]}));
  server.registerTool("list_knowledge_documents",{description:"List uploaded study documents and indexing status.",inputSchema:z.object({collection:z.string().optional(),limit:z.number().int().min(1).max(100).optional()})},async({collection,limit})=>{
    const sql="SELECT id,title,file_name,mime_type,file_size_bytes,status,collection,created_at,error_message FROM documents "+(collection?"WHERE collection=? ":"")+"ORDER BY created_at DESC LIMIT ?";
    const stmt=collection?env.DB.prepare(sql).bind(collection,limit??30):env.DB.prepare(sql).bind(limit??30);
    const rows=await stmt.all(); return {content:[{type:"text",text:JSON.stringify(rows.results||[],null,2)}]};
  });
  server.registerTool("get_document",{description:"Get metadata and indexing status for one study document.",inputSchema:z.object({document_id:z.string().uuid()})},async({document_id})=>{
    const row=await env.DB.prepare("SELECT id,title,file_name,mime_type,file_size_bytes,status,collection,description,error_message,created_at FROM documents WHERE id=?").bind(document_id).first();
    return {content:[{type:"text",text:JSON.stringify(row||{},null,2)}]};
  });
  server.registerTool("get_study_context",{description:"Retrieve source-grounded study passages with page/slide locations.",inputSchema:z.object({topic:z.string().min(2).max(1000),limit:z.number().int().min(1).max(15).optional()})},async({topic,limit})=>{
    const rows=await search(env,topic,limit??10);
    return {content:[{type:"text",text:JSON.stringify({topic,instruction:"Ground claims in supplied passages. Cite document and page/slide where available. Identify missing evidence rather than inventing details.",sources:rows.map((r,i)=>({source_number:i+1,document:r.document_title,location:r.location_label,passage:r.content,citation:r.citation}))},null,2)}]};
  });
  server.registerTool("list_collections",{description:"List study-material collections.",inputSchema:z.object({})},async()=>{
    const rows=await env.DB.prepare("SELECT id,name,description,created_at FROM collections ORDER BY name").all();
    return {content:[{type:"text",text:JSON.stringify(rows.results||[],null,2)}]};
  });
  server.registerTool("process_document",{description:"Queue extraction, chunking and embedding for an uploaded study document. Check document status after processing.",inputSchema:z.object({document_id:z.string().uuid()})},async({document_id})=>{
    const doc=await env.DB.prepare("SELECT id FROM documents WHERE id=?").bind(document_id).first();
    if(!doc) return {isError:true,content:[{type:"text",text:"Document not found."}]};
    await enqueue(env,document_id);
    return {content:[{type:"text",text:JSON.stringify({document_id,status:"queued",message:"Document queued for background indexing."})}]};
  });
  return server;
}
async function enqueue(env:Env,id:string) {
  const job=crypto.randomUUID();
  await env.DB.batch([
    env.DB.prepare("UPDATE documents SET status='queued',error_message=NULL,updated_at=datetime('now') WHERE id=?").bind(id),
    env.DB.prepare("INSERT INTO ingestion_jobs(id,document_id,status) VALUES(?,?,'queued')").bind(job,id)
  ]);
  await env.INGESTION_QUEUE.send({document_id:id});
}
async function upload(request:Request,env:Env) {
  if(!await session(request,env)) return json({error:"Authentication required."},401);
  const form=await request.formData(); const file=form.get("file");
  if(!file || typeof file === "string") return json({error:"Choose a file."},400);
  const max=(Number(env.MAX_UPLOAD_MB)||25)*1024*1024;
  if(file.size<1||file.size>max) return json({error:"File exceeds upload limit."},413);
  const ext=file.name.split(".").pop()?.toLowerCase()||"";
  if(!allowed.has(ext)) return json({error:"Unsupported file extension."},415);
  if(!await validFile(file,ext)) return json({error:"File signature does not match its extension."},415);
  const id=crypto.randomUUID(), key="uploads/"+id+"/"+safeName(file.name);
  await env.MATERIALS.put(key,file.stream(),{httpMetadata:{contentType:mime[ext]||"application/octet-stream"},customMetadata:{documentId:id,originalName:file.name}});
  try {
    const collection=String(form.get("collection")||"Unsorted").slice(0,100);
    await env.DB.prepare("INSERT OR IGNORE INTO collections(id,name) VALUES(?,?)").bind(crypto.randomUUID(),collection).run();
    await env.DB.prepare("INSERT INTO documents(id,title,file_name,storage_key,mime_type,file_size_bytes,status,collection) VALUES(?,?,?,?,?,?,?,?)").bind(id,file.name.replace(/\.[^.]+$/,""),file.name,key,mime[ext]||"application/octet-stream",file.size,"uploaded",collection).run();
    const document=await env.DB.prepare("SELECT id,title,file_name,file_size_bytes,status,collection,created_at FROM documents WHERE id=?").bind(id).first();
    return json({document,message:"File stored in private R2. Use Index now or process_document."},201);
  } catch(e) { await env.MATERIALS.delete(key); throw e; }
}
async function api(request:Request,env:Env,path:string) {
  if(path==="/api/session"&&request.method==="GET") return json({authenticated:await session(request,env)});
  if(path==="/api/session"&&request.method==="POST") {
    const body=await request.json().catch(()=>null) as {password?:string}|null;
    if(!body||typeof body.password!=="string"||body.password!==env.DASHBOARD_PASSWORD) return json({error:"Incorrect password or dashboard password is not configured."},401);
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
  if(path==="/api/process"&&request.method==="POST") {
    const body=await request.json().catch(()=>null) as {document_id?:string}|null;
    if(!body?.document_id||!/^[0-9a-f-]{36}$/i.test(body.document_id)) return json({error:"A valid document_id UUID is required."},400);
    await enqueue(env,body.document_id); return json({document_id:body.document_id,status:"queued"});
  }
  return json({error:"Not found"},404);
}
function decodeXml(s:string) { return s.replace(/&amp;/g,"&").replace(/&lt;/g,"<").replace(/&gt;/g,">").replace(/&quot;/g,'"').replace(/&apos;/g,"'"); }
async function extract(buffer:Buffer,name:string):Promise<Section[]> {
  const ext=name.split(".").pop()?.toLowerCase()||"";
  if(ext==="pdf") { const p=new PDFParse({data:new Uint8Array(buffer)}); try { const r=await p.getText(); return r.pages.map(x=>({text:clean(x.text),location:"Page "+x.num,page:x.num})).filter(x=>x.text); } finally { await p.destroy(); } }
  if(ext==="pptx") { const zip=await JSZip.loadAsync(buffer), paths=Object.keys(zip.files).filter(x=>/^ppt\/slides\/slide\d+\.xml$/.test(x)).sort((a,b)=>Number(a.match(/slide(\d+)/)?.[1])-Number(b.match(/slide(\d+)/)?.[1])); const out:Section[]=[]; for(const path of paths){const xml=await zip.file(path)!.async("text"), slide=Number(path.match(/slide(\d+)/)?.[1]), text=clean([...xml.matchAll(/<a:t[^>]*>([\s\S]*?)<\/a:t>/g)].map(m=>decodeXml(m[1])).join(" "));if(text)out.push({text,location:"Slide "+slide,slide});}return out; }
  if(ext==="docx") { const r=await mammoth.extractRawText({buffer}); const text=clean(r.value); return text?[{text,location:"Document body",section:"Document body"}]:[]; }
  if(["xlsx","xls","csv"].includes(ext)) { const wb=XLSX.read(buffer,{type:"buffer",cellDates:true});return wb.SheetNames.map(n=>({text:clean(XLSX.utils.sheet_to_csv(wb.Sheets[n],{blankrows:false})),location:"Sheet: "+n,section:n})).filter(x=>x.text); }
  if(["txt","md"].includes(ext)) { const text=clean(buffer.toString("utf8"));return text?[{text,location:"Text",section:"Text"}]:[]; }
  if(["html","htm"].includes(ext)) { const text=clean(buffer.toString("utf8").replace(/<(script|style|noscript)[^>]*>[\s\S]*?<\/\1>/gi," ").replace(/<\/(p|div|h[1-6]|li|tr|section|article)>/gi,"\n").replace(/<[^>]+>/g," ").replace(/&nbsp;/g," "));return text?[{text,location:"HTML content",section:"HTML content"}]:[]; }
  if(["doc","ppt"].includes(ext)) throw new Error("Legacy ."+ext+" files must be converted to "+(ext==="doc"?"DOCX":"PPTX")+".");
  if(["jpg","jpeg","png"].includes(ext)) throw new Error("OCR is not configured. Image-only study materials require OCR before indexing.");
  throw new Error("Unsupported format: "+ext);
}
function makeChunks(sections:Section[],docId:string,job:string,title:string):Chunk[] {
  const out:Chunk[]=[]; for(const s of sections){let start=0;while(start<s.text.length){let end=Math.min(start+3600,s.text.length);if(end<s.text.length){const boundary=s.text.lastIndexOf("\n",end);if(boundary>start+2160)end=boundary;}const content=s.text.slice(start,end).trim();if(content.length>40){const index=out.length;out.push({id:docId+":"+job+":"+index,document_id:docId,job_id:job,chunk_index:index,content,location_label:s.location,page_number:s.page??null,slide_number:s.slide??null,section_title:s.section??null,citation:title+" — "+s.location});}if(end>=s.text.length)break;start=Math.max(start+1,end-350);}}return out;
}
async function processDocument(env:Env,id:string) {
  const doc=await env.DB.prepare("SELECT id,title,file_name,storage_key,active_job_id FROM documents WHERE id=?").bind(id).first<{id:string;title:string;file_name:string;storage_key:string;active_job_id:string|null}>();
  if(!doc) throw new Error("Document not found.");
  await env.DB.prepare("UPDATE documents SET status='processing',error_message=NULL,updated_at=datetime('now') WHERE id=?").bind(id).run();
  await env.DB.prepare("UPDATE ingestion_jobs SET status='processing',attempts=attempts+1,updated_at=datetime('now') WHERE document_id=? AND status IN ('queued','failed')").bind(id).run();
  const job=crypto.randomUUID(); const newVectorIds:string[]=[]; let activated=false;
  try {
    const obj=await env.MATERIALS.get(doc.storage_key); if(!obj)throw new Error("Original file is missing from R2.");
    const sections=await extract(Buffer.from(await obj.arrayBuffer()),doc.file_name);
    if(!sections.length)throw new Error("No selectable text was extracted. OCR may be required.");
    const chunks=makeChunks(sections,id,job,doc.title);if(!chunks.length)throw new Error("No usable text chunks were produced.");
    for(let i=0;i<chunks.length;i+=32){
      const batch=chunks.slice(i,i+32), vectors=await embed(env,batch.map(x=>x.content));
      await env.DB.batch(batch.flatMap((c)=>[
        env.DB.prepare("INSERT INTO knowledge_chunks(id,document_id,job_id,chunk_index,content,location_label,page_number,slide_number,section_title,citation) VALUES(?,?,?,?,?,?,?,?,?,?)").bind(c.id,c.document_id,c.job_id,c.chunk_index,c.content,c.location_label,c.page_number,c.slide_number,c.section_title,c.citation),
        env.DB.prepare("INSERT INTO knowledge_chunks_fts(chunk_id,document_id,content) VALUES(?,?,?)").bind(c.id,c.document_id,c.content)
      ]));
      const items=batch.map((c,j)=>({id:c.id,values:vectors[j],metadata:{document_id:id,job_id:job,chunk_index:c.chunk_index,location_label:c.location_label}}));
      await env.VECTORIZE.upsert(items);newVectorIds.push(...items.map(x=>x.id));
    }
    const old=doc.active_job_id?await env.DB.prepare("SELECT id FROM knowledge_chunks WHERE document_id=? AND job_id=?").bind(id,doc.active_job_id).all<{id:string}>():{results:[] as {id:string}[]};
    await env.DB.prepare("UPDATE documents SET active_job_id=?,status='indexed',extracted_text=?,error_message=NULL,updated_at=datetime('now') WHERE id=?").bind(job,sections.map(s=>"["+s.location+"]\n"+s.text).join("\n\n").slice(0,2000000),id).run();
    activated=true;
    if(old.results.length){
      const oldIds=old.results.map(x=>x.id);
      for(let i=0;i<oldIds.length;i+=100){
        const part=oldIds.slice(i,i+100),marks=part.map(()=>"?").join(",");
        try {
          await env.DB.batch([
            env.DB.prepare("DELETE FROM knowledge_chunks_fts WHERE chunk_id IN ("+marks+")").bind(...part),
            env.DB.prepare("DELETE FROM knowledge_chunks WHERE id IN ("+marks+")").bind(...part)
          ]);
          await env.VECTORIZE.deleteByIds(part);
        } catch { /* old chunks are filtered by active_job_id; cleanup can be retried later */ }
      }
    }
    await env.DB.prepare("UPDATE ingestion_jobs SET status='completed',updated_at=datetime('now') WHERE document_id=? AND status IN ('queued','processing')").bind(id).run();
    return {document_id:id,status:"indexed",sections:sections.length,chunks:chunks.length,extracted_characters:sections.reduce((n,s)=>n+s.text.length,0)};
  } catch(e) {
    if(!activated){
      if(newVectorIds.length) await env.VECTORIZE.deleteByIds(newVectorIds).catch(()=>undefined);
      await env.DB.batch([
        env.DB.prepare("DELETE FROM knowledge_chunks_fts WHERE document_id=? AND job_id=?").bind(id,job),
        env.DB.prepare("DELETE FROM knowledge_chunks WHERE document_id=? AND job_id=?").bind(id,job)
      ]);
    }
    await env.DB.batch([
      env.DB.prepare("UPDATE documents SET status=CASE WHEN active_job_id IS NULL THEN 'failed' ELSE 'indexed' END,error_message=?,updated_at=datetime('now') WHERE id=?").bind(e instanceof Error?e.message.slice(0,1500):"Indexing failed.",id),
      env.DB.prepare("UPDATE ingestion_jobs SET status='failed',error_message=?,updated_at=datetime('now') WHERE document_id=? AND status IN ('queued','processing')").bind(e instanceof Error?e.message.slice(0,1500):"Indexing failed.",id)
    ]);
    throw e;
  }
}
export default {
  async fetch(request:Request,env:Env):Promise<Response>{
    const url=new URL(request.url);
    if(request.method==="GET"&&url.pathname==="/health")return json({status:"ok",service:"ContextForge MCP",version:"1.0.0",platform:"cloudflare"});
    if(url.pathname==="/mcp"){
      if(!["POST","GET","DELETE"].includes(request.method))return json({error:"Method not allowed"},405);
      if(!bearer(request,env))return json({error:"Unauthorized"},401);
      const handler=createMcpHandler(()=>createMcpServer(env));return handler.fetch(request);
    }
    if(url.pathname.startsWith("/api/"))return api(request,env,url.pathname);
    return env.ASSETS.fetch(request);
  },
  async queue(batch:MessageBatch<{document_id:string}>,env:Env):Promise<void>{
    for(const message of batch.messages){try{await processDocument(env,message.body.document_id);message.ack();}catch{message.retry();}}
  }
};
