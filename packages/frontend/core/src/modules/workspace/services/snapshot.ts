import {
  Unzip,
  Zip,
  ZipTransformer,
} from '@blocksuite/affine/widgets/linked-doc';
import * as Y from 'yjs';

import { getAFFiNEWorkspaceSchema } from '../global-schema';
import type { Workspace } from '../entities/workspace';

/** Portable content snapshot for every document currently in a workspace. */
export async function exportWorkspaceSnapshot(workspace: Workspace) {
  await workspace.engine.blob.fullDownload();
  await workspace.engine.doc.waitForSynced();
  const docsArchive = await ZipTransformer.exportDocs(
    workspace.docCollection,
    getAFFiNEWorkspaceSchema(),
    Array.from(workspace.docCollection.docs.values()).map(doc => doc.getStore())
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
  return zip.generate();
}

/** Add documents from a portable AFFiNE snapshot without deleting existing docs. */
export async function importWorkspaceSnapshot(
  workspace: Workspace,
  archive: Blob
) {
  const unzip = new Unzip();
  await unzip.load(archive);
  for (const { path, content } of unzip) {
    if (path !== 'workspace-meta.yjs') continue;
    Y.applyUpdate(
      workspace.docCollection.doc,
      new Uint8Array(await content.arrayBuffer())
    );
    break;
  }
  return ZipTransformer.importDocs(
    workspace.docCollection,
    getAFFiNEWorkspaceSchema(),
    archive
  );
}
