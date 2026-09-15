import { ZipTransformer } from '@blocksuite/affine/widgets/linked-doc';

import { getAFFiNEWorkspaceSchema } from '../global-schema';
import type { Workspace } from '../entities/workspace';

/** Portable content snapshot for every document currently in a workspace. */
export async function exportWorkspaceSnapshot(workspace: Workspace) {
  await workspace.engine.blob.fullDownload();
  await workspace.engine.doc.waitForSynced();
  return ZipTransformer.exportDocs(
    workspace.docCollection,
    getAFFiNEWorkspaceSchema(),
    Array.from(workspace.docCollection.docs.values()).map(doc => doc.getStore())
  );
}

/** Add documents from a portable AFFiNE snapshot without deleting existing docs. */
export async function importWorkspaceSnapshot(
  workspace: Workspace,
  archive: Blob
) {
  return ZipTransformer.importDocs(
    workspace.docCollection,
    getAFFiNEWorkspaceSchema(),
    archive
  );
}
