import { z } from 'zod';

/**
 * What an agent may write to ask the engine for outside data. It is only ever a name, a reference and a reason; the engine decides
 * (src/mcp/requests.ts). The agent never names a tool, a URL or any other argument.
 */
export const DataRequestSchema = z.object({
  /** A data source named in the registry (a built-in adapter or an MCP server). */
  source: z.string().min(1).max(40),
  /** What to look at: an id or link the ticket or an owner answer already names. */
  ref: z.string().min(1).max(300),
  /** Why, in one sentence. It is shown to the owner when they are asked. */
  why: z.string().min(1).max(300),
});
export type DataRequest = z.infer<typeof DataRequestSchema>;

/** A list that is read tolerantly: a malformed entry is dropped (the request is then simply not made), and extras past `max` are ignored. */
export const dataRequests = (max: number) =>
  z
    .array(z.unknown())
    .max(50)
    .transform((list) => list.flatMap((x) => { const r = DataRequestSchema.safeParse(x); return r.success ? [r.data] : []; }).slice(0, max))
    .optional();
