import { relative } from "node:path";
import { BaseSequencer, type TestSpecification } from "vitest/node";

/**
 * How much heavier a test file of these projects is than an ordinary one, roughly. A server
 * suite that drives a real runner takes about 4 s on CI, the other files well under one.
 */
const WEIGHT: Record<string, number> = { "@codeden/server (runner)": 6 };

const weight = (spec: TestSpecification) => WEIGHT[spec.project.name] ?? 1;

/**
 * Splits `pnpm test --shard` by weight instead of by file count. Vitest's own shards hash the
 * file paths, so the runner suites bunched up by chance and one of CI's shards took half as long
 * again as the others. Every shard computes the same split: the files go heaviest first (then by
 * project and path) to the lightest shard so far. Within a shard Vitest's order stands: starting
 * the heavy files first ran four runner suites side by side on CI's four CPUs, and slowed them.
 */
export class WeightedSequencer extends BaseSequencer {
  override async shard(files: TestSpecification[]): Promise<TestSpecification[]> {
    const { shard, root } = this.ctx.config;
    if (!shard) return files;
    const key = (spec: TestSpecification) =>
      `${spec.project.name}\0${relative(root, spec.moduleId).replaceAll("\\", "/")}`;
    const ordered = [...files].sort(
      (a, b) => weight(b) - weight(a) || (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0),
    );
    const loads = Array.from({ length: shard.count }, () => 0);
    const mine: TestSpecification[] = [];
    for (const spec of ordered) {
      const lightest = loads.indexOf(Math.min(...loads));
      loads[lightest] += weight(spec);
      if (lightest === shard.index - 1) mine.push(spec);
    }
    return mine;
  }
}
