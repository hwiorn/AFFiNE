# Workspace Snapshot Import and Export Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `subagent-driven-dev` skill (recommended) or this skill's EXECUTE mode. Steps use `- [ ]` syntax for tracking.

**Goal:** Let workspace owners/admins export and additively import a complete Blocksuite workspace snapshot ZIP after synchronization.
**Architecture:** A workspace-scoped client service wraps the existing `ZipTransformer`; settings UI is only the authorization/synchronization/download shell. No server database dump, Markdown mirror, or Electron IPC is introduced.
**Tech Stack:** React, Blocksuite `ZipTransformer`, workspace engine, Vitest.
**Spec:** docs/specs/2026-09-15-workspace-snapshot-export-design.md
**Allium:** docs/requirements/2026-09-15-workspace-snapshot-export.allium

---

## File map

- Create: `packages/frontend/core/src/modules/workspace-snapshot/services/workspace-snapshot.ts` — sync-gated ZIP import/export service.
- Create: `packages/frontend/core/src/modules/workspace-snapshot/index.ts` — framework module registration.
- Create: `packages/frontend/core/src/modules/workspace-snapshot/services/workspace-snapshot.spec.ts` — transformer, sync, and error tests.
- Modify: `packages/frontend/core/src/desktop/dialogs/setting/workspace-setting/storage/export.tsx` — owner/admin actions and progress UI.
- Modify: `packages/frontend/core/src/desktop/dialogs/import/index.tsx` or workspace settings imports — route ZIP selection through the service rather than the debug global.
- Modify: `packages/frontend/core/src/desktop/pages/workspace/index.tsx` — remove the supported-flow dependence on `window.exportWorkspaceSnapshot`/`window.importWorkspaceSnapshot`.
- Modify: workspace settings i18n source/generation — action, warning, success, and failure labels.
- Create: tests for role denial and ZIP round trip in the existing settings/service test locations.

### Task 1: Define service contract with a failing full-sync test

- [ ] **Step 1: Write the failing service test**

```ts
it('synchronizes blobs and documents before exporting all stores', async () => {
  await service.export(workspace);
  expect(workspace.engine.blob.fullDownload).toHaveBeenCalledOnce();
  expect(workspace.engine.doc.waitForSynced).toHaveBeenCalledOnce();
  expect(ZipTransformer.exportDocs).toHaveBeenCalledWith(
    workspace.docCollection,
    getAFFiNEWorkspaceSchema(),
    expect.arrayContaining([rootStore, childStore])
  );
});
```

- [ ] **Step 2: Run test — must fail**
      Run: `yarn workspace @affine/core test workspace-snapshot`
      Expected: FAIL because `WorkspaceSnapshotService` does not exist.

- [ ] **Step 3: Implement the synchronization-gated export port**

```ts
await workspace.engine.blob.fullDownload();
await workspace.engine.doc.waitForSynced();
await ZipTransformer.exportDocs(
  workspace.docCollection,
  getAFFiNEWorkspaceSchema(),
  [...workspace.docCollection.docs.values()].map(doc => doc.getStore())
);
```

- [ ] **Step 4: Run test — must pass**
      Run: `yarn workspace @affine/core test workspace-snapshot`
      Expected: PASS for ordered synchronization and all-document collection.

- [ ] **Step 5: Commit**
      `git commit -am "feat(core): add workspace snapshot export service"`

### Task 2: Prove portable archive round-trip and import atomicity

- [ ] **Step 1: Write failing ZIP fixture tests**

```ts
it('imports a valid exported ZIP into a fresh collection', async () => {
  const archive = await service.export(sourceWorkspace);
  await targetService.import(targetWorkspace, archive);
  expect(targetWorkspace.docCollection.get(docId)?.getStore()).toMatchObject(
    sourceStore
  );
});

it('does not publish partial docs when transformer validation fails', async () => {
  await expect(service.import(workspace, malformedZip)).rejects.toThrow(
    'Invalid workspace snapshot'
  );
  expect(workspace.docCollection.docs.size).toBe(beforeCount);
});
```

- [ ] **Step 2: Run test — must fail**
      Run: `yarn workspace @affine/core test workspace-snapshot`
      Expected: FAIL because import has no atomic staging/error mapping.

- [ ] **Step 3: Implement additive import and user-safe error mapping**

```ts
const imported = await ZipTransformer.importDocs(
  workspace.docCollection,
  getAFFiNEWorkspaceSchema(),
  archive
);
return imported.filter((doc): doc is NonNullable<typeof doc> => Boolean(doc));
```

- [ ] **Step 4: Run tests — must pass**
      Run: `yarn workspace @affine/core test workspace-snapshot`
      Expected: valid fixture preserves docs/assets; malformed archive causes no observed mutation.

- [ ] **Step 5: Commit**
      `git commit -am "feat(core): add workspace snapshot import service"`

### Task 3: Add role-gated settings UI and downloads

- [ ] **Step 1: Write failing UI tests**

```tsx
it('hides import and export for a collaborator', () => {
  render(<WorkspaceSnapshotPanel workspace={collaboratorWorkspace} />);
  expect(screen.queryByRole('button', { name: /export snapshot/i })).toBeNull();
});
```

- [ ] **Step 2: Run test — must fail**
      Run: `yarn workspace @affine/core test workspace-setting/storage`
      Expected: FAIL because the current panel exposes only Electron DB backup and has no role gate.

- [ ] **Step 3: Add owner/admin gating, file input, download naming, and progress state**

```ts
const canManageSnapshots =
  role === WorkspaceRole.Owner || role === WorkspaceRole.Admin;
if (!canManageSnapshots) return null;
const filename = `${sanitizeFileName(workspace.name$.value ?? 'workspace')}-${new Date().toISOString()}.zip`;
```

- [ ] **Step 4: Run tests — must pass**
      Run: `yarn workspace @affine/core test workspace-setting/storage workspace-snapshot`
      Expected: role denial, full-sync progress, user cancellation, and successful download/import states pass.

- [ ] **Step 5: Commit**
      `git commit -am "feat(core): expose workspace snapshot transfer"`

### Task 4: Remove debug-only flow from supported paths and verify boundaries

- [ ] **Step 1: Write failing metadata-leak assertion**

```ts
expect(JSON.stringify(await service.export(workspace))).not.toMatch(
  /encryptedApiKey|workspaceMember|aiSession/
);
```

- [ ] **Step 2: Run test — must fail**
      Run: `yarn workspace @affine/core test workspace-snapshot`
      Expected: FAIL until fixture and service API make the snapshot boundary explicit.

- [ ] **Step 3: Remove the public supported-flow use of window globals and document archive scope**

```ts
delete window.exportWorkspaceSnapshot;
delete window.importWorkspaceSnapshot;
```

- [ ] **Step 4: Run full targeted verification**
      Run: `yarn workspace @affine/core test workspace-snapshot workspace-setting/storage && yarn workspace @affine/core typecheck`
      Expected: PASS; archive carries document snapshots/blobs only and Electron backup remains unchanged.

- [ ] **Step 5: Commit**
      `git commit -am "refactor(core): replace debug workspace snapshot flow"`
