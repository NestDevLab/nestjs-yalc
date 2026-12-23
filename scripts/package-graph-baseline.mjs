import { createHash } from 'node:crypto';

export const exceptionsPath = 'scripts/package-graph-exceptions.json';
export function committedBaseline(
  current,
  git,
  env,
  bootstrapDigest = '374987d43e22fa51c740af024f9da498ad5996e95c0bb0cdd4410197cc06bc1b',
) {
  const base =
    env.PACKAGE_GRAPH_BASE ||
    (git('branch', '-r', '--list', 'origin/dev')
      ? git('merge-base', 'HEAD', 'origin/dev')
      : 'HEAD');
  if (
    env.GITHUB_EVENT_NAME === 'pull_request' &&
    git('rev-parse', base) === git('rev-parse', 'HEAD')
  ) {
    throw new Error('Pull request base must differ from HEAD');
  }
  if (git('ls-tree', '--name-only', base, '--', exceptionsPath)) {
    return JSON.parse(git('show', `${base}:${exceptionsPath}`));
  }
  const keys = Object.keys(current.exceptions).sort();
  const digest = createHash('sha256')
    .update(JSON.stringify(keys))
    .digest('hex');
  if (digest !== bootstrapDigest) {
    throw new Error('Unrecognized initial exception list');
  }
  return current;
}
