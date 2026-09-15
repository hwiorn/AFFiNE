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

The action is visible only to workspace owners/admins. Before export, all document metadata is loaded, blobs are downloaded, and the document engine reports synchronized. `ZipTransformer.exportDocs` receives every exportable document store exactly once. The browser downloads a versioned `.zip` snapshot named from a sanitized workspace name and timestamp. Failure leaves workspace data untouched and presents an actionable error.

The archive is a content snapshot, not a database dump. It does not include member accounts, server configuration, access tokens, BYOK credentials, billing, audit data, or AI session records. These are not part of a Blocksuite workspace document snapshot and must not leak through a portable file.

## Import contract

An owner/admin may select an AFFiNE workspace snapshot ZIP. The application validates the ZIP with the existing transformer before committing documents. Import is additive: it creates/imports valid document snapshots and blobs; it does not delete or overwrite unrelated documents. If a document ID collision cannot be resolved by the transformer, the complete import fails with no partial publication. A success report lists imported document count; error messages do not expose private server paths.

## Non-overlap with upstream work

Electron's `saveDBFileAs` remains the local SQLite backup mechanism. PR #15285's disk Markdown mirror stays independent. This PR exposes no filesystem watcher, Markdown projection, or Electron-only IPC.

## Testing

Tests construct a workspace with pages, nested docs, linked documents, and blobs; assert one archive imports into a fresh collection with the same content and assets; assert a pre-export full-sync call; and assert collaborator denial, malformed ZIP failure, additive behaviour, and no credential/member metadata in the archive.

## Known assumptions

`ZipTransformer` is the canonical snapshot format and already transports blobs referenced by its document set; this will be demonstrated with integration fixtures before implementation is accepted. Import is deliberately admin-only because it changes shared workspace content.
