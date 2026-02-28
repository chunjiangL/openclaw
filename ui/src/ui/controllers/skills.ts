import type { GatewayBrowserClient } from "../gateway.ts";
import type { SkillScanSummary } from "../types.ts";
import type { SkillStatusReport } from "../types.ts";

// ---------------------------------------------------------------------------
// Import flow types
// ---------------------------------------------------------------------------

export type ImportStep = "idle" | "input" | "scanning" | "review" | "confirming" | "done" | "error";

export type ImportState = {
  step: ImportStep;
  mode: "file" | "url";
  fileName: string;
  fileContent: string; // base64
  url: string;
  scanSummary: SkillScanSummary | null;
  tempId: string | null;
  skillName: string;
  llmScan: boolean;
  error: string | null;
};

export function createImportState(): ImportState {
  return {
    step: "idle",
    mode: "file",
    fileName: "",
    fileContent: "",
    url: "",
    scanSummary: null,
    tempId: null,
    skillName: "",
    llmScan: false,
    error: null,
  };
}

// ---------------------------------------------------------------------------
// Skills state
// ---------------------------------------------------------------------------

export type SkillsState = {
  client: GatewayBrowserClient | null;
  connected: boolean;
  skillsLoading: boolean;
  skillsReport: SkillStatusReport | null;
  skillsError: string | null;
  skillsBusyKey: string | null;
  skillEdits: Record<string, string>;
  skillMessages: SkillMessageMap;
  importState: ImportState;
};

export type SkillMessage = {
  kind: "success" | "error";
  message: string;
};

export type SkillMessageMap = Record<string, SkillMessage>;

type LoadSkillsOptions = {
  clearMessages?: boolean;
};

function setSkillMessage(state: SkillsState, key: string, message?: SkillMessage) {
  if (!key.trim()) {
    return;
  }
  const next = { ...state.skillMessages };
  if (message) {
    next[key] = message;
  } else {
    delete next[key];
  }
  state.skillMessages = next;
}

function getErrorMessage(err: unknown) {
  if (err instanceof Error) {
    return err.message;
  }
  return String(err);
}

export async function loadSkills(state: SkillsState, options?: LoadSkillsOptions) {
  if (options?.clearMessages && Object.keys(state.skillMessages).length > 0) {
    state.skillMessages = {};
  }
  if (!state.client || !state.connected) {
    return;
  }
  if (state.skillsLoading) {
    return;
  }
  state.skillsLoading = true;
  state.skillsError = null;
  try {
    const res = await state.client.request<SkillStatusReport | undefined>("skills.status", {});
    if (res) {
      state.skillsReport = res;
    }
  } catch (err) {
    state.skillsError = getErrorMessage(err);
  } finally {
    state.skillsLoading = false;
  }
}

export function updateSkillEdit(state: SkillsState, skillKey: string, value: string) {
  state.skillEdits = { ...state.skillEdits, [skillKey]: value };
}

export async function updateSkillEnabled(state: SkillsState, skillKey: string, enabled: boolean) {
  if (!state.client || !state.connected) {
    return;
  }
  state.skillsBusyKey = skillKey;
  state.skillsError = null;
  try {
    await state.client.request("skills.update", { skillKey, enabled });
    await loadSkills(state);
    setSkillMessage(state, skillKey, {
      kind: "success",
      message: enabled ? "Skill enabled" : "Skill disabled",
    });
  } catch (err) {
    const message = getErrorMessage(err);
    state.skillsError = message;
    setSkillMessage(state, skillKey, {
      kind: "error",
      message,
    });
  } finally {
    state.skillsBusyKey = null;
  }
}

export async function saveSkillApiKey(state: SkillsState, skillKey: string) {
  if (!state.client || !state.connected) {
    return;
  }
  state.skillsBusyKey = skillKey;
  state.skillsError = null;
  try {
    const apiKey = state.skillEdits[skillKey] ?? "";
    await state.client.request("skills.update", { skillKey, apiKey });
    await loadSkills(state);
    setSkillMessage(state, skillKey, {
      kind: "success",
      message: "API key saved",
    });
  } catch (err) {
    const message = getErrorMessage(err);
    state.skillsError = message;
    setSkillMessage(state, skillKey, {
      kind: "error",
      message,
    });
  } finally {
    state.skillsBusyKey = null;
  }
}

export async function installSkill(
  state: SkillsState,
  skillKey: string,
  name: string,
  installId: string,
) {
  if (!state.client || !state.connected) {
    return;
  }
  state.skillsBusyKey = skillKey;
  state.skillsError = null;
  try {
    const result = await state.client.request<{ message?: string }>("skills.install", {
      name,
      installId,
      timeoutMs: 120000,
    });
    await loadSkills(state);
    setSkillMessage(state, skillKey, {
      kind: "success",
      message: result?.message ?? "Installed",
    });
  } catch (err) {
    const message = getErrorMessage(err);
    state.skillsError = message;
    setSkillMessage(state, skillKey, {
      kind: "error",
      message,
    });
  } finally {
    state.skillsBusyKey = null;
  }
}

// ---------------------------------------------------------------------------
// Import flow controllers
// ---------------------------------------------------------------------------

export function toggleImportPanel(state: SkillsState) {
  if (state.importState.step === "idle") {
    state.importState = { ...createImportState(), step: "input" };
  } else {
    state.importState = createImportState();
  }
}

export function updateImportMode(state: SkillsState, mode: "file" | "url") {
  state.importState = { ...state.importState, mode };
}

export function updateImportUrl(state: SkillsState, url: string) {
  state.importState = { ...state.importState, url };
}

export function updateImportLlmScan(state: SkillsState, llmScan: boolean) {
  state.importState = { ...state.importState, llmScan };
}

export function updateImportFile(state: SkillsState, fileName: string, fileContent: string) {
  state.importState = { ...state.importState, fileName, fileContent };
}

export async function submitImportScan(state: SkillsState) {
  if (!state.client || !state.connected) {
    return;
  }

  const imp = state.importState;
  state.importState = { ...imp, step: "scanning", error: null };

  try {
    type ScanResult = { tempId: string; skillName: string; scanSummary: SkillScanSummary };
    const params: Record<string, unknown> = {
      mode: imp.mode,
      llmScan: imp.llmScan,
    };
    if (imp.mode === "file") {
      params.fileContent = imp.fileContent;
      params.fileName = imp.fileName;
    } else {
      params.url = imp.url;
    }
    const result = await state.client.request<ScanResult>("skills.import", params);
    if (result) {
      state.importState = {
        ...state.importState,
        step: "review",
        scanSummary: result.scanSummary,
        tempId: result.tempId,
        skillName: result.skillName,
      };
    }
  } catch (err) {
    state.importState = {
      ...state.importState,
      step: "error",
      error: getErrorMessage(err),
    };
  }
}

export async function confirmImport(state: SkillsState) {
  if (!state.client || !state.connected) {
    return;
  }

  const imp = state.importState;
  if (!imp.tempId) {
    return;
  }

  state.importState = { ...imp, step: "confirming" };

  try {
    await state.client.request("skills.import", {
      mode: imp.mode,
      confirm: true,
      tempId: imp.tempId,
      skillName: imp.skillName,
    });
    state.importState = { ...state.importState, step: "done" };
    await loadSkills(state, { clearMessages: true });
  } catch (err) {
    state.importState = {
      ...state.importState,
      step: "error",
      error: getErrorMessage(err),
    };
  }
}

export function cancelImport(state: SkillsState) {
  state.importState = createImportState();
}
