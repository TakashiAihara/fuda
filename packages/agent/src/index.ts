/** What an agent does with fuda, whichever way it reaches it: the API as functions, and those as MCP tools. */
export * from './client.ts';
export { senderProblem } from './signed-schema.ts';
export { registerTools, type ToolOptions } from './tools.ts';
