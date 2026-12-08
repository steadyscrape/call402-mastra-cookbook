/**
 * Call402 + Mastra: a small research agent that hires 3 Call402 tools on one company through MCP.
 *
 * Tools hired (list prices from https://steadyscrape.dev/prices.json, one pass $0.035):
 *   company_profile $0.01, hiring_summary $0.02, website_clean_text $0.005
 * The tools come from the hosted Call402 MCP server (https://api.call402.dev/mcp) through Mastra's
 * MCPClient (@mastra/mcp). A Mastra Agent picks and calls them; the script enforces the budget with a
 * tool hook, so a call that would push spend past --budget is never sent. For each call it prints the
 * tool's signed receipt (read from the MCP result _meta and verified with POST /v1/receipts/verify)
 * and the running spend.
 *
 * Keys are read from your environment only (see .env.example) and never printed.
 */
import 'dotenv/config';
import { parseArgs } from 'node:util';
import { Agent } from '@mastra/core/agent';
import { MCPClient } from '@mastra/mcp';

const API = 'https://api.call402.dev';
const MCP_URL = `${API}/mcp?tools=company_profile,hiring_summary,website_clean_text`;
const PRICES_URL = 'https://steadyscrape.dev/prices.json';
const PLAN = ['company_profile', 'hiring_summary', 'website_clean_text'] as const;
type ToolName = (typeof PLAN)[number];

interface SignedReceipt {
  receipt: { receipt_id: string; amount_usdc: string; endpoint: string; [k: string]: unknown };
  [k: string]: unknown;
}
interface CallRecord {
  tool: ToolName | string;
  charged: boolean;
  outcome: string;
  receipt?: SignedReceipt;
  signatureValid: boolean | null;
  replayed: boolean;
  note?: string;
}

/** Signed receipts captured from MCP tools/call responses (they travel in result._meta). */
const captured: { tool: string; receipt?: SignedReceipt; charged: boolean; replayed: boolean; outcome: string; error?: string }[] = [];

function parseJsonRpcBodies(text: string): any[] {
  const out: any[] = [];
  const candidates = text.trimStart().startsWith('{') ? [text] : text.split('\n').filter((l) => l.startsWith('data: ')).map((l) => l.slice(6));
  for (const c of candidates) {
    try {
      out.push(JSON.parse(c));
    } catch {
      /* ignore partial frames */
    }
  }
  return out;
}

/** fetch wrapper that records the signed receipt of every Call402 tools/call without changing anything. */
const capturingFetch: typeof fetch = async (input, init) => {
  let calledTool: string | undefined;
  if (typeof init?.body === 'string') {
    for (const msg of parseJsonRpcBodies(init.body)) {
      if (msg?.method === 'tools/call') calledTool = msg.params?.name;
    }
  }
  const res = await fetch(input, init);
  if (calledTool && calledTool !== 'claim_starter_credit') {
    const text = await res.clone().text();
    for (const msg of parseJsonRpcBodies(text)) {
      const result = msg?.result;
      if (!result) continue;
      const meta = result._meta ?? {};
      const sc = result.structuredContent ?? {};
      const charged = Boolean(meta['gateway/charged'] ?? sc.charged);
      // The gateway outcome ("ok", "empty", ...): from the signed receipt when there is one, else the response code.
      const outcome = String(meta['gateway/receipt']?.receipt?.outcome ?? sc.code ?? (result.isError ? 'error' : 'unknown'));
      captured.push({
        outcome,
        tool: calledTool,
        receipt: meta['gateway/receipt'],
        charged,
        replayed: Boolean(meta['gateway/idempotent_replay']),
        error: result.isError ? 'tool returned isError' : undefined,
      });
    }
  }
  return res;
};

async function loadPrices(): Promise<Record<string, number>> {
  const items = (await (await fetch(PRICES_URL)).json()).items as any[];
  const prices: Record<string, number> = {};
  for (const i of items) {
    if (typeof i.id === 'string' && i.id.startsWith('call402:') && i.prices?.[0]?.amount_usd) {
      prices[i.id.slice('call402:'.length)] = Number(i.prices[0].amount_usd);
    }
  }
  return prices;
}

async function verifyReceipt(signed: SignedReceipt): Promise<boolean | null> {
  try {
    const r = await fetch(`${API}/v1/receipts/verify`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(signed),
    });
    const j: any = await r.json();
    return Boolean(j.valid ?? j.ok);
  } catch {
    return null;
  }
}

function llmModel() {
  const model = process.env.LLM_MODEL || 'openai/gpt-4o-mini';
  if (process.env.OPENROUTER_API_KEY) {
    return { id: `openrouter/${model}` as `${string}/${string}`, url: 'https://openrouter.ai/api/v1', apiKey: process.env.OPENROUTER_API_KEY };
  }
  return `openai/${model.replace(/^openai\//, '')}` as `${string}/${string}`;
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      budget: { type: 'string', default: '0.20' },
      'max-steps': { type: 'string', default: '8' },
    },
  });
  const domain = (positionals[0] ?? 'stripe.com').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  const budget = Number(values.budget);

  const apiKey = process.env.CALL402_API_KEY;
  if (!apiKey) {
    console.error('CALL402_API_KEY is not set. Get a free prepaid key at https://call402.dev/pricing and export it (it is never printed).');
    process.exit(2);
  }
  if (!process.env.OPENROUTER_API_KEY && !process.env.OPENAI_API_KEY) {
    console.error('Set OPENROUTER_API_KEY (or OPENAI_API_KEY) for the Mastra agent model.');
    process.exit(2);
  }

  const prices = await loadPrices();
  let spent = 0;
  const records: CallRecord[] = [];
  const done = new Set<string>();
  const skipped = new Set<string>();

  const mcp = new MCPClient({
    id: 'call402-mastra-cookbook',
    servers: {
      call402: {
        url: new URL(MCP_URL),
        requestInit: { headers: { 'X-API-Key': apiKey } },
        fetch: capturingFetch,
        timeout: 120_000,
      },
    },
  });
  const allTools = await mcp.listTools();
  const tools: Record<string, any> = {};
  for (const name of PLAN) {
    const t = (allTools as any)[`call402_${name}`];
    if (!t) throw new Error(`Call402 MCP did not list ${name}`);
    tools[`call402_${name}`] = t;
  }

  const agent = new Agent({
    id: 'call402-research-agent',
    name: 'Call402 research agent',
    model: llmModel(),
    tools,
    instructions: [
      'You research one company with paid Call402 tools. Each tool call costs money, so call each tool at most once.',
      'Make exactly these three calls, one after another, in this order:',
      '1. call402_company_profile with {"domain": <domain>}',
      '2. call402_hiring_summary with {"company": <domain>}',
      '3. call402_website_clean_text with {"url": "https://<domain>/", "max_chars": 4000}',
      'If a tool result says it was skipped because of the budget, do not retry it.',
      'Then write a short research brief (4-6 lines): what the company does, industry, hiring signals (open roles, top functions), and one line from the website text.',
    ].join('\n'),
  });

  console.log(`Research target: ${domain}  budget $${budget.toFixed(3)}  mode: LIVE (prepaid key)`);

  const toolKey = (name: ToolName) => `call402_${name}`;
  const nextTool = () => PLAN.find((p) => !done.has(p) && !skipped.has(p));

  const result = await agent.generate(`Research the company at ${domain}.`, {
    maxSteps: Number(values['max-steps']),
    modelSettings: { temperature: 0 },
    // One tool per step, in plan order: the next uncalled tool is forced, then the model writes the brief.
    prepareStep: () => {
      const next = nextTool();
      if (!next) return { activeTools: [], toolChoice: 'none' as const };
      return { activeTools: [toolKey(next)], toolChoice: { type: 'tool' as const, toolName: toolKey(next) } };
    },
    hooks: {
      beforeToolCall: ({ toolName }) => {
        const name = toolName.replace(/^call402_/, '');
        if (done.has(name)) {
          return { proceed: false, output: { skipped: true, reason: `${name} was already called in this pass; not called again.` } };
        }
        const price = prices[name] ?? 0;
        if (spent + price > budget + 1e-9) {
          skipped.add(name);
          console.log(`- ${name}: skipped, $${price.toFixed(3)} would pass the $${budget.toFixed(3)} budget (spent so far $${spent.toFixed(3)}), not called, not charged`);
          return {
            proceed: false,
            output: { skipped: true, reason: `${name} skipped: $${price.toFixed(3)} would pass the $${budget.toFixed(3)} budget` },
          };
        }
        return undefined;
      },
      afterToolCall: async ({ toolName, output }) => {
        const name = toolName.replace(/^call402_/, '');
        if ((output as any)?.skipped) {
          skipped.add(name);
          console.log(`- ${name}: ${(output as any).reason}`);
          return;
        }
        const idx = captured.map((c) => c.tool).lastIndexOf(name);
        const cap = idx >= 0 ? captured.splice(idx, 1)[0] : undefined;
        done.add(name);
        const charged = Boolean(cap?.charged);
        const amount = cap?.receipt ? Number(cap.receipt.receipt.amount_usdc) : charged ? prices[name] ?? 0 : 0;
        spent += charged ? amount : 0;
        const valid = cap?.receipt ? await verifyReceipt(cap.receipt) : null;
        const outcome = cap?.outcome ?? 'unknown';
        records.push({ tool: name, charged, outcome, receipt: cap?.receipt, signatureValid: valid, replayed: Boolean(cap?.replayed) });
        console.log(
          `- ${name}: ${outcome}  charged=${charged}${cap?.replayed ? ' (idempotent replay)' : ''}  receipt=${cap?.receipt?.receipt.receipt_id ?? 'none'}  ` +
            `amount=${cap?.receipt?.receipt.amount_usdc ?? '0'}  signature_valid=${valid}`,
        );
        console.log(`  running spend $${spent.toFixed(3)} of $${budget.toFixed(3)} (prices.json: ${name} $${(prices[name] ?? 0).toFixed(3)})`);
      },
    },
  });

  const missing = PLAN.filter((p) => !done.has(p));
  console.log('\n== Research brief (agent) ==');
  console.log(result.text.trim());

  console.log('\n== Signed receipts ==');
  for (const r of records) {
    console.log(`${r.tool}: ${r.outcome}  ${r.receipt?.receipt.receipt_id ?? 'none'}  amount=${r.receipt?.receipt.amount_usdc ?? '0'}  signature_valid=${r.signatureValid}`);
  }
  if (missing.length) console.log(`Not called: ${missing.join(', ')}`);
  const llm = (result as any).usage ?? (result as any).totalUsage;
  if (llm) console.log(`LLM tokens: input=${llm.inputTokens ?? '?'} output=${llm.outputTokens ?? '?'} (${process.env.LLM_MODEL || 'openai/gpt-4o-mini'})`);
  console.log(`\nTotal spent: $${spent.toFixed(3)}`);

  await mcp.disconnect();
}

main().catch((e) => {
  console.error('Error:', e?.message ?? e);
  process.exit(1);
});
