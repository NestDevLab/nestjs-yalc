// A peer can be optional for one importer but mandatory for another.
export function requiresPackage(pkg, name) {
  return Boolean(
    pkg.dependencies?.[name] ||
    (pkg.peerDependencies?.[name] &&
      !pkg.peerDependenciesMeta?.[name]?.optional),
  );
}
