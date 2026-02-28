export type SecurityConfig = {
  /** LLM-based skill security scanning. */
  llmScan?: {
    /** Enable LLM analysis during skill import. Default: false. */
    enabled?: boolean;
    /** Model identifier (e.g. "openai/gpt-4o-mini"). Uses the agent default model if omitted. */
    model?: string;
  };
};
