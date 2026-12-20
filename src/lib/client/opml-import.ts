import { tick } from 'svelte';
import { refreshAll } from '$app/navigation';
import {
  importOpmlUrlWithToasts,
  importOpmlWithToasts,
  type OpmlImportResult,
  type OpmlImportSource,
  type OpmlPreviewCancel,
  type OpmlPreviewConfirm,
  type OpmlPreviewResult,
  type OpmlToastImportOptions,
} from '#lib/feeds.ts';
import {
  createFocusGuard,
  guardAriaDisabledClick,
  type ClickGuardEventLike,
  type FocusTargetResolver,
} from '#lib/utils/focus.ts';

type OpmlDismissRestoreTarget = 'file' | 'url';

export type OpmlImportPreviewState = {
  preview: OpmlPreviewResult;
  sourceLabel: string;
  confirm: (selectedFeedUrls: ReadonlyArray<string>) => Promise<void>;
  cancel: () => void;
};

export type OpmlImportControllerConfig = {
  getUserScope: () => string;
  isBusy: () => boolean;
  setBusy: (busy: boolean) => void;
  setResult: (result: OpmlImportResult | null) => void;
  setError: (message: string) => void;
  setErrorsOpen: (open: boolean) => void;
  getErrorsDetailsEl: () => HTMLDetailsElement | null;
  getRemoteUrl: () => string;
  setRemoteUrl: (value: string) => void;
  getFileTriggerEl: () => HTMLElement | null;
  getRemoteInputEl: () => HTMLElement | null;
  getRemoteSubmitEl: () => HTMLElement | null;
  setPreview?: (state: OpmlImportPreviewState | null) => void;
  setPreviewBusy?: (busy: boolean) => void;
  fallbackFocus?: ReadonlyArray<FocusTargetResolver>;
  onRevealSummary?: () => void;
  refresh?: () => Promise<void>;
};

export type OpmlImportController = {
  buildImportOptions: (
    triggerTarget: FocusTargetResolver,
    options?: {
      clearUrlOnCleanSuccess?: boolean;
      fallbackFocus?: ReadonlyArray<FocusTargetResolver>;
    },
  ) => OpmlToastImportOptions;
  importFile: (
    event?: ClickGuardEventLike & { currentTarget: HTMLElement | null },
  ) => boolean;
  importRemoteUrl: (event: SubmitEvent) => Promise<boolean>;
  previewRemoteUrl: (
    url: string,
    options?: {
      trigger?: FocusTargetResolver;
      clearUrlOnCleanSuccess?: boolean;
    },
  ) => Promise<boolean>;
  dismissSummary: (trigger?: HTMLElement | null) => Promise<void>;
  getDismissRestoreTarget: () => OpmlDismissRestoreTarget;
};

export function createOpmlImportController(
  config: OpmlImportControllerConfig,
): OpmlImportController {
  let dismissRestoreTarget: OpmlDismissRestoreTarget = 'file';

  const baseFallbackFocus = config.fallbackFocus ?? [];

  function buildImportOptions(
    triggerTarget: FocusTargetResolver,
    options: {
      clearUrlOnCleanSuccess?: boolean;
      fallbackFocus?: ReadonlyArray<FocusTargetResolver>;
    } = {},
  ): OpmlToastImportOptions {
    const {
      clearUrlOnCleanSuccess = false,
      fallbackFocus = baseFallbackFocus,
    } = options;
    const onPreview = config.setPreview
      ? (
          preview: OpmlPreviewResult,
          confirmImport: OpmlPreviewConfirm,
          cancelImport: OpmlPreviewCancel,
          source: OpmlImportSource,
        ) => {
          config.setPreview?.({
            preview,
            sourceLabel: source.label,
            confirm: async (selectedFeedUrls) => {
              config.setPreviewBusy?.(true);
              try {
                await confirmImport(selectedFeedUrls);
              } finally {
                config.setPreviewBusy?.(false);
                config.setPreview?.(null);
              }
            },
            cancel: () => {
              config.setPreviewBusy?.(false);
              config.setPreview?.(null);
              cancelImport();
            },
          });
        }
      : undefined;

    return {
      userScope: config.getUserScope(),
      isBusy: config.isBusy,
      setBusy: config.setBusy,
      onStart: () => {
        config.setResult(null);
        config.setError('');
        config.setErrorsOpen(false);
      },
      ...(onPreview ? { onPreview } : {}),
      onError: (message: string) => {
        config.setPreviewBusy?.(false);
        config.setPreview?.(null);
        config.onRevealSummary?.();
        config.setError(message);
      },
      onResult: (result: OpmlImportResult) => {
        config.setPreviewBusy?.(false);
        config.setPreview?.(null);
        config.onRevealSummary?.();
        config.setResult(result);
        config.setErrorsOpen(
          result.added + result.updated === 0 && result.errors.length > 0,
        );
        if (clearUrlOnCleanSuccess && result.errors.length === 0) {
          config.setRemoteUrl('');
        }
      },
      onInspectErrors: async () => {
        config.onRevealSummary?.();
        config.setErrorsOpen(true);
        await tick();
        const detailsEl = config.getErrorsDetailsEl();
        detailsEl?.scrollIntoView?.({
          behavior: 'smooth',
          block: 'nearest',
        });
        (detailsEl?.querySelector('summary') as HTMLElement | null)?.focus();
      },
      onImported: async () => {
        try {
          await (config.refresh ?? refreshAll)();
        } catch {
          // Keep post-import state and focus restoration if background refresh fails.
        }
      },
      trigger: triggerTarget,
      fallbackFocus: fallbackFocus.length > 0 ? fallbackFocus : undefined,
    };
  }

  function importFile(
    event?: ClickGuardEventLike & { currentTarget: HTMLElement | null },
  ): boolean {
    if (event) {
      if (guardAriaDisabledClick(event, config.isBusy())) {
        return false;
      }
    } else if (config.isBusy()) {
      return false;
    }

    const triggerButton = event?.currentTarget ?? null;
    dismissRestoreTarget = 'file';
    importOpmlWithToasts(
      buildImportOptions(() => config.getFileTriggerEl() ?? triggerButton, {
        fallbackFocus: baseFallbackFocus,
      }),
    );
    return true;
  }

  async function importRemoteUrl(event: SubmitEvent): Promise<boolean> {
    event.preventDefault();
    const trimmed = config.getRemoteUrl().trim();
    if (config.isBusy() || !trimmed) return false;

    dismissRestoreTarget = 'url';
    const urlFallbackFocus: FocusTargetResolver[] = [
      () => config.getFileTriggerEl(),
      ...baseFallbackFocus,
    ];
    await importOpmlUrlWithToasts(
      trimmed,
      buildImportOptions(
        () =>
          config.getRemoteSubmitEl() ??
          config.getRemoteInputEl() ??
          config.getFileTriggerEl(),
        {
          clearUrlOnCleanSuccess: true,
          fallbackFocus: urlFallbackFocus,
        },
      ),
    );
    return true;
  }

  async function previewRemoteUrl(
    url: string,
    options: {
      trigger?: FocusTargetResolver;
      clearUrlOnCleanSuccess?: boolean;
    } = {},
  ): Promise<boolean> {
    const trimmed = url.trim();
    if (config.isBusy() || !trimmed) return false;

    dismissRestoreTarget = 'url';
    const triggerTarget: FocusTargetResolver =
      options.trigger ??
      (() =>
        config.getRemoteSubmitEl() ??
        config.getRemoteInputEl() ??
        config.getFileTriggerEl());
    const urlFallbackFocus: FocusTargetResolver[] = [
      () => config.getFileTriggerEl(),
      ...baseFallbackFocus,
    ];
    await importOpmlUrlWithToasts(
      trimmed,
      buildImportOptions(triggerTarget, {
        clearUrlOnCleanSuccess: options.clearUrlOnCleanSuccess ?? false,
        fallbackFocus: urlFallbackFocus,
      }),
    );
    return true;
  }

  async function dismissSummary(trigger?: HTMLElement | null): Promise<void> {
    const focusGuard = createFocusGuard(trigger);
    config.setResult(null);
    config.setError('');
    config.setErrorsOpen(false);
    await tick();
    focusGuard.restore([
      () =>
        dismissRestoreTarget === 'url'
          ? (config.getRemoteInputEl() ?? config.getFileTriggerEl())
          : config.getFileTriggerEl(),
      () => config.getFileTriggerEl(),
      ...baseFallbackFocus,
    ]);
  }

  return {
    buildImportOptions,
    importFile,
    importRemoteUrl,
    previewRemoteUrl,
    dismissSummary,
    getDismissRestoreTarget: () => dismissRestoreTarget,
  };
}
