'use strict';

// Port equality is weak evidence. Require compatible identity and sequential
// episodes on the same native endpoint; generic runtimes need logical evidence.
const REUSE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const GENERIC_OWNERS = new Set([
  'unknown', 'node', 'nodejs', 'python', 'python2', 'python3',
  'bun', 'deno', 'java', 'ruby', 'perl', 'php', 'sh', 'bash', 'zsh',
  'fish', 'dash', 'npx', 'npm', 'pnpm', 'yarn', 'docker-proxy',
  'containerd', 'systemd', 'sudo', 'sleep', 'busybox',
]);

function specificOwner(value) {
  if (typeof value !== 'string') return false;
  const name = value.trim().toLowerCase();
  if (name.length < 3 || name.length > 120 || GENERIC_OWNERS.has(name) ||
      /^port [0-9]+$/.test(name) ||
      /^python[0-9.]*$/.test(name) || /^node[0-9.]*$/.test(name)) return false;
  return /^[a-z0-9][a-z0-9_. :+-]*$/.test(name);
}

function endpointKey(item) {
  return [item.hostIp, item.hostPort, item.protocol, item.internal].join('|');
}

function createEndpointReconciler(db) {
  const matching = db.prepare(
    'SELECT DISTINCT s.id, s.display_name, s.identity_key, s.logical_identity_key, ' +
    's.last_seen_at, s.status FROM registry_services s ' +
    'JOIN registry_endpoints e ON e.service_id = s.id ' +
    'WHERE s.server_id = ? AND s.source = ? AND ' +
    'e.host_ip = ? AND e.host_port = ? AND e.protocol = ? AND ' +
    'e.internal = ? AND e.source = ? AND s.last_seen_at <= ? ' +
    'ORDER BY s.last_seen_at DESC, s.id LIMIT 4'
  );
  function candidates(item, at) {
    return matching.all(item.serverId, item.source, item.hostIp, item.hostPort,
      item.protocol, item.internal, item.source, at);
  }
  const compatible = (old, item, at) =>
    old.display_name === item.owner && specificOwner(item.owner) &&
    at >= old.last_seen_at && at - old.last_seen_at <= REUSE_WINDOW_MS &&
    (!item.logicalKey || !old.logical_identity_key ||
      old.logical_identity_key === item.logicalKey);

  function findReusable(item, at, currentProcessKeys, endpointCounts) {
    if (item.source !== 'system' || !specificOwner(item.owner) ||
        endpointCounts.get(endpointKey(item)) !== 1) return null;
    const matches = candidates(item, at);
    if (matches.length !== 1) return null;
    const old = matches[0];
    if (!compatible(old, item, at)) return null;
    // A process still present in this exact snapshot must not be collapsed
    // with a second process that happens to use an identical endpoint.
    if (old.identity_key && currentProcessKeys.has(old.identity_key)) return null;
    return old;
  }

  const duplicateEndpoints = db.prepare(
    'SELECT e.host_ip, e.host_port, e.protocol, e.internal ' +
    'FROM registry_endpoints e JOIN registry_services s ON s.id = e.service_id ' +
    "WHERE s.server_id = ? AND s.source = 'system' AND e.source = s.source " +
    "AND e.protocol = 'tcp' AND e.internal = 0 " +
    'GROUP BY e.host_ip, e.host_port, e.protocol, e.internal HAVING COUNT(*) > 1 ' +
    'ORDER BY e.host_ip, e.host_port, e.protocol, e.internal'
  );
  const historicalMatches = db.prepare(
    'SELECT s.id, s.display_name, s.identity_key, s.logical_identity_key, ' +
    's.first_seen_at, s.last_seen_at, s.status, e.last_seen_at AS endpoint_seen_at ' +
    'FROM registry_endpoints e JOIN registry_services s ON s.id = e.service_id ' +
    "WHERE s.server_id = ? AND s.source = 'system' AND e.source = s.source " +
    'AND e.host_ip = ? AND e.host_port = ? AND e.protocol = ? AND e.internal = ? ' +
    'ORDER BY s.first_seen_at, s.id'
  );

  function compatibleEpisodes(matches, at) {
    if (matches.length < 2) return false;
    const owner = matches[0].display_name;
    const logicalKeys = new Set(matches.map(row => row.logical_identity_key).filter(Boolean));
    if (logicalKeys.size > 1 ||
        (!specificOwner(owner) && (logicalKeys.size !== 1 ||
          matches.some(row => !row.logical_identity_key)))) return false;
    // The full endpoint cohort must agree. An unrelated owner or a historical
    // interval overlap is evidence of port reuse/concurrent listeners, not a
    // license to merge a convenient subset.
    let live = 0;
    for (let i = 0; i < matches.length; i++) {
      const row = matches[i];
      if (row.display_name !== owner || row.last_seen_at > at ||
          row.first_seen_at > row.last_seen_at ||
          !['offline', 'listening'].includes(row.status)) return false;
      if (row.status === 'listening' &&
          (++live > 1 || row.endpoint_seen_at !== at || i !== matches.length - 1)) return false;
      if (i > 0) {
        const previous = matches[i - 1];
        // Compare episode gaps, not the wall clock: long-offline duplicates
        // should still be repairable years after their original observations.
        const gap = row.first_seen_at - previous.last_seen_at;
        if (gap <= 0 || gap > REUSE_WINDOW_MS) return false;
      }
    }
    return true;
  }

  // Every cohort is atomic: a conflict must not leave a partially merged
  // chain. Re-query each endpoint because earlier groups may have merged IDs.
  const mergeCohort = db.transaction((matches, at, mergeServices) => {
    const target = matches[0];
    for (const source of matches.slice(1)) {
      if (!mergeServices(target.id, source.id, at, { automatic: true })) {
        throw new Error('Endpoint reconciliation lost a service inside its transaction');
      }
    }
    return matches.length - 1;
  });

  function coalesceHistory(serverId, at, mergeServices) {
    let count = 0;
    for (const endpoint of duplicateEndpoints.all(serverId)) {
      const matches = historicalMatches.all(serverId, endpoint.host_ip,
        endpoint.host_port, endpoint.protocol, endpoint.internal);
      if (!compatibleEpisodes(matches, at)) continue;
      try {
        count += mergeCohort(matches, at, mergeServices);
      } catch (error) {
        if (error.code !== 'merge_conflict') throw error;
        // Conflicting user annotations/aliases require an explicit decision.
      }
    }
    return count;
  }

  return { findReusable, coalesceHistory };
}

module.exports = { createEndpointReconciler, specificOwner, endpointKey };
