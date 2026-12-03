import type { ItsaplanAccount, ItsaplanAgent, ItsaplanRunnerStatus } from "@codeden/contracts";
import { useMutation } from "@tanstack/react-query";
import { Bot, CircleAlert, KeyRound, ListChecks, TriangleAlert, User } from "lucide-react";
import { useId, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useClient } from "@/lib/api";
import { ago } from "@/lib/format";
import {
  canListAgents,
  defaultTeamId,
  describeItsaplanError,
  type ItsaplanErrorView,
} from "@/lib/itsaplan-integration";
import { useSnapshotData } from "@/lib/queries";
import { cn } from "@/lib/utils";
import { SettingRow, useSettings } from "./settings-ui";

/** One failure, with a title that says which kind it is. */
export function ErrorNotice({
  error,
  className,
}: {
  error: ItsaplanErrorView;
  className?: string;
}) {
  return (
    <div
      role="alert"
      data-error-code={error.code}
      className={cn(
        "flex gap-2 rounded-lg border border-destructive/40 bg-destructive/5 px-3 py-2 text-xs",
        className,
      )}
    >
      <CircleAlert className="mt-0.5 size-3.5 shrink-0 text-destructive" />
      <div className="min-w-0">
        <div className="font-medium text-destructive">{error.title}</div>
        <div className="mt-0.5 text-muted-foreground">{error.detail}</div>
      </div>
    </div>
  );
}

/**
 * The runner claim loop stopped because itsaplan sends the agent's runs to an endpoint URL
 * (FR-R1, the claim's 409): say so, that nothing is being claimed meanwhile, and how to fix it.
 */
export function RunnerEndpointNotice({ runner }: { runner: ItsaplanRunnerStatus }) {
  return (
    <div
      role="status"
      data-testid="itsaplan-runner-endpoint-url"
      className="flex gap-2 rounded-lg border border-status-waiting/40 bg-status-waiting/[0.06] px-3 py-2.5 text-xs"
    >
      <TriangleAlert className="mt-0.5 size-3.5 shrink-0 text-status-waiting" />
      <div className="grid min-w-0 gap-1.5">
        <div className="font-medium text-foreground">
          CodeDen is not picking up this agent's runs
        </div>
        <p className="text-muted-foreground">
          The itsaplan agent CodeDen works as has an endpoint URL, so itsaplan sends its runs to
          that URL instead of letting CodeDen claim them
          {runner.since && <> (since {ago(runner.since)})</>}. Until this is fixed, runs assigned to
          the agent are not claimed or worked on here.
        </p>
        <div className="text-muted-foreground">
          To fix it, do one of these, then save the connection here again so CodeDen tries again:
          <ul className="mt-1 list-disc space-y-0.5 pl-4">
            <li>In itsaplan, remove the endpoint URL from the agent.</li>
            <li>
              Or connect CodeDen as a different agent, one that uses a runner connection: paste that
              agent's key below.
            </li>
          </ul>
        </div>
        {runner.detail && (
          <p className="text-2xs text-muted-foreground">
            itsaplan said: <span className="font-mono">{runner.detail}</span>
          </p>
        )}
      </div>
    </div>
  );
}

/** Who a key belongs to: name, handle, agent or person, and teams with the key's role. */
export function AccountCard({ account }: { account: ItsaplanAccount }) {
  const Icon = account.kind === "agent" ? Bot : User;
  return (
    <div
      className="rounded-lg border border-border bg-background/50 px-3 py-2.5"
      data-testid="itsaplan-account"
    >
      <div className="flex items-center gap-2 text-[13px]">
        <Icon className="size-4 text-muted-foreground" />
        <span className="font-medium">{account.name}</span>
        {account.username && (
          <span className="font-mono text-xs text-muted-foreground">@{account.username}</span>
        )}
        <span className="rounded-md bg-accent px-1.5 py-0.5 text-2xs text-muted-foreground">
          {account.kind === "agent" ? "AI agent" : "Person"}
        </span>
      </div>
      <div className="mt-1.5 text-2xs text-muted-foreground">
        {account.teams.length === 0
          ? "Not in any team."
          : `Teams: ${account.teams.map((t) => `${t.name} (${t.role})`).join(", ")}`}
      </div>
    </div>
  );
}

/**
 * A person's key: pick a team, list its AI agents with that key (never saved), pick one, then
 * paste that agent's own key. `onSave` tests and stores the agent's key.
 */
export function AgentPicker({
  baseUrl,
  managerKey,
  account,
  saving,
  saveError,
  onSave,
}: {
  baseUrl: string;
  managerKey: string;
  account: ItsaplanAccount;
  saving: boolean;
  saveError: ItsaplanErrorView | null;
  onSave: (agent: ItsaplanAgent, agentKey: string) => void;
}) {
  const client = useClient();
  const ids = useId();
  const [teamId, setTeamId] = useState<number | null>(() => defaultTeamId(account));
  const [picked, setPicked] = useState<ItsaplanAgent | null>(null);
  const [agentKey, setAgentKey] = useState("");
  const list = useMutation({
    mutationFn: (id: number) => client.itsaplan.agents({ baseUrl, key: managerKey, teamId: id }),
    onMutate: () => setPicked(null),
  });
  const listError = list.error ? describeItsaplanError(list.error) : null;
  const agents = list.data;
  const keyError = saveError?.field === "agentKey" ? saveError : null;
  const otherSaveError = saveError && saveError.field !== "agentKey" ? saveError : null;

  if (account.teams.length === 0) {
    return (
      <p className="text-2xs text-muted-foreground">
        This person is in no itsaplan team, so there are no agents to pick from.
      </p>
    );
  }
  return (
    <div
      className="space-y-3 rounded-lg border border-border px-3 py-3"
      data-testid="itsaplan-agent-picker"
    >
      <div>
        <div className="text-[13px] font-medium">Pick the agent CodeDen works as</div>
        <p className="mt-0.5 text-2xs text-muted-foreground">
          This key belongs to a person. A team owner's or manager's key can list the team's AI
          agents; it is used for that list only and never saved.
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <label htmlFor={`${ids}-team`} className="text-xs text-muted-foreground">
          Team
        </label>
        <select
          id={`${ids}-team`}
          value={teamId ?? ""}
          onChange={(e) => {
            setTeamId(Number(e.target.value));
            list.reset();
            setPicked(null);
          }}
          className="h-8 rounded-lg border border-border bg-background px-2 text-xs"
        >
          {account.teams.map((t) => (
            <option key={t.id} value={t.id}>
              {t.name} ({t.role}
              {canListAgents(t) ? "" : ", may not list agents"})
            </option>
          ))}
        </select>
        <Button
          size="sm"
          variant="outline"
          disabled={teamId === null || list.isPending}
          onClick={() => teamId !== null && list.mutate(teamId)}
        >
          <ListChecks /> {list.isPending ? "Listing…" : "List agents"}
        </Button>
      </div>
      {listError && <ErrorNotice error={listError} />}
      {agents && agents.length === 0 && (
        <p className="text-2xs text-muted-foreground">
          This team has no AI agents with API keys. Create one in itsaplan, then list again.
        </p>
      )}
      {agents && agents.length > 0 && (
        <fieldset className="space-y-1">
          <legend className="sr-only">AI agents</legend>
          {agents.map((a) => (
            <label
              key={a.userId}
              className={cn(
                "flex cursor-pointer items-center gap-2 rounded-md border px-2.5 py-1.5 text-[13px]",
                picked?.userId === a.userId ? "border-primary bg-accent" : "border-border",
              )}
            >
              <input
                type="radio"
                name={`${ids}-agent`}
                checked={picked?.userId === a.userId}
                onChange={() => setPicked(a)}
              />
              <Bot className="size-3.5 text-muted-foreground" />
              <span>{a.name}</span>
              <span className="font-mono text-xs text-muted-foreground">@{a.username}</span>
            </label>
          ))}
        </fieldset>
      )}
      {picked && (
        <div className="space-y-2">
          <label htmlFor={`${ids}-agent-key`} className="block text-xs">
            @{picked.username}'s API key
          </label>
          <div className="flex items-center gap-2">
            <Input
              id={`${ids}-agent-key`}
              type="password"
              autoComplete="off"
              value={agentKey}
              onChange={(e) => setAgentKey(e.target.value)}
              placeholder="Paste the agent's key from itsaplan"
              aria-invalid={keyError ? true : undefined}
              className="h-8 font-mono text-xs"
            />
            <Button
              size="sm"
              disabled={!agentKey.trim() || saving}
              onClick={() => onSave(picked, agentKey.trim())}
            >
              <KeyRound /> {saving ? "Testing…" : "Test and save"}
            </Button>
          </div>
          {keyError && <ErrorNotice error={keyError} />}
          {otherSaveError && <ErrorNotice error={otherSaveError} />}
          <p className="text-2xs text-muted-foreground">
            Copy it from the agent's page in itsaplan. CodeDen never creates or regenerates itsaplan
            keys.
          </p>
        </div>
      )}
    </div>
  );
}

/**
 * FR-R2: where a run with no issue goes when the agent serves several projects. The PM of the
 * chosen project, or the orchestrator.
 */
export function DefaultProjectRow() {
  const { settings, update } = useSettings();
  const projects = useSnapshotData((s) => s.projects, []).filter(
    (p) => p.archivedAt === null && p.tracker?.kind === "itsaplan",
  );
  if (projects.length < 2) return null;
  const value = settings.integrations.itsaplan.defaultProjectId ?? ORCHESTRATOR;
  return (
    <SettingRow
      label="Runs with no issue"
      help="Where a schedule or manual run that names no issue goes, when your agent serves several projects."
    >
      <Select
        value={value}
        onValueChange={(v) =>
          update({
            integrations: { itsaplan: { defaultProjectId: v === ORCHESTRATOR ? null : v } },
          })
        }
      >
        <SelectTrigger size="sm" className="w-56" aria-label="Runs with no issue">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={ORCHESTRATOR}>The orchestrator</SelectItem>
          {projects.map((p) => (
            <SelectItem key={p.id} value={p.id}>
              The PM of {p.name}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </SettingRow>
  );
}

const ORCHESTRATOR = "orchestrator";
