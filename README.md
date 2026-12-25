# Call402 Mastra cookbook

<img src="https://call402.dev/icon-512.png" alt="Call402" width="96" height="96">

**A [Mastra](https://mastra.ai) agent that hires three paid [Call402](https://call402.dev) data tools on one company through MCP, prints a signed receipt for every call, and stops before it overspends.** One live pass costs $0.035 in Call402 credit.

Call402 is a hosted MCP server and HTTP API with pay-per-call business and web data tools. This repo shows the vendor pattern: connect Mastra to Call402 with `MCPClient` from `@mastra/mcp` and a prepaid API key, then let a Mastra `Agent` call the tools.

## What it does

`src/research-agent.ts` runs one budgeted research pass on a company domain:

| Step | Call402 tool | What it returns | List price |
|---|---|---|---|
| 1 | `company_profile` | who the company is (name, industry, description, technologies) | $0.010 |
| 2 | `hiring_summary` | current hiring signals (open roles, top functions, trend) | $0.020 |
| 3 | `website_clean_text` | clean, readable text of the homepage | $0.005 |
| | **Total** | | **$0.035** |

List prices come from [prices.json](https://steadyscrape.dev/prices.json). The agent then writes a short research brief from the three results.

- **MCP, API-key route.** `MCPClient` connects to `https://api.call402.dev/mcp?tools=company_profile,hiring_summary,website_clean_text` and sends your prepaid key as the `X-API-Key` header. The `?tools=` filter keeps the tool list small.
- **Signed receipts.** Each paid call returns a signed receipt in the MCP result's `_meta`. Mastra's MCP client passes the tool's data to the model but not `_meta`, so the example uses a small `fetch` wrapper on the MCP connection to record each receipt. Every receipt is checked with `POST https://api.call402.dev/v1/receipts/verify` and printed with `signature_valid`.
- **Budget cap.** `--budget` (default $0.20) is enforced in a `beforeToolCall` hook, before the request goes out. A call that would push spend past the cap is not sent and not charged. The pass continues with the next tool that still fits.
- **One tool per step, in order.** `prepareStep` offers the model only the next tool in the plan, so the pass is the same on every run, even with a small model.
- **Keys stay in your environment.** They are read from env only and never printed.

## Run it

Needs Node.js 20 or newer.

```bash
git clone https://github.com/steadyscrape/call402-mastra-cookbook.git
cd call402-mastra-cookbook
npm install
cp .env.example .env        # fill in CALL402_API_KEY and OPENROUTER_API_KEY
npx tsx src/research-agent.ts stripe.com                 # one pass, $0.035
npx tsx src/research-agent.ts stripe.com --budget 0.02   # hiring_summary is skipped by the cap
```

Get a free prepaid key and starter credit at https://call402.dev/pricing. Prepaid credit works for all three tools used here. The agent's own LLM usage (OpenRouter or OpenAI) is billed by that provider and is separate from Call402 spend; the default `openai/gpt-4o-mini` costs a fraction of a cent per pass.

## Example output (live run, Dec 7, 2026)

```text
Research target: stripe.com  budget $0.200  mode: LIVE (prepaid key)
- company_profile: ok  charged=true  receipt=rcpt_1b50b69dfec528ef8c142b97  amount=0.010000  signature_valid=true
  running spend $0.010 of $0.200 (prices.json: company_profile $0.010)
- hiring_summary: ok  charged=true  receipt=rcpt_6c9b7465481b08756b0eee08  amount=0.020000  signature_valid=true
  running spend $0.030 of $0.200 (prices.json: hiring_summary $0.020)
- website_clean_text: ok  charged=true  receipt=rcpt_b55ee71243a491b386552e79  amount=0.005000  signature_valid=true
  running spend $0.035 of $0.200 (prices.json: website_clean_text $0.005)

== Research brief (agent) ==
Stripe is a leading financial technology company that provides payment processing and financial solutions ...

== Signed receipts ==
company_profile: rcpt_1b50b69dfec528ef8c142b97  amount=0.010000  signature_valid=true
hiring_summary: rcpt_6c9b7465481b08756b0eee08  amount=0.020000  signature_valid=true
website_clean_text: rcpt_b55ee71243a491b386552e79  amount=0.005000  signature_valid=true
LLM tokens: input=6710 output=150 (openai/gpt-4o-mini)

Total spent: $0.035
```

With `--budget 0.02` on basecamp.com, the cap stops the second call:

```text
- company_profile: ok  charged=true  receipt=rcpt_c24de8af3536ae8f853c3da8  amount=0.010000  signature_valid=true
- hiring_summary: skipped, $0.020 would pass the $0.020 budget (spent so far $0.010), not called, not charged
- website_clean_text: ok  charged=true  receipt=rcpt_6eea97d9ac1ff9265a77b974  amount=0.005000  signature_valid=true
```

Each line prints the gateway outcome from the signed receipt, so an empty result shows as `empty  charged=false`, not `ok`. For example, a page that needs JavaScript:

```text
- website_clean_text: empty  charged=false  receipt=rcpt_...  amount=0.000000  signature_valid=true
```

Empty, invalid, failed and timed-out calls are never charged.

## More Call402 tools

The hosted MCP server lists 59 tools + 3 plans (the 3 subscription plans are listed separately and are not counted as tools). The catalogue includes `facebook_ads_library`. Change the `?tools=` filter and `PLAN` in `src/research-agent.ts` to hire others. See the [call402-mcp](https://github.com/steadyscrape/call402-mcp) repo for the full list and client setup, and its [examples](https://github.com/steadyscrape/call402-mcp/tree/main/examples) for the same research pass in LangChain, LlamaIndex and CrewAI.

## License

The code in this repository is MIT licensed; see [LICENSE](LICENSE). The hosted Call402 service at api.call402.dev is proprietary and billed per call; it is governed by the [terms](https://call402.dev/terms).

Operated by SteadyScrape S.R.L. (Costa Rica).
