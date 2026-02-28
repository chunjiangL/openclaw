/**
 * Skill Import Panel
 *
 * Inline expandable panel for importing skills via file upload or URL.
 * Follows the state + callbacks pattern (like channels.nostr-profile-form.ts).
 */

import { html, nothing, type TemplateResult } from "lit";
import type { ImportState } from "../controllers/skills.ts";
import type { SkillScanFinding, SkillScanSummary } from "../types.ts";

// ============================================================================
// Types
// ============================================================================

export interface SkillsImportCallbacks {
  onModeChange: (mode: "file" | "url") => void;
  onFileSelect: (fileName: string, fileContent: string) => void;
  onUrlChange: (url: string) => void;
  onLlmScanToggle: (enabled: boolean) => void;
  onScan: () => void;
  onConfirm: () => void;
  onCancel: () => void;
}

// ============================================================================
// Main render
// ============================================================================

export function renderSkillsImport(
  state: ImportState,
  callbacks: SkillsImportCallbacks,
): TemplateResult {
  if (state.step === "idle") {
    return html`${nothing}`;
  }

  return html`
    <div class="skills-import" style="margin-top: 16px; border: 1px solid var(--border-color, #333); border-radius: 8px; padding: 16px;">
      <div class="row" style="justify-content: space-between; align-items: center;">
        <div style="font-weight: 600;">Import Skill</div>
        <button class="btn" @click=${callbacks.onCancel}>Cancel</button>
      </div>

      ${state.step === "done" ? renderDone(callbacks) : nothing}
      ${state.step === "input" ? renderInputStep(state, callbacks) : nothing}
      ${state.step === "scanning" ? renderScanning() : nothing}
      ${state.step === "review" ? renderReview(state, callbacks) : nothing}
      ${state.step === "confirming" ? renderConfirming() : nothing}
      ${state.step === "error" ? renderError(state, callbacks) : nothing}
    </div>
  `;
}

// ============================================================================
// Step renderers
// ============================================================================

function renderInputStep(state: ImportState, callbacks: SkillsImportCallbacks): TemplateResult {
  const canSubmit =
    state.mode === "file"
      ? Boolean(state.fileName && state.fileContent)
      : Boolean(state.url.trim());

  return html`
    <div style="margin-top: 12px;">
      <!-- Mode tabs -->
      <div class="row" style="gap: 8px;">
        <button
          class="btn ${state.mode === "file" ? "primary" : ""}"
          @click=${() => callbacks.onModeChange("file")}
        >
          Upload File
        </button>
        <button
          class="btn ${state.mode === "url" ? "primary" : ""}"
          @click=${() => callbacks.onModeChange("url")}
        >
          Import from URL
        </button>
      </div>

      ${state.mode === "file" ? renderFileInput(state, callbacks) : renderUrlInput(state, callbacks)}

      <!-- LLM scan toggle -->
      <label class="row" style="margin-top: 12px; gap: 8px; cursor: pointer;">
        <input
          type="checkbox"
          .checked=${state.llmScan}
          @change=${(e: Event) => callbacks.onLlmScanToggle((e.target as HTMLInputElement).checked)}
        />
        <span>Enable AI security analysis</span>
      </label>

      <button
        class="btn primary"
        style="margin-top: 12px;"
        ?disabled=${!canSubmit}
        @click=${callbacks.onScan}
      >
        Scan &amp; Review
      </button>
    </div>
  `;
}

function renderFileInput(state: ImportState, callbacks: SkillsImportCallbacks): TemplateResult {
  const handleFile = (e: Event) => {
    const input = e.target as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) {
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const result = reader.result as string;
      // Strip the data URL prefix to get pure base64
      const base64 = result.includes(",") ? result.split(",")[1] : result;
      callbacks.onFileSelect(file.name, base64);
    };
    reader.readAsDataURL(file);
  };

  return html`
    <div style="margin-top: 12px;">
      <input
        type="file"
        accept=".md,.zip,.tar.gz,.tgz"
        @change=${handleFile}
      />
      ${state.fileName ? html`<div class="muted" style="margin-top: 6px;">Selected: ${state.fileName}</div>` : nothing}
    </div>
  `;
}

function renderUrlInput(state: ImportState, callbacks: SkillsImportCallbacks): TemplateResult {
  return html`
    <label class="field" style="margin-top: 12px;">
      <span>URL</span>
      <input
        type="url"
        .value=${state.url}
        @input=${(e: Event) => callbacks.onUrlChange((e.target as HTMLInputElement).value)}
        placeholder="https://github.com/owner/repo or direct URL to SKILL.md"
      />
    </label>
  `;
}

function renderScanning(): TemplateResult {
  return html`
    <div style="margin-top: 12px; text-align: center; padding: 24px 0">
      <div>Scanning for security issues…</div>
      <div class="muted" style="margin-top: 6px">This may take a moment.</div>
    </div>
  `;
}

function renderConfirming(): TemplateResult {
  return html`
    <div style="margin-top: 12px; text-align: center; padding: 24px 0">
      <div>Installing skill…</div>
    </div>
  `;
}

function renderDone(callbacks: SkillsImportCallbacks): TemplateResult {
  return html`
    <div class="callout" style="margin-top: 12px; border-color: var(--success-color, #0a7f5a); color: var(--success-color, #0a7f5a);">
      Skill imported successfully.
    </div>
    <button class="btn" style="margin-top: 8px;" @click=${callbacks.onCancel}>
      Close
    </button>
  `;
}

function renderError(state: ImportState, callbacks: SkillsImportCallbacks): TemplateResult {
  return html`
    <div class="callout danger" style="margin-top: 12px;">
      ${state.error ?? "An unknown error occurred."}
    </div>
    <button class="btn" style="margin-top: 8px;" @click=${callbacks.onCancel}>
      Close
    </button>
  `;
}

// ============================================================================
// Scan review
// ============================================================================

function renderReview(state: ImportState, callbacks: SkillsImportCallbacks): TemplateResult {
  const summary = state.scanSummary;
  if (!summary) {
    return html`${nothing}`;
  }

  const hasCritical = summary.critical > 0;
  const hasWarn = summary.warn > 0;
  const isClean = !hasCritical && !hasWarn;

  return html`
    <div style="margin-top: 12px;">
      <div style="font-weight: 600;">Scan Results for "${state.skillName}"</div>
      <div class="muted" style="margin-top: 4px;">
        ${summary.scannedFiles} file(s) scanned
      </div>

      ${
        isClean
          ? html`
              <div
                class="callout"
                style="
                  margin-top: 10px;
                  border-color: var(--success-color, #0a7f5a);
                  color: var(--success-color, #0a7f5a);
                "
              >
                No security issues found.
              </div>
            `
          : nothing
      }

      ${
        hasCritical
          ? renderFindingGroup(
              "Critical",
              summary.findings.filter((f) => f.severity === "critical"),
              "danger",
            )
          : nothing
      }
      ${
        hasWarn
          ? renderFindingGroup(
              "Warnings",
              summary.findings.filter((f) => f.severity === "warn"),
              "warn",
            )
          : nothing
      }

      ${summary.llmAnalysis ? renderLlmAnalysis(summary.llmAnalysis) : nothing}

      <div class="row" style="margin-top: 14px; gap: 8px;">
        <button class="btn primary" @click=${callbacks.onConfirm}>
          Confirm Import
        </button>
        <button class="btn" @click=${callbacks.onCancel}>
          Cancel
        </button>
      </div>
    </div>
  `;
}

function renderFindingGroup(
  label: string,
  findings: SkillScanFinding[],
  variant: "danger" | "warn",
): TemplateResult {
  if (findings.length === 0) {
    return html`${nothing}`;
  }

  const color =
    variant === "danger" ? "var(--danger-color, #d14343)" : "var(--warning-color, #c9971c)";

  return html`
    <div style="margin-top: 10px;">
      <div style="font-weight: 600; color: ${color};">${label} (${findings.length})</div>
      <div style="margin-top: 6px;">
        ${findings.map((f) => renderFinding(f))}
      </div>
    </div>
  `;
}

function renderFinding(f: SkillScanFinding): TemplateResult {
  const sourceChip =
    f.source === "llm"
      ? html`
          <span class="chip" style="background: var(--accent-color, #6366f1); color: #fff; font-size: 10px"
            >AI</span
          >
        `
      : nothing;

  return html`
    <div class="list-item" style="padding: 6px 0;">
      <div>
        <span style="font-weight: 500;">${f.message}</span>
        ${sourceChip}
      </div>
      <div class="muted" style="font-size: 12px;">
        ${f.file}:${f.line} — ${f.evidence}
      </div>
    </div>
  `;
}

function renderLlmAnalysis(analysis: {
  riskLevel: string;
  reasoning: string;
  findings: SkillScanFinding[];
}): TemplateResult {
  const riskColors: Record<string, string> = {
    safe: "var(--success-color, #0a7f5a)",
    low: "var(--success-color, #0a7f5a)",
    medium: "var(--warning-color, #c9971c)",
    high: "var(--danger-color, #d14343)",
    critical: "var(--danger-color, #d14343)",
  };
  const color = riskColors[analysis.riskLevel] ?? "inherit";

  return html`
    <div style="margin-top: 14px; border-top: 1px solid var(--border-color, #333); padding-top: 12px;">
      <div class="row" style="gap: 8px; align-items: center;">
        <span class="chip" style="background: var(--accent-color, #6366f1); color: #fff; font-size: 10px;">AI Analysis</span>
        <span style="font-weight: 600; color: ${color};">Risk: ${analysis.riskLevel}</span>
      </div>
      <div class="muted" style="margin-top: 6px; white-space: pre-wrap;">${analysis.reasoning}</div>
      ${
        analysis.findings.length > 0
          ? html`
            <div style="margin-top: 8px;">
              ${analysis.findings.map((f) => renderFinding(f))}
            </div>
          `
          : nothing
      }
    </div>
  `;
}
