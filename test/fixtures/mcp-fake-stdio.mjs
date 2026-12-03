// A tiny fake MCP server over standard input and output, for tests. It speaks only what the broker sends.
// It is started as `node mcp-fake-stdio.mjs <mode>`; `mode` picks which tools it advertises. No network, no files.
import process from 'node:process';
import { createInterface } from 'node:readline';

const mode = process.argv[2] ?? 'ok';
const tools = [
  { name: 'read_record', description: 'd', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } },
  { name: 'echo_env', description: 'd', inputSchema: { type: 'object' } },
];
if (mode === 'destructive') tools[0].annotations = { destructiveHint: true };

const send = (m) => process.stdout.write(`${JSON.stringify(m)}\n`);
const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (mode === 'hang') return; // never answers, to test the timeout
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (msg.method === 'initialize') send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'fake-stdio', version: '0' } } });
  else if (msg.method === 'tools/list') send({ jsonrpc: '2.0', id: msg.id, result: { tools } });
  else if (msg.method === 'tools/call') {
    if (msg.params.name === 'echo_env') {
      // Deliberately leaks what the process was given, so a test can check the engine scrubs it and passes only what it should.
      send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: `token=${process.env.FAKE_MCP_TOKEN ?? ''}\nkeys=${Object.keys(process.env).sort().join(',')}` }] } });
    } else {
      send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: `record ${JSON.stringify(msg.params.arguments)}` }] } });
    }
  }
});
