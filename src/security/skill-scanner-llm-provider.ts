import { type Api, type Context, complete, type Model } from "@mariozechner/pi-ai";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { LlmScanProvider } from "./skill-scanner-llm.js";
import { resolveOpenClawAgentDir } from "../agents/agent-paths.js";
import { getApiKeyForModel, requireApiKey } from "../agents/model-auth.js";
import { ensureOpenClawModelsJson } from "../agents/models-config.js";
import { discoverAuthStorage, discoverModels } from "../agents/pi-model-discovery.js";

/**
 * Creates an LlmScanProvider that reuses OpenClaw's existing auth
 * (including OAuth tokens from configured agents) via the pi-ai SDK.
 *
 * When `force` is true, skips the `security.llmScan.enabled` check
 * (used when the user explicitly enables AI analysis from the UI).
 *
 * Returns `null` when no usable auth/model is available.
 */
export function createLlmScanProvider(
  cfg: OpenClawConfig,
  opts?: { force?: boolean },
): LlmScanProvider | null {
  const llmScanCfg = cfg.security?.llmScan;
  if (!opts?.force && !llmScanCfg?.enabled) {
    return null;
  }

  // Default to the main agent's primary model, or allow override.
  const modelId = llmScanCfg?.model ?? resolveDefaultModel(cfg);
  if (!modelId) {
    return null;
  }

  const [providerKey, ...modelParts] = modelId.split("/");
  const modelName = modelParts.join("/");

  if (!providerKey || !modelName) {
    return null;
  }

  return {
    async complete(params) {
      const agentDir = resolveOpenClawAgentDir();

      // Ensure models.json is populated so the registry can find the model.
      await ensureOpenClawModelsJson(cfg, agentDir);

      const authStorage = discoverAuthStorage(agentDir);
      const modelRegistry = discoverModels(authStorage, agentDir);

      const model = modelRegistry.find(providerKey, modelName) as Model<Api> | null;
      if (!model) {
        throw new Error(`Unknown model: ${providerKey}/${modelName}`);
      }

      const apiKeyInfo = await getApiKeyForModel({
        model,
        cfg,
        agentDir,
      });
      const apiKey = requireApiKey(apiKeyInfo, model.provider);
      authStorage.setRuntimeApiKey(model.provider, apiKey);

      const context: Context = {
        systemPrompt: params.systemPrompt,
        messages: [
          {
            role: "user",
            content: params.userPrompt,
            timestamp: Date.now(),
          },
        ],
      };

      const message = await complete(model, context, {
        apiKey,
        maxTokens: 4096,
      });

      // Extract text from the response.
      return message.content
        .filter((c) => c.type === "text")
        .map((c) => (c as { type: "text"; text: string }).text)
        .join("\n");
    },
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function resolveDefaultModel(cfg: OpenClawConfig): string | undefined {
  // Try agent defaults first (agents.defaults.model.primary).
  const defaults = cfg.agents?.defaults;
  if (defaults) {
    const defModel = (defaults as Record<string, unknown>).model;
    if (typeof defModel === "string") {
      return defModel;
    }
    if (defModel && typeof defModel === "object") {
      const primary = (defModel as Record<string, unknown>).primary;
      if (typeof primary === "string") {
        return primary;
      }
    }
  }

  // Fall back to the first agent in the list.
  const agents = cfg.agents?.list;
  if (Array.isArray(agents)) {
    for (const agent of agents) {
      if (agent && typeof agent === "object") {
        const agentModel = (agent as Record<string, unknown>).model;
        if (typeof agentModel === "string") {
          return agentModel;
        }
        if (agentModel && typeof agentModel === "object") {
          const primary = (agentModel as Record<string, unknown>).primary;
          if (typeof primary === "string") {
            return primary;
          }
        }
      }
    }
  }
  return undefined;
}
