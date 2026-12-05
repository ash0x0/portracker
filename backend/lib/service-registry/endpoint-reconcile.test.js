'use strict';

const Database = require('better-sqlite3');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { describe, test, expect } = require('@jest/globals');
const { createServiceRegistry } = require('./registry');
const { createRecoveryNotesStore } = require('./recovery-notes');

const port = (owner, pid, hostPort = 4096) => ({
  source: 'system', protocol: 'tcp', host_ip: '127.0.0.1',
  host_port: hostPort, owner, pid,
  boot_id: '01234567-89ab-cdef-0123-456789abcdef',
});
function fixture(testCase) {
  const db = new Database(':memory:');
  try { return testCase(db, createServiceRegistry(db)); }
  finally { db.close(); }
}

describe('same-port reboot reconciliation', () => {
  test('reattaches unique specific application after startup markStale and PID change', () =>
    fixture((db, registry) => {
      registry.reconcileSource({
        source: 'system', complete: true, at: 1000,
        rows: [port('opencode', 101)],
      });
      const id = registry.listServices().items[0].id;
      registry.setPinned(id, true, 1300);
      const notes = createRecoveryNotesStore(db);
      notes.saveNotes(id, 'opencode web --port 4096', 0);
      registry.markStale('local');
      registry.reconcileSource({
        source: 'system', complete: true, at: 2000,
        rows: [port('opencode', 202)],
      });
      expect(registry.listServices().total).toBe(1);
      expect(registry.getService(id)).toMatchObject({
        status: 'listening', pinned: true, firstSeenAt: 1000, runCount: 2,
      });
      expect(notes.get(id).text).toContain('opencode');
      expect(registry.listLivePinTargets().items).toHaveLength(1);
    }));

  test('consolidates already-duplicated online/offline entries at a complete scan', () =>
    fixture((_db, registry) => {
      registry.reconcileSource({
        source: 'system', complete: true, at: 1000, rows: [port('opencode', 101)],
      });
      const old = registry.listServices().items[0];
      registry.setPinned(old.id, true, 1400);
      // Partial scan must not assign an unverified restart identity.
      registry.reconcileSource({
        source: 'system', complete: false, at: 2000, rows: [port('opencode', 202)],
      });
      expect(registry.listServices().total).toBe(2);
      registry.reconcileSource({
        source: 'system', complete: true, at: 3000, rows: [port('opencode', 202)],
      });
      expect(registry.listServices().total).toBe(1);
      expect(registry.getService(old.id)).toMatchObject({ status: 'listening', pinned: true });
      expect(registry.getService(old.id).runCount).toBe(2);
    }));

  test('different owner and generic runtime do not merge solely because of port', () =>
    fixture((_db, registry) => {
      registry.reconcileSource({ source: 'system', complete: true,
        at: 1000, rows: [port('node', 101)] });
      registry.reconcileSource({ source: 'system', complete: true,
        at: 2000, rows: [port('node', 202)] });
      expect(registry.listServices().total).toBe(2);
      registry.reconcileSource({ source: 'system', complete: true,
        at: 3000, rows: [port('vscode', 303)] });
      expect(registry.listServices().total).toBe(3);
    }));

  test('two simultaneous listeners on an identical endpoint remain separate', () =>
    fixture((_db, registry) => {
      registry.reconcileSource({ source: 'system', complete: true, at: 1000,
        rows: [port('opencode', 101), port('opencode', 202)] });
      expect(registry.listServices().total).toBe(2);
      expect(registry.listServices({ status: 'listening' }).total).toBe(2);
    }));

  test('old same-port sightings outside the safe interval remain historical', () =>
    fixture((_db, registry) => {
      const week = 7 * 86400000;
      registry.reconcileSource({ source: 'system', complete: true, at: 1000,
        rows: [port('opencode', 101)] });
      registry.reconcileSource({ source: 'system', complete: true, at: 1000 + week + 1,
        rows: [port('opencode', 202)] });
      expect(registry.listServices().total).toBe(2);
    }));

  test('conflicting user annotations block automatic duplicate consolidation', () =>
    fixture((db, registry) => {
      registry.reconcileSource({ source: 'system', complete: true, at: 1000,
        rows: [port('opencode', 101)] });
      const oldId = registry.listServices().items[0].id;
      const notes = createRecoveryNotesStore(db);
      notes.saveNotes(oldId, 'manual old recovery', 0);
      registry.reconcileSource({ source: 'system', complete: false, at: 2000,
        rows: [port('opencode', 202)] });
      const currentId = registry.listServices().items.find(item => item.id !== oldId).id;
      notes.saveNotes(currentId, 'different recovery', 0);
      registry.reconcileSource({ source: 'system', complete: true, at: 3000,
        rows: [port('opencode', 202)] });
      expect(registry.listServices().total).toBe(2);
      expect(notes.get(oldId).text).toBe('manual old recovery');
      expect(notes.get(currentId).text).toBe('different recovery');
    }));

  test('no fallback on partial scans, even for a specific owner and exact port', () =>
    fixture((_db, registry) => {
      registry.reconcileSource({ source: 'system', complete: true, at: 1000,
        rows: [port('opencode', 101)] });
      registry.reconcileSource({ source: 'system', complete: false, at: 2000,
        rows: [port('opencode', 202)] });
      expect(registry.listServices().total).toBe(2);
      expect(registry.listServices({ status: 'offline' }).total).toBe(0);
    }));
  test('reopened SQLite database reconciles a new PID and a new host boot ID', () => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'portracker-reboot-'));
    const filename = path.join(folder, 'history.sqlite');
    try {
      const before = new Database(filename);
      const first = createServiceRegistry(before);
      first.reconcileSource({ source: 'system', complete: true, at: 1000,
        rows: [port('opencode', 101)] });
      const originalId = first.listServices().items[0].id;
      first.setPinned(originalId, true, 1100);
      before.close();

      const after = new Database(filename);
      try {
        const registry = createServiceRegistry(after);
        registry.markStale('local');
        registry.reconcileSource({ source: 'system', complete: true, at: 2000,
          rows: [{ ...port('opencode', 202),
            boot_id: 'fedcba98-7654-3210-fedc-ba9876543210' }] });
        expect(registry.listServices().total).toBe(1);
        expect(registry.getService(originalId)).toMatchObject({
          pinned: true, status: 'listening', runCount: 2,
          firstSeenAt: 1000, lastSeenAt: 2000,
        });
      } finally { after.close(); }
    } finally { fs.rmSync(folder, { recursive: true, force: true }); }
  });

  test('three sequential episodes consolidate into the oldest live identity', () =>
    fixture((db, registry) => {
      registry.reconcileSource({ source: 'system', complete: true, at: 1000,
        rows: [port('opencode', 101)] });
      const originalId = registry.listServices().items[0].id;
      registry.setPinned(originalId, true, 1100);
      registry.reconcileSource({ source: 'system', complete: false, at: 2000,
        rows: [port('opencode', 202)] });
      const middleId = registry.listServices().items[0].id;
      const notes = createRecoveryNotesStore(db);
      notes.saveNotes(middleId, 'saved recovery', 0);
      registry.reconcileSource({ source: 'system', complete: false, at: 3000,
        rows: [port('opencode', 303)] });
      expect(registry.listServices().total).toBe(3);
      registry.reconcileSource({ source: 'system', complete: true, at: 4000,
        rows: [port('opencode', 303)] });
      expect(registry.listServices().total).toBe(1);
      expect(registry.getService(originalId)).toMatchObject({
        status: 'listening', pinned: true, runCount: 3, firstSeenAt: 1000, lastSeenAt: 4000,
        endpoints: [{ hostPort: 4096, firstSeenAt: 1000, lastSeenAt: 4000 }],
      });
      expect(notes.get(originalId).text).toBe('saved recovery');
      expect(registry.listLivePinTargets().items).toHaveLength(1);
      registry.reconcileSource({ source: 'system', complete: true, at: 5000,
        rows: [port('opencode', 303)] });
      expect(registry.listServices().items.map(item => item.id)).toEqual([originalId]);
    }));

  test('repairs offline-only episodes even long after the last observation', () =>
    fixture((_db, registry) => {
      const first = registry.observe(port('opencode', 101), { at: 1000 });
      registry.observe(port('opencode', 202), { at: 2000 });
      registry.observe(port('opencode', 303), { at: 3000 });
      registry.reconcileSource({ source: 'system', complete: false, at: 4000, rows: [] });
      expect(registry.listServices().total).toBe(3);
      const later = 365 * 86400000;
      registry.reconcileSource({ source: 'system', complete: true, at: later, rows: [] });
      expect(registry.listServices().total).toBe(1);
      expect(registry.getService(first.id)).toMatchObject({
        status: 'offline', runCount: 3, firstSeenAt: 1000, lastSeenAt: 3000,
        endpoints: [{ hostPort: 4096, firstSeenAt: 1000, lastSeenAt: 3000 }],
      });
      registry.reconcileSource({ source: 'system', complete: true, at: later + 1, rows: [] });
      expect(registry.listServices().total).toBe(1);
    }));

  test('historically simultaneous listeners remain separate after both stop', () =>
    fixture((_db, registry) => {
      registry.reconcileSource({ source: 'system', complete: true, at: 1000,
        rows: [port('opencode', 101), port('opencode', 202)] });
      registry.reconcileSource({ source: 'system', complete: true, at: 2000, rows: [] });
      expect(registry.listServices({ status: 'offline' }).total).toBe(2);
    }));

  test('an annotation conflict rolls back the entire three-record cohort', () =>
    fixture((db, registry) => {
      const first = registry.observe(port('opencode', 101), { at: 1000 });
      const middle = registry.observe(port('opencode', 202), { at: 2000 });
      const last = registry.observe(port('opencode', 303), { at: 3000 });
      const notes = createRecoveryNotesStore(db);
      notes.saveNotes(first.id, 'first notes', 0);
      notes.saveNotes(last.id, 'different notes', 0);
      registry.setPinned(middle.id, true, 3100);
      registry.reconcileSource({ source: 'system', complete: true, at: 4000, rows: [] });
      expect(registry.listServices().total).toBe(3);
      expect(registry.getService(middle.id)).toMatchObject({ pinned: true, runCount: 1 });
      expect(registry.getService(first.id)).toMatchObject({ pinned: false, runCount: 1 });
      expect(notes.get(first.id).text).toBe('first notes');
      expect(notes.get(last.id).text).toBe('different notes');
    }));

  test('different logical applications and different hosts never coalesce', () =>
    fixture((_db, registry) => {
      const native = (pid, cwd) => ({ ...port('node', pid), provenance: {
        kind: 'manual', uid: 1000, cwd, executablePath: '/usr/bin/node',
      } });
      registry.observe(native(101, '/projects/a'), { at: 1000 });
      registry.observe(native(202, '/projects/b'), { at: 2000 });
      registry.observe(port('opencode', 303), { at: 3000, serverId: 'other' });
      registry.reconcileSource({ source: 'system', complete: true, at: 4000, rows: [] });
      expect(registry.listServices().total).toBe(2);
      expect(registry.listServices({ serverId: 'other' }).total).toBe(1);
    }));

  test('generic runtime with matching logical evidence repairs history without merging future concurrent workers', () =>
    fixture((_db, registry) => {
      const worker = pid => ({ ...port('node', pid), provenance: {
        kind: 'manual', uid: 1000, cwd: '/projects/app', executablePath: '/usr/bin/node',
      } });
      const first = registry.observe(worker(101), { at: 1000 });
      registry.observe(worker(202), { at: 2000 });
      expect(registry.listServices().total).toBe(2);
      registry.reconcileSource({ source: 'system', complete: true, at: 3000, rows: [] });
      expect(registry.listServices().total).toBe(1);
      expect(registry.getService(first.id).runCount).toBe(2);
      registry.reconcileSource({ source: 'system', complete: true, at: 4000,
        rows: [worker(303), worker(404)] });
      expect(registry.listServices({ status: 'listening' }).total).toBe(2);
    }));

  test('synthetic port labels are not evidence of a shared application', () =>
    fixture((_db, registry) => {
      registry.observe(port('unknown', null), { at: 1000, startNewEpisode: true });
      registry.observe(port('unknown', null), { at: 2000, startNewEpisode: true });
      registry.reconcileSource({ source: 'system', complete: true, at: 3000, rows: [] });
      expect(registry.listServices({ status: 'offline' }).total).toBe(2);
    }));

});
