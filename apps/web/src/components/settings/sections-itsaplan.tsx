import type {
  ItsaplanAccount,
  ItsaplanAgent,
  ItsaplanIntegrationStatus,
  SaveItsaplanRequest,
} from "@codeden/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CheckCircle2, CircleAlert, PlugZap, RefreshCw, Unplug } from "lucide-react";
import { useEffect, useId, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useClient } from "@/lib/api";
import {
  accountLabel,
  baseUrlProblem,
  describeItsaplanError,
  type ItsaplanErrorView,
  keychainLabel,
} from "@/lib/itsaplan-integration";
import { cn } from "@/lib/utils";
import {
  AccountCard,
  AgentPicker,
  DefaultProjectRow,
  ErrorNotice,
  RunnerEndpointNotice,
} from "./itsaplan-parts";
import { SettingRow, SettingsSection } from "./settings-ui";

export const itsaplanStatusKey = ["integrations", "itsaplan"] as const;

/** A tested key, with the URL and key it was tested with (a change to either clears it). */
interface Tested {
  baseUrl: string;
  key: string;
  account: ItsaplanAccount;
}

/**
 * Settings → Integrations → itsaplan (FR-ID1): test a key, pick the agent CodeDen works as and
 * save that agent's key. Keys are never shown back; CodeDen never creates or regenerates them.
 */
export function ItsaplanSettings() {
  const client = useClient();
  const queryClient = useQueryClient();
  const ids = useId();
  const status = useQuery({
    queryKey: itsaplanStatusKey,
    queryFn: () => client.itsaplan.status(),
    // While connected, look again now and then: the claim loop can stop while this page is open.
    refetchInterval: (query) => (query.state.data?.keySet ? 60_000 : false),
  });
  const [baseUrl, setBaseUrl] = useState("");
  const [key, setKey] = useState("");
  const [tested, setTested] = useState<Tested | null>(null);
  const [connectedAs, setConnectedAs] = useState<ItsaplanAccount | null>(null);
  const savedUrl = status.data?.baseUrl ?? null;

  // Start the URL field from the saved URL once it loads.
  useEffect(() => {
    if (savedUrl) setBaseUrl((current) => current || savedUrl);
  }, [savedUrl]);

  const url = baseUrl.trim();
  const urlProblem = baseUrlProblem(baseUrl);
  const current = tested && tested.baseUrl === url && tested.key === key.trim() ? tested : null;

  const setStatus = (next: ItsaplanIntegrationStatus) =>
    queryClient.setQueryData(itsaplanStatusKey, next);

  const test = useMutation({
    mutationFn: (req: { baseUrl: string; key: string }) => client.itsaplan.test(req),
    onSuccess: (account, req) => setTested({ ...req, account }),
    onMutate: () => setTested(null),
  });
  const save = useMutation({
    mutationFn: (req: SaveItsaplanRequest) => client.itsaplan.save(req),
    onSuccess: ({ account, ...next }) => {
      setStatus(next);
      setConnectedAs(account);
      setKey("");
      setTested(null);
      test.reset();
      toast.success(`Connected to itsaplan as ${accountLabel(account)}`, {
        description: `The key is ${keychainLabel(next.keychain)}.`,
      });
    },
  });
  const retest = useMutation({
    mutationFn: () => client.itsaplan.test({}),
    onSuccess: (account) => setConnectedAs(account),
  });
  const disconnect = useMutation({
    mutationFn: () => client.itsaplan.disconnect(),
    onSuccess: (next) => {
      setStatus(next);
      setConnectedAs(null);
      retest.reset();
      toast.success("Disconnected from itsaplan", { description: "The saved key was removed." });
    },
  });

  const testError = test.error ? describeItsaplanError(test.error) : null;
  // Saving the tested key directly reports under the first key; the agent picker's own key under its own.
  const saveError = save.error
    ? describeItsaplanError(save.error, save.variables?.agentUserId ? "agentKey" : "key")
    : null;
  const directSaveError = saveError && !save.variables?.agentUserId ? saveError : null;
  const pickerSaveError = saveError && save.variables?.agentUserId ? saveError : null;
  const formError = [testError, directSaveError].find(Boolean) ?? null;
  const urlError = urlProblem ?? (formError?.field === "baseUrl" ? formError.detail : null);
  const keyError = formError?.field === "key" ? formError : null;
  const otherError =
    formError && formError.field !== "baseUrl" && formError.field !== "key" ? formError : null;

  const connected = status.data?.keySet ?? false;
  const canTest = !!url && !urlProblem && !!key.trim() && !test.isPending;

  return (
    <SettingsSection
      title="itsaplan"
      description="Connect an itsaplan workspace so CodeDen can work its issues as one of your team's AI agents. CodeDen never creates or regenerates itsaplan keys: copy the agent's key from itsaplan."
    >
      <SettingRow
        label="Connection"
        help={
          status.error ? (
            status.error.message
          ) : !status.data ? (
            "Checking…"
          ) : connected ? (
            <>
              <span className="font-mono">{status.data.baseUrl}</span> · key set,{" "}
              {keychainLabel(status.data.keychain)}
              {connectedAs && <> · working as {accountLabel(connectedAs)}</>}
            </>
          ) : status.data.baseUrl ? (
            <>
              <span className="font-mono">{status.data.baseUrl}</span> · no key saved
            </>
          ) : (
            "Not set up yet."
          )
        }
      >
        <div className="flex items-center gap-2" data-testid="itsaplan-connection">
          <span
            className={cn(
              "inline-flex items-center gap-1 text-xs",
              connected ? "text-status-done" : "text-status-waiting",
            )}
          >
            {connected ? (
              <CheckCircle2 className="size-3.5" />
            ) : (
              <CircleAlert className="size-3.5" />
            )}
            {status.data ? (connected ? "Connected" : "Not connected") : "…"}
          </span>
          {connected && (
            <>
              <Button
                size="sm"
                variant="outline"
                disabled={retest.isPending}
                onClick={() => retest.mutate()}
              >
                <RefreshCw className={cn(retest.isPending && "animate-spin")} /> Re-test
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={disconnect.isPending}
                onClick={() => disconnect.mutate()}
              >
                <Unplug /> Disconnect
              </Button>
            </>
          )}
        </div>
      </SettingRow>
      {connected && status.data?.runner.state === "endpoint_url" && (
        <div className="px-4 py-3">
          <RunnerEndpointNotice runner={status.data.runner} />
        </div>
      )}
      {(retest.error || disconnect.error) && (
        <div className="px-4 py-3">
          <ErrorNotice error={describeItsaplanError(retest.error ?? disconnect.error)} />
        </div>
      )}

      <SettingRow
        stacked
        label={connected ? "Replace the key" : "Connect"}
        help="The base URL of the itsaplan API (it usually ends in /api) and an API key. The key is sent only to that URL and is never shown again."
      >
        <div className="grid max-w-xl gap-3">
          <div className="grid gap-1">
            <label htmlFor={`${ids}-url`} className="text-xs">
              Base URL
            </label>
            <Input
              id={`${ids}-url`}
              type="url"
              inputMode="url"
              autoComplete="off"
              spellCheck={false}
              value={baseUrl}
              onChange={(e) => setBaseUrl(e.target.value)}
              placeholder="https://plan.example.com/api"
              aria-invalid={urlError ? true : undefined}
              aria-describedby={urlError ? `${ids}-url-problem` : undefined}
              className="h-8 font-mono text-xs"
            />
            {urlError && (
              <p id={`${ids}-url-problem`} role="alert" className="text-2xs text-destructive">
                {urlError}
              </p>
            )}
          </div>
          <div className="grid gap-1">
            <label htmlFor={`${ids}-key`} className="text-xs">
              API key
            </label>
            <div className="flex items-center gap-2">
              <Input
                id={`${ids}-key`}
                type="password"
                autoComplete="off"
                value={key}
                onChange={(e) => setKey(e.target.value)}
                placeholder={
                  connected ? "•••••••• saved (paste a new key to replace it)" : "Paste an API key"
                }
                aria-invalid={keyError ? true : undefined}
                className="h-8 font-mono text-xs"
              />
              <Button
                size="sm"
                variant="outline"
                disabled={!canTest}
                onClick={() => test.mutate({ baseUrl: url, key: key.trim() })}
              >
                <PlugZap /> {test.isPending ? "Testing…" : "Test connection"}
              </Button>
            </div>
            {keyError && <ErrorNotice error={keyError} />}
          </div>
          {otherError && <ErrorNotice error={otherError} />}
          {current && (
            <TestedAccount current={current} save={save} pickerSaveError={pickerSaveError} />
          )}
        </div>
      </SettingRow>
      {connected && <DefaultProjectRow />}
    </SettingsSection>
  );
}

function TestedAccount({
  current,
  save,
  pickerSaveError,
}: {
  current: Tested;
  save: { isPending: boolean; mutate: (req: SaveItsaplanRequest) => void };
  pickerSaveError: ItsaplanErrorView | null;
}) {
  const { account, baseUrl, key } = current;
  return (
    <div className="grid gap-3">
      <AccountCard account={account} />
      {account.kind === "agent" ? (
        <div className="flex items-center gap-2">
          <Button size="sm" disabled={save.isPending} onClick={() => save.mutate({ baseUrl, key })}>
            {save.isPending ? "Saving…" : `Save and work as ${accountLabel(account)}`}
          </Button>
        </div>
      ) : (
        <AgentPicker
          baseUrl={baseUrl}
          managerKey={key}
          account={account}
          saving={save.isPending}
          saveError={pickerSaveError}
          onSave={(agent: ItsaplanAgent, agentKey) =>
            save.mutate({ baseUrl, key: agentKey, agentUserId: agent.userId })
          }
        />
      )}
    </div>
  );
}
