// How an agent starts the MCP server (../mcp-file.ts): Node fetches the latest one from this website
// and runs it. Not npx: for an address it keeps the first version it saw, and npm 12 refuses
// addresses. The quotes suit bash, zsh, PowerShell and cmd alike.

export const MCP_FILE = "downloads/3ds-ua-hub-mcp.js";
export const MCP_LICENCES = "downloads/3ds-ua-hub-mcp-licenses.txt";

const CODE = `fetch('https://3ds-ua-hub.bolgar-maxym.workers.dev/${MCP_FILE}').then(r=>r.text()).then(eval)`;

export const MCP_COMMAND = `claude mcp add 3ds-ua-hub -- node -e "${CODE}"`;
export const MCP_CONFIG = JSON.stringify({ mcpServers: { "3ds-ua-hub": { command: "node", args: ["-e", CODE] } } }, null, 2);
