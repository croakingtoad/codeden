import {
  type Automation,
  type AutomationAction,
  type AutomationTrigger,
  defaultSettings,
  FactoryLimits,
  HOME_RUNNER_ID,
  type Project,
  type ProviderInfo,
  type RunnerConnectionStatus,
  type RunnerRecord,
  type ScheduledRun,
} from "@codeden/contracts";
import { ago, ahead } from "./helpers";

const limits = FactoryLimits.parse({});

function project(
  p: Pick<Project, "id" | "name" | "slug" | "path"> & Partial<Project>,
  repo?: string,
): Project {
  const base = {
    isGitRepo: true,
    defaultBranch: "main",
    defaultProvider: null,
    defaultModel: null,
    defaultEffort: null,
    autonomy: null,
    autonomyMode: "assisted" as const,
    visionPath: ".codeden/VISION.md",
    factoryLimits: limits,
    killSwitch: false,
    timezone: null,
    agentCiEnv: true,
    execution: { backend: "local" as const },
    pinned: false,
    sortOrder: 0,
    createdAt: ago(60 * 24 * 12),
    updatedAt: ago(30),
    archivedAt: null,
    ...p,
  };
  if (!repo) return { ...base, kind: "local", tracker: null };
  const [owner = "", name = ""] = repo.split("/");
  return {
    ...base,
    kind: "github",
    tracker: { kind: "github" },
    github: {
      owner,
      repo: name,
      remoteUrl: `https://github.com/${repo}.git`,
      defaultBranch: "main",
    },
  };
}

export const projects: Project[] = [
  project(
    {
      id: "p-storefront",
      name: "Storefront",
      slug: "storefront",
      path: "C:\\Code\\storefront",
      sortOrder: 0,
      autonomyMode: "dark_factory",
      factoryLimits: {
        ...limits,
        maxConcurrentSessions: 3,
        maxMergesPerDay: 6,
        dailyBudget: { usd: 25 },
        protectedPaths: ["src/payments/**", "migrations/**", "infra/**"],
      },
    },
    "hearth-co/storefront",
  ),
  project(
    {
      id: "p-billing",
      name: "Billing API",
      slug: "billing-api",
      path: "C:\\Code\\billing-api",
      sortOrder: 1,
    },
    "hearth-co/billing-api",
  ),
  project({
    id: "p-notes",
    name: "notes-cli",
    slug: "notes-cli",
    path: "C:\\Code\\notes-cli",
    autonomyMode: "manual",
    sortOrder: 2,
  }),
];

function automation(
  id: string,
  projectId: string,
  name: string,
  description: string,
  trigger: AutomationTrigger,
  enabled: boolean,
  action: AutomationAction = { type: "start_session", prompt: `Run the ${name} template.` },
): Automation {
  return {
    id,
    name,
    description,
    enabled,
    source: id === "a-sf-refactor-sweep" ? "project_file" : "database",
    templateId: id.replace(/^a-\w+-/, ""),
    trigger,
    action,
    target: { type: "project", projectId },
    guards: {
      overlapPolicy: "skip-if-running",
      maxConcurrent: 1,
      maxPerDay: null,
      quietHours: null,
      catchUpMissed: false,
    },
    createdAt: ago(60 * 24 * 10),
    updatedAt: ago(60 * 24),
  };
}

const cron = (expression: string): AutomationTrigger => ({ type: "cron", expression });
const on = (event: Extract<AutomationTrigger, { type: "event" }>["event"]): AutomationTrigger => ({
  type: "event",
  event,
});

export const automations: Automation[] = [
  automation(
    "a-sf-security-audit",
    "p-storefront",
    "Security audit",
    "OWASP-focused review of new code",
    cron("0 9 * * 1"),
    true,
  ),
  automation(
    "a-sf-dependency-updates",
    "p-storefront",
    "Dependency updates",
    "Patch and minor bumps with tests",
    cron("0 6 * * *"),
    true,
  ),
  automation(
    "a-sf-ui-review",
    "p-storefront",
    "UI review",
    "Screenshots and accessibility pass on UI PRs",
    on("pr.opened"),
    true,
  ),
  automation(
    "a-sf-issue-triage",
    "p-storefront",
    "Issue triage",
    "Classify and label new issues",
    on("issue.opened"),
    true,
    { type: "triage" },
  ),
  automation(
    "a-sf-test-coverage",
    "p-storefront",
    "Test coverage gaps",
    "Find untested paths and add tests",
    cron("0 14 * * 3"),
    false,
  ),
  automation(
    "a-sf-refactor-sweep",
    "p-storefront",
    "Refactor sweep",
    "Small, safe cleanups in hot files",
    cron("0 3 * * 6"),
    false,
  ),
  automation(
    "a-sf-stale-prs",
    "p-storefront",
    "Stale PR follow-up",
    "Nudge or close PRs idle for 7 days",
    cron("0 10 * * *"),
    false,
  ),
  automation(
    "a-bl-security-audit",
    "p-billing",
    "Security audit",
    "OWASP-focused review of new code",
    cron("0 9 * * 1"),
    true,
  ),
  automation(
    "a-bl-issue-triage",
    "p-billing",
    "Issue triage",
    "Classify and label new issues",
    on("issue.opened"),
    false,
    { type: "triage" },
  ),
  automation(
    "a-nt-dependency-updates",
    "p-notes",
    "Dependency updates",
    "Patch and minor bumps with tests",
    cron("0 6 * * 1"),
    false,
  ),
];

export const scheduled: ScheduledRun[] = [
  {
    automationId: "a-sf-dependency-updates",
    projectId: "p-storefront",
    name: "Dependency updates",
    workKey: "automation:dependency-updates",
    at: ahead(38),
    skipped: false,
  },
  {
    automationId: "a-sf-stale-prs",
    projectId: "p-storefront",
    name: "Stale PR follow-up",
    workKey: "automation:stale-prs",
    at: ahead(150),
    skipped: true,
  },
  {
    automationId: "a-sf-security-audit",
    projectId: "p-storefront",
    name: "Security audit",
    workKey: "automation:security-audit",
    at: ahead(60 * 19),
    skipped: false,
  },
  {
    automationId: "a-bl-security-audit",
    projectId: "p-billing",
    name: "Security audit",
    workKey: "automation:security-audit",
    at: ahead(60 * 19 + 5),
    skipped: false,
  },
];

const caps = {
  resume: true,
  steer: true,
  interrupt: true,
  approvals: true,
  userQuestions: true,
  subagents: true,
  rollback: false,
  fork: true,
  images: true,
  planMode: true,
  reasoningEffort: true,
  mcp: true,
  skills: true,
  readOnly: true,
  compact: true,
};

export const providers: ProviderInfo[] = [
  {
    id: "claude",
    displayName: "Claude Code",
    capabilities: {
      ...caps,
      liveAutonomy: true,
      mcpStatus: true,
      hookRuns: true,
      systemPrompt: true,
    },
    models: [
      {
        id: "opus",
        label: "Opus",
        description: "Most capable for complex work",
        efforts: ["low", "medium", "high", "xhigh", "max"],
        defaultEffort: "high",
        isDefault: true,
        contextWindow: 200_000,
      },
      {
        id: "sonnet",
        label: "Sonnet",
        description: "Fast and capable for everyday tasks",
        efforts: ["low", "medium", "high"],
        defaultEffort: "medium",
        contextWindow: 200_000,
      },
      {
        id: "haiku",
        label: "Haiku",
        description: "Fastest, for quick answers",
        efforts: [],
        contextWindow: 200_000,
      },
    ],
  },
  {
    id: "codex",
    displayName: "Codex",
    capabilities: {
      ...caps,
      systemPrompt: true,
      mcpStatus: true,
      subagents: false,
      userQuestions: false,
      planMode: false,
      skills: true,
      liveAutonomy: false,
      vendorHistory: true,
    },
    // What a Codex install reports once discovered: every model takes low to max, each with
    // its own default effort, and exactly one is the default model.
    models: [
      {
        id: "gpt-6.1-sol",
        label: "gpt-6.1-sol",
        description: "Flagship model for agentic coding",
        efforts: ["low", "medium", "high", "xhigh", "max"],
        defaultEffort: "medium",
        isDefault: true,
        contextWindow: 400_000,
      },
      {
        id: "gpt-6.1-sol-mini",
        label: "gpt-6.1-sol-mini",
        description: "Faster and cheaper Sol",
        efforts: ["low", "medium", "high", "xhigh", "max"],
        defaultEffort: "low",
        contextWindow: 400_000,
      },
      {
        id: "gpt-6-astra",
        label: "gpt-6-astra",
        description: "Long-running, project-scale work",
        efforts: ["low", "medium", "high", "xhigh", "max"],
        defaultEffort: "high",
        contextWindow: 400_000,
      },
      {
        id: "gpt-6-astra-mini",
        label: "gpt-6-astra-mini",
        description: "Smaller Astra for routine changes",
        efforts: ["low", "medium", "high", "xhigh", "max"],
        defaultEffort: "medium",
        contextWindow: 272_000,
      },
      {
        id: "gpt-6-nova",
        label: "gpt-6-nova",
        description: "General reasoning across domains",
        efforts: ["low", "medium", "high", "xhigh", "max"],
        defaultEffort: "medium",
        contextWindow: 272_000,
      },
      {
        id: "gpt-5.6-luna",
        label: "gpt-5.6-luna",
        description: "Previous generation",
        efforts: ["low", "medium", "high", "xhigh", "max"],
        defaultEffort: "medium",
        contextWindow: 272_000,
      },
      {
        id: "gpt-5.6-luna-mini",
        label: "gpt-5.6-luna-mini",
        description: "Previous generation, smaller",
        efforts: ["low", "medium", "high", "xhigh", "max"],
        defaultEffort: "low",
        contextWindow: 272_000,
      },
      {
        id: "gpt-5.5-terra",
        label: "gpt-5.5-terra",
        description: "Older model, kept for compatibility",
        efforts: ["low", "medium", "high", "xhigh", "max"],
        defaultEffort: "high",
        contextWindow: 200_000,
      },
    ],
  },
  {
    id: "opencode",
    displayName: "OpenCode",
    capabilities: {
      ...caps,
      planMode: false,
      skills: false,
      liveAutonomy: true,
    },
    // OpenCode lists the models of every provider it is connected to, as `<provider>/<model>`;
    // the description names the provider. Efforts are each model's own variants.
    models: [
      {
        id: "anthropic/claude-opus-5-5",
        label: "Claude Opus 5.5",
        description: "Anthropic",
        efforts: ["low", "medium", "high", "xhigh", "max"],
        isDefault: true,
        contextWindow: 1_000_000,
      },
      {
        id: "openai/gpt-6.1-sol",
        label: "GPT-6.1 Sol",
        description: "OpenAI",
        efforts: ["low", "medium", "high", "xhigh"],
        contextWindow: 400_000,
      },
      {
        id: "deepseek/deepseek-v4.1",
        label: "DeepSeek V4.1",
        description: "DeepSeek",
        efforts: ["low", "high", "max"],
        contextWindow: 1_000_000,
      },
      {
        id: "zai/glm-5.3",
        label: "GLM-5.3",
        description: "Z.AI",
        efforts: [],
        contextWindow: 200_000,
      },
      {
        id: "ollama/qwen3.8:27b",
        label: "qwen3.8:27b",
        description: "Ollama (local)",
        efforts: [],
        contextWindow: 262_144,
      },
      {
        id: "opencode/iceman-free",
        label: "Iceman Free",
        description: "OpenCode",
        efforts: [],
        contextWindow: 262_144,
      },
    ],
  },
  {
    id: "cursor",
    displayName: "Cursor",
    capabilities: {
      ...caps,
      // ACP has no compaction request: only the agent's own compaction runs.
      compact: false,
      steer: false,
      rollback: false,
      fork: false,
      reasoningEffort: false,
      skills: false,
      liveAutonomy: true,
    },
    // Cursor lists the models of the user's plan; efforts are separate model ids.
    models: [
      {
        id: "default",
        label: "Default",
        description: "The model selected in Cursor's CLI (Cursor's own default)",
        efforts: [],
        isDefault: true,
      },
      { id: "auto", label: "Auto", efforts: [] },
      { id: "composer-2", label: "Composer 2", efforts: [] },
      { id: "gpt-6.1-sol-high", label: "GPT-6.1 Sol High", efforts: [] },
    ],
  },
  {
    id: "gemini",
    displayName: "Gemini CLI",
    capabilities: {
      ...caps,
      compact: false,
      steer: false,
      userQuestions: false,
      subagents: false,
      rollback: false,
      fork: false,
      reasoningEffort: false,
      skills: false,
      liveAutonomy: true,
    },
    // What a Gemini CLI session lists; before one has, Default and Gemini CLI's aliases.
    models: [
      {
        id: "default",
        label: "Default",
        description: "The model selected in Gemini CLI (its own setting)",
        efforts: [],
        isDefault: true,
      },
      {
        id: "auto",
        label: "Auto",
        description: "Gemini CLI picks a Pro or Flash model",
        efforts: [],
      },
      { id: "gemini-3-pro-preview", label: "Gemini 3 Pro Preview", efforts: [] },
      { id: "gemini-2.5-flash", label: "Gemini 2.5 Flash", efforts: [] },
    ],
  },
];

export const runner: RunnerConnectionStatus = {
  state: "connected",
  runnerId: "runner-local",
  version: "0.1.0",
  providers,
  lastError: null,
};

/** The runners list: only the home runner, as on a machine without sandboxes. */
export const runners: RunnerRecord[] = [
  {
    id: HOME_RUNNER_ID,
    backend: "local",
    home: true,
    runnerId: "runner-local",
    sandboxRef: null,
    projectId: null,
    sessionId: null,
    state: "connected",
    version: "0.1.0",
    imageVersion: null,
    createdAt: "2026-11-01T08:00:00.000Z",
    lastSeenAt: "2026-11-01T08:00:00.000Z",
    lastError: null,
  },
];

export const settings = (() => {
  const s = defaultSettings();
  s.voice.readAloud.enabled = true;
  s.voice.readAloud.onlyWhenUnfocused = true;
  s.notifications.browser = true;
  return s;
})();
