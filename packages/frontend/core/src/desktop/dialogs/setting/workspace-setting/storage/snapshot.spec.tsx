// @vitest-environment happy-dom
import { Text } from '@blocksuite/affine/store';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { Doc as YDoc } from 'yjs';

import type { Workspace } from '../../../../../modules/workspace';
import { WorkspaceImpl } from '../../../../../modules/workspace/impls/workspace';
import { WorkspaceSnapshotPanel } from './snapshot';

vi.mock('@affine/i18n', () => {
  const translate = (key: string) => key;
  return {
    useI18n: () =>
      new Proxy(
        { t: translate },
        {
          get: (target, key: string) =>
            key in target
              ? (target as Record<string, unknown>)[key]
              : () => translate(key),
        }
      ),
  };
});

function createWorkspace() {
  const collection = new WorkspaceImpl({
    id: 'panel-workspace',
    rootDoc: new YDoc({ guid: 'panel-workspace' }),
  });
  collection.meta.initialize();
  const store = collection.createDoc('doc-1').getStore({ id: 'doc-1' });
  store.load(() => {
    store.addBlock('affine:page', { title: new Text('First') });
  });
  return {
    id: 'panel-workspace',
    docCollection: collection,
    name$: { getValue: () => 'My workspace' },
    engine: {
      blob: { fullDownload: vi.fn(async () => {}) },
      doc: { waitForSynced: vi.fn(async () => {}) },
    },
  } as unknown as Workspace;
}

let createObjectURL: ReturnType<typeof vi.fn>;
let revokeObjectURL: ReturnType<typeof vi.fn>;
let clicked: HTMLAnchorElement[];
let revokedInClickTask: boolean;

beforeEach(() => {
  clicked = [];
  revokedInClickTask = false;
  createObjectURL = vi.fn(() => 'blob:snapshot');
  revokeObjectURL = vi.fn();
  vi.stubGlobal('URL', {
    ...URL,
    createObjectURL,
    revokeObjectURL,
  });
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(
    function (this: HTMLAnchorElement) {
      const before = revokeObjectURL.mock.calls.length;
      clicked.push(this);
      // Runs before any timer, so it only sees revocations made in the same task
      // as the click.
      queueMicrotask(() => {
        revokedInClickTask = revokeObjectURL.mock.calls.length > before;
      });
    }
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test('exports an archive through a browser download without a desktop dialog', async () => {
  const workspace = createWorkspace();
  render(<WorkspaceSnapshotPanel workspace={workspace} />);

  fireEvent.click(screen.getByTestId('export-workspace-snapshot'));

  await waitFor(() => expect(clicked).toHaveLength(1));
  expect(createObjectURL).toHaveBeenCalledOnce();
  expect(clicked[0].download).toBe('My workspace.affine.zip');
  await waitFor(() =>
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:snapshot')
  );
  // The object URL must outlive the click task, or some browsers drop the
  // download before it starts.
  expect(revokedInClickTask).toBe(false);
});
