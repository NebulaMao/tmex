// 设备管理动作按钮（宿主外壳右上）：提供「代理管理」与「添加设备」，缺省派发全局事件，宿主可注入显式回调。

import { Button } from '@tmex/ui/button';
import { Network, Plus } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { OPEN_ADD_DEVICE_EVENT, OPEN_MANAGE_PROXIES_EVENT } from './events';

export interface DeviceManagementActionsProps {
  onAddDevice?: () => void;
  onManageProxies?: () => void;
}

export function DeviceManagementActions({
  onAddDevice,
  onManageProxies,
}: DeviceManagementActionsProps) {
  const { t } = useTranslation();

  const handleAdd = () => {
    if (onAddDevice) {
      onAddDevice();
      return;
    }
    window.dispatchEvent(new CustomEvent(OPEN_ADD_DEVICE_EVENT));
  };

  const handleManageProxies = () => {
    if (onManageProxies) {
      onManageProxies();
      return;
    }
    window.dispatchEvent(new CustomEvent(OPEN_MANAGE_PROXIES_EVENT));
  };

  return (
    <div className="flex items-center gap-1">
      <Button
        variant="ghost"
        size="icon-sm"
        data-testid="devices-manage-proxies"
        onClick={handleManageProxies}
        aria-label={t('device.manageProxies')}
        title={t('device.manageProxies')}
      >
        <Network className="h-4 w-4" />
      </Button>
      <Button
        variant="ghost"
        size="icon-sm"
        data-testid="devices-add"
        onClick={handleAdd}
        aria-label={t('sidebar.addDevice')}
        title={t('sidebar.addDevice')}
      >
        <Plus className="h-4 w-4" />
      </Button>
    </div>
  );
}
