import {
  type FactoryLimits,
  isTrackerLogin,
  type ProjectTracker,
  trackerOnCodeHost,
} from "@codeden/contracts";
import { useId, useState } from "react";
import { Field } from "@/components/automations/form-bits";
import { Textarea } from "@/components/ui/textarea";
import { KIND_LABELS } from "@/lib/project-tracker";

/** The entries of the trusted authors box: one per line or comma, a leading @ dropped. */
function loginEntries(text: string): string[] {
  return [
    ...new Set(
      text
        .split(/[\s,]+/)
        .map((l) => l.trim().replace(/^@/, ""))
        .filter(Boolean),
    ),
  ];
}

/**
 * The trusted authors to save (CDEN-33): `github:octocat`, `itsaplan:qwenny`, or a bare GitHub
 * login, kept as written so saved lists read back unchanged.
 */
export function parseLogins(text: string): string[] {
  return loginEntries(text).filter((l) => isTrackerLogin(l));
}

/** The entries that aren't a login on the tracker they name: not saved, and said so. */
export function invalidLogins(text: string): string[] {
  return loginEntries(text).filter((l) => !isTrackerLogin(l));
}

/** The Trusted authors help: who the factory works for, and how to name them. */
export function trustedAuthorsHelp(
  githubLogin: string | null | undefined,
  tracker: ProjectTracker,
): string {
  const self = githubLogin
    ? `, plus @${githubLogin} (the account CodeDen uses)`
    : " and the account CodeDen uses";
  const where =
    tracker && !trackerOnCodeHost(tracker)
      ? ` This project's issues are in ${KIND_LABELS[tracker.kind]}: name its people as ${tracker.kind}:<username>.`
      : "";
  return `One per line: github:octocat, itsaplan:qwenny, or a bare GitHub login. The factory only takes on issues they open${self}.${where} On a public repository anyone can open an issue: everyone else's are ignored until you let one in.`;
}

/** Who the factory works for (§10.1): the Trusted authors box of the factory settings. */
export function TrustedAuthorsField({
  limits,
  onChange,
  githubLogin,
  tracker,
}: {
  limits: FactoryLimits;
  onChange: (l: FactoryLimits) => void;
  githubLogin?: string | null;
  tracker: ProjectTracker;
}) {
  const id = useId();
  const [authors, setAuthors] = useState(() => limits.trustedAuthors.join("\n"));
  const badAuthors = invalidLogins(authors);
  return (
    <Field
      label="Trusted authors"
      htmlFor={`${id}-authors`}
      help={trustedAuthorsHelp(githubLogin, tracker)}
    >
      <Textarea
        id={`${id}-authors`}
        value={authors}
        placeholder={
          tracker && !trackerOnCodeHost(tracker)
            ? `${tracker.kind}:my-teammate\ngithub:octocat`
            : "octocat\nmy-teammate"
        }
        aria-invalid={badAuthors.length > 0}
        aria-describedby={badAuthors.length > 0 ? `${id}-authors-error` : undefined}
        onChange={(e) => {
          setAuthors(e.target.value);
          onChange({ ...limits, trustedAuthors: parseLogins(e.target.value) });
        }}
        className="min-h-16 font-mono text-[12.5px]"
      />
      {badAuthors.length > 0 && (
        <p
          id={`${id}-authors-error`}
          role="alert"
          className="text-3xs text-status-failed"
          data-testid="trusted-authors-error"
        >
          Not a login, so not saved: {badAuthors.join(", ")}. Write github:octocat, itsaplan:qwenny,
          or a bare GitHub login.
        </p>
      )}
    </Field>
  );
}
