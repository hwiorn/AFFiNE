import { describe, expect, test, vi } from 'vitest';

const exportDocs = vi.fn();
const importDocs = vi.fn();

vi.mock('@blocksuite/affine/widgets/linked-doc', () => ({
  ZipTransformer: { exportDocs, importDocs },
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
    const workspace = {
      engine: {
        blob: { fullDownload },
        doc: { waitForSynced },
      },
      docCollection: {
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
  });

  test('imports an archive into the target workspace schema', async () => {
    const { importWorkspaceSnapshot } = await import('./snapshot');
    const archive = new Blob(['snapshot'], { type: 'application/zip' });
    const docCollection = { docs: new Map() };

    await importWorkspaceSnapshot({ docCollection } as never, archive);

    expect(importDocs).toHaveBeenCalledWith(
      docCollection,
      'workspace-schema',
      archive
    );
  });
});
