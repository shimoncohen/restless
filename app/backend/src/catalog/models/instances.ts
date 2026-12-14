interface SeenInstance {
  name: string;
  namespace: string | null;
  lastSeenAt: Date;
}

interface VersionedInstance extends SeenInstance {
  specHash: string | null;
  specFirstSeenAt: Date | null;
}

/**
 * Whether the instance's Service was there at the last scan that listed its namespace. A manual instance is never
 * scanned, so it always is; a failed scan records no time, so it never makes an instance gone.
 */
function isCurrent(instance: SeenInstance, scanNamespaces: string[], lastScans: Map<string, Date>): boolean {
  if (instance.namespace === null) return true;
  if (!scanNamespaces.includes(instance.namespace)) return false;
  const scannedAt = lastScans.get(instance.namespace);
  return scannedAt === undefined || instance.lastSeenAt >= scannedAt;
}

/** The newest spec version among the current instances, or among all of them when none is current. */
function newestVersion<T extends VersionedInstance>(instances: T[], current: (instance: T) => boolean): T | undefined {
  const withSpec = instances.filter((i) => i.specHash !== null);
  const pool = withSpec.some(current) ? withSpec.filter(current) : withSpec;
  return pool.sort((a, b) => (b.specFirstSeenAt?.getTime() ?? 0) - (a.specFirstSeenAt?.getTime() ?? 0) || a.name.localeCompare(b.name))[0];
}

export { isCurrent, newestVersion };
export type { SeenInstance, VersionedInstance };
