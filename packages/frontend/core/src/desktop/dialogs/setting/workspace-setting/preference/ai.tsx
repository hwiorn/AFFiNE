import { Button, notify, Switch } from '@affine/component';
import {
  SettingRow,
  SettingWrapper,
} from '@affine/component/setting-components';
import { useAsyncCallback } from '@affine/core/components/hooks/affine-async-hooks';
import {
  ServerService,
  WorkspaceServerService,
} from '@affine/core/modules/cloud';
import { WorkspacePermissionService } from '@affine/core/modules/permissions';
import { WorkspaceShareSettingService } from '@affine/core/modules/share-setting';
import { WorkspaceService } from '@affine/core/modules/workspace';
import { exportWorkspaceCopilotConversationsQuery } from '@affine/graphql';
import { useI18n } from '@affine/i18n';
import { useLiveData, useService } from '@toeverything/infra';

import { downloadCopilotConversationExport } from '../../copilot-conversation-export';

export const AiSetting = () => {
  const t = useI18n();
  const shareSetting = useService(WorkspaceShareSettingService).sharePreview;
  const serverService = useService(ServerService);
  const workspaceServer = useService(WorkspaceServerService);
  const workspace = useService(WorkspaceService).workspace;
  const serverEnableAi = useLiveData(
    serverService.server.features$.map(f => f?.copilot)
  );
  const workspaceEnableAi = useLiveData(shareSetting.enableAi$);
  const loading = useLiveData(shareSetting.isLoading$);
  const permissionService = useService(WorkspacePermissionService);
  const isOwner = useLiveData(permissionService.permission.isOwner$);
  const isAdmin = useLiveData(permissionService.permission.isAdmin$);

  const toggleAi = useAsyncCallback(
    async (checked: boolean) => {
      await shareSetting.setEnableAi(checked);
    },
    [shareSetting]
  );

  const exportConversations = useAsyncCallback(async () => {
    const server = workspaceServer.server;
    if (!server) return;
    try {
      await downloadCopilotConversationExport(
        `affine-ai-conversations-${workspace.id}.json`,
        async (offset, first) =>
          (
            await server.gql({
              query: exportWorkspaceCopilotConversationsQuery,
              variables: { workspaceId: workspace.id, offset, first },
            })
          ).exportWorkspaceCopilotConversations
      );
      notify.success({ title: t['Export success']() });
    } catch (error: any) {
      notify.error({ title: t['Export failed'](), message: error.message });
    }
  }, [t, workspace.id, workspaceServer.server]);

  if ((!isOwner && !isAdmin) || !serverEnableAi) {
    return null;
  }

  return (
    <SettingWrapper
      title={t['com.affine.settings.workspace.affine-ai.title']()}
    >
      <SettingRow
        name={t['com.affine.settings.workspace.affine-ai.label']()}
        desc={t['com.affine.settings.workspace.affine-ai.description']()}
      >
        <Switch
          checked={!!workspaceEnableAi}
          onChange={toggleAi}
          disabled={loading || !isOwner}
        />
      </SettingRow>
      <SettingRow
        name={t['com.affine.settings.workspace.ai-conversations.export']()}
        desc={t['com.affine.settings.workspace.ai-conversations.description']()}
      >
        <Button onClick={exportConversations}>
          {t['com.affine.settings.workspace.ai-conversations.export']()}
        </Button>
      </SettingRow>
    </SettingWrapper>
  );
};
