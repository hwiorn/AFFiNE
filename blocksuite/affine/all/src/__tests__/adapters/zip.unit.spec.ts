import { Unzip, ZipTransformer } from '@blocksuite/affine-widget-linked-doc';
import { Schema, Text } from '@blocksuite/store';
import { TestWorkspace } from '@blocksuite/store/test';
import { describe, expect, test } from 'vitest';

import { AffineSchemas } from '../../schemas.js';
import { testStoreExtensions } from '../utils/store.js';

function createWorkspace() {
  const collection = new TestWorkspace();
  collection.storeExtensions = testStoreExtensions;
  collection.meta.initialize();
  return collection;
}

function addDoc(collection: TestWorkspace, id: string, title: string) {
  const store = collection.createDoc(id).getStore({ id });
  store.load(() => {
    const root = store.addBlock('affine:page', { title: new Text(title) });
    store.addBlock('affine:surface', {}, root);
    const note = store.addBlock('affine:note', {}, root);
    store.addBlock('affine:paragraph', { text: new Text(title) }, note);
  });
  return store;
}

async function listEntries(archive: Blob) {
  const unzip = new Unzip();
  await unzip.load(archive);
  return Array.from(unzip).map(({ path }) => path);
}

describe('zip transformer archive options', () => {
  const schema = new Schema().register(AffineSchemas);

  test('writes extra files into the archive without repacking it', async () => {
    const collection = createWorkspace();
    const store = addDoc(collection, 'doc-1', 'First');

    const archive = await ZipTransformer.exportDocsArchive(
      collection,
      schema,
      [store],
      { extraFiles: { 'workspace-meta.json': '{"docMetas":[]}' } }
    );

    const paths = await listEntries(archive);
    expect(paths).toContain('workspace-meta.json');
    expect(paths.some(path => path.endsWith('.snapshot.json'))).toBe(true);
  });

  test('rejects export when the signal is already aborted', async () => {
    const collection = createWorkspace();
    const store = addDoc(collection, 'doc-1', 'First');
    const controller = new AbortController();
    controller.abort();

    await expect(
      ZipTransformer.exportDocsArchive(collection, schema, [store], {
        signal: controller.signal,
      })
    ).rejects.toMatchObject({ name: 'AbortError' });
  });

  test('rejects import when the signal is already aborted', async () => {
    const collection = createWorkspace();
    const store = addDoc(collection, 'doc-1', 'First');
    const archive = await ZipTransformer.exportDocsArchive(collection, schema, [
      store,
    ]);
    const controller = new AbortController();
    controller.abort();

    await expect(
      ZipTransformer.importDocs(createWorkspace(), schema, archive, {
        signal: controller.signal,
      })
    ).rejects.toMatchObject({ name: 'AbortError' });
  });

  test('reuses the shared id map across separate import calls', async () => {
    const collection = createWorkspace();
    const first = addDoc(collection, 'doc-1', 'First');
    const second = addDoc(collection, 'doc-2', 'Second');
    const firstArchive = await ZipTransformer.exportDocsArchive(
      collection,
      schema,
      [first]
    );
    const secondArchive = await ZipTransformer.exportDocsArchive(
      collection,
      schema,
      [second]
    );

    const target = createWorkspace();
    const idMap = new Map<string, string>();
    const [importedFirst] = await ZipTransformer.importDocs(
      target,
      schema,
      firstArchive,
      { idMap }
    );
    const [importedSecond] = await ZipTransformer.importDocs(
      target,
      schema,
      secondArchive,
      { idMap }
    );

    expect(idMap.get('doc-1')).toBe(importedFirst?.id);
    expect(idMap.get('doc-2')).toBe(importedSecond?.id);
  });
});
