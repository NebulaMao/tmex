// 自定义代理管理弹窗：列表、增删改与连通性测试，支持从设备表单内快速创建并回填选中。

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  createProxy as createProxyApi,
  proxiesQueryKey as defaultProxiesQueryKey,
  deleteProxy as deleteProxyApi,
  fetchProxies,
  testProxyConnection,
  updateProxy as updateProxyApi,
} from '@tmex/api-client';
import type { CreateProxyRequest, CustomProxy, ProxyType, UpdateProxyRequest } from '@tmex/shared';
import { useRuntime } from '@tmex/stores/react';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogMedia,
  AlertDialogTitle,
} from '@tmex/ui/alert-dialog';
import { Badge } from '@tmex/ui/badge';
import { Button } from '@tmex/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@tmex/ui/dialog';
import { Input } from '@tmex/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@tmex/ui/select';
import { Switch } from '@tmex/ui/switch';
import { ArrowLeft, Network, Pencil, Plus, Trash2, Zap } from 'lucide-react';
import { type FormEvent, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { isValidSshPort } from './device-form';

export interface ProxyManagerDialogProps {
  onClose: () => void;
  proxiesQueryKey?: readonly unknown[];
  initialCreating?: boolean;
  onProxyCreated?: (proxy: CustomProxy) => void;
}

interface ProxyFormState {
  name: string;
  type: ProxyType;
  host: string;
  port: number;
  username: string;
  password: string;
  clearPassword: boolean;
}

function createProxyFormState(proxy?: CustomProxy): ProxyFormState {
  if (!proxy) {
    return {
      name: '',
      type: 'socks5',
      host: '127.0.0.1',
      port: 1080,
      username: '',
      password: '',
      clearPassword: false,
    };
  }
  return {
    name: proxy.name,
    type: proxy.type,
    host: proxy.host,
    port: proxy.port,
    username: proxy.username ?? '',
    password: '',
    clearPassword: false,
  };
}

export function ProxyManagerDialog({
  onClose,
  proxiesQueryKey = defaultProxiesQueryKey,
  initialCreating = false,
  onProxyCreated,
}: ProxyManagerDialogProps) {
  const { t } = useTranslation();
  const runtime = useRuntime();
  const queryClient = useQueryClient();

  const [editingProxy, setEditingProxy] = useState<CustomProxy | null>(null);
  const [formOpen, setFormOpen] = useState(initialCreating);
  const [formState, setFormState] = useState<ProxyFormState>(() => createProxyFormState());
  const [attempted, setAttempted] = useState(false);
  const [deleteCandidate, setDeleteCandidate] = useState<CustomProxy | null>(null);
  const [testingId, setTestingId] = useState<string | null>(null);

  const { data, isLoading, isError } = useQuery({
    queryKey: proxiesQueryKey,
    queryFn: () => fetchProxies(runtime.apiClient),
    throwOnError: false,
  });

  const proxies = data?.proxies ?? [];

  const createMutation = useMutation({
    mutationFn: (payload: CreateProxyRequest) =>
      createProxyApi(payload, t('proxy.createFailed'), runtime.apiClient),
    onSuccess: (created) => {
      queryClient.invalidateQueries({ queryKey: proxiesQueryKey });
      toast.success(t('common.success'));
      if (onProxyCreated) {
        onProxyCreated(created);
        onClose();
        return;
      }
      setFormOpen(false);
      setEditingProxy(null);
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : t('proxy.createFailed'));
    },
  });

  const updateMutation = useMutation({
    mutationFn: ({ id, payload }: { id: string; payload: UpdateProxyRequest }) =>
      updateProxyApi(id, payload, t('proxy.updateFailed'), runtime.apiClient),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: proxiesQueryKey });
      toast.success(t('common.success'));
      setFormOpen(false);
      setEditingProxy(null);
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : t('proxy.updateFailed'));
    },
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => deleteProxyApi(id, t('proxy.deleteFailed'), runtime.apiClient),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: proxiesQueryKey });
      toast.success(t('common.success'));
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : t('proxy.deleteFailed'));
    },
  });

  const testMutation = useMutation({
    mutationFn: async (id: string) => {
      setTestingId(id);
      try {
        return await testProxyConnection(id, t('proxy.testFailed'), runtime.apiClient);
      } finally {
        setTestingId(null);
      }
    },
    onSuccess: (result) => {
      if (result.success) {
        toast.success(result.message ?? t('proxy.testSuccess'));
      } else {
        toast.error(result.message ?? result.rawMessage ?? t('proxy.testFailed'));
      }
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : t('proxy.testFailed'));
    },
  });

  const openCreateForm = () => {
    setEditingProxy(null);
    setFormState(createProxyFormState());
    setAttempted(false);
    setFormOpen(true);
  };

  const openEditForm = (proxy: CustomProxy) => {
    setEditingProxy(proxy);
    setFormState(createProxyFormState(proxy));
    setAttempted(false);
    setFormOpen(true);
  };

  const handleFormSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setAttempted(true);

    if (!formState.name.trim()) {
      toast.error(t('validation.proxyNameRequired'));
      return;
    }
    if (!formState.host.trim()) {
      toast.error(t('validation.proxyHostRequired'));
      return;
    }
    if (!isValidSshPort(formState.port)) {
      toast.error(t('validation.proxyPortRequired'));
      return;
    }

    if (editingProxy) {
      const payload: UpdateProxyRequest = {
        name: formState.name.trim(),
        type: formState.type,
        host: formState.host.trim(),
        port: formState.port,
        username: formState.username.trim(),
      };
      if (formState.clearPassword) {
        payload.clearPassword = true;
      } else if (formState.password) {
        payload.password = formState.password;
      }
      await updateMutation.mutateAsync({ id: editingProxy.id, payload }).catch(() => {});
    } else {
      const payload: CreateProxyRequest = {
        name: formState.name.trim(),
        type: formState.type,
        host: formState.host.trim(),
        port: formState.port,
        username: formState.username.trim() || undefined,
        password: formState.password || undefined,
      };
      await createMutation.mutateAsync(payload).catch(() => {});
    }
  };

  const proxyTypeLabels: Record<ProxyType, string> = {
    socks5: t('proxy.typeSocks5'),
    http: t('proxy.typeHttp'),
  };

  const isSaving = createMutation.isPending || updateMutation.isPending;

  return (
    <>
      <Dialog open={true} onOpenChange={(open) => !open && onClose()}>
        <DialogContent data-testid="proxy-manager-dialog" className="w-full max-w-2xl">
          <DialogHeader>
            <DialogTitle>
              {formOpen ? (editingProxy ? t('proxy.edit') : t('proxy.add')) : t('proxy.title')}
            </DialogTitle>
            <DialogDescription>{t('proxy.description')}</DialogDescription>
          </DialogHeader>

          {formOpen ? (
            <form onSubmit={handleFormSubmit} className="space-y-4">
              <div className="grid gap-3 sm:grid-cols-3">
                <div className="space-y-1.5 sm:col-span-2">
                  <label className="block text-xs font-medium text-foreground" htmlFor="proxy-name">
                    {t('proxy.name')}
                    <span className="ml-0.5 text-destructive">*</span>
                  </label>
                  <Input
                    id="proxy-name"
                    data-testid="proxy-name-input"
                    type="text"
                    value={formState.name}
                    onChange={(e) => setFormState((s) => ({ ...s, name: e.target.value }))}
                    placeholder={t('proxy.namePlaceholder')}
                    aria-invalid={attempted && !formState.name.trim()}
                  />
                </div>

                <div className="space-y-1.5">
                  <label className="block text-xs font-medium text-foreground" htmlFor="proxy-type">
                    {t('proxy.type')}
                  </label>
                  <Select
                    value={formState.type}
                    onValueChange={(next) => {
                      if (!next) return;
                      const nextType = next as ProxyType;
                      setFormState((s) => ({
                        ...s,
                        type: nextType,
                        port:
                          !editingProxy && s.port === 1080 && nextType === 'http'
                            ? 8080
                            : !editingProxy && s.port === 8080 && nextType === 'socks5'
                              ? 1080
                              : s.port,
                      }));
                    }}
                  >
                    <SelectTrigger
                      id="proxy-type"
                      data-testid="proxy-type-select"
                      className="w-full"
                    >
                      <SelectValue placeholder={t('proxy.type')}>
                        {(value) => proxyTypeLabels[value as ProxyType] ?? ''}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="socks5">{t('proxy.typeSocks5')}</SelectItem>
                      <SelectItem value="http">{t('proxy.typeHttp')}</SelectItem>
                    </SelectContent>
                  </Select>
                </div>

                <div className="space-y-1.5 sm:col-span-2">
                  <label className="block text-xs font-medium text-foreground" htmlFor="proxy-host">
                    {t('proxy.host')}
                    <span className="ml-0.5 text-destructive">*</span>
                  </label>
                  <Input
                    id="proxy-host"
                    data-testid="proxy-host-input"
                    type="text"
                    value={formState.host}
                    onChange={(e) => setFormState((s) => ({ ...s, host: e.target.value }))}
                    placeholder={t('proxy.hostPlaceholder')}
                    aria-invalid={attempted && !formState.host.trim()}
                  />
                </div>

                <div className="space-y-1.5">
                  <label className="block text-xs font-medium text-foreground" htmlFor="proxy-port">
                    {t('proxy.port')}
                    <span className="ml-0.5 text-destructive">*</span>
                  </label>
                  <Input
                    id="proxy-port"
                    data-testid="proxy-port-input"
                    type="number"
                    min={1}
                    max={65535}
                    value={Number.isNaN(formState.port) ? '' : formState.port}
                    onChange={(e) => {
                      const raw = e.target.value;
                      setFormState((s) => ({
                        ...s,
                        port: raw === '' ? Number.NaN : Number.parseInt(raw, 10),
                      }));
                    }}
                    aria-invalid={attempted && !isValidSshPort(formState.port)}
                  />
                </div>

                <div className="space-y-1.5 sm:col-span-3">
                  <label
                    className="block text-xs font-medium text-foreground"
                    htmlFor="proxy-username"
                  >
                    {t('proxy.username')}
                  </label>
                  <Input
                    id="proxy-username"
                    data-testid="proxy-username-input"
                    type="text"
                    value={formState.username}
                    onChange={(e) => setFormState((s) => ({ ...s, username: e.target.value }))}
                    placeholder={t('proxy.usernamePlaceholder')}
                  />
                </div>

                <div className="space-y-1.5 sm:col-span-3">
                  <label
                    className="block text-xs font-medium text-foreground"
                    htmlFor="proxy-password"
                  >
                    {t('proxy.password')}
                  </label>
                  <Input
                    id="proxy-password"
                    data-testid="proxy-password-input"
                    type="password"
                    disabled={formState.clearPassword}
                    value={formState.password}
                    onChange={(e) => setFormState((s) => ({ ...s, password: e.target.value }))}
                    placeholder={
                      editingProxy?.hasPassword
                        ? t('proxy.passwordPlaceholderEdit')
                        : t('proxy.usernamePlaceholder')
                    }
                  />
                </div>

                {editingProxy?.hasPassword && (
                  <div className="flex items-center justify-between gap-2 sm:col-span-3">
                    <label className="text-xs text-muted-foreground" htmlFor="proxy-clear-password">
                      {t('proxy.clearPassword')}
                    </label>
                    <Switch
                      id="proxy-clear-password"
                      checked={formState.clearPassword}
                      onCheckedChange={(checked) =>
                        setFormState((s) => ({
                          ...s,
                          clearPassword: checked,
                          password: checked ? '' : s.password,
                        }))
                      }
                    />
                  </div>
                )}
              </div>

              <DialogFooter>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => {
                    if (initialCreating && proxies.length === 0) {
                      onClose();
                      return;
                    }
                    setFormOpen(false);
                    setEditingProxy(null);
                  }}
                >
                  <ArrowLeft className="h-4 w-4" />
                  {t('common.cancel')}
                </Button>
                <Button
                  type="submit"
                  variant="default"
                  data-testid="proxy-form-save"
                  disabled={isSaving}
                >
                  {isSaving ? t('common.saving') : t('common.save')}
                </Button>
              </DialogFooter>
            </form>
          ) : (
            <div className="space-y-4">
              <div className="flex items-center justify-end">
                <Button
                  type="button"
                  size="sm"
                  data-testid="proxy-add-button"
                  onClick={openCreateForm}
                >
                  <Plus className="h-4 w-4" />
                  {t('proxy.add')}
                </Button>
              </div>

              <div className="max-h-[min(55dvh,420px)] space-y-2 overflow-y-auto pr-1">
                {isLoading ? (
                  <div className="py-10 text-center text-sm text-muted-foreground">
                    {t('common.loading')}
                  </div>
                ) : isError ? (
                  <div className="py-10 text-center text-sm text-destructive">
                    {t('proxy.loadFailed')}
                  </div>
                ) : proxies.length === 0 ? (
                  <div className="flex flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-border py-10 text-center">
                    <Network className="h-6 w-6 text-muted-foreground" />
                    <p className="text-sm text-muted-foreground">{t('proxy.empty')}</p>
                  </div>
                ) : (
                  proxies.map((proxy) => (
                    <div
                      key={proxy.id}
                      data-testid={`proxy-row-${proxy.id}`}
                      className="flex items-center justify-between gap-3 rounded-lg border border-border/70 bg-card/50 px-3 py-2.5"
                    >
                      <div className="min-w-0 space-y-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="truncate text-sm font-medium">{proxy.name}</span>
                          <Badge variant="outline" className="text-[11px] font-normal">
                            {proxyTypeLabels[proxy.type]}
                          </Badge>
                          {(proxy.username || proxy.hasPassword) && (
                            <Badge variant="secondary" className="text-[11px] font-normal">
                              {t('proxy.hasAuth')}
                            </Badge>
                          )}
                        </div>
                        <div className="truncate font-mono text-xs text-muted-foreground">
                          {proxy.username ? `${proxy.username}@` : ''}
                          {proxy.host}:{proxy.port}
                        </div>
                      </div>

                      <div className="flex shrink-0 items-center gap-1">
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-sm"
                          data-testid={`proxy-test-${proxy.id}`}
                          disabled={testingId === proxy.id}
                          onClick={() => testMutation.mutate(proxy.id)}
                          aria-label={t('common.test')}
                          title={t('common.test')}
                        >
                          <Zap className="h-4 w-4" />
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-sm"
                          data-testid={`proxy-edit-${proxy.id}`}
                          onClick={() => openEditForm(proxy)}
                          aria-label={t('common.edit')}
                          title={t('common.edit')}
                        >
                          <Pencil className="h-4 w-4" />
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-sm"
                          data-testid={`proxy-delete-${proxy.id}`}
                          onClick={() => setDeleteCandidate(proxy)}
                          aria-label={t('common.delete')}
                          title={t('common.delete')}
                        >
                          <Trash2 className="h-4 w-4 text-destructive" />
                        </Button>
                      </div>
                    </div>
                  ))
                )}
              </div>

              <DialogFooter>
                <Button type="button" variant="outline" onClick={onClose}>
                  {t('common.close')}
                </Button>
              </DialogFooter>
            </div>
          )}
        </DialogContent>
      </Dialog>

      <AlertDialog
        open={deleteCandidate !== null}
        onOpenChange={(open) => !open && setDeleteCandidate(null)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogMedia className="bg-destructive/10">
              <Trash2 className="h-5 w-5 text-destructive" />
            </AlertDialogMedia>
            <AlertDialogTitle>{t('proxy.deleteConfirm')}</AlertDialogTitle>
            <AlertDialogDescription>
              {t('proxy.deleteDescription', { name: deleteCandidate?.name ?? '' })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t('common.cancel')}</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={!deleteCandidate || deleteMutation.isPending}
              onClick={() => {
                if (!deleteCandidate) return;
                deleteMutation.mutate(deleteCandidate.id);
                setDeleteCandidate(null);
              }}
            >
              {t('common.delete')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
