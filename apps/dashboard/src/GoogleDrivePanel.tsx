import { useCallback, useEffect, useState } from "react";

declare global {
  interface Window {
    gapi?: any;
    google?: any;
  }
}
type DriveSource = {
  id:string; drive_file_id:string; name:string; mime_type:string; web_view_link?:string|null;
  document_id?:string|null; sync_status:"selected"|"indexed"|"stale"|"missing"|"error";
  last_synced_at?:string|null; last_error?:string|null;
};
type Props = { onFile:(file:File)=>void; busy?:boolean };
async function json(response:Response) {
  const data=await response.json().catch(()=>({}));
  if(!response.ok) throw new Error(data.error||"Google Drive request failed ("+response.status+").");
  return data;
}
function loadPicker():Promise<void> {
  if(window.gapi?.load) return new Promise(resolve=>window.gapi.load("picker",resolve));
  return new Promise((resolve,reject)=>{
    const script=document.createElement("script");
    script.src="https://apis.google.com/js/api.js";
    script.onload=()=>window.gapi.load("picker",resolve);
    script.onerror=()=>reject(new Error("Google Picker could not be loaded."));
    document.head.appendChild(script);
  });
}
export default function GoogleDrivePanel({onFile,busy=false}:Props) {
  const [connected,setConnected]=useState(false);
  const [configured,setConfigured]=useState(false);
  const [email,setEmail]=useState("");
  const [sources,setSources]=useState<DriveSource[]>([]);
  const [loading,setLoading]=useState(true);
  const [working,setWorking]=useState(false);
  const [message,setMessage]=useState("");
  const refresh=useCallback(async()=>{
    const [statusResponse,sourcesResponse]=await Promise.all([fetch("/api/drive/status",{cache:"no-store"}),fetch("/api/drive/sources",{cache:"no-store"})]);
    const status=await json(statusResponse),items=await json(sourcesResponse);
    setConfigured(Boolean(status.configured));setConnected(Boolean(status.connected));setEmail(status.google_email||"");setSources(items);
  },[]);
  useEffect(()=>{refresh().catch(e=>setMessage(e.message)).finally(()=>setLoading(false));},[refresh]);
  async function connect() {
    setWorking(true);setMessage("");
    try { const data=await json(await fetch("/api/drive/connect")); window.location.assign(data.authorization_url); }
    catch(e) { setMessage(e instanceof Error?e.message:"Could not start Google authorization.");setWorking(false); }
  }
  async function pickFiles() {
    setWorking(true);setMessage("");
    try {
      const [config,token]=await Promise.all([
        fetch("/api/drive/picker-config").then(json),
        fetch("/api/drive/picker-token").then(json)
      ]);
      await loadPicker();
      const picker=new window.google.picker.PickerBuilder()
        .enableFeature(window.google.picker.Feature.MULTISELECT_ENABLED)
        .addView(new window.google.picker.DocsView(window.google.picker.ViewId.DOCS).setIncludeFolders(true).setSelectFolderEnabled(true))
        .setOAuthToken(token.access_token)
        .setDeveloperKey(config.api_key)
        .setAppId(config.app_id)
        .setOrigin(window.location.origin)
        .setCallback(async(data:any)=>{
          if(data.action!==window.google.picker.Action.PICKED) return;
          try {
            const ids=(data.docs||[]).map((item:any)=>item.id).filter(Boolean);
            await json(await fetch("/api/drive/select",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({file_ids:ids})}));
            await refresh();setMessage("Added the selected Drive items. Select Import on a file to index its contents.");
          } catch(e) { setMessage(e instanceof Error?e.message:"Could not save selected Drive items."); }
          finally { setWorking(false); }
        }).build();
      picker.setVisible(true);
    } catch(e) { setMessage(e instanceof Error?e.message:"Google Picker could not be opened.");setWorking(false); }
  }
  async function sync() {
    setWorking(true);setMessage("");
    try {
      const result=await json(await fetch("/api/drive/sync",{method:"POST"}));
      await refresh();
      setMessage("Drive check complete. "+result.changed+" selected source(s) changed; "+result.deleted+" were deleted or access was revoked. Changed files are marked for re-import.");
    } catch(e) { setMessage(e instanceof Error?e.message:"Drive sync failed."); }
    finally { setWorking(false); }
  }
  async function importSource(source:DriveSource) {
    setWorking(true);setMessage("Preparing "+source.name+" from Google Drive…");
    try {
      const response=await fetch("/api/drive/download/"+encodeURIComponent(source.drive_file_id));
      if(!response.ok) { const data=await response.json().catch(()=>({}));throw new Error(data.error||"Could not download the selected Drive file."); }
      const blob=await response.blob();
      const disposition=response.headers.get("content-disposition")||"";
      const match=disposition.match(/filename="([^"]+)"/i);
      const filename=match?.[1]||source.name;
      const selectedFile=new File([blob],filename,{type:blob.type||source.mime_type,lastModified:Date.now()});
      (selectedFile as File & {driveFileId?:string}).driveFileId=source.drive_file_id;
      onFile(selectedFile);
      setMessage("File ready in the local upload form. Choose a collection and run Extract and index.");
    } catch(e) { setMessage(e instanceof Error?e.message:"Could not prepare the Drive file."); }
    finally { setWorking(false); }
  }
  async function disconnect() {
    if(!window.confirm("Disconnect Google Drive? Imported Drive documents will be excluded from search. Local uploads will not be affected.")) return;
    setWorking(true);setMessage("");
    try { await json(await fetch("/api/drive/disconnect",{method:"POST"}));await refresh();setMessage("Google Drive disconnected."); }
    catch(e) { setMessage(e instanceof Error?e.message:"Could not disconnect Google Drive."); }
    finally { setWorking(false); }
  }
  return <section className="panel drivePanel">
    <div className="sectionHead"><div><h2>Google Drive</h2><p className="muted small">Selected files and folders · manual and scheduled change checks</p></div><span className="tag">{loading?"Checking…":!configured?"Not configured":connected?"Connected":"Not connected"}</span></div>
    {connected ? <>
      <p className="muted small">Connected account: {email||"Google account"}</p>
      <div className="toolbar driveToolbar">
        <button type="button" className="secondary" disabled={working||busy} onClick={pickFiles}>Select Drive files / folders</button>
        <button type="button" className="secondary" disabled={working||busy} onClick={sync}>Check for changes</button>
        <button type="button" className="secondary" disabled={working||busy} onClick={disconnect}>Disconnect</button>
      </div>
      {sources.length ? <div className="driveSources">{sources.map(source=><div className="driveSource" key={source.id}>
        <div className="driveSourceInfo"><strong>{source.name}</strong><span className="muted small">{source.mime_type} · {source.sync_status}</span></div>
        <button type="button" className="miniButton" disabled={working||busy||source.sync_status==="missing"||source.mime_type==="application/vnd.google-apps.folder"} onClick={()=>importSource(source)}>Import / refresh</button>
      </div>)}</div> : <div className="empty">No Drive files selected yet.</div>}
    </> : <div className="toolbar"><button type="button" disabled={working||loading||!configured} onClick={connect}>Connect Google Drive</button>{!configured&&<span className="muted small">Optional: add the Google Drive Worker variables and secrets to enable this source. Local uploads work without them.</span>}</div>}
    {message&&<div className="notice">{message}</div>}
  </section>;
}
