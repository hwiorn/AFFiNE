import { describe, expect, test, vi } from 'vitest';
import * as Y from 'yjs';

const exportDocs = vi.fn();
const importDocs = vi.fn();
let entries: Array<{ path: string; content: Blob }> = [];
const files = vi.fn();

vi.mock('@blocksuite/affine/widgets/linked-doc', () => ({
  ZipTransformer: { exportDocs, importDocs },
  Unzip: class {
    load = vi.fn(async () => {});
    *[Symbol.iterator]() {
      yield* entries;
    }
  },
  Zip: class {
    file = files;
    generate = vi.fn(async () => new Blob(['snapshot']));
  },
}));

vi.mock('../global-schema', () => ({
  getAFFiNEWorkspaceSchema: () => 'workspace-schema',
}));

describe('workspace snapshots', () => {
  test('downloads blobs, waits for sync, and exports every document', async () => {
    const { exportWorkspaceSnapshot } = await import('./snapshot');
    const fullDownload = vi.fn(async () => {});
    const waitForSynced = vi.fn(async () => {});
    const firstStore = { id: 'first' };
    const secondStore = { id: 'second' };
    exportDocs.mockResolvedValue(new Blob(['docs']));
    entries = [{ path: 'first.snapshot.json', content: new Blob(['{}']) }];
    const workspace = {
      engine: {
        blob: { fullDownload },
        doc: { waitForSynced },
      },
      docCollection: {
        doc: new Y.Doc(),
        docs: new Map([
          ['first', { getStore: () => firstStore }],
          ['second', { getStore: () => secondStore }],
        ]),
      },
    };

    await exportWorkspaceSnapshot(workspace as never);

    expect(fullDownload).toHaveBeenCalledOnce();
    expect(waitForSynced).toHaveBeenCalledOnce();
    expect(exportDocs).toHaveBeenCalledWith(
      workspace.docCollection,
      'workspace-schema',
      [firstStore, secondStore]
    );
    expect(files).toHaveBeenCalledWith('workspace-meta.yjs', expect.any(Blob));
  });

  test('imports an archive into the target workspace schema', async () => {
    const { importWorkspaceSnapshot } = await import('./snapshot');
    const archive = new Blob(['snapshot'], { type: 'application/zip' });
    const doc = new Y.Doc();
    const source = new Y.Doc();
    source.getMap('meta').set('collections', 'kept');
    entries = [
      {
        path: 'workspace-meta.yjs',
        content: new Blob([Y.encodeStateAsUpdate(source)]),
      },
    ];
    const docCollection = { docs: new Map(), doc };

    await importWorkspaceSnapshot({ docCollection } as never, archive);

    expect(importDocs).toHaveBeenCalledWith(
      docCollection,
      'workspace-schema',
      archive
    );
    expect(doc.getMap('meta').get('collections')).toBe('kept');
  });
});
