import { type FactoryItem, type FactoryTuning, reviewsEnabled } from "@codeden/contracts";
import type { FactoryContext } from "./context";

/**
 * Optional agent reviews (§10.1, Review and revise). Whether an item's attempt is reviewed is
 * decided once, from the settings, when it reaches review (its first verification pass), and
 * kept on the item (`FactoryItem.agentReview`): work already in review when reviews are turned
 * off finishes its review, and turning them back on applies to work that hasn't reached review.
 * Retry, a rebuild and a fresh review clear the decision, so it is made again.
 */

/**
 * Whether the item's attempt has an agent review: the decision on record, else (an item from
 * before reviews could be turned off) reviewed when a reviewer or a verdict is there already,
 * else the settings now.
 */
export function agentReviewOf(
  item: Pick<FactoryItem, "agentReview" | "reviewerSessionId" | "review">,
  tuning: Pick<FactoryTuning, "reviews" | "maxReviewRounds">,
): boolean {
  if (item.agentReview !== null) return item.agentReview;
  if (item.reviewerSessionId || item.review) return true;
  return reviewsEnabled(tuning);
}

/** Record the item's review decision when it reaches review without one (`agentReviewOf`). */
export function decideReview(
  ctx: FactoryContext,
  item: FactoryItem,
  tuning: FactoryTuning,
): FactoryItem {
  if (item.agentReview !== null) return item;
  const agentReview = agentReviewOf(item, tuning);
  return ctx.store.updateItem(item.id, (i) => ({ ...i, agentReview }));
}
