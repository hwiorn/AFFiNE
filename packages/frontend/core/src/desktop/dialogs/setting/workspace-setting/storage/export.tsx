import { notify } from '@affine/component';
import { SettingRow } from '@affine/component/setting-components';
import { Button } from '@affine/component/ui/button';
import { useAsyncCallback } from '@affine/core/components/hooks/affine-async-hooks';
import { DesktopApiService } from '@affine/core/modules/desktop-api';
import {
  exportWorkspaceSnapshot,
  importWorkspaceSnapshot,
  type Workspace,
} from '@affine/core/modules/workspace';
import { useI18n } from '@affine/i18n';
import { universalId } from '@affine/nbstore';
import track from '@affine/track';
import { ExportIcon } from '@blocksuite/icons/rc';
import { useService } from '@toeverything/infra';
import { useRef, useState } from 'react';

interface ExportPanelProps {
  workspace: Workspace;
}

export const DesktopExportPanel = ({ workspace }: ExportPanelProps) => {
  const t = useI18n();
  const [saving, setSaving] = useState(false);
  const [snapshotSaving, setSnapshotSaving] = useState(false);
  const [snapshotProgress, setSnapshotProgress] = useState<string | null>(null);
  const snapshotInput = useRef<HTMLInputElement>(null);
  const snapshotAbort = useRef<AbortController | null>(null);
  const desktopApi = useService(DesktopApiService);
  const isLocalWorkspace = workspace.flavour === 'local';

  const [fullSyncing, setFullSyncing] = useState(false);
  const [fullSynced, setFullSynced] = useState(isLocalWorkspace);

  const fullSync = useAsyncCallback(async () => {
    setFullSyncing(true);
    await workspace.engine.blob.fullDownload();
    await workspace.engine.doc.waitForSynced();
    setFullSynced(true);
    setFullSyncing(false);
  }, [workspace.engine.blob, workspace.engine.doc]);

  const onExport = useAsyncCallback(async () => {
    if (saving) {
      return;
    }
    setSaving(true);
    try {
      track.$.settingsPanel.workspace.export({
        type: 'workspace',
      });

      const result = await desktopApi.handler?.dialog.saveDBFileAs(
        universalId({
          peer: workspace.flavour,
          type: 'workspace',
          id: workspace.id,
        }),
        workspace.name$.getValue() ?? 'db'
      );
      if (result?.error) {
        throw new Error(result.error);
      } else if (!result?.canceled) {
        notify.success({ title: t['Export success']() });
      }
    } catch (e: any) {
      notify.error({ title: t['Export failed'](), message: e.message });
    } finally {
      setSaving(false);
    }
  }, [desktopApi, saving, t, workspace]);

  const onSnapshotExport = useAsyncCallback(async () => {
    setSnapshotSaving(true);
    snapshotAbort.current = new AbortController();
    try {
      const archive = await exportWorkspaceSnapshot(workspace, {
        signal: snapshotAbort.current.signal,
        onProgress: progress =>
          setSnapshotProgress(
            progress.total
              ? `${progress.completed}/${progress.total}`
              : progress.phase
          ),
      });
      const url = URL.createObjectURL(archive);
      const link = document.createElement('a');
      link.href = url;
      link.download = `${workspace.name$.getValue() ?? workspace.id}.affine.zip`;
      link.click();
      URL.revokeObjectURL(url);
      notify.success({ title: t['Export success']() });
    } catch (e: any) {
      notify.error({ title: t['Export failed'](), message: e.message });
    } finally {
      setSnapshotSaving(false);
      setSnapshotProgress(null);
      snapshotAbort.current = null;
    }
  }, [t, workspace]);

  const onSnapshotImport = useAsyncCallback(async () => {
    const file = snapshotInput.current?.files?.[0];
    if (!file) return;
    setSnapshotSaving(true);
    snapshotAbort.current = new AbortController();
    try {
      await importWorkspaceSnapshot(workspace, file, {
        signal: snapshotAbort.current.signal,
        onProgress: progress =>
          setSnapshotProgress(
            progress.total
              ? `${progress.completed}/${progress.total}`
              : progress.phase
          ),
      });
      notify.success({ title: t['Import success']() });
    } catch (e: any) {
      notify.error({ title: t['Import failed'](), message: e.message });
    } finally {
      setSnapshotSaving(false);
      if (snapshotInput.current) snapshotInput.current.value = '';
      setSnapshotProgress(null);
      snapshotAbort.current = null;
    }
  }, [t, workspace]);

  if (fullSynced) {
    return (
      <>
        <SettingRow
          name={t['Full Backup']()}
          desc={t['Full Backup Description']()}
        >
          <Button
            variant="primary"
            data-testid="export-affine-backup"
            onClick={onExport}
            disabled={saving}
          >
            {t['Full Backup']()}
          </Button>
        </SettingRow>
        <SettingRow
          name={t['com.affine.settings.workspace.snapshot.title']()}
          desc={t['com.affine.settings.workspace.snapshot.description']()}
        >
          <input
            ref={snapshotInput}
            type="file"
            accept=".zip,application/zip"
            hidden
            onChange={onSnapshotImport}
          />
          <Button
            data-testid="export-workspace-snapshot"
            onClick={onSnapshotExport}
            disabled={snapshotSaving}
          >
            {t['com.affine.settings.workspace.snapshot.export']()}
          </Button>
          <Button
            onClick={() => snapshotInput.current?.click()}
            disabled={snapshotSaving}
          >
            {t['com.affine.settings.workspace.snapshot.import']()}
          </Button>
          {snapshotSaving ? (
            <Button
              variant="secondary"
              onClick={() => snapshotAbort.current?.abort()}
            >
              Cancel {snapshotProgress ? `(${snapshotProgress})` : ''}
            </Button>
          ) : null}
        </SettingRow>
      </>
    );
  }

  return (
    <>
      <SettingRow
        name={t['Full Backup']()}
        desc={
          fullSynced ? t['Full Backup Description']() : t['Full Backup Hint']()
        }
      >
        <Button
          variant="primary"
          data-testid="export-affine-full-sync"
          onClick={fullSync}
          loading={fullSyncing}
          disabled={fullSyncing}
          prefix={<ExportIcon />}
        >
          {t['Full Backup']()}
        </Button>
      </SettingRow>
      <SettingRow
        name={t['Quick Export']()}
        desc={t['Quick Export Description']()}
      >
        <Button
          data-testid="export-affine-backup"
          onClick={onExport}
          disabled={saving}
        >
          {t['Quick Export']()}
        </Button>
      </SettingRow>
    </>
  );
};
