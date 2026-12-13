# AI-authored presentations

ContextForge provides presentation storage and delivery infrastructure. The connected MCP client is the author and designer.

## Responsibility boundary

The AI client decides the presentation's educational approach, content, presentation type, slide sequence, layout, typography, colors, diagrams, charts, images, speaker notes, and citations. ContextForge does not call an AI model, summarize source material, choose a template, or silently redesign supplied slides. It validates the data shape and stores it.

The AI should first retrieve source material with `search_knowledge` and `get_study_context`, then create a complete presentation with `create_presentation`. It should preserve source document IDs and attach page/slide citations to the relevant slides. The AI should retrieve the saved record with `get_presentation` when it needs to verify or revise it.

## Canonical representation

The canonical format is structured JSON, not PPTX or HTML. A presentation contains:

- Metadata: title, description, AI-selected presentation type, source document IDs, revision.
- Design: an open JSON object controlled by the AI client (theme, aspect ratio, typography, colors, spacing, backgrounds, and other renderer instructions).
- Slides: ordered slide records with a stable slide ID, title, layout identifier, open JSON content object, optional speaker notes, and citations.

The slide `content` and presentation `design` objects are intentionally extensible. They are not restricted to a fixed list of templates or slide types. A future renderer must support documented primitives and preserve unknown fields so new AI clients can evolve the format without losing data.

Example shape:

```json
{
  "title": "Example academic lecture",
  "description": "A source-grounded teaching presentation",
  "presentation_type": "AI-selected academic lecture",
  "source_document_ids": ["<document-uuid>"],
  "design": {
    "aspect_ratio": "16:9",
    "theme": { "name": "AI-selected", "background": "#101827", "foreground": "#F8FAFC" },
    "typography": { "heading": "Aptos Display", "body": "Aptos" }
  },
  "slides": [
    {
      "slide_id": "intro",
      "title": "Topic overview",
      "layout": "title-and-content",
      "content": {
        "elements": [
          { "type": "text", "role": "subtitle", "text": "An AI-authored explanation" }
        ]
      },
      "speaker_notes": "Optional presenter guidance.",
      "citations": [
        { "document_id": "<document-uuid>", "location": "Page 4", "label": "Source passage" }
      ]
    }
  ]
}
```

This is an illustrative shape, not a mandatory template. The AI may choose different layout identifiers and element types. A renderer should fail gracefully on unsupported elements and preserve the original JSON for export or future rendering.

## MCP tools

Read access:
- `list_presentations` — list saved presentations, optionally filtered by title/description/type.
- `get_presentation` — retrieve metadata, design, and all slides.

Write access (requires the MCP connection's write scope):
- `create_presentation` — save a complete AI-authored presentation in one operation.
- `update_presentation` — update metadata/design/source references and optionally replace the ordered slide list.
- `update_presentation_slide` — edit one slide without resending the entire deck.
- `reorder_presentation_slides` — set the complete slide order using every existing slide ID exactly once.
- `delete_presentation` — permanently delete a presentation and its slides.

The tools return a presentation ID after a successful create. The AI must not claim a presentation was saved until the tool confirms success.

## Current storage safeguards

- Maximum 200 slides per presentation.
- Maximum 100 source document references.
- Maximum 900,000 characters across the stored presentation payload.
- Maximum 200,000 characters for an individual slide content object.
- Maximum 50 citations per slide.
- Source document IDs are checked against the existing ContextForge library.
- Slide IDs are stable within a presentation; AI clients should keep them stable when editing or reordering.
- Deleting a presentation cascades to its slides.
- Presentation data is stored in D1. This initial version does not store generated binary exports or uploaded media files.

## Implementation status

The dashboard now includes three presentation delivery paths in addition to canonical JSON export:\n\n- **PPTX:** browser-side PowerPoint generation with PptxGenJS. Text, lists, tables, callouts, flow steps, bar charts, equations, shapes, and supported embedded images are translated into editable PowerPoint elements. A remote image is embedded only when its host permits browser CORS access; otherwise the slide receives an explanatory placeholder. Speaker notes are included when supported by the PPTX writer.\n- **PDF:** opens a print-optimised, one-slide-per-page view. The user selects **Save as PDF** in the browser print dialog. This uses the browser's print engine rather than a server-side PDF service.\n- **Standalone HTML:** downloads a self-contained HTML presentation with keyboard navigation, presentation styles, citations, speaker notes, and embedded images. Remote images must permit CORS access so they can be embedded; otherwise export reports the problem rather than silently producing a broken offline file.\n\nThe PowerPoint and HTML renderers support common content primitives (text, lists, images, tables, quotes/callouts, flow steps, simple bar charts, equations, and shapes). AI clients may place elements with a normalized `frame` object (`x`, `y`, `w`, `h` from 0 to 1); when no frame is supplied, exporters use a vertical content flow. Unknown element types remain preserved in the canonical JSON and are represented by an unsupported-element notice in exported output. The canonical JSON remains the lossless source of truth; exporters translate the currently supported primitives and cannot guarantee pixel-perfect equivalence for arbitrary custom AI renderer instructions.
