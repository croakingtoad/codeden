import type { Project, ProjectTrackerResponse } from "@codeden/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { toast } from "sonner";
import { Segmented, SettingRow, SettingsSection } from "@/components/settings/settings-ui";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { useClient } from "@/lib/api";
import { ApiRequestError } from "@/lib/api/http";
import {
  availabilityView,
  describeTrackerError,
  draftChanged,
  draftChangesSource,
  draftFromTracker,
  draftProblems,
  hasProblems,
  projectIdentity,
  projectOptions,
  requestFromDraft,
  type TrackerDraft,
  type TrackerKindChoice,
} from "@/lib/project-tracker";
import {
  AvailabilityBadge,
  IntegrationsLink,
  ItsaplanProjectPicker,
  kindLabel,
  ResetConfirmDialog,
  TrackerNoticeView,
  TypeOverridesEditor,
} from "./project-tracker-parts";

export const projectTrackerKey = (projectId: string) => ["projects", projectId, "tracker"] as const;
export const itsaplanProjectsKey = ["integrations", "itsaplan", "projects"] as const;

const LATER = "Stored now; used by the phase-aware factory in a later release.";

/**
 * Project page > Settings > Issue tracker (FR-U1, FR-S11): where the project's issues come from
 * (GitHub Issues, itsaplan or none) and itsaplan's options. A change of source re-imports the
 * project's issues, so the server asks for a confirmation (409 `tracker_reset_required`) and the
 * screen shows the warning before sending it again confirmed. The itsaplan connection itself is
 * made in Settings → Integrations → itsaplan.
 */
export function ProjectTrackerSettings({ project }: { project: Project }) {
  const client = useClient();
  const queryClient = useQueryClient();
  const key = projectTrackerKey(project.id);
  const current = useQuery({
    queryKey: key,
    queryFn: () => client.projectTrackers.get(project.id),
  });
  // `null` is a saved choice (no tracker), so only a missing answer falls back to the project.
  const saved = current.data ? current.data.tracker : project.tracker;
  const [edited, setEdited] = useState<TrackerDraft | null>(null);
  const [confirming, setConfirming] = useState(false);
  const draft = edited ?? draftFromTracker(saved);
  const edit = (patch: Partial<TrackerDraft>) => setEdited({ ...draft, ...patch });

  const projects = useQuery({
    queryKey: itsaplanProjectsKey,
    queryFn: () => client.projectTrackers.itsaplanProjects(),
    enabled: draft.kind === "itsaplan",
    retry: false,
    staleTime: 30_000,
  });

  const save = useMutation({
    mutationFn: (confirmReset: boolean) =>
      client.projectTrackers.set(
        project.id,
        requestFromDraft(draft, confirmReset, projects.data ?? []),
      ),
    onSuccess: ({ tracker, availability, reset }) => {
      queryClient.setQueryData<ProjectTrackerResponse>(key, { tracker, availability });
      setEdited(null);
      setConfirming(false);
      toast.success(reset ? "Issue tracker changed" : "Issue tracker saved", {
        description: reset ? "The project's issues are being imported again." : undefined,
      });
    },
    onError: (error) => {
      if (error instanceof ApiRequestError && error.code === "tracker_reset_required") {
        setConfirming(true);
      } else {
        setConfirming(false);
      }
    },
  });

  // GitHub Issues lives in a GitHub repository, which a local-only project has none of.
  const isLocal = project.kind === "local";
  const problems = draftProblems(draft);
  const visible = projects.data ?? [];
  const dirty = draftChanged(saved, draft, visible);
  const resetsSource = draftChangesSource(saved, draft, visible);
  const saveError =
    save.error &&
    !(save.error instanceof ApiRequestError && save.error.code === "tracker_reset_required")
      ? describeTrackerError(save.error)
      : null;
  const availability = current.data ? availabilityView(current.data.availability) : null;
  const projectsError = projects.error ? describeTrackerError(projects.error) : null;
  const savedKind: TrackerKindChoice = saved ? saved.kind : "none";
  const savedLabel = saved
    ? kindLabel(
        savedKind,
        saved.kind === "itsaplan" ? (saved.projectRef ?? saved.projectKey) : undefined,
      )
    : null;

  return (
    <SettingsSection
      title="Issue tracker"
      description="Where this project's issues come from. Agents and the factory work from these issues."
    >
      <SettingRow
        label="Status"
        help={
          current.error
            ? describeTrackerError(current.error).detail
            : savedLabel
              ? `Issues come from ${savedLabel}.`
              : "No tracker: this project has no issues in CodeDen."
        }
      >
        <AvailabilityBadge view={availability} />
      </SettingRow>
      {availability?.notice && (
        <div className="px-4 py-3">
          <TrackerNoticeView notice={availability.notice} tone="warning" />
        </div>
      )}

      <SettingRow
        label="Tracker"
        stacked
        help={
          isLocal
            ? "GitHub Issues needs a GitHub remote, and this project is local-only. itsaplan works without one."
            : "Pick itsaplan to work from an itsaplan project instead of this repository's GitHub issues. Pull requests stay on GitHub."
        }
      >
        <Segmented<TrackerKindChoice>
          value={draft.kind}
          onChange={(kind) => {
            save.reset();
            edit({ kind });
          }}
          options={[
            {
              value: "github",
              label: "GitHub Issues",
              disabled: isLocal,
              title: isLocal ? "This project has no GitHub remote" : undefined,
            },
            { value: "itsaplan", label: "itsaplan" },
            { value: "none", label: "None" },
          ]}
        />
      </SettingRow>

      {draft.kind === "itsaplan" && (
        <>
          <SettingRow
            label="itsaplan project"
            stacked
            help={
              <>
                The connection (URL and key) comes from <IntegrationsLink />.
              </>
            }
          >
            {projectsError && projectsError.code === availability?.notice?.code ? (
              // Already explained by the status above: don't say it twice.
              <p className="text-2xs text-muted-foreground">
                Its projects are listed once itsaplan is connected again.
              </p>
            ) : projectsError ? (
              <TrackerNoticeView notice={projectsError} />
            ) : (
              <ItsaplanProjectPicker
                value={draft.projectKey}
                options={projectOptions(visible)}
                loading={projects.isPending}
                invalid={!!problems.projectKey && dirty}
                onChange={(ref) => edit({ projectKey: ref })}
              />
            )}
          </SettingRow>
          <SettingRow
            label="Missing labels"
            help="When an issue has a label the itsaplan project doesn't have: create the label there, or skip it."
          >
            <Segmented<"create" | "skip">
              value={draft.missingLabels}
              onChange={(missingLabels) => edit({ missingLabels })}
              options={[
                { value: "create", label: "Create" },
                { value: "skip", label: "Skip" },
              ]}
            />
          </SettingRow>
          <SettingRow
            label="Type mapping"
            stacked
            help="Map itsaplan type names that CodeDen reads wrongly or doesn't know (Story, Spike) to feature, bug, task, chore or docs."
          >
            <TypeOverridesEditor
              rows={draft.overrides}
              problems={problems.overrides}
              onChange={(overrides) => edit({ overrides })}
            />
          </SettingRow>
          <SettingRow
            label="Work ahead of phase"
            help={`Agents may also start issues of later phases (cycles). ${LATER}`}
          >
            <Switch
              aria-label="Work ahead of phase"
              checked={draft.workAheadOfPhase}
              onCheckedChange={(workAheadOfPhase) => edit({ workAheadOfPhase })}
            />
          </SettingRow>
          <SettingRow
            label="Advance phases automatically"
            help={`When every issue of a phase is closed, the next phase's issues become ready. ${LATER}`}
          >
            <Switch
              aria-label="Advance phases automatically"
              checked={draft.advancePhasesAutomatically}
              onCheckedChange={(advancePhasesAutomatically) => edit({ advancePhasesAutomatically })}
            />
          </SettingRow>
        </>
      )}

      {(dirty || saveError) && (
        <div className="space-y-3 px-4 py-3.5" data-testid="tracker-save-bar">
          {saveError && <TrackerNoticeView notice={saveError} />}
          <div className="flex flex-wrap items-center justify-end gap-2">
            {resetsSource && (
              <span className="mr-auto text-2xs text-status-waiting">
                Saving re-imports this project's issues from the new source.
              </span>
            )}
            <Button
              size="sm"
              variant="ghost"
              disabled={save.isPending}
              onClick={() => {
                save.reset();
                setEdited(null);
              }}
            >
              Discard
            </Button>
            <Button
              size="sm"
              disabled={!dirty || hasProblems(problems) || save.isPending}
              onClick={() => save.mutate(false)}
            >
              {save.isPending && !confirming ? "Saving…" : "Save"}
            </Button>
          </div>
        </div>
      )}

      <ResetConfirmDialog
        open={confirming}
        from={savedLabel}
        to={kindLabel(draft.kind, projectIdentity(draft.projectKey, visible))}
        saving={save.isPending}
        onConfirm={() => save.mutate(true)}
        onCancel={() => {
          setConfirming(false);
          save.reset();
        }}
      />
    </SettingsSection>
  );
}
