import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

async function main() {
  const timeout = parseInt(process.argv[3]) || 300000;
  
  const transport = new StdioClientTransport({
    command: "npx",
    args: ["-y", "notebooklm-mcp"],
  });

  const client = new Client(
    { name: "notebook-bridge", version: "1.0.0" },
    { capabilities: {} }
  );

  await client.connect(transport);

  const query = process.argv[2] || "What is the best way to implement a trailing stop for options?";
  
  try {
    const response = await client.callTool({
      name: "ask_question",
      arguments: { question: query }
    }, undefined, { timeout });
    console.log(JSON.stringify(response, null, 2));
  } catch (error) {
    console.error("Error calling NotebookLM:", error);
  } finally {
    await transport.close();
  }
}

main();