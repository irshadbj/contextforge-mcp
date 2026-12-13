import { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";

interface PresentationEnv {
  DB: D1Database;
}

const citationSchema = z.record(z.string(), z.unknown());
const slideSchema = z.object({
  slide_id: z.string().min(1).max(100).optional(),
  title: z.string().max(300).optional(),
  layout: z.string().min(1).max(100).default("default"),
  content: z.record(z.string(), z.unknown()),
  speaker_notes: z.string().max(20000).optional(),
  citations: z.array(citationSchema).max(50).optional()
});
const slidesSchema = z.array(slideSchema).min(1).max(200);
type SlideInput = z.infer<typeof slideSchema>;

function result(value: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] };
}
function failure(message: string) {
  return { isError: true, content: [{ type: "text" as const, text: message }] };
}
function serialized(value: unknown, label: string, max = 900_000) {
  const text = JSON.stringify(value);
  if (text.length > max) throw new Error(label + " exceeds the " + max.toLocaleString() + "-character storage limit.");
  return text;
}
function parseJson(value: string | null | undefined, fallback: unknown) {
  if (!value) return fallback;
  try { return JSON.parse(value); } catch { return fallback; }
}
function normalizeSlides(slides: SlideInput[]) {
  const ids = new Set<string>();
  return slides.map((slide, position) => {
    const slideId = slide.slide_id?.trim() || crypto.randomUUID();
    if (ids.has(slideId)) throw new Error("Slide IDs must be unique within a presentation.");
    ids.add(slideId);
    return {
      slide_id: slideId,
      position,
      title: slide.title?.trim() || null,
      layout: slide.layout || "default",
      content_json: serialized(slide.content, "Slide content", 200_000),
      speaker_notes: slide.speaker_notes || null,
      citations_json: serialized(slide.citations || [], "Slide citations", 50_000)
    };
  });
}
async function verifySources(env: PresentationEnv, ids: string[]) {
  const unique = [...new Set(ids)];
  if (unique.length > 100) throw new Error("A presentation can reference at most 100 source documents.");
  for (let i = 0; i < unique.length; i += 80) {
    const batch = unique.slice(i, i + 80);
    const marks = batch.map(() => "?").join(",");
    const found = await env.DB.prepare("SELECT id FROM documents WHERE id IN (" + marks + ")").bind(...batch).all<{id:string}>();
    const foundIds = new Set((found.results || []).map(row => row.id));
    const missing = batch.filter(id => !foundIds.has(id));
    if (missing.length) throw new Error("Unknown source document ID(s): " + missing.join(", "));
  }
  return unique;
}
function slideStatements(env: PresentationEnv, presentationId: string, slides: ReturnType<typeof normalizeSlides>) {
  return slides.map(slide => env.DB.prepare(
    "INSERT INTO presentation_slides(slide_id,presentation_id,position,title,layout,content_json,speaker_notes,citations_json) VALUES(?,?,?,?,?,?,?,?)"
  ).bind(slide.slide_id,presentationId,slide.position,slide.title,slide.layout,slide.content_json,slide.speaker_notes,slide.citations_json));
}
async function loadPresentation(env: PresentationEnv, id: string) {
  const row = await env.DB.prepare(
    "SELECT id,title,description,presentation_type,source_document_ids_json,design_json,revision,created_at,updated_at FROM presentations WHERE id=?"
  ).bind(id).first<Record<string, unknown>>();
  if (!row) return null;
  const slides = await env.DB.prepare(
    "SELECT slide_id,position,title,layout,content_json,speaker_notes,citations_json FROM presentation_slides WHERE presentation_id=? ORDER BY position"
  ).bind(id).all<Record<string, unknown>>();
  return {
    ...row,
    source_document_ids: parseJson(String(row.source_document_ids_json || "[]"), []),
    design: parseJson(String(row.design_json || "{}"), {}),
    slides: (slides.results || []).map(slide => ({
      slide_id: slide.slide_id,
      position: slide.position,
      title: slide.title,
      layout: slide.layout,
      content: parseJson(String(slide.content_json || "{}"), {}),
      speaker_notes: slide.speaker_notes,
      citations: parseJson(String(slide.citations_json || "[]"), [])
    }))
  };
}

export function registerPresentationTools(server: McpServer, env: PresentationEnv, writable: boolean) {
  server.registerTool("list_presentations", {
    description: "List saved AI-authored presentations. Returns metadata and slide counts; use get_presentation to retrieve the full editable presentation.",
    inputSchema: z.object({
      query: z.string().max(200).optional(),
      limit: z.number().int().positive().max(100).optional()
    })
  }, async ({ query, limit }) => {
    const term = query?.trim();
    const sql = "SELECT p.id,p.title,p.description,p.presentation_type,p.revision,p.created_at,p.updated_at,(SELECT COUNT(*) FROM presentation_slides s WHERE s.presentation_id=p.id) AS slide_count FROM presentations p " +
      (term ? "WHERE p.title LIKE ? OR p.description LIKE ? OR p.presentation_type LIKE " + "?" : "") +
      " ORDER BY p.updated_at DESC" + (limit ? " LIMIT ?" : "");
    const args: unknown[] = [];
    if (term) args.push("%" + term + "%", "%" + term + "%", "%" + term + "%");
    if (limit) args.push(limit);
    const statement = env.DB.prepare(sql);
    const rows = await (args.length ? statement.bind(...args) : statement).all();
    return result({ presentations: rows.results || [], count: (rows.results || []).length });
  });

  server.registerTool("get_presentation", {
    description: "Retrieve the complete saved presentation, including AI-authored slide content, layout instructions, design settings, speaker notes, and source citations.",
    inputSchema: z.object({ presentation_id: z.string().uuid() })
  }, async ({ presentation_id }) => {
    const presentation = await loadPresentation(env, presentation_id);
    return presentation ? result(presentation) : failure("Presentation not found.");
  });

  if (!writable) return;

  server.registerTool("create_presentation", {
    description: "Save a complete AI-authored presentation. The connected AI client is the author and designer: decide the presentation type, teaching approach, content, slide order, layout, typography, colors, diagrams, charts, images, speaker notes, and citations. Supply design as an open JSON object (for example aspect_ratio, theme, typography) and each slide content as an open JSON object, normally with an elements array. Supported viewer element types include text, heading, list, image, table, quote, callout, divider, flow, chart, equation, and shape; each element may include a style object and an optional normalized frame {x,y,w,h} with values from 0 to 1 for explicit placement. Without a frame, renderers use a vertical content flow. Citations should identify document_id and page/slide location. ContextForge only validates and stores supplied data; it does not generate, summarize, rewrite, or redesign it. Maximum 200 slides and 900,000 characters per presentation.",
    inputSchema: z.object({
      title: z.string().trim().min(1).max(200),
      description: z.string().max(2000).optional(),
      presentation_type: z.string().max(120).optional(),
      source_document_ids: z.array(z.string().uuid()).max(100).optional(),
      design: z.record(z.string(), z.unknown()).optional(),
      slides: slidesSchema
    })
  }, async (args) => {
    try {
      const id = crypto.randomUUID();
      const sources = await verifySources(env, args.source_document_ids || []);
      const designJson = serialized(args.design || {}, "Presentation design", 100_000);
      const slides = normalizeSlides(args.slides);
      const total = designJson.length + slides.reduce((sum, slide) => sum + slide.content_json.length + slide.citations_json.length + (slide.speaker_notes?.length || 0), 0);
      if (total > 900_000) throw new Error("The complete presentation exceeds the 900,000-character storage limit. Split or simplify the presentation payload.");
      const statements = [
        env.DB.prepare("INSERT INTO presentations(id,title,description,presentation_type,source_document_ids_json,design_json) VALUES(?,?,?,?,?,?)")
          .bind(id,args.title.trim(),args.description || null,args.presentation_type || null,JSON.stringify(sources),designJson),
        ...slideStatements(env,id,slides)
      ];
      await env.DB.batch(statements);
      return result({ saved: true, presentation_id: id, title: args.title.trim(), slide_count: slides.length, revision: 1, message: "Presentation saved. Retrieve it with get_presentation to verify the stored content." });
    } catch (error) {
      return failure(error instanceof Error ? error.message : "Could not save the presentation.");
    }
  });

  server.registerTool("update_presentation", {
    description: "Update presentation metadata, design, source references, and optionally replace the complete ordered slide list. Use update_presentation_slide for a focused edit to one slide.",
    inputSchema: z.object({
      presentation_id: z.string().uuid(),
      title: z.string().trim().min(1).max(200).optional(),
      description: z.string().max(2000).nullable().optional(),
      presentation_type: z.string().max(120).nullable().optional(),
      source_document_ids: z.array(z.string().uuid()).max(100).optional(),
      design: z.record(z.string(), z.unknown()).optional(),
      slides: slidesSchema.optional()
    })
  }, async (args) => {
    try {
      const exists = await env.DB.prepare("SELECT id,length(design_json) AS design_length FROM presentations WHERE id=?").bind(args.presentation_id).first<{id:string;design_length:number}>();
      if (!exists) return failure("Presentation not found.");
      const fields: string[] = [];
      const values: unknown[] = [];
      if (args.title !== undefined) { fields.push("title=?"); values.push(args.title.trim()); }
      if (args.description !== undefined) { fields.push("description=?"); values.push(args.description); }
      if (args.presentation_type !== undefined) { fields.push("presentation_type=?"); values.push(args.presentation_type); }
      if (args.source_document_ids !== undefined) { fields.push("source_document_ids_json=?"); values.push(JSON.stringify(await verifySources(env,args.source_document_ids))); }
      if (args.design !== undefined) { fields.push("design_json=?"); values.push(serialized(args.design,"Presentation design",100_000)); }
      if (!fields.length && args.slides === undefined) return failure("Supply at least one field or a replacement slide list.");
      fields.push("revision=revision+1","updated_at=datetime('now')");
      values.push(args.presentation_id);
      const update = env.DB.prepare("UPDATE presentations SET " + fields.join(",") + " WHERE id=?").bind(...values);
      if (args.slides === undefined) await update.run();
      else {
        const slides = normalizeSlides(args.slides);
        const total = Number(exists.design_length || 0) + slides.reduce((sum, slide) => sum + slide.content_json.length + slide.citations_json.length + (slide.speaker_notes?.length || 0), 0);
        if (total > 900_000) throw new Error("The replacement presentation exceeds the 900,000-character storage limit.");
        await env.DB.batch([update,env.DB.prepare("DELETE FROM presentation_slides WHERE presentation_id=?").bind(args.presentation_id),...slideStatements(env,args.presentation_id,slides)]);
      }
      return result({ updated: true, presentation_id: args.presentation_id, slides_replaced: args.slides !== undefined, revision_incremented: true });
    } catch (error) {
      return failure(error instanceof Error ? error.message : "Could not update the presentation.");
    }
  });

  server.registerTool("update_presentation_slide", {
    description: "Edit or reposition one slide without resending the entire presentation. The AI client supplies the replacement content and design; ContextForge stores it unchanged.",
    inputSchema: z.object({
      presentation_id: z.string().uuid(),
      slide_id: z.string().min(1).max(100),
      title: z.string().max(300).nullable().optional(),
      layout: z.string().min(1).max(100).optional(),
      content: z.record(z.string(), z.unknown()).optional(),
      speaker_notes: z.string().max(20000).nullable().optional(),
      citations: z.array(citationSchema).max(50).optional(),
    })
  }, async (args) => {
    try {
      const current = await env.DB.prepare("SELECT content_json,citations_json,speaker_notes FROM presentation_slides WHERE presentation_id=? AND slide_id=?")
        .bind(args.presentation_id,args.slide_id).first<{content_json:string;citations_json:string;speaker_notes:string|null}>();
      if (!current) return failure("Slide not found in the specified presentation.");
      const nextContent = args.content !== undefined ? serialized(args.content,"Slide content",200_000) : current.content_json;
      const nextCitations = args.citations !== undefined ? serialized(args.citations,"Slide citations",50_000) : current.citations_json;
      const nextNotes = args.speaker_notes !== undefined ? args.speaker_notes : current.speaker_notes;
      const sizeRow = await env.DB.prepare("SELECT length(p.design_json)+COALESCE(SUM(length(s.content_json)+length(s.citations_json)+length(COALESCE(s.speaker_notes,''))),0) AS total FROM presentations p LEFT JOIN presentation_slides s ON s.presentation_id=p.id WHERE p.id=? GROUP BY p.id")
        .bind(args.presentation_id).first<{total:number}>();
      const oldSize = current.content_json.length + current.citations_json.length + (current.speaker_notes?.length || 0);
      const newSize = nextContent.length + nextCitations.length + (nextNotes?.length || 0);
      if (Number(sizeRow?.total || 0) - oldSize + newSize > 900_000) return failure("The updated presentation would exceed the 900,000-character storage limit.");
      const fields: string[] = [];
      const values: unknown[] = [];
      if (args.title !== undefined) { fields.push("title=?"); values.push(args.title); }
      if (args.layout !== undefined) { fields.push("layout=?"); values.push(args.layout); }
      if (args.content !== undefined) { fields.push("content_json=?"); values.push(nextContent); }
      if (args.speaker_notes !== undefined) { fields.push("speaker_notes=?"); values.push(nextNotes); }
      if (args.citations !== undefined) { fields.push("citations_json=?"); values.push(nextCitations); }
      if (!fields.length) return failure("Supply at least one slide field to update.");
      fields.push("updated_at=datetime('now')");
      values.push(args.presentation_id,args.slide_id);
      const updated = await env.DB.prepare("UPDATE presentation_slides SET " + fields.join(",") + " WHERE presentation_id=? AND slide_id=?").bind(...values).run();
      if (!updated.meta.changes) return failure("Slide not found in the specified presentation.");
      await env.DB.prepare("UPDATE presentations SET revision=revision+1,updated_at=datetime('now') WHERE id=?").bind(args.presentation_id).run();
      return result({ updated: true, presentation_id: args.presentation_id, slide_id: args.slide_id });
    } catch (error) {
      return failure(error instanceof Error ? error.message : "Could not update the slide.");
    }
  });

  server.registerTool("reorder_presentation_slides", {
    description: "Set the complete slide order by supplying every slide ID exactly once. This changes order only; it does not rewrite slide content.",
    inputSchema: z.object({
      presentation_id: z.string().uuid(),
      ordered_slide_ids: z.array(z.string().min(1).max(100)).min(1).max(200)
    })
  }, async ({ presentation_id, ordered_slide_ids }) => {
    try {
      const existing = await env.DB.prepare("SELECT slide_id FROM presentation_slides WHERE presentation_id=?").bind(presentation_id).all<{slide_id:string}>();
      const current = (existing.results || []).map(row => row.slide_id);
      if (!current.length) return failure("Presentation not found or it has no slides.");
      if (ordered_slide_ids.length !== current.length || new Set(ordered_slide_ids).size !== current.length || current.some(id => !ordered_slide_ids.includes(id))) {
        return failure("ordered_slide_ids must contain every existing slide ID exactly once, with no unknown IDs.");
      }
      const statements = [
        env.DB.prepare("UPDATE presentation_slides SET position=position+1000 WHERE presentation_id=?").bind(presentation_id),
        ...ordered_slide_ids.map((slideId, position) => env.DB.prepare("UPDATE presentation_slides SET position=?,updated_at=datetime('now') WHERE presentation_id=? AND slide_id=?").bind(position,presentation_id,slideId)),
        env.DB.prepare("UPDATE presentations SET revision=revision+1,updated_at=datetime('now') WHERE id=?").bind(presentation_id)
      ];
      await env.DB.batch(statements);
      return result({ reordered: true, presentation_id, slide_count: ordered_slide_ids.length });
    } catch (error) {
      return failure(error instanceof Error ? error.message : "Could not reorder slides.");
    }
  });

  server.registerTool("delete_presentation", {
    description: "Permanently delete a saved presentation and all its slides.",
    inputSchema: z.object({ presentation_id: z.string().uuid() })
  }, async ({ presentation_id }) => {
    const deleted = await env.DB.prepare("DELETE FROM presentations WHERE id=?").bind(presentation_id).run();
    return result({ deleted: Boolean(deleted.meta.changes), presentation_id });
  });
}
