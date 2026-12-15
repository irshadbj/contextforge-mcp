# Multimodal knowledge retrieval

ContextForge stores extracted document sections in `documents.extracted_text`. Each section can contain ordinary extracted text, optional OCR text, page/slide metadata, and embedded images represented as data URIs. The MCP read tools expose this existing structure without requiring a separate image lookup tool.

## Existing read tools

### `list_collections`
Returns collection metadata and aggregate document, searchable passage, image, and OCR counts.

### `list_knowledge_documents`
Returns document metadata, content statistics, and a compact per-section image manifest. Image payloads are intentionally omitted from listings. Parameters:
- `collection?`: filter by collection name.
- `limit?`: 1–100; defaults to 50.

### `get_document`
Returns metadata and a complete section manifest. Parameters:
- `document_id`: document UUID.
- `include_content?`: include complete extracted and OCR text for the selected sections.
- `include_images?`: include image payloads as native MCP image blocks.
- `start_section?`: zero-based pagination offset.
- `limit?`: 1–30 sections; defaults to 30.
- `image_limit?`: 0–8 native images; defaults to 4 when image delivery is enabled.

### `search_knowledge`
Searches indexed extracted text and OCR text. Matching results include source location and metadata for images associated with the matching section. Native MCP image blocks are included by default, up to `image_limit` (default 4). Set `include_images=false` to return text and image metadata only.

### `get_study_context`
Retrieves relevant text/OCR passages with citations and associated native MCP images. Images are included by default, up to `image_limit` (default 6). Set `include_images=false` to omit image payloads.

## MCP image representation

Stored data URIs are decoded at response time. The MCP response contains a normal text content block with document/section metadata and separate image content blocks:

```ts
{ type: "image", data: "<base64 without data-URI prefix>", mimeType: "image/jpeg" }
```

The image data is not embedded into the JSON manifest. This allows clients that support MCP image content to inspect it visually rather than treating base64 as ordinary text. Clients that do not support image content can still use the returned image metadata.

## OCR ingestion

The dashboard uses Tesseract.js in the browser to OCR extracted embedded images before indexing. OCR text is stored in the same section as `ocr_text`, preserving the original image. OCR is limited to the first 40 images per uploaded document to keep browser processing bounded; failures and skipped images are reported in the upload result. English recognition is currently configured.

The Worker also accepts `ocr_text` in the `upload_document` and `update_document` section schemas. OCR text is included in full-text indexing and is returned separately from the original extracted text.

Tesseract.js obtains its WASM core and English trained-data assets at runtime from its configured public distribution endpoints. OCR therefore requires the user's browser to have network access to those assets. No OCR API key or paid AI service is used.

## Storage and compatibility

- No D1 migration is required; the existing JSON section storage is extended with an optional `ocr_text` property.
- Existing text-only documents remain valid.
- Image manifests do not include data URIs, avoiding unnecessary token and response-size overhead.
- Image delivery is bounded to at most eight images per MCP response.
- Documents remain in D1; this feature does not add R2, Vectorize, or another storage service.
- Old documents are not automatically re-extracted. Existing stored images become available through MCP immediately after deployment. Existing documents acquire OCR text only when their original files are re-uploaded and processed by the dashboard OCR pipeline; the Worker cannot OCR old stored images by itself.
