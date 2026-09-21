import {
  replaceIdMiddleware,
  titleMiddleware,
} from '@blocksuite/affine-shared/adapters';
import { sha } from '@blocksuite/global/utils';
import type { DocSnapshot, Schema, Store, Workspace } from '@blocksuite/store';
import { extMimeMap, getAssetName, Transformer } from '@blocksuite/store';

import { download, throwIfAborted, Unzip, Zip } from './utils.js';

export type ExportDocsArchiveOptions = {
  /** Cancels serialization and compression between documents and blobs. */
  signal?: AbortSignal;
  /**
   * Extra entries written into the archive next to the document snapshots,
   * keyed by their path inside the ZIP. Lets callers ship workspace-level
   * payloads without unpacking and repacking a finished archive.
   */
  extraFiles?: Record<string, Blob | File | string>;
};

export type ImportDocsOptions = {
  /** Cancels reading and importing between snapshots. */
  signal?: AbortSignal;
  /**
   * Old id -> new id mapping reused across calls. Pass the same map to every
   * batch of a single import so references that cross a batch boundary resolve
   * to the id the referenced document actually received.
   */
  idMap?: Map<string, string>;
};

async function exportDocsArchive(
  collection: Workspace,
  schema: Schema,
  docs: Store[],
  options: ExportDocsArchiveOptions = {}
) {
  const { signal, extraFiles } = options;
  throwIfAborted(signal);
  const zip = new Zip();
  const job = new Transformer({
    schema,
    blobCRUD: collection.blobSync,
    docCRUD: {
      create: (id: string) => collection.createDoc(id).getStore({ id }),
      get: (id: string) => collection.getDoc(id)?.getStore({ id }) ?? null,
      delete: (id: string) => collection.removeDoc(id),
    },
    middlewares: [
      replaceIdMiddleware(collection.idGenerator),
      titleMiddleware(collection.meta.docMetas),
    ],
  });

  const snapshots: DocSnapshot[] = [];
  for (const doc of docs) {
    throwIfAborted(signal);
    const snapshot = job.docToSnapshot(doc);
    if (snapshot) {
      snapshots.push(snapshot);
    }
  }

  for (const snapshot of snapshots) {
    throwIfAborted(signal);
    // Use the title and id as the snapshot file name
    const title = snapshot.meta.title || 'untitled';
    const id = snapshot.meta.id;
    const snapshotName = `${title}-${id}.snapshot.json`;
    await zip.file(snapshotName, JSON.stringify(snapshot, null, 2));
  }

  const assets = zip.folder('assets');
  const pathBlobIdMap = job.assetsManager.getPathBlobIdMap();
  const assetsMap = job.assets;

  // Add blobs to assets folder, if failed, log the error and continue
  const results = await Promise.all(
    Array.from(pathBlobIdMap.values()).map(async blobId => {
      throwIfAborted(signal);
      try {
        await job.assetsManager.readFromBlob(blobId);
        const ext = getAssetName(assetsMap, blobId).split('.').at(-1);
        const blob = assetsMap.get(blobId);
        if (blob) {
          await assets.file(`${blobId}.${ext}`, blob);
          return { success: true, blobId };
        }
        return { success: false, blobId, error: 'Blob not found' };
      } catch (error) {
        console.error(`Failed to process blob: ${blobId}`, error);
        return { success: false, blobId, error };
      }
    })
  );

  const failures = results.filter(r => !r.success);
  if (failures.length > 0) {
    console.warn(`Failed to process ${failures.length} blobs:`, failures);
  }

  for (const [path, content] of Object.entries(extraFiles ?? {})) {
    throwIfAborted(signal);
    await zip.file(path, content);
  }

  throwIfAborted(signal);
  return await zip.generate();
}

async function exportDocs(
  collection: Workspace,
  schema: Schema,
  docs: Store[]
) {
  const archive = await exportDocsArchive(collection, schema, docs);
  download(archive, `${collection.id}.bs.zip`);
  return archive;
}

async function importDocs(
  collection: Workspace,
  schema: Schema,
  imported: Blob,
  options: ImportDocsOptions = {}
) {
  const { signal, idMap } = options;
  throwIfAborted(signal);
  const unzip = new Unzip();
  await unzip.load(imported);

  const assetBlobs: [string, Blob][] = [];
  const snapshotsBlobs: Blob[] = [];

  for (const { path, content: blob } of unzip) {
    throwIfAborted(signal);
    if (path.includes('MACOSX') || path.includes('DS_Store')) {
      continue;
    }

    if (path.startsWith('assets/')) {
      assetBlobs.push([path, blob]);
      continue;
    }

    if (path === 'info.json') {
      continue;
    }

    if (path.endsWith('.snapshot.json')) {
      snapshotsBlobs.push(blob);
      continue;
    }
  }

  const job = new Transformer({
    schema,
    blobCRUD: collection.blobSync,
    docCRUD: {
      create: (id: string) => collection.createDoc(id).getStore({ id }),
      get: (id: string) => collection.getDoc(id)?.getStore({ id }) ?? null,
      delete: (id: string) => collection.removeDoc(id),
    },
    middlewares: [
      replaceIdMiddleware(collection.idGenerator, idMap),
      titleMiddleware(collection.meta.docMetas),
    ],
  });
  const assetsMap = job.assets;

  assetBlobs.forEach(([name, blob]) => {
    const nameWithExt = name.replace('assets/', '');
    const assetsId = nameWithExt.replace(/\.[^/.]+$/, '');
    const ext = nameWithExt.split('.').at(-1) ?? '';
    const mime = extMimeMap.get(ext) ?? '';
    const file = new File([blob], nameWithExt, {
      type: mime,
    });
    assetsMap.set(assetsId, file);
  });

  return Promise.all(
    snapshotsBlobs.map(async blob => {
      throwIfAborted(signal);
      const json = await blob.text();
      const snapshot = JSON.parse(json) as DocSnapshot;
      const tasks: Promise<void>[] = [];

      job.walk(snapshot, block => {
        const sourceId = block.props?.sourceId as string | undefined;

        if (sourceId && sourceId.startsWith('/')) {
          const removeSlashId = sourceId.replace(/^\//, '');

          if (assetsMap.has(removeSlashId)) {
            const blob = assetsMap.get(removeSlashId)!;

            tasks.push(
              blob
                .arrayBuffer()
                .then(buffer => sha(buffer))
                .then(hash => {
                  assetsMap.set(hash, blob);
                  block.props.sourceId = hash;
                })
            );
          }
        }
      });

      await Promise.all(tasks);

      return job.snapshotToDoc(snapshot);
    })
  );
}

export const ZipTransformer = {
  exportDocsArchive,
  exportDocs,
  importDocs,
};
