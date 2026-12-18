/** Copy-paste setup for connecting an AI assistant to Efficio's MCP server (S-066). */
export function mcpSetup(url: string, key = "efc_YOUR_KEY"): string {
  return [
    "Claude Code (terminal):",
    `  claude mcp add --transport http efficio ${url} --header "Authorization: Bearer ${key}"`,
    "",
    "Cursor, VS Code and other apps that take an MCP JSON config:",
    `  { "mcpServers": { "efficio": { "type": "http", "url": "${url}",`,
    `      "headers": { "Authorization": "Bearer ${key}" } } } }`,
    "",
    "Claude Desktop (claude_desktop_config.json, needs Node.js):",
    `  { "mcpServers": { "efficio": { "command": "npx",`,
    `      "args": ["-y", "mcp-remote", "${url}", "--header", "Authorization:\${AUTH}"],`,
    `      "env": { "AUTH": "Bearer ${key}" } } } }`,
    "",
    'Then ask, for example: "Which of my bookings need attention this week?"',
  ].join("\n");
}
