# Workspace Snapshot Import and Export Design

## Scope

Expose the existing Blocksuite ZIP snapshot transformer as a supported workspace-level import/export flow for synchronized web and cloud workspaces. The archive contains the complete set of reachable workspace document snapshots and their referenced blobs/assets. This is distinct from Electron's local `.affine` database backup and from the open Markdown-mirror PR #15285.

## Architecture decision

**Problem:** We need a portable whole-workspace snapshot without duplicating Electron database backup or creating a second document serializer.

**Pattern:** client export/import pipeline built around `ZipTransformer`; permission and synchronization are gates before the transformer runs.

```text
Workspace settings action
  -> role and full-sync gate
  -> ZipTransformer.exportDocs / importDocs
  -> browser ZIP download / selected ZIP upload
  -> existing doc collection and blob store synchronization
```

## Export contract

The action is visible only to workspace owners/admins, on the web and in the desktop app alike. The snapshot transfer needs only a Blob download and a file input, so it is not gated on Electron; the Electron-only `saveDBFileAs` database backup remains a separate, desktop-only row. Before export, all document metadata is loaded, blobs are downloaded, and the document engine reports synchronized. `ZipTransformer.exportDocsArchive` receives every exportable document store exactly once. The browser downloads a `.zip` snapshot named from the workspace name. Failure leaves workspace data untouched and presents an actionable error.

### What the archive contains

| Included                                                                                                                                                                                      | Excluded                                                                                           |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| One `<title>-<id>.snapshot.json` per document in the workspace's document list                                                                                                                | Member accounts, roles, and invitations                                                            |
| Blobs referenced by those documents, under `assets/`                                                                                                                                          | Blobs not referenced by any exported document (orphans are not walked and not shipped)             |
| `workspace-meta.json`: document metadata (title, tags, create/update dates, favourite and trash flags), the workspace tag option list, and collection definitions including their `allowList` | The workspace name and avatar                                                                      |
|                                                                                                                                                                                               | Per-user setting sub-documents, which the workspace root document stores keyed by account id       |
|                                                                                                                                                                                               | Folders and favourites, which live in the workspace database rather than the root document         |
|                                                                                                                                                                                               | Server configuration, access tokens, BYOK credentials, billing, audit data, and AI session records |

`workspace-meta.json` is an explicit JSON payload rather than a raw Yjs update of the workspace root document: the root state also carries per-user data and document references that must be rewritten on import, so it is never shipped or merged wholesale.

The archive is a content snapshot, not a database dump. Anything absent from the table above is not part of a Blocksuite workspace document snapshot and must not leak through a portable file.

## Import contract

An owner/admin may select an AFFiNE workspace snapshot ZIP. The application validates the ZIP with the existing transformer before committing documents. Import is additive: it creates/imports valid document snapshots and blobs; it does not delete or overwrite unrelated documents. If a document ID collision cannot be resolved by the transformer, the complete import fails with no partial publication. A success report lists imported document count; error messages do not expose private server paths.

Every imported document receives a fresh id so a snapshot can never collide with existing content. One id map is shared by the whole import session — seeded from the archive before the first batch runs and reused by every batch — so a reference to a document imported in another batch resolves to the id that document actually received. `workspace-meta.json` is merged only after the documents exist, rewriting each document reference through that map; metadata whose document was not imported is dropped rather than published, so no metadata entry can point at a missing document.

## Non-overlap with upstream work

Electron's `saveDBFileAs` remains the local SQLite backup mechanism. PR #15285's disk Markdown mirror stays independent. This PR exposes no filesystem watcher, Markdown projection, or Electron-only IPC.

## Testing

Tests construct a real workspace with linked documents and a blob, export it, and import it into a fresh collection with a batch size that forces one batch per document. They assert that inline and embedded links resolve to the id the referenced document received, that blobs travel with the archive, that document metadata, tags, and collection membership are rewritten onto the imported ids with no entry pointing at a missing document, that the target's own name and per-user settings are untouched, that import is additive, and that cancellation stops the transfer. The transformer options themselves are covered separately: extra archive entries, abort propagation, and a shared id map reused across import calls.

## Known assumptions

`ZipTransformer` is the canonical snapshot format and already transports blobs referenced by its document set; this will be demonstrated with integration fixtures before implementation is accepted. Import is deliberately admin-only because it changes shared workspace content.
