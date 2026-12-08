import {
  DEFAULT_REVIEW_ROUNDS,
  type FactoryTuning,
  REVIEWS_OFF_HELP,
  reviewsEnabled,
} from "@codeden/contracts";
import { useId } from "react";
import { Field } from "@/components/automations/form-bits";
import { NumberField } from "@/components/common/number-field";
import { Switch } from "@/components/ui/switch";

/** The review knobs of the factory's tuning: whether pull requests are reviewed, and the rounds. */
export type ReviewDraft = Pick<FactoryTuning, "reviews" | "maxReviewRounds" | "maxFixAttempts">;

/**
 * The switch turned on or off. On with 0 review rounds (which also means off) brings the default
 * rounds back, so the switch and the rounds never disagree.
 */
export function withReviews(d: ReviewDraft, on: boolean): ReviewDraft {
  const rounds = on && d.maxReviewRounds === 0 ? DEFAULT_REVIEW_ROUNDS : d.maxReviewRounds;
  return { ...d, reviews: on, maxReviewRounds: rounds };
}

/** New review rounds: 0 turns reviews off, as the switch does. */
export function withReviewRounds(d: ReviewDraft, rounds: number): ReviewDraft {
  return { ...d, maxReviewRounds: rounds, reviews: rounds === 0 ? false : d.reviews };
}

/**
 * "Review pull requests" and its rounds, beside the fix rounds for failed checks (§10.1, Review
 * and revise). The review rounds are disabled while reviews are off; setting them to 0 turns
 * reviews off.
 */
export function ReviewTuning({
  value,
  onChange,
}: {
  value: ReviewDraft;
  onChange: (next: ReviewDraft) => void;
}) {
  const id = useId();
  const on = reviewsEnabled(value);
  return (
    <div className="space-y-3" data-testid="review-tuning">
      <div className="flex items-start gap-2.5 text-xs">
        <Switch
          checked={on}
          aria-label="Review pull requests"
          onCheckedChange={(next) => onChange(withReviews(value, next))}
        />
        <span>
          Review pull requests
          <span className="block text-3xs text-muted-foreground">
            {on
              ? "An independent reviewer agent checks every pull request, and its approval is a merge check. Off: "
              : "Off: "}
            {REVIEWS_OFF_HELP.charAt(0).toLowerCase() + REVIEWS_OFF_HELP.slice(1)}
          </span>
        </span>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field
          label="Review rounds"
          htmlFor={`${id}-reviews`}
          hint="How many times the reviewer may review a pull request: the first review, then once after each revision it asked for. When it still asks for changes on its last round, the item fails. 0 turns reviews off."
          help={on ? undefined : "Reviews are off."}
        >
          <NumberField
            id={`${id}-reviews`}
            min={0}
            value={value.maxReviewRounds}
            disabled={!on}
            onChange={(rounds) => onChange(withReviewRounds(value, rounds))}
            className="text-[13px]"
          />
        </Field>
        <Field
          label="Fix rounds"
          htmlFor={`${id}-fixes`}
          hint="How many times the builder may fix a pull request after CI or a merge check fails. Revisions a review asked for count too. After that the item fails, and you can run it again from its page."
        >
          <NumberField
            id={`${id}-fixes`}
            min={0}
            value={value.maxFixAttempts}
            onChange={(maxFixAttempts) => onChange({ ...value, maxFixAttempts })}
            className="text-[13px]"
          />
        </Field>
      </div>
    </div>
  );
}
