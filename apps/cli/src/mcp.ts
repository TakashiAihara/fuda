import { type Client, registerTools } from '@fuda/agent';
import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio, StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { PassThrough } from 'node:stream';
import { channelEvent, type Word } from './channel.ts';
import type { Reporter } from './report.ts';

/**
 * The operations the command line has, as MCP tools over stdio. The sender is
 * never an argument: it is FUDA_SENDER, the same place the CLI takes it from,
 * put on by the client so a tool call cannot claim to be somebody else.
 *
 * `listen` hears what comes back to the sender while the session runs. It is
 * passed on as Claude Code's channel events, which a session that was not
 * started with the channel drops; the tools read the same things.
 */
export function serveMcp(
  client: Client,
  report: Reporter,
  sender: string,
  listen: (hear: (word: Word) => void, signal: AbortSignal) => Promise<void>,
): Promise<void> {
  // The SDK's stdio transport closes the session the moment stdin ends, which
  // aborts a call still being answered. stdin is piped through a proxy the
  // transport reads instead; the proxy is only ended once no call is in
  // flight, so the last answer is written before the session lets go.
  const stdinProxy = new PassThrough();
  process.stdin.pipe(stdinProxy, { end: false });

  const inFlight = new Set<Promise<unknown>>();
  const listening = new AbortController();
  // The one that serves the session: a client may open with a probe that gets a
  // server of its own, and then go on with another.
  let hears: McpServer | null = null;

  return new Promise<void>((resolve, reject) => {
    let stdinEnded = false;
    let ended = false;

    const endSession = () => {
      // Re-checked when the scheduled end runs, not only when it was
      // scheduled: a call dispatched in between still has to be answered.
      if (ended || inFlight.size !== 0) return;
      ended = true;
      listening.abort();
      // Letting go relies on the SDK dispatching what the last stdin chunk
      // carried within one turn, pinned by "answers every request it was
      // sent in one write before EOF, once each" in mcp.integration.test.ts.
      stdinProxy.end();
      resolve();
    };

    const track = <T>(operation: () => Promise<T>): Promise<T> => {
      const pending = operation();
      inFlight.add(pending);
      const forget = () => {
        inFlight.delete(pending);
        if (stdinEnded && inFlight.size === 0) setImmediate(endSession);
      };
      pending.then(forget, forget);
      return pending;
    };

    process.stdin.once('close', () => {
      stdinEnded = true;
      // A turn for the transport to start what the last stdin bytes carried.
      setImmediate(endSession);
    });
    process.stdin.once('error', reject);

    const transport = new StdioServerTransport(stdinProxy, process.stdout);

    serveStdio(
      ({ era }) => {
        const server = new McpServer(
          { name: 'fuda', version: '0.0.0' },
          {
            capabilities: { experimental: { 'claude/channel': {} } },
            instructions: `Events from the fuda channel arrive as <channel source="fuda" kind="...">: an answer to something you asked (kind="answer") what the person decided on a suggestion of yours (kind="suggestion"), or something the person wrote to you from the mind map (kind="message"). Go on with the work that waited for the first two; nothing has to be sent back. Answer a message with fuda_reply, its section_id as sectionId and { "text": "..." } as reply: it is settled only by that, and comes with every pickup and write until then. Any of them may come twice.`,
          },
        );

        const startListening = () => {
          const isFirst = hears === null;
          hears = server;
          if (!isFirst) return;
          void listen((word) => {
            const params = channelEvent(word);
            if (params === null) return;
            void hears?.server
              .notification({ method: 'notifications/claude/channel', params })
              // The session is over, and what it was told is still in fuda.
              .catch(() => undefined);
          }, listening.signal);
        };
        // The 2026 protocol has no opening exchange to wait the end of, so there
        // it starts once this server is connected.
        if (era === 'modern') setImmediate(startListening);
        else server.server.oninitialized = startListening;

        registerTools(server, { sender, client, run: track });

        return server;
      },
      { transport, onerror: (error) => report.note(error.message) },
    );
  });
}
