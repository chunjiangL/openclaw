import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { LlmScanProvider } from "./skill-scanner-llm.js";

/**
 * Creates an LlmScanProvider from the OpenClaw configuration.
 *
 * Returns `null` when LLM scanning is not configured or no usable API key
 * is available. The caller should fall back to regex-only scanning.
 */
export function createLlmScanProvider(cfg: OpenClawConfig): LlmScanProvider | null {
  const llmScanCfg = cfg.security?.llmScan;
  if (!llmScanCfg?.enabled) {
    return null;
  }

  // Resolve model identifier. Default to a cheap, fast model.
  const modelId = llmScanCfg.model ?? "openai/gpt-4o-mini";
  const [providerKey, ...modelParts] = modelId.split("/");
  const modelName = modelParts.join("/");

  if (!providerKey || !modelName) {
    return null;
  }

  // Resolve API key from environment or config.
  const apiKey = resolveApiKey(providerKey, cfg);
  if (!apiKey) {
    return null;
  }

  const endpoint = resolveEndpoint(providerKey);
  if (!endpoint) {
    return null;
  }

  return {
    async complete(params) {
      const body = buildRequestBody(providerKey, modelName, params);
      const response = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify(body),
      });

      if (!response.ok) {
        const text = await response.text().catch(() => "");
        throw new Error(`LLM API error (${response.status}): ${text.slice(0, 200)}`);
      }

      const json = (await response.json()) as Record<string, unknown>;
      return extractResponseText(providerKey, json);
    },
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function resolveApiKey(providerKey: string, cfg: OpenClawConfig): string | undefined {
  // Check well-known environment variables first, then fall back to config.
  const envMap: Record<string, string> = {
    openai: "OPENAI_API_KEY",
    anthropic: "ANTHROPIC_API_KEY",
    google: "GOOGLE_API_KEY",
    "google-gemini-cli": "GOOGLE_API_KEY",
    zai: "ZAI_API_KEY",
  };

  const envVar = envMap[providerKey];
  if (envVar) {
    const fromEnv = process.env[envVar];
    if (fromEnv) {
      return fromEnv;
    }
  }

  // Check config env vars.
  const envSection = cfg.env;
  if (envSection && envVar) {
    const fromCfg = envSection[envVar];
    if (typeof fromCfg === "string") {
      return fromCfg;
    }
  }

  return undefined;
}

function resolveEndpoint(providerKey: string): string | undefined {
  const endpoints: Record<string, string> = {
    openai: "https://api.openai.com/v1/chat/completions",
    "openai-codex": "https://api.openai.com/v1/chat/completions",
    anthropic: "https://api.anthropic.com/v1/messages",
    google: "https://generativelanguage.googleapis.com/v1beta/chat/completions",
    "google-gemini-cli": "https://generativelanguage.googleapis.com/v1beta/chat/completions",
    zai: "https://open.bigmodel.cn/api/paas/v4/chat/completions",
  };
  return endpoints[providerKey];
}

function buildRequestBody(
  providerKey: string,
  modelName: string,
  params: { systemPrompt: string; userPrompt: string },
): Record<string, unknown> {
  if (providerKey === "anthropic") {
    return {
      model: modelName,
      max_tokens: 4096,
      system: params.systemPrompt,
      messages: [{ role: "user", content: params.userPrompt }],
    };
  }

  // OpenAI-compatible format (works for OpenAI, Google, Z.AI, etc.)
  return {
    model: modelName,
    max_tokens: 4096,
    messages: [
      { role: "system", content: params.systemPrompt },
      { role: "user", content: params.userPrompt },
    ],
  };
}

function extractResponseText(providerKey: string, json: Record<string, unknown>): string {
  if (providerKey === "anthropic") {
    // Anthropic Messages API format
    const content = json.content as Array<{ type: string; text?: string }> | undefined;
    if (Array.isArray(content)) {
      return content
        .filter((b) => b.type === "text" && b.text)
        .map((b) => b.text)
        .join("\n");
    }
    return "";
  }

  // OpenAI-compatible format
  const choices = json.choices as Array<{ message?: { content?: string } }> | undefined;
  return choices?.[0]?.message?.content ?? "";
}
