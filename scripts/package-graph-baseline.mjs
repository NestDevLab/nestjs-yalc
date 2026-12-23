export const exceptionsPath = 'scripts/package-graph-exceptions.json';
export function committedBaseline(git, env) {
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
  if (!git('ls-tree', '--name-only', base, '--', exceptionsPath))
    throw new Error(`Missing ${exceptionsPath} in graph base ${base}`);
  return JSON.parse(git('show', `${base}:${exceptionsPath}`));
}
