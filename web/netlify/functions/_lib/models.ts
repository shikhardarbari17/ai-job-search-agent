// Pinned model IDs and price table.
// Prices are in USD per MILLION tokens (input / output). null = refused by cost guard.
//
// Sources (fetched 2026-11-24):
//
// Anthropic — https://platform.claude.com/docs/en/about-claude/pricing
//   Table: "Model pricing"
//   Row:   | Claude Haiku 5.5 (for prompts up to 100,000 tokens) | $0.10 / MTok | ... | $0.50 / MTok |
//   Columns used: "Base input tokens" and "Output tokens".
//   The job-agent prompts stay well under 100k tokens, so the standard (short-context) tier applies.
//
// OpenAI — https://developers.openai.com/api/docs/pricing
//   Section: "Standard pricing data"  (sub-heading: Standard)
//   Columns: Model | Short context input | Short context output | Short context cached input |
//            Short context 30m write | Short context 12h write | Long context input |
//            Long context output | Long context cached input | Long context 30m write |
//            Long context 12h write
//   Row for gpt-6-luna: $0.10 | $0.50 | $0.01 | $0.125 | $0.25 | $0.20 | $0.75 | $0.02 | $0.25 | $0.50
//   Columns used: "Short context input" ($0.10) and "Short context output" ($0.50).
//   For reference, the same page also lists gpt-6-luna under Batch ($0.05 / $0.25),
//   Flex ($0.05 / $0.25) and Fast ($0.20 / $1.00). We use Standard.
//
// Rule 3 (ARCHITECTURE.md): never send temperature, top_p or top_k to Anthropic.
// The call() in llm.ts enforces this for both providers.

export const MODELS = {
  fit: "claude-haiku-5-5",
  raterA: "claude-haiku-5-5",
  raterB: "gpt-6-luna",
} as const;

export interface ModelPrice {
  inputPerMTok: number | null;
  outputPerMTok: number | null;
  provider: "anthropic" | "openai";
}

export const PRICES: Record<string, ModelPrice> = {
  "claude-haiku-5-5": { inputPerMTok: 0.10, outputPerMTok: 0.50, provider: "anthropic" },
  "gpt-6-luna":       { inputPerMTok: 0.10, outputPerMTok: 0.50, provider: "openai"    },
};

export function priceFor(model: string): ModelPrice | undefined {
  return PRICES[model];
}

export function estimateCostUsd(model: string, inputTokens: number, outputTokens: number): number | null {
  const p = PRICES[model];
  if (!p || p.inputPerMTok == null || p.outputPerMTok == null) return null;
  return (inputTokens / 1_000_000) * p.inputPerMTok + (outputTokens / 1_000_000) * p.outputPerMTok;
}

// Pinned thinking/reasoning settings sent on every LLM call.
//
// claude-haiku-5-5 uses adaptive thinking (effort "medium" by default).
// Without this, the model consumes the entire token budget on a thinking block
// and returns stop_reason="max_tokens" before producing any answer text.
// thinking:{type:"disabled"} is accepted at effort ≤ "high" (default "medium").
//
// gpt-6-luna supports reasoning via reasoning_effort. "none" disables reasoning
// entirely — the lowest/cheapest option — to match the no-thinking behaviour on
// the Anthropic side. ReasoningEffort = 'none'|'minimal'|'low'|'medium'|'high'|...
export const ANTHROPIC_THINKING = { type: "disabled" as const };
export const OPENAI_REASONING_EFFORT = "none" as const;
