/** Matches the page ceiling the server enforces on conversation exports. */
const PAGE_SIZE = 50;
/** Bounds the walk so a server that never stops paging cannot hang the tab. */
const PAGE_LIMIT = 2000;

/** Per-page bookkeeping that does not belong in the joined document. */
const PAGE_FIELDS = new Set(['sessions', 'hasMore', 'offset']);

type ExportPage = {
  sessions?: unknown[];
  hasMore?: boolean;
};

/**
 * The server chunks conversation exports, so a download walks every page and
 * rejoins them into the single document the user saves.
 */
export async function downloadCopilotConversationExport(
  fileName: string,
  loadPage: (offset: number, first: number) => Promise<unknown>
) {
  const sessions: unknown[] = [];
  let envelope: Record<string, unknown> = {};
  for (let page = 0; page < PAGE_LIMIT; page++) {
    const result = ((await loadPage(sessions.length, PAGE_SIZE)) ??
      {}) as ExportPage & Record<string, unknown>;
    envelope = Object.fromEntries(
      Object.entries(result).filter(([key]) => !PAGE_FIELDS.has(key))
    );
    const rows = result.sessions ?? [];
    sessions.push(...rows);
    if (!result.hasMore || rows.length === 0) break;
  }
  download(fileName, { ...envelope, sessions });
}

function download(fileName: string, payload: unknown) {
  const url = URL.createObjectURL(
    new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' })
  );
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  link.click();
  URL.revokeObjectURL(url);
}
