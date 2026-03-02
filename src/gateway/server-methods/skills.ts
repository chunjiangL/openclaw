import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { OpenClawConfig } from "../../config/config.js";
import type { GatewayRequestHandlers } from "./types.js";
import {
  listAgentIds,
  resolveAgentWorkspaceDir,
  resolveDefaultAgentId,
} from "../../agents/agent-scope.js";
import { installSkill } from "../../agents/skills-install.js";
import { buildWorkspaceSkillStatus } from "../../agents/skills-status.js";
import { loadWorkspaceSkillEntries, type SkillEntry } from "../../agents/skills.js";
import { loadConfig, writeConfigFile } from "../../config/config.js";
import { extractArchive, resolveArchiveKind, resolvePackedRootDir } from "../../infra/archive.js";
import { fetchWithSsrFGuard } from "../../infra/net/fetch-guard.js";
import { getRemoteSkillEligibility } from "../../infra/skills-remote.js";
import { normalizeAgentId } from "../../routing/session-key.js";
import { createLlmScanProvider } from "../../security/skill-scanner-llm-provider.js";
import { scanDirectoryWithSummary } from "../../security/skill-scanner.js";
import { CONFIG_DIR, ensureDir } from "../../utils.js";
import { normalizeSecretInput } from "../../utils/normalize-secret-input.js";
import {
  ErrorCodes,
  errorShape,
  formatValidationErrors,
  validateSkillsBinsParams,
  validateSkillsImportParams,
  validateSkillsInstallParams,
  validateSkillsScanParams,
  validateSkillsStatusParams,
  validateSkillsUpdateParams,
} from "../protocol/index.js";

// ---------------------------------------------------------------------------
// Temp directory store for two-step import flow (scan → confirm)
// ---------------------------------------------------------------------------

type TempImportEntry = {
  tempDir: string;
  skillDir: string; // resolved skill root inside tempDir
  skillName: string;
  createdAt: number;
};

const TEMP_TTL_MS = 5 * 60 * 1000; // 5 minutes
const tempImports = new Map<string, TempImportEntry>();

function cleanupExpiredTempImports(): void {
  const now = Date.now();
  for (const [id, entry] of tempImports) {
    if (now - entry.createdAt > TEMP_TTL_MS) {
      tempImports.delete(id);
      fs.rm(entry.tempDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

/** Convert a GitHub repo URL to a tarball download URL. */
function resolveGitHubTarballUrl(raw: string): string | null {
  // https://github.com/owner/repo  → https://api.github.com/repos/owner/repo/tarball
  // https://github.com/owner/repo/tree/branch → ...tarball/branch
  const m = raw.match(
    /^https?:\/\/github\.com\/([^/]+)\/([^/]+?)(?:\.git)?(?:\/tree\/(.+?))?(?:\/)?$/,
  );
  if (!m) {
    return null;
  }
  const [, owner, repo, branch] = m;
  const suffix = branch ? `/${branch}` : "";
  return `https://api.github.com/repos/${owner}/${repo}/tarball${suffix}`;
}

/** Derive a skill name from a SKILL.md frontmatter or directory name. */
async function deriveSkillName(skillDir: string, fallback: string): Promise<string> {
  try {
    const md = await fs.readFile(path.join(skillDir, "SKILL.md"), "utf-8");
    const match = md.match(/^---\s*\n[\s\S]*?^name:\s*(.+?)\s*$/m);
    if (match?.[1]) {
      return match[1].replace(/[^a-zA-Z0-9_-]/g, "-").toLowerCase();
    }
  } catch {
    // fallback
  }
  return fallback.replace(/[^a-zA-Z0-9_-]/g, "-").toLowerCase();
}

function listWorkspaceDirs(cfg: OpenClawConfig): string[] {
  const dirs = new Set<string>();
  const list = cfg.agents?.list;
  if (Array.isArray(list)) {
    for (const entry of list) {
      if (entry && typeof entry === "object" && typeof entry.id === "string") {
        dirs.add(resolveAgentWorkspaceDir(cfg, entry.id));
      }
    }
  }
  dirs.add(resolveAgentWorkspaceDir(cfg, resolveDefaultAgentId(cfg)));
  return [...dirs];
}

function collectSkillBins(entries: SkillEntry[]): string[] {
  const bins = new Set<string>();
  for (const entry of entries) {
    const required = entry.metadata?.requires?.bins ?? [];
    const anyBins = entry.metadata?.requires?.anyBins ?? [];
    const install = entry.metadata?.install ?? [];
    for (const bin of required) {
      const trimmed = bin.trim();
      if (trimmed) {
        bins.add(trimmed);
      }
    }
    for (const bin of anyBins) {
      const trimmed = bin.trim();
      if (trimmed) {
        bins.add(trimmed);
      }
    }
    for (const spec of install) {
      const specBins = spec?.bins ?? [];
      for (const bin of specBins) {
        const trimmed = String(bin).trim();
        if (trimmed) {
          bins.add(trimmed);
        }
      }
    }
  }
  return [...bins].toSorted();
}

export const skillsHandlers: GatewayRequestHandlers = {
  "skills.status": ({ params, respond }) => {
    if (!validateSkillsStatusParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid skills.status params: ${formatValidationErrors(validateSkillsStatusParams.errors)}`,
        ),
      );
      return;
    }
    const cfg = loadConfig();
    const agentIdRaw = typeof params?.agentId === "string" ? params.agentId.trim() : "";
    const agentId = agentIdRaw ? normalizeAgentId(agentIdRaw) : resolveDefaultAgentId(cfg);
    if (agentIdRaw) {
      const knownAgents = listAgentIds(cfg);
      if (!knownAgents.includes(agentId)) {
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.INVALID_REQUEST, `unknown agent id "${agentIdRaw}"`),
        );
        return;
      }
    }
    const workspaceDir = resolveAgentWorkspaceDir(cfg, agentId);
    const report = buildWorkspaceSkillStatus(workspaceDir, {
      config: cfg,
      eligibility: { remote: getRemoteSkillEligibility() },
    });
    respond(true, report, undefined);
  },
  "skills.bins": ({ params, respond }) => {
    if (!validateSkillsBinsParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid skills.bins params: ${formatValidationErrors(validateSkillsBinsParams.errors)}`,
        ),
      );
      return;
    }
    const cfg = loadConfig();
    const workspaceDirs = listWorkspaceDirs(cfg);
    const bins = new Set<string>();
    for (const workspaceDir of workspaceDirs) {
      const entries = loadWorkspaceSkillEntries(workspaceDir, { config: cfg });
      for (const bin of collectSkillBins(entries)) {
        bins.add(bin);
      }
    }
    respond(true, { bins: [...bins].toSorted() }, undefined);
  },
  "skills.install": async ({ params, respond }) => {
    if (!validateSkillsInstallParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid skills.install params: ${formatValidationErrors(validateSkillsInstallParams.errors)}`,
        ),
      );
      return;
    }
    const p = params as {
      name: string;
      installId: string;
      timeoutMs?: number;
    };
    const cfg = loadConfig();
    const workspaceDirRaw = resolveAgentWorkspaceDir(cfg, resolveDefaultAgentId(cfg));
    const result = await installSkill({
      workspaceDir: workspaceDirRaw,
      skillName: p.name,
      installId: p.installId,
      timeoutMs: p.timeoutMs,
      config: cfg,
    });
    respond(
      result.ok,
      result,
      result.ok ? undefined : errorShape(ErrorCodes.UNAVAILABLE, result.message),
    );
  },
  "skills.update": async ({ params, respond }) => {
    if (!validateSkillsUpdateParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid skills.update params: ${formatValidationErrors(validateSkillsUpdateParams.errors)}`,
        ),
      );
      return;
    }
    const p = params as {
      skillKey: string;
      enabled?: boolean;
      apiKey?: string;
      env?: Record<string, string>;
    };
    const cfg = loadConfig();
    const skills = cfg.skills ? { ...cfg.skills } : {};
    const entries = skills.entries ? { ...skills.entries } : {};
    const current = entries[p.skillKey] ? { ...entries[p.skillKey] } : {};
    if (typeof p.enabled === "boolean") {
      current.enabled = p.enabled;
    }
    if (typeof p.apiKey === "string") {
      const trimmed = normalizeSecretInput(p.apiKey);
      if (trimmed) {
        current.apiKey = trimmed;
      } else {
        delete current.apiKey;
      }
    }
    if (p.env && typeof p.env === "object") {
      const nextEnv = current.env ? { ...current.env } : {};
      for (const [key, value] of Object.entries(p.env)) {
        const trimmedKey = key.trim();
        if (!trimmedKey) {
          continue;
        }
        const trimmedVal = value.trim();
        if (!trimmedVal) {
          delete nextEnv[trimmedKey];
        } else {
          nextEnv[trimmedKey] = trimmedVal;
        }
      }
      current.env = nextEnv;
    }
    entries[p.skillKey] = current;
    skills.entries = entries;
    const nextConfig: OpenClawConfig = {
      ...cfg,
      skills,
    };
    await writeConfigFile(nextConfig);
    respond(true, { ok: true, skillKey: p.skillKey, config: current }, undefined);
  },

  // -------------------------------------------------------------------------
  // skills.import — two-step import flow: scan → confirm
  // -------------------------------------------------------------------------
  "skills.import": async ({ params, respond }) => {
    if (!validateSkillsImportParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid skills.import params: ${formatValidationErrors(validateSkillsImportParams.errors)}`,
        ),
      );
      return;
    }

    const p = params as {
      mode: "file" | "url";
      fileContent?: string;
      fileName?: string;
      url?: string;
      skillName?: string;
      llmScan?: boolean;
      confirm?: boolean;
      tempId?: string;
    };

    cleanupExpiredTempImports();

    // --- Step 2: Confirm a previously scanned import ---
    if (p.confirm && p.tempId) {
      const entry = tempImports.get(p.tempId);
      if (!entry) {
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.NOT_FOUND, "import session expired or not found"),
        );
        return;
      }
      tempImports.delete(p.tempId);

      const finalName = p.skillName || entry.skillName;
      const destDir = path.join(CONFIG_DIR, "skills", finalName);

      // Check for existing skill with same name
      try {
        await fs.access(destDir);
        // Directory exists — remove it to overwrite
        await fs.rm(destDir, { recursive: true, force: true });
      } catch {
        // does not exist, good
      }

      try {
        await ensureDir(path.dirname(destDir));
        await fs.cp(entry.skillDir, destDir, { recursive: true });
      } catch (err) {
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.INTERNAL, `failed to copy skill: ${String(err)}`),
        );
        return;
      } finally {
        fs.rm(entry.tempDir, { recursive: true, force: true }).catch(() => {});
      }

      respond(true, { ok: true, skillName: finalName, destDir }, undefined);
      return;
    }

    // --- Step 1: Download/decode → extract → scan ---
    const tempId = crypto.randomUUID();
    const tempDir = path.join(os.tmpdir(), `openclaw-import-${tempId}`);
    await ensureDir(tempDir);

    try {
      let skillDir: string;

      if (p.mode === "file") {
        // --- File upload (base64 encoded) ---
        if (!p.fileContent || !p.fileName) {
          respond(
            false,
            undefined,
            errorShape(
              ErrorCodes.INVALID_REQUEST,
              "fileContent and fileName are required for file mode",
            ),
          );
          return;
        }

        const buf = Buffer.from(p.fileContent, "base64");
        const archiveKind = resolveArchiveKind(p.fileName);

        if (archiveKind) {
          // Archive file — extract it
          const archivePath = path.join(tempDir, p.fileName);
          await fs.writeFile(archivePath, buf);
          const extractDir = path.join(tempDir, "extracted");
          await ensureDir(extractDir);
          await extractArchive({
            archivePath,
            destDir: extractDir,
            timeoutMs: 30_000,
            kind: archiveKind,
            limits: {
              maxArchiveBytes: 50 * 1024 * 1024,
              maxEntries: 5000,
              maxExtractedBytes: 100 * 1024 * 1024,
            },
          });
          skillDir = await resolvePackedRootDir(extractDir);
        } else if (p.fileName.endsWith(".md")) {
          // Single SKILL.md file
          skillDir = path.join(tempDir, "skill");
          await ensureDir(skillDir);
          await fs.writeFile(path.join(skillDir, "SKILL.md"), buf);
        } else {
          respond(
            false,
            undefined,
            errorShape(
              ErrorCodes.INVALID_REQUEST,
              "unsupported file type; expected .md, .zip, .tar.gz, or .tgz",
            ),
          );
          return;
        }
      } else {
        // --- URL import ---
        if (!p.url) {
          respond(
            false,
            undefined,
            errorShape(ErrorCodes.INVALID_REQUEST, "url is required for url mode"),
          );
          return;
        }

        let downloadUrl = p.url;
        const ghTarball = resolveGitHubTarballUrl(p.url);
        if (ghTarball) {
          downloadUrl = ghTarball;
        }

        const { response, release } = await fetchWithSsrFGuard({
          url: downloadUrl,
          timeoutMs: 30_000,
          auditContext: "skills.import",
        });

        try {
          if (!response.ok) {
            respond(
              false,
              undefined,
              errorShape(ErrorCodes.UNAVAILABLE, `download failed (${response.status})`),
            );
            return;
          }

          const contentType = response.headers.get("content-type") ?? "";
          const arrayBuf = await response.arrayBuffer();
          const buf = Buffer.from(arrayBuf);

          const isArchive =
            contentType.includes("gzip") ||
            contentType.includes("tar") ||
            contentType.includes("zip") ||
            contentType.includes("octet-stream") ||
            ghTarball != null;

          if (isArchive) {
            const ext = ghTarball ? ".tar.gz" : contentType.includes("zip") ? ".zip" : ".tar.gz";
            const archivePath = path.join(tempDir, `download${ext}`);
            await fs.writeFile(archivePath, buf);
            const extractDir = path.join(tempDir, "extracted");
            await ensureDir(extractDir);
            await extractArchive({
              archivePath,
              destDir: extractDir,
              timeoutMs: 30_000,
              limits: {
                maxArchiveBytes: 50 * 1024 * 1024,
                maxEntries: 5000,
                maxExtractedBytes: 100 * 1024 * 1024,
              },
            });
            skillDir = await resolvePackedRootDir(extractDir);
          } else {
            // Assume it's a raw SKILL.md file
            skillDir = path.join(tempDir, "skill");
            await ensureDir(skillDir);
            await fs.writeFile(path.join(skillDir, "SKILL.md"), buf);
          }
        } finally {
          await release();
        }
      }

      // Verify SKILL.md exists
      try {
        await fs.access(path.join(skillDir, "SKILL.md"));
      } catch {
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.INVALID_REQUEST, "no SKILL.md found in the imported content"),
        );
        fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
        return;
      }

      // Derive skill name
      const baseName = p.skillName || path.basename(skillDir);
      const skillName = await deriveSkillName(skillDir, baseName);

      // Run security scan
      const cfg = loadConfig();
      const llmProvider = p.llmScan ? createLlmScanProvider(cfg, { force: true }) : undefined;
      const scanSummary = await scanDirectoryWithSummary(skillDir, {
        llmProvider: llmProvider ?? undefined,
      });

      // Store temp entry for confirm step
      tempImports.set(tempId, {
        tempDir,
        skillDir,
        skillName,
        createdAt: Date.now(),
      });

      respond(
        true,
        {
          tempId,
          skillName,
          scanSummary,
        },
        undefined,
      );
    } catch (err) {
      fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
      respond(false, undefined, errorShape(ErrorCodes.INTERNAL, `import failed: ${String(err)}`));
    }
  },

  // -------------------------------------------------------------------------
  // skills.scan — scan an existing installed skill
  // -------------------------------------------------------------------------
  "skills.scan": async ({ params, respond }) => {
    if (!validateSkillsScanParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid skills.scan params: ${formatValidationErrors(validateSkillsScanParams.errors)}`,
        ),
      );
      return;
    }

    const p = params as { skillKey: string; llmScan?: boolean };
    const cfg = loadConfig();

    // Find the skill directory by loading all workspace entries
    const workspaceDirs = listWorkspaceDirs(cfg);
    let skillDir: string | undefined;

    for (const wsDir of workspaceDirs) {
      const entries = loadWorkspaceSkillEntries(wsDir, { config: cfg });
      const match = entries.find((e) => e.key === p.skillKey);
      if (match) {
        skillDir = path.resolve(match.skill.baseDir);
        break;
      }
    }

    if (!skillDir) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.NOT_FOUND, `skill "${p.skillKey}" not found`),
      );
      return;
    }

    try {
      const llmProvider = p.llmScan ? createLlmScanProvider(cfg, { force: true }) : undefined;
      const scanSummary = await scanDirectoryWithSummary(skillDir, {
        llmProvider: llmProvider ?? undefined,
      });
      respond(true, { skillKey: p.skillKey, scanSummary }, undefined);
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.INTERNAL, `scan failed: ${String(err)}`));
    }
  },
};
