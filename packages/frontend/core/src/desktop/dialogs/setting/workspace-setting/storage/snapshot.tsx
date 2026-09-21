import { notify } from '@affine/component';
import { SettingRow } from '@affine/component/setting-components';
import { Button } from '@affine/component/ui/button';
import { useAsyncCallback } from '@affine/core/components/hooks/affine-async-hooks';
import {
  exportWorkspaceSnapshot,
  importWorkspaceSnapshot,
  type Workspace,
} from '@affine/core/modules/workspace';
import { useI18n } from '@affine/i18n';
import { useCallback, useRef, useState } from 'react';

interface WorkspaceSnapshotPanelProps {
  workspace: Workspace;
}

/**
 * Portable workspace archive transfer. Unlike the Electron database backup this
 * only needs a Blob download and a file input, so it is available on the web as
 * well as in the desktop app.
 */
export const WorkspaceSnapshotPanel = ({
  workspace,
}: WorkspaceSnapshotPanelProps) => {
  const t = useI18n();
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const abort = useRef<AbortController | null>(null);

  const reportProgress = useCallback(
    (value: { phase: string; completed: number; total: number }) =>
      setProgress(
        value.total ? `${value.completed}/${value.total}` : value.phase
      ),
    []
  );

  const onExport = useAsyncCallback(async () => {
    setRunning(true);
    abort.current = new AbortController();
    try {
      const archive = await exportWorkspaceSnapshot(workspace, {
        signal: abort.current.signal,
        onProgress: reportProgress,
      });
      const url = URL.createObjectURL(archive);
      const link = document.createElement('a');
      link.href = url;
      link.download = `${workspace.name$.getValue() ?? workspace.id}.affine.zip`;
      document.body.append(link);
      link.click();
      link.remove();
      // Some browsers abort an in-flight download when the object URL is
      // revoked in the same task, so release it once the click is handled.
      setTimeout(() => URL.revokeObjectURL(url));
      notify.success({ title: t['Export success']() });
    } catch (e: any) {
      notify.error({ title: t['Export failed'](), message: e.message });
    } finally {
      setRunning(false);
      setProgress(null);
      abort.current = null;
    }
  }, [reportProgress, t, workspace]);

  const onImport = useAsyncCallback(async () => {
    const file = input.current?.files?.[0];
    if (!file) return;
    setRunning(true);
    abort.current = new AbortController();
    try {
      await importWorkspaceSnapshot(workspace, file, {
        signal: abort.current.signal,
        onProgress: reportProgress,
      });
      notify.success({ title: t['Import success']() });
    } catch (e: any) {
      notify.error({ title: t['Import failed'](), message: e.message });
    } finally {
      setRunning(false);
      if (input.current) input.current.value = '';
      setProgress(null);
      abort.current = null;
    }
  }, [reportProgress, t, workspace]);

  const onCancel = useCallback(() => abort.current?.abort(), []);
  const onPickFile = useCallback(() => input.current?.click(), []);

  return (
    <SettingRow
      name={t['com.affine.settings.workspace.snapshot.title']()}
      desc={t['com.affine.settings.workspace.snapshot.description']()}
    >
      <input
        ref={input}
        type="file"
        accept=".zip,application/zip"
        hidden
        onChange={onImport}
      />
      <Button
        data-testid="export-workspace-snapshot"
        onClick={onExport}
        disabled={running}
      >
        {t['com.affine.settings.workspace.snapshot.export']()}
      </Button>
      <Button
        data-testid="import-workspace-snapshot"
        onClick={onPickFile}
        disabled={running}
      >
        {t['com.affine.settings.workspace.snapshot.import']()}
      </Button>
      {running ? (
        <Button
          variant="secondary"
          data-testid="cancel-workspace-snapshot"
          onClick={onCancel}
        >
          {progress ? `${t['Cancel']()} (${progress})` : t['Cancel']()}
        </Button>
      ) : null}
    </SettingRow>
  );
};
