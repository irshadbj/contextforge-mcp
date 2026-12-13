export type ExportSlide = {
  slide_id: string;
  position: number;
  title?: string | null;
  layout: string;
  content: Record<string, any>;
  speaker_notes?: string | null;
  citations?: Record<string, any>[];
};
export type ExportPresentation = {
  id: string;
  title: string;
  description?: string | null;
  presentation_type?: string | null;
  design: Record<string, any>;
  slides: ExportSlide[];
};

const clean = (value: unknown) => String(value ?? "").trim();
const fileStem = (value: string) => clean(value).replace(/[^a-z0-9-_]+/gi, "-").replace(/^-+|-+$/g, "").toLowerCase() || "presentation";
const hex = (value: unknown, fallback: string) => {
  const match = clean(value).match(/^#?([0-9a-f]{6})$/i);
  return match ? match[1].toUpperCase() : fallback;
};
const escapeHtml = (value: unknown) => clean(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
const textOf = (value: any) => typeof value === "string" ? value : clean(value?.text ?? value?.label ?? value?.title ?? JSON.stringify(value));
const elementText = (element: any) => clean(element?.text ?? element?.value ?? element?.expression ?? "");

function elementHtml(element: any): string {
  if (!element || typeof element !== "object") return "";
  const type = clean(element.type || "text").toLowerCase();
  const style = element.style && typeof element.style === "object" ? element.style : {};
  const css = Object.entries(style).filter(([key, value]) => /^[a-zA-Z-]+$/.test(key) && ["string", "number"].includes(typeof value)).map(([key, value]) => key.replace(/[A-Z]/g, letter => "-" + letter.toLowerCase()) + ":" + String(value)).join(";");
  const styleAttr = css ? ' style="' + escapeHtml(css) + '"' : "";
  if (["text", "paragraph", "heading", "title"].includes(type)) {
    const value = escapeHtml(elementText(element));
    if (type === "heading" || type === "title" || element.role === "title") return "<h2" + styleAttr + ">" + value + "</h2>";
    if (element.role === "subtitle") return "<p class=\"subtitle\"" + styleAttr + ">" + value + "</p>";
    return "<p" + styleAttr + ">" + value + "</p>";
  }
  if (["list", "bullet-list", "bullets", "ordered-list"].includes(type)) {
    const tag = type === "ordered-list" || element.ordered ? "ol" : "ul";
    return "<" + tag + styleAttr + ">" + (Array.isArray(element.items) ? element.items.map((item: any) => "<li>" + escapeHtml(textOf(item)) + "</li>").join("") : "") + "</" + tag + ">";
  }
  if (type === "image") {
    const src = clean(element.src || element.data_uri || element.url);
    if (!/^(data:image\/(png|jpeg|jpg|webp|gif);base64,|https?:\/\/)/i.test(src)) return "<p class=\"unsupported\">Image unavailable</p>";
    return "<figure" + styleAttr + "><img src=\"" + escapeHtml(src) + "\" alt=\"" + escapeHtml(element.alt || "") + "\">" + (element.caption ? "<figcaption>" + escapeHtml(element.caption) + "</figcaption>" : "") + "</figure>";
  }
  if (type === "table") {
    const headers = Array.isArray(element.headers) ? element.headers : [];
    const rows = Array.isArray(element.rows) ? element.rows : [];
    return "<div class=\"table-wrap\"><table>" + (headers.length ? "<thead><tr>" + headers.map((v: any) => "<th>" + escapeHtml(v) + "</th>").join("") + "</tr></thead>" : "") + "<tbody>" + rows.map((row: any) => "<tr>" + (Array.isArray(row) ? row : [row]).map((v: any) => "<td>" + escapeHtml(v) + "</td>").join("") + "</tr>").join("") + "</tbody></table></div>";
  }
  if (type === "quote" || type === "callout") return "<blockquote" + styleAttr + ">" + escapeHtml(elementText(element)) + (element.attribution ? "<cite>" + escapeHtml(element.attribution) + "</cite>" : "") + "</blockquote>";
  if (type === "divider") return "<hr" + styleAttr + ">";
  if (["flow", "flowchart", "steps"].includes(type)) return "<div class=\"flow\">" + (Array.isArray(element.items) ? element.items.map((item: any, index: number) => "<div class=\"flow-item\">" + escapeHtml(textOf(item)) + (index < element.items.length - 1 ? "<span>↓</span>" : "") + "</div>").join("") : "") + "</div>";
  if (type === "chart") {
    const values = Array.isArray(element.data) ? element.data : [];
    const max = Math.max(1, ...values.map((item: any) => Number(item.value ?? item.y ?? 0)));
    return "<div class=\"chart\">" + values.map((item: any) => {
      const value = Number(item.value ?? item.y ?? 0);
      return "<div class=\"bar-row\"><span>" + escapeHtml(item.label ?? item.name ?? item.x ?? "") + "</span><div class=\"bar-track\"><i style=\"width:" + Math.max(0, value / max * 100) + "%\"></i></div><b>" + escapeHtml(value) + "</b></div>";
    }).join("") + "</div>";
  }
  if (type === "equation" || type === "math") return "<div class=\"equation\"" + styleAttr + ">" + escapeHtml(elementText(element)) + "</div>";
  if (type === "shape") return "<div class=\"shape\"" + styleAttr + ">" + escapeHtml(elementText(element)) + "</div>";
  return "<p class=\"unsupported\">Unsupported element: " + escapeHtml(type) + "</p>";
}

function presentationHtml(presentation: ExportPresentation, printMode = false): string {
  const design = presentation.design || {};
  const theme = design.theme || {};
  const typography = design.typography || {};
  const background = "#" + hex(theme.background, "101827");
  const foreground = "#" + hex(theme.foreground, "F8FAFC");
  const accent = "#" + hex(theme.accent, "8FB4FF");
  const headingFont = clean(typography.heading || "Arial");
  const bodyFont = clean(typography.body || "Arial");
  const slides = (presentation.slides || []).map((slide, index) => {
    const content = slide.content || {};
    const elements = Array.isArray(content.elements) ? content.elements : Array.isArray(content.blocks) ? content.blocks : content.text ? [{type:"text",text:content.text}] : [];
    const title = slide.title || content.title || "";
    const citations = (slide.citations || []).map(citation => "<span>" + escapeHtml(citation.label || citation.document_title || citation.document_id || "Source") + (citation.location ? " · " + escapeHtml(citation.location) : "") + "</span>").join("");
    return "<section class=\"slide\" style=\"background:" + escapeHtml(content.background || background) + ";color:" + escapeHtml(content.foreground || foreground) + "\"><div class=\"meta\"><span>" + escapeHtml(presentation.title) + "</span><span>" + (index + 1) + " / " + slidesLength(presentation) + "</span></div><main>" + (title ? "<h1>" + escapeHtml(title) + "</h1>" : "") + elements.map(elementHtml).join("") + "</main>" + (citations ? "<footer><b>Sources</b>" + citations + "</footer>" : "") + (slide.speaker_notes ? "<aside class=\"notes\"><b>Speaker notes</b><p>" + escapeHtml(slide.speaker_notes) + "</p></aside>" : "") + "</section>";
  }).join("");
  const controls = printMode ? "" : "<nav class=\"controls\"><button id=\"prev\">← Previous</button><span id=\"counter\">1 / " + slidesLength(presentation) + "</span><button id=\"next\">Next →</button><button onclick=\"window.print()\">Print / Save PDF</button></nav>";
  const script = printMode ? "" : "<script>(()=>{const slides=[...document.querySelectorAll('.slide')];let i=0;const show=()=>{slides.forEach((s,n)=>s.classList.toggle('active',n===i));document.getElementById('counter').textContent=(i+1)+' / '+slides.length;document.getElementById('prev').disabled=i===0;document.getElementById('next').disabled=i===slides.length-1};document.getElementById('prev').onclick=()=>{i=Math.max(0,i-1);show()};document.getElementById('next').onclick=()=>{i=Math.min(slides.length-1,i+1);show()};document.addEventListener('keydown',e=>{if(e.key==='ArrowRight'){i=Math.min(slides.length-1,i+1);show()}if(e.key==='ArrowLeft'){i=Math.max(0,i-1);show()}});show()})();</script>";
  return "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>" + escapeHtml(presentation.title) + "</title><style>:root{--bg:" + background + ";--fg:" + foreground + ";--accent:" + accent + ";--heading:" + JSON.stringify(headingFont) + ";--body:" + JSON.stringify(bodyFont) + "}*{box-sizing:border-box}body{margin:0;background:#0b1220;color:var(--fg);font-family:var(--body),Arial,sans-serif}.slide{display:none;width:min(96vw,1280px);aspect-ratio:" + escapeHtml(String(design.aspect_ratio || "16/9").replace(":","/")) + ";min-height:70vh;margin:22px auto;padding:clamp(22px,4vw,58px);border:1px solid #334155;border-radius:14px;overflow:auto;flex-direction:column;justify-content:space-between}.slide.active{display:flex}.slide .meta{display:flex;justify-content:space-between;font-size:11px;letter-spacing:.08em;text-transform:uppercase;opacity:.7}.slide main{flex:1;display:flex;flex-direction:column;justify-content:center;gap:18px;padding:24px 1%}.slide h1{font:700 clamp(30px,4.5vw,58px)/1.08 var(--heading),Arial,sans-serif;letter-spacing:-.04em;margin:0 0 12px}.slide h2{font:700 clamp(22px,3vw,36px)/1.15 var(--heading),Arial,sans-serif;margin:0}.slide p,.slide li{font-size:clamp(15px,1.7vw,22px);line-height:1.5;white-space:pre-wrap}.slide .subtitle{font-size:clamp(18px,2vw,26px);opacity:.8}.slide figure{margin:0;text-align:center}.slide img{max-width:100%;max-height:42vh;object-fit:contain}.slide figcaption,.slide cite{display:block;font-size:12px;opacity:.75;margin-top:8px}.slide blockquote{margin:0;padding:18px 22px;border-left:4px solid var(--accent);background:#ffffff12;font-size:clamp(17px,2vw,24px)}.slide hr{width:100%;border:0;border-top:2px solid var(--accent)}.table-wrap{overflow:auto}.slide table{border-collapse:collapse;width:100%;font-size:clamp(12px,1.3vw,17px)}.slide th,.slide td{padding:9px;border:1px solid currentColor;text-align:left}.slide th{background:#ffffff1a}.flow{display:flex;gap:12px;align-items:center;justify-content:center;flex-wrap:wrap}.flow-item{border:1px solid currentColor;border-radius:10px;padding:16px;text-align:center;min-width:100px}.flow-item span{display:block;margin-top:8px}.chart{display:grid;gap:12px}.bar-row{display:grid;grid-template-columns:minmax(90px,1fr) 3fr auto;gap:12px;align-items:center}.bar-track{height:12px;background:#ffffff25;border-radius:20px;overflow:hidden}.bar-track i{display:block;height:100%;background:var(--accent)}.equation{font:24px ui-monospace,monospace;text-align:center}.shape{padding:18px;border:1px solid currentColor;border-radius:12px}.unsupported{opacity:.65;font-size:12px}.slide footer{display:flex;gap:10px 16px;flex-wrap:wrap;border-top:1px solid #ffffff44;padding-top:10px;font-size:10px}.notes{font-size:11px;border-top:1px dashed #ffffff55;padding-top:8px}.notes p{font-size:11px}.controls{position:sticky;bottom:0;display:flex;justify-content:center;gap:12px;padding:14px;background:#0b1220}.controls button{padding:10px 16px;border:1px solid #53657e;border-radius:8px;background:#17243a;color:white;cursor:pointer}.controls button:disabled{opacity:.4;cursor:default}@media print{body{background:white;color:#111}.slide,.slide.active{display:flex!important;width:100%;height:100vh;min-height:0;aspect-ratio:auto;margin:0;border:0;border-radius:0;page-break-after:always;break-after:page;padding:14mm;overflow:hidden}.controls{display:none!important}.slide footer{color:#333}.slide .meta{color:#555}}@page{size:landscape;margin:0}</style></head><body>" + slides + controls + script + "</body></html>";
}
function slidesLength(presentation: ExportPresentation) { return presentation.slides?.length || 0; }

async function embedRemoteImages(presentation: ExportPresentation): Promise<ExportPresentation> {
  const copy = JSON.parse(JSON.stringify(presentation)) as ExportPresentation;
  for (const slide of copy.slides || []) {
    const elements = Array.isArray(slide.content?.elements) ? slide.content.elements : Array.isArray(slide.content?.blocks) ? slide.content.blocks : [];
    for (const element of elements) {
      if (clean(element?.type).toLowerCase() !== "image") continue;
      const src = clean(element.src || element.data_uri || element.url);
      if (!/^https?:\\/\\//i.test(src)) continue;
      let response: Response;
      try { response = await fetch(src, { mode: "cors" }); }
      catch { throw new Error("Could not embed a remote image in the standalone HTML file. The image host blocks browser access; replace it with an embedded image and try again."); }
      if (!response.ok) throw new Error("A remote image returned HTTP " + response.status + " and could not be embedded in the standalone HTML file.");
      const blob = await response.blob();
      const data = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(new Error("A remote image could not be converted for standalone HTML export."));
        reader.readAsDataURL(blob);
      });
      element.src = data;
      delete element.url;
      delete element.data_uri;
    }
  }
  return copy;
}

export async function exportPresentationHtml(presentation: ExportPresentation) {
  const selfContained = await embedRemoteImages(presentation);
  const html = presentationHtml(selfContained, false);
  const blob = new Blob([html], { type: "text/html;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = fileStem(presentation.title) + ".html";
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function printPresentationPdf(presentation: ExportPresentation) {
  const popup = window.open("", "_blank");
  if (!popup) throw new Error("The browser blocked the print window. Allow pop-ups for ContextForge and try again.");
  const html = presentationHtml(presentation, true);
  popup.document.open();
  popup.document.write(html);
  popup.document.close();
  const print = () => {
    const images = Array.from(popup.document.images);
    Promise.all(images.map(image => image.decode().catch(() => undefined))).then(() => {
      setTimeout(() => { popup.focus(); popup.print(); }, 250);
    });
  };
  if (popup.document.readyState === "complete") print();
  else popup.addEventListener("load", print, { once: true });
}

export async function exportPresentationPptx(presentation: ExportPresentation) {
  const module = await import("pptxgenjs");
  const PptxGenJS = module.default;
  const pptx = new PptxGenJS();
  const design = presentation.design || {};
  const theme = design.theme || {};
  const typography = design.typography || {};
  const ratio = (() => {
    const parts = String(design.aspect_ratio || "16:9").split(/[:/]/).map(Number);
    return parts.length === 2 && parts[0] > 0 && parts[1] > 0 ? parts[0] / parts[1] : 16 / 9;
  })();
  const width = 13.333;
  const height = width / ratio;
  pptx.defineLayout({ name: "CONTEXTFORGE_CUSTOM", width, height });
  pptx.layout = "CONTEXTFORGE_CUSTOM";
  pptx.author = "ContextForge";
  pptx.subject = presentation.description || "AI-authored presentation";
  pptx.title = presentation.title;
  pptx.company = "ContextForge";
  pptx.lang = "en-US";
  pptx.theme = {
    headFontFace: clean(typography.heading || "Aptos Display"),
    bodyFontFace: clean(typography.body || "Aptos"),
    lang: "en-US"
  };
  const bg = hex(theme.background, "101827");
  const fg = hex(theme.foreground, "F8FAFC");
  const accent = hex(theme.accent, "8FB4FF");
  const margin = 0.55;
  const contentTop = 1.45;
  const contentHeight = Math.max(2, height - 2.2);
  const addText = (slide: any, text: string, box: any, options: any = {}) => {
    if (!text) return;
    slide.addText(text, {
      ...box, margin: 0.06, breakLine: false, valign: "mid", fit: "shrink",
      fontFace: clean(typography.body || "Aptos"), fontSize: 20, color: fg,
      ...options
    });
  };
  const addElement = async (slide: any, element: any, box: {x:number;y:number;w:number;h:number}) => {
    if (!element || typeof element !== "object") return;
    const type = clean(element.type || "text").toLowerCase();
    const style = element.style || {};
    const color = hex(style.color, fg);
    const fontSize = Math.max(8, Math.min(48, Number(style.fontSize || 22) * (Number(style.fontSize || 22) > 36 ? 0.75 : 1)));
    const text = elementText(element);
    if (["text", "paragraph", "heading", "title"].includes(type)) {
      addText(slide, text, box, { color, fontSize: type === "heading" || type === "title" ? Math.max(fontSize, 26) : fontSize, bold: type === "heading" || type === "title" || style.fontWeight === "bold" || Number(style.fontWeight) >= 600, align: style.textAlign || "left", italic: !!style.fontStyle && style.fontStyle === "italic" });
      return;
    }
    if (["list", "bullet-list", "bullets", "ordered-list"].includes(type)) {
      const items = Array.isArray(element.items) ? element.items : [];
      const lines = items.map((item: any, index: number) => (type === "ordered-list" || element.ordered ? (index + 1) + ". " : "• ") + textOf(item)).join("\n");
      addText(slide, lines, box, { color, fontSize, valign: "top", breakLine: true, paraSpaceAfterPt: 9 });
      return;
    }
    if (type === "image") {
      const src = clean(element.src || element.data_uri || element.url);
      if (src.startsWith("data:image/")) {
        slide.addImage({ data: src, x: box.x, y: box.y, w: box.w, h: box.h, transparency: 0 });
      } else if (/^https?:\/\//i.test(src)) {
        try {
          const response = await fetch(src, { mode: "cors" });
          if (!response.ok) throw new Error("Image fetch failed");
          const blob = await response.blob();
          const data = await new Promise<string>((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result));
            reader.onerror = () => reject(new Error("Image could not be read"));
            reader.readAsDataURL(blob);
          });
          slide.addImage({ data, x: box.x, y: box.y, w: box.w, h: box.h });
        } catch {
          addText(slide, "Image could not be embedded (remote host blocks browser access).", box, { color: accent, fontSize: 11 });
        }
      }
      return;
    }
    if (type === "table") {
      const headers = Array.isArray(element.headers) ? element.headers : [];
      const rows = Array.isArray(element.rows) ? element.rows : [];
      const tableRows = [...(headers.length ? [headers] : []), ...rows.map((row: any) => Array.isArray(row) ? row.map(textOf) : [textOf(row)])];
      if (tableRows.length) slide.addTable(tableRows, { ...box, border: { type: "solid", color: "AAB6C8", pt: 0.6 }, color, fontFace: clean(typography.body || "Aptos"), fontSize: Math.min(15, fontSize), fill: { color: bg }, margin: 0.06, autoFit: true, rowH: 0.32 });
      return;
    }
    if (type === "quote" || type === "callout") {
      slide.addShape(pptx.ShapeType.roundRect, { ...box, rectRadius: 0.08, fill: { color: hex(style.backgroundColor, "24344D"), transparency: 4 }, line: { color: accent, width: 1.4 } });
      addText(slide, text + (element.attribution ? "\n— " + clean(element.attribution) : ""), { x: box.x + 0.12, y: box.y + 0.08, w: box.w - 0.24, h: box.h - 0.16 }, { color, fontSize, italic: true });
      return;
    }
    if (type === "divider") {
      slide.addShape(pptx.ShapeType.line, { x: box.x, y: box.y + box.h / 2, w: box.w, h: 0, line: { color: accent, width: 1.5 } });
      return;
    }
    if (["flow", "flowchart", "steps"].includes(type)) {
      const items = Array.isArray(element.items) ? element.items : [];
      const gap = 0.12;
      const itemW = (box.w - gap * Math.max(0, items.length - 1)) / Math.max(1, items.length);
      items.forEach((item: any, index: number) => {
        const x = box.x + index * (itemW + gap);
        slide.addShape(pptx.ShapeType.roundRect, { x, y: box.y + box.h * 0.18, w: itemW, h: box.h * 0.64, rectRadius: 0.06, fill: { color: "24344D" }, line: { color: accent, width: 1.2 } });
        addText(slide, textOf(item), { x: x + 0.06, y: box.y + box.h * 0.22, w: itemW - 0.12, h: box.h * 0.56 }, { color, fontSize: Math.min(fontSize, 18), align: "center" });
        if (index < items.length - 1) addText(slide, "→", { x: x + itemW, y: box.y + box.h * 0.38, w: gap, h: 0.3 }, { color: accent, fontSize: 18, align: "center" });
      });
      return;
    }
    if (type === "chart") {
      const values = Array.isArray(element.data) ? element.data : [];
      const max = Math.max(1, ...values.map((item: any) => Number(item.value ?? item.y ?? 0)));
      const rowH = box.h / Math.max(1, values.length);
      values.forEach((item: any, index: number) => {
        const y = box.y + index * rowH;
        const labelW = box.w * 0.28;
        addText(slide, clean(item.label ?? item.name ?? item.x), { x: box.x, y, w: labelW, h: rowH * 0.8 }, { color, fontSize: Math.min(fontSize, 14) });
        const value = Math.max(0, Number(item.value ?? item.y ?? 0));
        const trackX = box.x + labelW + 0.08;
        const trackW = box.w - labelW - 0.75;
        slide.addShape(pptx.ShapeType.rect, { x: trackX, y: y + rowH * 0.28, w: trackW, h: rowH * 0.32, fill: { color: "334155", transparency: 10 }, line: { color: "334155", transparency: 100 } });
        if (value > 0) slide.addShape(pptx.ShapeType.rect, { x: trackX, y: y + rowH * 0.28, w: Math.max(0.02, trackW * value / max), h: rowH * 0.32, fill: { color: accent }, line: { color: accent } });
        addText(slide, clean(value), { x: box.x + box.w - 0.58, y, w: 0.58, h: rowH * 0.8 }, { color, fontSize: Math.min(fontSize, 13), align: "right" });
      });
      return;
    }
    if (type === "equation" || type === "math") {
      addText(slide, text, box, { color, fontFace: "Cambria Math", fontSize: Math.max(18, fontSize), align: "center" });
      return;
    }
    if (type === "shape") {
      slide.addShape(pptx.ShapeType.roundRect, { ...box, rectRadius: 0.06, fill: { color: hex(style.backgroundColor, "24344D"), transparency: 8 }, line: { color: hex(style.borderColor, accent), width: 1.1 } });
      addText(slide, text, { x: box.x + 0.1, y: box.y + 0.06, w: box.w - 0.2, h: box.h - 0.12 }, { color, fontSize, align: style.textAlign || "center" });
      return;
    }
    addText(slide, "[Unsupported element: " + type + "]", box, { color: accent, fontSize: 10 });
  };

  for (const [index, slideData] of presentation.slides.entries()) {
    const slide = pptx.addSlide();
    const slideBg = hex(slideData.content?.background || bg, bg);
    slide.background = { color: slideBg };
    const slideFg = hex(slideData.content?.foreground || fg, fg);
    const title = clean(slideData.title || slideData.content?.title);
    if (title) addText(slide, title, { x: margin, y: 0.36, w: width - margin * 2, h: 0.82 }, { fontFace: clean(typography.heading || "Aptos Display"), fontSize: 30, bold: true, color: slideFg, valign: "mid" });
    const elements = Array.isArray(slideData.content?.elements) ? slideData.content.elements : Array.isArray(slideData.content?.blocks) ? slideData.content.blocks : slideData.content?.text ? [{type:"text",text:slideData.content.text}] : [];
    const availableY = title ? contentTop : 0.7;
    const availableH = Math.max(1.6, height - availableY - 0.72);
    const defaultGap = 0.12;
    const eachH = Math.max(0.42, (availableH - defaultGap * Math.max(0, elements.length - 1)) / Math.max(1, elements.length));
    for (let elementIndex = 0; elementIndex < elements.length; elementIndex++) {
      const element = elements[elementIndex];
      const frame = element?.frame && typeof element.frame === "object" ? element.frame : null;
      const box = frame ? {
        x: margin + Math.max(0, Math.min(1, Number(frame.x ?? 0))) * (width - margin * 2),
        y: Math.max(0, Math.min(1, Number(frame.y ?? 0))) * height,
        w: Math.max(0.25, Math.min(1, Number(frame.w ?? frame.width ?? 1))) * (width - margin * 2),
        h: Math.max(0.25, Math.min(1, Number(frame.h ?? frame.height ?? 0.2))) * height
      } : { x: margin, y: availableY + elementIndex * (eachH + defaultGap), w: width - margin * 2, h: eachH };
      await addElement(slide, element, box);
    }
    const citations = (slideData.citations || []).map(item => clean(item.label || item.document_title || item.document_id) + (item.location ? " · " + clean(item.location) : "")).filter(Boolean);
    if (citations.length) addText(slide, "Sources: " + citations.join("  |  "), { x: margin, y: height - 0.42, w: width - margin * 2 - 0.55, h: 0.22 }, { color: slideFg, fontSize: 7, transparency: 18 });
    addText(slide, String(index + 1), { x: width - margin - 0.35, y: height - 0.42, w: 0.35, h: 0.22 }, { color: slideFg, fontSize: 8, align: "right" });
    if (slideData.speaker_notes && typeof slide.addNotes === "function") slide.addNotes(slideData.speaker_notes);
  }
  await pptx.writeFile({ fileName: fileStem(presentation.title) + ".pptx", compression: true });
}
