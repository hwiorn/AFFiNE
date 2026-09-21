import type { DocMeta, DocsPropertiesMeta } from '@blocksuite/affine/store';
import {
  Unzip,
  Zip,
  ZipTransformer,
} from '@blocksuite/affine/widgets/linked-doc';
import * as Y from 'yjs';

import type { Workspace } from '../entities/workspace';
import { getAFFiNEWorkspaceSchema } from '../global-schema';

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

/**
 * Workspace-level metadata that is not part of any document snapshot.
 *
 * Only the fields listed here travel with an archive. The workspace root
 * document also holds per-user setting sub-documents keyed by account id, so
 * the whole root state is never exported.
 */
type WorkspaceMetaSnapshot = {
  docMetas: DocMeta[];
  properties: DocsPropertiesMeta | null;
  collections: Array<{
    id: string;
    allowList?: string[];
    [key: string]: unknown;
  }>;
};

const WORKSPACE_META_ENTRY = 'workspace-meta.json';

type DocCollection = Workspace['docCollection'];

function assertNotCancelled(signal?: AbortSignal) {
  if (signal?.aborted)
    throw new DOMException('Snapshot transfer cancelled', 'AbortError');
}

async function yieldToBrowser() {
  await new Promise<void>(resolve => setTimeout(resolve, 0));
}

function readWorkspaceMeta(rootDoc: Y.Doc): WorkspaceMetaSnapshot {
  const meta = rootDoc.getMap('meta').toJSON() as {
    pages?: unknown;
    properties?: DocsPropertiesMeta;
  };
  const setting = rootDoc.getMap('setting').toJSON() as {
    collections?: unknown;
  };
  return {
    docMetas: Array.isArray(meta.pages) ? (meta.pages as DocMeta[]) : [],
    properties: meta.properties ?? null,
    collections: Array.isArray(setting.collections)
      ? (setting.collections as WorkspaceMetaSnapshot['collections'])
      : [],
  };
}

function parseWorkspaceMeta(raw: string): WorkspaceMetaSnapshot {
  const parsed = JSON.parse(raw) as Partial<WorkspaceMetaSnapshot>;
  return {
    docMetas: Array.isArray(parsed.docMetas) ? parsed.docMetas : [],
    properties: parsed.properties ?? null,
    collections: Array.isArray(parsed.collections) ? parsed.collections : [],
  };
}

function mergeTagOptions(
  docCollection: DocCollection,
  properties: DocsPropertiesMeta | null
) {
  const incoming = properties?.tags?.options;
  if (!incoming?.length) return;
  // Read through Yjs rather than the live meta proxy: the merged value is
  // written back, and reassigning already attached Yjs types would fail.
  const current = (
    docCollection.doc.getMap('meta').toJSON() as {
      properties?: DocsPropertiesMeta;
    }
  ).properties;
  const options = [...(current?.tags?.options ?? [])];
  for (const option of incoming) {
    if (!options.some(existing => existing.id === option.id)) {
      options.push(option);
    }
  }
  docCollection.meta.setProperties({ ...current, tags: { options } });
}

function mergeDocMetas(
  docCollection: DocCollection,
  docMetas: DocMeta[],
  remap: (id: string) => string
) {
  for (const docMeta of docMetas) {
    const id = remap(docMeta.id);
    // A snapshot may describe documents that were not imported (for example a
    // truncated archive). Writing their metadata would create entries pointing
    // at documents that do not exist, so only known documents are updated.
    if (!docCollection.meta.getDocMeta(id)) continue;
    const { id: _originalId, ...rest } = docMeta;
    docCollection.meta.setDocMeta(id, rest);
  }
}

function mergeCollections(
  docCollection: DocCollection,
  collections: WorkspaceMetaSnapshot['collections'],
  remap: (id: string) => string
) {
  if (!collections.length) return;
  const setting = docCollection.doc.getMap('setting');
  const stored = setting.get('collections');
  let target: Y.Array<unknown>;
  if (stored instanceof Y.Array) {
    target = stored;
  } else {
    target = new Y.Array();
    setting.set('collections', target);
  }
  const existing = new Set(
    (target.toJSON() as Array<{ id?: string }>).map(item => item?.id)
  );
  const additions = collections.filter(
    collection => collection?.id && !existing.has(collection.id)
  );
  if (!additions.length) return;
  target.push(
    additions.map(collection => ({
      ...collection,
      allowList: (collection.allowList ?? [])
        .map(remap)
        .filter(id => !!docCollection.meta.getDocMeta(id)),
    }))
  );
}

/**
 * Applies workspace metadata after documents were imported, rewriting every
 * document reference through the id map the import produced. Merging the raw
 * Yjs state instead would keep the original ids and publish metadata for
 * documents that no longer exist under those ids.
 */
function mergeWorkspaceMeta(
  docCollection: DocCollection,
  snapshot: WorkspaceMetaSnapshot,
  idMap: Map<string, string>
) {
  const remap = (id: string) => idMap.get(id) ?? id;
  mergeTagOptions(docCollection, snapshot.properties);
  mergeDocMetas(docCollection, snapshot.docMetas, remap);
  mergeCollections(docCollection, snapshot.collections, remap);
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
  // WorkspaceMeta owns collections, tags, favourites, and document ordering. It
  // is not a normal page store, so it is injected into the archive directly
  // instead of unpacking and repacking the finished ZIP.
  const archive = await ZipTransformer.exportDocsArchive(
    workspace.docCollection,
    getAFFiNEWorkspaceSchema(),
    stores,
    {
      signal: options.signal,
      extraFiles: {
        [WORKSPACE_META_ENTRY]: JSON.stringify(
          readWorkspaceMeta(workspace.docCollection.doc)
        ),
      },
    }
  );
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
  const metaEntry = entries.find(({ path }) => path === WORKSPACE_META_ENTRY);
  const meta = metaEntry
    ? parseWorkspaceMeta(await metaEntry.content.text())
    : null;
  const snapshots = entries.filter(({ path }) =>
    path.endsWith('.snapshot.json')
  );
  const assets = entries.filter(({ path }) => path.startsWith('assets/'));

  // Every batch shares one id map so a reference to a document imported in
  // another batch resolves to the id that document actually received. Seeding
  // the map up front also makes references that point forwards resolvable.
  const idMap = new Map<string, string>();
  for (const { content } of snapshots) {
    assertNotCancelled(options.signal);
    const id = (JSON.parse(await content.text()) as { meta?: { id?: string } })
      .meta?.id;
    if (typeof id === 'string' && !idMap.has(id)) {
      idMap.set(id, workspace.docCollection.idGenerator());
    }
  }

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
        await zip.generate(),
        { idMap, signal: options.signal }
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
  if (meta) {
    mergeWorkspaceMeta(workspace.docCollection, meta, idMap);
  }
  options.onProgress?.({
    phase: 'complete',
    completed: snapshots.length,
    total: snapshots.length,
  });
  return imported;
}
