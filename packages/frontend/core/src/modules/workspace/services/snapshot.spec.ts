// @vitest-environment happy-dom
import { Text } from '@blocksuite/affine/store';
import { describe, expect, test, vi } from 'vitest';
import { Array as YArray, Doc as YDoc } from 'yjs';

import type { Workspace } from '../entities/workspace';
import { WorkspaceImpl } from '../impls/workspace';
import { exportWorkspaceSnapshot, importWorkspaceSnapshot } from './snapshot';

function createCollection(id: string) {
  const collection = new WorkspaceImpl({
    id,
    rootDoc: new YDoc({ guid: id }),
  });
  collection.meta.initialize();
  return collection;
}

function asWorkspace(collection: WorkspaceImpl) {
  return {
    docCollection: collection,
    engine: {
      blob: { fullDownload: vi.fn(async () => {}) },
      doc: { waitForSynced: vi.fn(async () => {}) },
    },
  } as unknown as Workspace;
}

/** Builds a workspace with doc B, and doc A which links B inline, embeds B, and shows a blob. */
async function createSourceCollection() {
  const collection = createCollection('source-workspace');
  const blob = new File([new Uint8Array([1, 2, 3, 4])], 'pic.png', {
    type: 'image/png',
  });
  await collection.blobSync.set('blob-1', blob);

  const storeB = collection.createDoc('doc-b').getStore({ id: 'doc-b' });
  storeB.load(() => {
    const root = storeB.addBlock('affine:page', { title: new Text('Target') });
    storeB.addBlock('affine:surface', {}, root);
    const note = storeB.addBlock('affine:note', {}, root);
    storeB.addBlock('affine:paragraph', { text: new Text('hello') }, note);
  });

  const storeA = collection.createDoc('doc-a').getStore({ id: 'doc-a' });
  storeA.load(() => {
    const root = storeA.addBlock('affine:page', { title: new Text('Source') });
    storeA.addBlock('affine:surface', {}, root);
    const note = storeA.addBlock('affine:note', {}, root);
    const paragraphId = storeA.addBlock(
      'affine:paragraph',
      { text: new Text('link') },
      note
    );
    const paragraph = storeA.getBlock(paragraphId)?.model as never as {
      props: { text: Text };
    };
    paragraph.props.text.format(0, 4, {
      reference: { type: 'LinkedPage', pageId: 'doc-b' },
    });
    storeA.addBlock('affine:embed-linked-doc', { pageId: 'doc-b' }, note);
    storeA.addBlock('affine:image', { sourceId: 'blob-1' }, note);
  });

  collection.meta.setProperties({
    tags: { options: [{ id: 'tag-1', value: 'Ideas', color: 'red' }] },
  });
  collection.meta.setDocMeta('doc-a', { tags: ['tag-1'] });
  const setting = collection.doc.getMap('setting');
  const collections = new YArray<unknown>();
  collections.push([
    {
      id: 'collection-1',
      name: 'Everything',
      rules: { filters: [] },
      allowList: ['doc-a', 'doc-b'],
    },
  ]);
  setting.set('collections', collections);

  return { collection, storeA, storeB };
}

function findDocIdByTitle(collection: WorkspaceImpl, title: string) {
  const meta = collection.meta.docMetas.find(doc => doc.title === title);
  return meta?.id;
}

function readSettingCollections(collection: WorkspaceImpl) {
  const value = collection.doc.getMap('setting').get('collections');
  return value instanceof YArray ? (value.toJSON() as any[]) : [];
}

describe('workspace snapshots', () => {
  // batchSize 1 forces one batch per document so cross-batch references are exercised.
  async function importAcrossBatches() {
    const { collection: source } = await createSourceCollection();
    const archive = await exportWorkspaceSnapshot(asWorkspace(source));
    const target = createCollection('target-workspace');
    await importWorkspaceSnapshot(asWorkspace(target), archive, {
      batchSize: 1,
    });
    return {
      target,
      newAId: findDocIdByTitle(target, 'Source'),
      newBId: findDocIdByTitle(target, 'Target'),
    };
  }

  test('rewrites links to documents imported in a different batch', async () => {
    const { target, newAId, newBId } = await importAcrossBatches();
    expect(target.docs.size).toBe(2);
    expect(newAId).toBeDefined();
    expect(newBId).toBeDefined();

    const storeA = target.getDoc(newAId!)!.getStore({ id: newAId! });
    const embed = storeA
      .getAllModels()
      .find(model => model.flavour === 'affine:embed-linked-doc') as never as {
      props: { pageId: string };
    };
    expect(embed.props.pageId).toBe(newBId);

    const paragraph = storeA
      .getAllModels()
      .find(model => model.flavour === 'affine:paragraph') as never as {
      props: { text: Text };
    };
    const reference = paragraph.props.text
      .toDelta()
      .find(delta => delta.attributes?.reference)?.attributes?.reference;
    expect(reference?.pageId).toBe(newBId);
  });

  test('remaps workspace metadata onto the imported document ids', async () => {
    const { target, newAId, newBId } = await importAcrossBatches();

    // No ghost metadata: every doc meta entry points at a document that exists.
    expect(target.meta.docMetas).toHaveLength(2);
    for (const meta of target.meta.docMetas) {
      expect(target.docs.has(meta.id)).toBe(true);
    }

    // Tag definitions survive and stay attached to the remapped document.
    expect(target.meta.properties.tags?.options).toEqual([
      { id: 'tag-1', value: 'Ideas', color: 'red' },
    ]);
    expect(target.meta.getDocMeta(newAId!)?.tags).toEqual(['tag-1']);

    // Collection membership is rewritten to the new document ids.
    const collections = readSettingCollections(target);
    expect(collections).toHaveLength(1);
    const byId = (left: string, right: string) => left.localeCompare(right);
    expect([...collections[0].allowList].sort(byId)).toEqual(
      [newAId!, newBId!].sort(byId)
    );
  });

  test('returns one group of imported stores per batch', async () => {
    const { collection: source } = await createSourceCollection();
    const archive = await exportWorkspaceSnapshot(asWorkspace(source));
    const target = createCollection('target-workspace');

    const imported = await importWorkspaceSnapshot(
      asWorkspace(target),
      archive,
      { batchSize: 1 }
    );

    expect(imported).toHaveLength(2);
    expect(imported.flat().map(store => store?.id)).toEqual(
      expect.arrayContaining([...target.docs.keys()])
    );
  });

  test('adds tag options to a workspace that already defines its own', async () => {
    const { collection: source } = await createSourceCollection();
    const archive = await exportWorkspaceSnapshot(asWorkspace(source));

    const target = createCollection('target-workspace');
    target.meta.setProperties({
      tags: { options: [{ id: 'tag-0', value: 'Existing', color: 'blue' }] },
    });

    await importWorkspaceSnapshot(asWorkspace(target), archive);

    expect(target.meta.properties.tags?.options).toEqual([
      { id: 'tag-0', value: 'Existing', color: 'blue' },
      { id: 'tag-1', value: 'Ideas', color: 'red' },
    ]);
  });

  test('carries referenced blobs into the target workspace', async () => {
    const { target } = await importAcrossBatches();
    await expect(target.blobSync.get('blob-1')).resolves.toBeTruthy();
  });

  test('does not overwrite the target workspace name or leak per-user settings', async () => {
    const { collection: source } = await createSourceCollection();
    source.doc.getMap('meta').set('name', 'Source workspace');
    source.doc.getMap('settings').set('user-1', new YDoc({ guid: 'user-1' }));
    const archive = await exportWorkspaceSnapshot(asWorkspace(source));

    const target = createCollection('target-workspace');
    target.doc.getMap('meta').set('name', 'My workspace');
    await importWorkspaceSnapshot(asWorkspace(target), archive);

    expect(target.doc.getMap('meta').get('name')).toBe('My workspace');
    expect(target.doc.getMap('settings').size).toBe(0);
  });

  test('imports additively without removing existing documents', async () => {
    const { collection: source } = await createSourceCollection();
    const archive = await exportWorkspaceSnapshot(asWorkspace(source));

    const target = createCollection('target-workspace');
    const existing = target.createDoc('existing-doc').getStore({
      id: 'existing-doc',
    });
    existing.load(() => {
      existing.addBlock('affine:page', { title: new Text('Existing') });
    });

    await importWorkspaceSnapshot(asWorkspace(target), archive);

    expect(target.docs.has('existing-doc')).toBe(true);
    expect(target.docs.size).toBe(3);
  });

  test('reports batches and stops before exporting when cancelled', async () => {
    const { collection: source } = await createSourceCollection();
    const controller = new AbortController();
    const progress = vi.fn((value: { phase: string }) => {
      if (value.phase === 'documents') controller.abort();
    });

    await expect(
      exportWorkspaceSnapshot(asWorkspace(source), {
        signal: controller.signal,
        onProgress: progress,
        batchSize: 1,
      })
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(progress).toHaveBeenCalledWith({
      phase: 'documents',
      completed: 1,
      total: 2,
    });
  });

  test('propagates cancellation into archive generation', async () => {
    const { collection: source } = await createSourceCollection();
    const controller = new AbortController();
    controller.abort();

    await expect(
      exportWorkspaceSnapshot(asWorkspace(source), {
        signal: controller.signal,
      })
    ).rejects.toMatchObject({ name: 'AbortError' });
  });

  test('stops importing when cancelled between batches', async () => {
    const { collection: source } = await createSourceCollection();
    const archive = await exportWorkspaceSnapshot(asWorkspace(source));
    const target = createCollection('target-workspace');
    const controller = new AbortController();

    await expect(
      importWorkspaceSnapshot(asWorkspace(target), archive, {
        batchSize: 1,
        signal: controller.signal,
        onProgress: value => {
          if (value.phase === 'importing') controller.abort();
        },
      })
    ).rejects.toMatchObject({ name: 'AbortError' });
  });
});
