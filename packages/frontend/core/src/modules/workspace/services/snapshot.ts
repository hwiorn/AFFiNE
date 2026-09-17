import {
  Unzip,
  Zip,
  ZipTransformer,
} from '@blocksuite/affine/widgets/linked-doc';
import * as Y from 'yjs';

import { getAFFiNEWorkspaceSchema } from '../global-schema';
import type { Workspace } from '../entities/workspace';

export type WorkspaceSnapshotProgress = {
  phase: 'preparing' | 'documents' | 'importing' | 'complete';
  completed: number;
  total: number;
};

export type WorkspaceSnapshotOptions = {
  signal?: AbortSignal;
  batchSize?: number;
  onProgress?: (progress: WorkspaceSnapshotProgress) => void;
};

function assertNotCancelled(signal?: AbortSignal) {
  if (signal?.aborted)
    throw new DOMException('Snapshot transfer cancelled', 'AbortError');
}

async function yieldToBrowser() {
  await new Promise<void>(resolve => setTimeout(resolve, 0));
}

/** Portable content snapshot for every document currently in a workspace. */
export async function exportWorkspaceSnapshot(
  workspace: Workspace,
  options: WorkspaceSnapshotOptions = {}
) {
  const batchSize = options.batchSize ?? 100;
  assertNotCancelled(options.signal);
  options.onProgress?.({ phase: 'preparing', completed: 0, total: 0 });
  await workspace.engine.blob.fullDownload();
  await workspace.engine.doc.waitForSynced();
  assertNotCancelled(options.signal);
  const docs = Array.from(workspace.docCollection.docs.values());
  const stores = [];
  for (let offset = 0; offset < docs.length; offset += batchSize) {
    assertNotCancelled(options.signal);
    stores.push(
      ...docs.slice(offset, offset + batchSize).map(doc => doc.getStore())
    );
    options.onProgress?.({
      phase: 'documents',
      completed: Math.min(offset + batchSize, docs.length),
      total: docs.length,
    });
    assertNotCancelled(options.signal);
    await yieldToBrowser();
  }
  const docsArchive = await ZipTransformer.exportDocsArchive(
    workspace.docCollection,
    getAFFiNEWorkspaceSchema(),
    stores
  );
  const unzip = new Unzip();
  await unzip.load(docsArchive);
  const zip = new Zip();
  for (const { path, content } of unzip) {
    await zip.file(path, content);
  }
  // WorkspaceMeta owns collections, tags, folders, favorites, and document
  // ordering. It is not a normal page store, so export it explicitly.
  await zip.file(
    'workspace-meta.yjs',
    new Blob([Y.encodeStateAsUpdate(workspace.docCollection.doc)])
  );
  const archive = await zip.generate();
  options.onProgress?.({
    phase: 'complete',
    completed: docs.length,
    total: docs.length,
  });
  return archive;
}

/** Add documents from a portable AFFiNE snapshot without deleting existing docs. */
export async function importWorkspaceSnapshot(
  workspace: Workspace,
  archive: Blob,
  options: WorkspaceSnapshotOptions = {}
) {
  assertNotCancelled(options.signal);
  options.onProgress?.({ phase: 'preparing', completed: 0, total: 0 });
  const unzip = new Unzip();
  await unzip.load(archive);
  const entries = Array.from(unzip);
  for (const { path, content } of entries) {
    if (path !== 'workspace-meta.yjs') continue;
    Y.applyUpdate(
      workspace.docCollection.doc,
      new Uint8Array(await content.arrayBuffer())
    );
    break;
  }
  const snapshots = entries.filter(({ path }) =>
    path.endsWith('.snapshot.json')
  );
  const assets = entries.filter(({ path }) => path.startsWith('assets/'));
  const batchSize = options.batchSize ?? 100;
  const imported = [];
  for (let offset = 0; offset < snapshots.length; offset += batchSize) {
    assertNotCancelled(options.signal);
    const batch = snapshots.slice(offset, offset + batchSize);
    const text = await Promise.all(batch.map(({ content }) => content.text()));
    const zip = new Zip();
    for (let index = 0; index < batch.length; index++) {
      await zip.file(batch[index].path, text[index]);
    }
    // Include only assets referenced by this batch; asset ids are the file
    // names without extensions in the linked-doc ZIP format.
    for (const asset of assets) {
      const id = asset.path.slice('assets/'.length).replace(/\.[^.]+$/, '');
      if (text.some(snapshot => snapshot.includes(id))) {
        await zip.file(asset.path, asset.content);
      }
    }
    imported.push(
      await ZipTransformer.importDocs(
        workspace.docCollection,
        getAFFiNEWorkspaceSchema(),
        await zip.generate()
      )
    );
    options.onProgress?.({
      phase: 'importing',
      completed: Math.min(offset + batchSize, snapshots.length),
      total: snapshots.length,
    });
    assertNotCancelled(options.signal);
    await yieldToBrowser();
  }
  assertNotCancelled(options.signal);
  options.onProgress?.({
    phase: 'complete',
    completed: snapshots.length,
    total: snapshots.length,
  });
  return imported;
}
