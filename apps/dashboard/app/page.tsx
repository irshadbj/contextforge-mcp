const worker = process.env.NEXT_PUBLIC_MCP_URL || "";

const capabilities = [
  ["Knowledge retrieval", "Search indexed passages across textbooks, lectures, notes, and reference documents."],
  ["Original file storage", "Keep source PDFs, presentations, Word files, spreadsheets, and images in a private R2 bucket."],
  ["Source-aware answers", "Return document identifiers and page or slide locations so assistants can ground their responses."],
  ["MCP integration", "Connect compatible AI clients to a Streamable HTTP MCP endpoint."]
];

export default function Home() {
  return (
    <main>
      <header>
        <div className="brand">◈ ContextForge</div>
        <span className="pill">Knowledge infrastructure · v0.1</span>
      </header>
      <p className="pill">AI knowledge workspace</p>
      <h1>Give AI the right context before it answers.</h1>
      <p className="lead">
        ContextForge organizes your study materials into a searchable knowledge layer.
        AI assistants can retrieve relevant passages, discover references, and produce
        answers grounded in your actual learning resources.
      </p>
      <div className="grid">
        {capabilities.map(([title, description]) => (
          <article className="card" key={title}>
            <h2>{title}</h2>
            <p>{description}</p>
          </article>
        ))}
      </div>
      <section>
        <h2>Connect an MCP client</h2>
        <p className="lead">Use this endpoint in an MCP-compatible assistant after deploying the Cloudflare Worker:</p>
        <p><code>{worker || "https://YOUR-WORKER.workers.dev/mcp"}</code></p>
        <p className="pill">Transport: Streamable HTTP · Authentication: configured at deployment</p>
      </section>
      <section>
        <h2>Upload and indexing workflow</h2>
        <p className="lead">
          The first release establishes private file storage and the knowledge database.
          The document extraction and embedding pipeline is the next implementation stage;
          uploaded files remain marked as <code>uploaded</code> until they are processed.
        </p>
      </section>
      <footer>ContextForge MCP · Open-source project · Keep credentials and source documents private.</footer>
    </main>
  );
}
