import type { GitHubRepo } from "@codeden/contracts";
import type { GithubClient } from "../../github/client";
import { authorAssociation } from "../../github/graphql";
import type { Commenter, IssueAuthor } from "../types";

/** Who opened an issue, fresh from GitHub. */
export async function issueAuthor(
  client: GithubClient,
  repo: GitHubRepo,
  number: number,
): Promise<IssueAuthor> {
  const data = await client.run(
    async (o) =>
      (await o.rest.issues.get({ owner: repo.owner, repo: repo.repo, issue_number: number })).data,
  );
  return {
    login: data.user?.login ?? null,
    association: authorAssociation(data.author_association),
  };
}

/**
 * Who commented on an issue or pull request, for the factory's trust checks (`comment-trust.ts`):
 * on a public repository anyone can comment, and builders and reviewers read what they wrote.
 */

/** What GitHub's comment and review listings say about their author. */
interface Authored {
  user?: { login: string } | null;
  author_association?: string | null;
}

const commenter = (c: Authored): Commenter => ({
  login: c.user?.login ?? null,
  association: authorAssociation(c.author_association),
});

/**
 * One entry per comment on the issue or pull request's conversation and, for a pull request
 * (`pr`), per review and review comment.
 */
export async function commenters(
  client: GithubClient,
  { owner, repo }: GitHubRepo,
  number: number,
  pr: boolean,
): Promise<Commenter[]> {
  return client.run(async (o) => {
    const page = { owner, repo, per_page: 100 } as const;
    const conversation = await o.paginate(o.rest.issues.listComments, {
      ...page,
      issue_number: number,
    });
    if (!pr) return conversation.map(commenter);
    const [reviews, inline] = await Promise.all([
      o.paginate(o.rest.pulls.listReviews, { ...page, pull_number: number }),
      o.paginate(o.rest.pulls.listReviewComments, { ...page, pull_number: number }),
    ]);
    return [...conversation, ...reviews, ...inline].map(commenter);
  });
}
