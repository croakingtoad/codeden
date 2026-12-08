/**
 * Optional agent reviews in the software and dark factory (§10.1, Review and revise). By default
 * an independent reviewer agent reviews every pull request and its approval is a merge check.
 * A project can turn reviews off (`FactoryTuning.reviews`, or 0 review rounds, which means the
 * same): pull requests then go straight to the merge checks. CI and the automatic checks still
 * apply, and work by an untrusted author still waits for a person.
 */

/** Default fix rounds (`FactoryTuning.maxFixAttempts`). */
export const DEFAULT_FIX_ROUNDS = 2;

/**
 * Review rounds of tuning saved before they existed (0.7.12 and earlier). Its one limit,
 * `maxFixAttempts`, covered every revise round, the ones after a review included, so the reviewer
 * could review the first time and once more after each of those rounds. Reading such tuning as
 * this many review rounds keeps the project reviewing exactly as before.
 */
export function legacyReviewRounds(maxFixAttempts: number): number {
  return maxFixAttempts + 1;
}

/** Default review rounds: the first review, then one after each default fix round. */
export const DEFAULT_REVIEW_ROUNDS = legacyReviewRounds(DEFAULT_FIX_ROUNDS);

/**
 * Tuning as stored, with `maxReviewRounds` filled in when it was saved before review rounds
 * existed (see `legacyReviewRounds`). Anything else is left as it is, for the schema to check.
 */
export function withReviewRounds<T>(raw: T): T {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const t = raw as { maxReviewRounds?: unknown; maxFixAttempts?: unknown };
  if (t.maxReviewRounds !== undefined) return raw;
  const fix = t.maxFixAttempts;
  const rounds =
    typeof fix === "number" && Number.isInteger(fix) && fix >= 0 ? fix : DEFAULT_FIX_ROUNDS;
  return { ...raw, maxReviewRounds: legacyReviewRounds(rounds) };
}

/**
 * Whether the tuning has agent reviews: the switch is on and there is at least one review round.
 * The switch and 0 review rounds both turn them off.
 */
export function reviewsEnabled(t: { reviews: boolean; maxReviewRounds: number }): boolean {
  return t.reviews && t.maxReviewRounds > 0;
}

/** Why a review step is greyed out on the factory's diagrams while reviews are off. */
export const REVIEWS_OFF_HINT = "Reviews have been disabled in the settings.";

/** What turning reviews off means, as the settings say it. */
export const REVIEWS_OFF_HELP =
  "Pull requests go to the merge checks without an agent review. CI and the automatic checks still apply.";

/** The `review` merge check's detail on work that went on without an agent review. */
export const REVIEW_OFF_DETAIL = "Review disabled in settings";
