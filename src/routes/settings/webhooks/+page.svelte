<script lang="ts">
  import { fromAction } from 'svelte/attachments';
  import { refreshAll } from '$app/navigation';
  import { tick } from 'svelte';
  import { addToast } from '#lib/stores/toast.svelte.ts';
  import { fly } from 'svelte/transition';
  import { fetchWithCsrf } from '#lib/client/csrf.ts';
  import SpinnerButton from '#lib/components/SpinnerButton.svelte';
  import {
    createFocusGuard,
    escapeDismiss,
    findElementById,
    guardAriaDisabledClick,
    guardAriaDisabledKeydown,
  } from '#lib/utils/focus.ts';

  const EVENT_OPTIONS = [
    { value: 'article.saved', label: 'Article Saved' },
    { value: 'article.manual_save', label: 'Send to External Service' },
    { value: 'article.ingested', label: 'Article Ingested' },
    { value: 'article.thumbs_up', label: 'Article Liked' },
    { value: 'article.read', label: 'Article Read' },
  ] as const;

  const EVENT_LABELS: Record<string, string> = Object.fromEntries(
    EVENT_OPTIONS.map((option) => [option.value, option.label]),
  );

  function eventLabel(value: string): string {
    if (value === 'webhook.test') return 'Test Ping';
    return EVENT_LABELS[value] ?? value;
  }

  type PresetOption = {
    value: 'json' | 'linkding' | 'karakeep' | 'wallabag' | 'readwise';
    label: string;
    urlPlaceholder: string;
    defaultUrl?: string;
    authScheme: 'Token' | 'Bearer' | null;
    authLabel: string;
    authHelp: string;
    description: string;
  };

  const PRESET_OPTIONS: readonly PresetOption[] = [
    {
      value: 'json',
      label: 'Standard JSON',
      urlPlaceholder: 'https://your-api.com/webhook',
      authScheme: null,
      authLabel: 'Bearer / API Token (Optional)',
      authHelp:
        'Optional Authorization header value (encrypted at rest with AES-256-GCM).',
      description:
        'Sends the full Feed Me Maybe JSON event envelope ({ type, timestamp, payload }) including feed metadata.',
    },
    {
      value: 'linkding',
      label: 'Linkding',
      urlPlaceholder: 'https://linkding.example.com/api/bookmarks/',
      authScheme: 'Token',
      authLabel: 'Linkding REST API Token',
      authHelp:
        'Stored encrypted as Authorization: Token <token>. Create one in Linkding → Settings → Integrations.',
      description:
        'Formats payloads for Linkding (/api/bookmarks/) with url, title, description, and feed attribution.',
    },
    {
      value: 'karakeep',
      label: 'Karakeep',
      urlPlaceholder: 'https://karakeep.example.com/api/v1/bookmarks',
      authScheme: 'Bearer',
      authLabel: 'Karakeep API Key',
      authHelp:
        'Stored encrypted as Authorization: Bearer <key>. Generate an API key in Karakeep user settings.',
      description:
        'Formats payloads for Karakeep / Hoarder (/api/v1/bookmarks) with type: "link", url, title, and note.',
    },
    {
      value: 'wallabag',
      label: 'Wallabag',
      urlPlaceholder: 'https://wallabag.example.com/api/entries.json',
      authScheme: 'Bearer',
      authLabel: 'Wallabag OAuth Access Token',
      authHelp:
        'Stored encrypted as Authorization: Bearer <token> for Wallabag /api/entries.json.',
      description:
        'Formats payloads for Wallabag (/api/entries.json) with url, title, and article content.',
    },
    {
      value: 'readwise',
      label: 'Readwise Reader',
      urlPlaceholder: 'https://readwise.io/api/v3/save/',
      defaultUrl: 'https://readwise.io/api/v3/save/',
      authScheme: 'Token',
      authLabel: 'Readwise Access Token',
      authHelp:
        'Stored encrypted as Authorization: Token <token> from readwise.io/access_token.',
      description:
        'Formats payloads for Readwise Reader API v3 (/api/v3/save/) with url, title, summary, author, and saved_using.',
    },
  ];

  type HeaderRow = { id: number; name: string; value: string };

  let { data } = $props();

  let headerRowSeq = 1;
  function createHeaderRow(name = '', value = ''): HeaderRow {
    return { id: headerRowSeq++, name, value };
  }

  let name = $state('');
  let preset = $state<PresetOption['value']>('json');
  let url = $state('');
  let secret = $state('');
  let authToken = $state('');
  let customHeaders = $state<HeaderRow[]>([]);
  let selectedEvents = $state(['article.saved', 'article.manual_save']);
  let addError = $state('');
  let addErrorField = $state<
    'name' | 'url' | 'events' | 'headers' | 'preset' | 'form' | null
  >(null);
  let isSubmitting = $state(false);
  let addFormEl = $state<HTMLFormElement | null>(null);
  let addSubmitBtnEl = $state<HTMLButtonElement | null>(null);

  type WebhookEditDraft = {
    name: string;
    preset: PresetOption['value'];
    url: string;
    secret: string;
    clearSecret: boolean;
    authToken: string;
    clearAuthHeader: boolean;
    customHeaders: HeaderRow[];
    removedHeaderNames: string[];
    clearCustomHeaders: boolean;
    events: string[];
  };

  let editingHookId = $state<string | null>(null);
  let editName = $state('');
  let editPreset = $state<PresetOption['value']>('json');
  let editUrl = $state('');
  let editSecret = $state('');
  let editClearSecret = $state(false);
  let editAuthToken = $state('');
  let editClearAuthHeader = $state(false);
  let editCustomHeaders = $state<HeaderRow[]>([]);
  let editRemovedHeaderNames = $state<string[]>([]);
  let editClearCustomHeaders = $state(false);
  let editEvents = $state<string[]>([]);
  let editDrafts = $state<Record<string, WebhookEditDraft>>({});
  let editError = $state('');
  let editSaving = $state(false);

  let confirmingDeleteId = $state<string | null>(null);
  let confirmingReplayDeliveryId = $state<string | null>(null);
  let deletingId = $state<string | null>(null);
  let togglingId = $state<string | null>(null);
  let testingId = $state<string | null>(null);
  let retryingAllHookIds = $state<Record<string, boolean>>({});
  let replayingDeliveryIds = $state<Record<string, boolean>>({});
  let actionError = $state('');
  let testResults = $state<
    Record<
      string,
      {
        ok: boolean;
        status: number | null;
        durationMs: number;
        error: string | null;
      }
    >
  >({});

  const activePresetInfo = $derived(
    PRESET_OPTIONS.find((item) => item.value === preset) ?? PRESET_OPTIONS[0],
  );
  const editPresetInfo = $derived(
    PRESET_OPTIONS.find((item) => item.value === editPreset) ??
      PRESET_OPTIONS[0],
  );

  function presetLabel(value: string | null | undefined): string {
    return (
      PRESET_OPTIONS.find((item) => item.value === value)?.label ??
      'Standard JSON'
    );
  }

  function handlePresetChange(nextPreset: PresetOption['value']) {
    const prevDefault = activePresetInfo.defaultUrl;
    preset = nextPreset;
    const nextOption = PRESET_OPTIONS.find((item) => item.value === nextPreset);
    if (
      nextOption?.defaultUrl &&
      (!url.trim() || (prevDefault && url.trim() === prevDefault))
    ) {
      url = nextOption.defaultUrl;
    }
    if (!name.trim() && nextPreset !== 'json' && nextOption) {
      name = nextOption.label;
    }
  }

  function handleEditPresetChange(nextPreset: PresetOption['value']) {
    const prevDefault = editPresetInfo.defaultUrl;
    editPreset = nextPreset;
    const nextOption = PRESET_OPTIONS.find((item) => item.value === nextPreset);
    if (
      nextOption?.defaultUrl &&
      (!editUrl.trim() || (prevDefault && editUrl.trim() === prevDefault))
    ) {
      editUrl = nextOption.defaultUrl;
    }
  }

  function formatAuthHeaderValue(
    selectedPreset: PresetOption['value'],
    rawToken: string,
  ): string | undefined {
    const option =
      PRESET_OPTIONS.find((item) => item.value === selectedPreset) ??
      PRESET_OPTIONS[0];
    const trimmedToken = rawToken.trim();
    if (!trimmedToken) return undefined;

    if (option.authScheme) {
      const prefixRegex = /^(?:Bearer|Token)\s+/i;
      return prefixRegex.test(trimmedToken)
        ? trimmedToken.replace(prefixRegex, `${option.authScheme} `)
        : `${option.authScheme} ${trimmedToken}`;
    }

    return /^\S+\s+\S/.test(trimmedToken)
      ? trimmedToken
      : `Bearer ${trimmedToken}`;
  }

  function buildCustomHeadersObject(rows: HeaderRow[]): {
    customHeaders?: Record<string, string>;
    error?: string;
  } {
    const map: Record<string, string> = {};
    for (const row of rows) {
      const headerName = row.name.trim();
      const headerValue = row.value.trim();
      if (!headerName && !headerValue) continue;
      if (!headerName) {
        return { error: 'Enter a header name for every custom header.' };
      }
      if (headerName.toLowerCase() === 'authorization') {
        return {
          error:
            'Use the Authorization token field above instead of custom headers.',
        };
      }
      if (!headerValue) {
        return { error: `Enter a value for custom header "${headerName}".` };
      }
      map[headerName] = headerValue;
    }
    return Object.keys(map).length > 0 ? { customHeaders: map } : {};
  }

  function buildHeadersMap(
    selectedPreset: PresetOption['value'],
    rawToken: string,
    rows: HeaderRow[],
  ): { headers?: Record<string, string>; error?: string } {
    const builtCustom = buildCustomHeadersObject(rows);
    if (builtCustom.error) {
      return { error: builtCustom.error };
    }
    const map: Record<string, string> = {
      ...(builtCustom.customHeaders ?? {}),
    };
    const formattedAuth = formatAuthHeaderValue(selectedPreset, rawToken);
    if (formattedAuth !== undefined) {
      map.Authorization = formattedAuth;
    }
    return Object.keys(map).length > 0 ? { headers: map } : {};
  }

  function addCustomHeaderRow(isEdit = false) {
    if (isEdit) {
      if (editClearCustomHeaders) return;
      editCustomHeaders = [...editCustomHeaders, createHeaderRow()];
    } else {
      customHeaders = [...customHeaders, createHeaderRow()];
    }
  }

  async function removeCustomHeaderRow(
    id: number,
    isEdit = false,
    trigger?: HTMLElement | null,
  ) {
    const rows = isEdit ? editCustomHeaders : customHeaders;
    const index = rows.findIndex((row) => row.id === id);
    if (index === -1) return;
    const focusGuard = createFocusGuard(
      trigger ?? findElementById(`webhook-remove-header-${id}`),
    );
    if (isEdit) {
      editCustomHeaders = editCustomHeaders.filter((row) => row.id !== id);
    } else {
      customHeaders = customHeaders.filter((row) => row.id !== id);
    }
    await tick();
    const remaining = isEdit ? editCustomHeaders : customHeaders;
    const nextRow = remaining[Math.min(index, remaining.length - 1)];
    const addButtonId =
      isEdit && editingHookId
        ? `webhook-edit-add-header-${editingHookId}`
        : 'webhook-add-header';
    focusGuard.restore([
      nextRow
        ? () => findElementById(`webhook-remove-header-${nextRow.id}`)
        : null,
      () => findElementById(addButtonId),
    ]);
  }

  function toggleRetainedHeaderRemoval(headerName: string) {
    const lower = headerName.toLowerCase();
    if (editRemovedHeaderNames.some((item) => item.toLowerCase() === lower)) {
      editRemovedHeaderNames = editRemovedHeaderNames.filter(
        (item) => item.toLowerCase() !== lower,
      );
    } else {
      editRemovedHeaderNames = [...editRemovedHeaderNames, headerName];
    }
  }

  function retryableFailedCountFor(hook: any): number {
    if (typeof hook.retryable_failed_count === 'number') {
      return hook.retryable_failed_count;
    }
    if (!Array.isArray(hook.deliveries)) return 0;
    return hook.deliveries.filter(
      (item: any) =>
        item.event_type !== 'webhook.test' && item.status === 'failed',
    ).length;
  }

  function formatTimestamp(ts: number | null | undefined): string {
    if (!ts) return '';
    try {
      return new Date(ts).toLocaleString(undefined, {
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      });
    } catch {
      return '';
    }
  }

  async function handleAdd(event: SubmitEvent) {
    event.preventDefault();
    if (isSubmitting) return;

    addError = '';
    addErrorField = null;
    if (!name.trim()) {
      addError = 'Enter a name for this webhook.';
      addErrorField = 'name';
      return;
    }
    if (!url.trim()) {
      addError = 'Enter a target URL.';
      addErrorField = 'url';
      return;
    }
    if (selectedEvents.length === 0) {
      addError = 'Choose at least one event.';
      addErrorField = 'events';
      return;
    }

    const builtHeaders = buildHeadersMap(preset, authToken, customHeaders);
    if (builtHeaders.error) {
      addError = builtHeaders.error;
      addErrorField = 'headers';
      return;
    }

    const form = (event.currentTarget as HTMLFormElement | null) ?? addFormEl;
    const activeEl =
      typeof document !== 'undefined'
        ? (document.activeElement as HTMLElement | null)
        : null;
    const submitOrigin =
      (activeEl && activeEl !== form && form?.contains(activeEl)
        ? activeEl
        : null) ??
      ((event as SubmitEvent).submitter as HTMLElement | null) ??
      addSubmitBtnEl;
    const focusGuard = createFocusGuard(submitOrigin ?? form);

    isSubmitting = true;

    try {
      const res = await fetchWithCsrf('/api/webhooks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: name.trim(),
          url: url.trim(),
          preset,
          secret,
          events: selectedEvents,
          ...(builtHeaders.headers ? { headers: builtHeaders.headers } : {}),
        }),
      });

      if (res.ok) {
        name = '';
        preset = 'json';
        url = '';
        secret = '';
        authToken = '';
        customHeaders = [];
        selectedEvents = ['article.saved', 'article.manual_save'];
        addError = '';
        addErrorField = null;
        addToast('Webhook added successfully', 'success');
        await refreshAll();
      } else {
        const err = await res.json().catch(() => ({}));
        addError = err.error || 'Failed to add webhook';
        addErrorField = ['name', 'url', 'events', 'headers', 'preset'].includes(
          err.field,
        )
          ? err.field
          : 'form';
      }
    } catch {
      addError =
        'Could not add this webhook. Check your connection and try again.';
      addErrorField = 'form';
    } finally {
      isSubmitting = false;
    }

    await tick();
    focusGuard.retain([
      () => addSubmitBtnEl,
      () => findElementById('webhook-name'),
    ]);
  }

  function saveActiveDraft() {
    if (!editingHookId) return;
    editDrafts = {
      ...editDrafts,
      [editingHookId]: {
        name: editName,
        preset: editPreset,
        url: editUrl,
        secret: editSecret,
        clearSecret: editClearSecret,
        authToken: editAuthToken,
        clearAuthHeader: editClearAuthHeader,
        customHeaders: editCustomHeaders.map((row) => ({ ...row })),
        removedHeaderNames: [...editRemovedHeaderNames],
        clearCustomHeaders: editClearCustomHeaders,
        events: [...editEvents],
      },
    };
  }

  function clearDraft(hookId: string) {
    if (!(hookId in editDrafts)) return;
    const nextDrafts = { ...editDrafts };
    delete nextDrafts[hookId];
    editDrafts = nextDrafts;
  }

  async function startEdit(hook: any) {
    if (editSaving || deletingId === hook.id) return;
    if (editingHookId === hook.id) {
      await cancelEdit();
      return;
    }
    if (editingHookId !== null) {
      saveActiveDraft();
    }
    confirmingDeleteId = null;
    editingHookId = hook.id;
    const draft = editDrafts[hook.id];
    if (draft) {
      editName = draft.name;
      editPreset = draft.preset;
      editUrl = draft.url;
      editSecret = draft.secret;
      editClearSecret = draft.clearSecret;
      editAuthToken = draft.authToken;
      editClearAuthHeader = draft.clearAuthHeader;
      editCustomHeaders = draft.customHeaders.map((row) => ({ ...row }));
      editRemovedHeaderNames = [...draft.removedHeaderNames];
      editClearCustomHeaders = draft.clearCustomHeaders;
      editEvents = [...draft.events];
    } else {
      editName = hook.name || '';
      editPreset = PRESET_OPTIONS.some((item) => item.value === hook.preset)
        ? hook.preset
        : 'json';
      editUrl = hook.url || '';
      editSecret = '';
      editClearSecret = false;
      editAuthToken = '';
      editClearAuthHeader = false;
      editCustomHeaders = [];
      editRemovedHeaderNames = [];
      editClearCustomHeaders = false;
      editEvents = Array.isArray(hook.events) ? [...hook.events] : [];
    }
    editError = '';
    await tick();
    document.getElementById(`edit-hook-name-${hook.id}`)?.focus();
  }

  async function cancelEdit(
    options: { discardDraft?: boolean; restoreFocus?: boolean } = {},
  ) {
    if (editSaving || !editingHookId) return;
    const closingId = editingHookId;
    if (options.discardDraft) {
      clearDraft(closingId);
    } else {
      saveActiveDraft();
    }
    editingHookId = null;
    editError = '';
    editSecret = '';
    editClearSecret = false;
    editAuthToken = '';
    editClearAuthHeader = false;
    editCustomHeaders = [];
    editRemovedHeaderNames = [];
    editClearCustomHeaders = false;
    if (options.restoreFocus !== false) {
      await tick();
      document.getElementById(`webhook-edit-trigger-${closingId}`)?.focus();
    }
  }

  function handleEditKeydown(event: KeyboardEvent) {
    if (
      event.key !== 'Escape' ||
      event.defaultPrevented ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey ||
      event.isComposing ||
      document.querySelector('[aria-modal="true"]')
    ) {
      return;
    }
    if (confirmingDeleteId) {
      if (deletingId === confirmingDeleteId) return;
      event.preventDefault();
      void cancelDelete(confirmingDeleteId);
      return;
    }
    if (
      confirmingReplayDeliveryId &&
      !replayingDeliveryIds[confirmingReplayDeliveryId]
    ) {
      event.preventDefault();
      void cancelReplayConfirm(confirmingReplayDeliveryId);
      return;
    }
    if (!editingHookId) {
      return;
    }
    const target = event.target as {
      closest?: (selector: string) => Element | null;
    } | null;
    const targetForm =
      typeof target?.closest === 'function' ? target.closest('form') : null;
    if (targetForm && targetForm.id !== `webhook-edit-form-${editingHookId}`) {
      return;
    }
    event.preventDefault();
    if (editSaving) return;
    void cancelEdit();
  }

  async function saveEdit(event: SubmitEvent, hook: any) {
    event.preventDefault();
    if (editSaving) return;

    editError = '';
    if (!editName.trim()) {
      editError = 'Enter a name for this webhook.';
      return;
    }
    if (!editUrl.trim()) {
      editError = 'Enter a target URL.';
      return;
    }
    if (editEvents.length === 0) {
      editError = 'Choose at least one event.';
      return;
    }

    let authHeaderPatch: string | null | undefined = undefined;
    if (editClearAuthHeader) {
      authHeaderPatch = null;
    } else {
      const formattedAuth = formatAuthHeaderValue(editPreset, editAuthToken);
      if (formattedAuth !== undefined) {
        authHeaderPatch = formattedAuth;
      }
    }

    let customHeadersPatch: Record<string, string | null> | null | undefined =
      undefined;
    if (editClearCustomHeaders) {
      customHeadersPatch = null;
    } else {
      const builtCustom = buildCustomHeadersObject(editCustomHeaders);
      if (builtCustom.error) {
        editError = builtCustom.error;
        return;
      }
      const mergedCustom: Record<string, string | null> = {};
      for (const removedName of editRemovedHeaderNames) {
        mergedCustom[removedName] = null;
      }
      if (builtCustom.customHeaders) {
        for (const [key, val] of Object.entries(builtCustom.customHeaders)) {
          const lower = key.toLowerCase();
          for (const existingKey of Object.keys(mergedCustom)) {
            if (existingKey.toLowerCase() === lower) {
              delete mergedCustom[existingKey];
            }
          }
          mergedCustom[key] = val;
        }
      }
      if (Object.keys(mergedCustom).length > 0) {
        customHeadersPatch = mergedCustom;
      }
    }

    if (
      hook.headers_unreadable &&
      (authHeaderPatch !== undefined || customHeadersPatch !== undefined) &&
      (authHeaderPatch === undefined || customHeadersPatch === undefined)
    ) {
      editError =
        'Stored encrypted headers are unreadable. Clear or replace both the Authorization token and custom headers.';
      return;
    }

    const form =
      (event.currentTarget as HTMLFormElement | null) ??
      (document.getElementById(
        `webhook-edit-form-${hook.id}`,
      ) as HTMLFormElement | null);
    const activeEl =
      typeof document !== 'undefined'
        ? (document.activeElement as HTMLElement | null)
        : null;
    const submitOrigin =
      (activeEl && activeEl !== form && form?.contains(activeEl)
        ? activeEl
        : null) ??
      ((event as SubmitEvent).submitter as HTMLElement | null) ??
      findElementById(`webhook-edit-save-${hook.id}`);
    const focusGuard = createFocusGuard(submitOrigin ?? form);

    editSaving = true;
    let saved = false;
    try {
      const currentHookPreset = PRESET_OPTIONS.some(
        (item) => item.value === hook.preset,
      )
        ? hook.preset
        : 'json';
      const payload: Record<string, unknown> = {
        name: editName.trim(),
        url: editUrl.trim(),
        ...(editPreset !== currentHookPreset ? { preset: editPreset } : {}),
        events: editEvents,
      };
      if (editSecret.trim()) {
        payload.secret = editSecret.trim();
      } else if (editClearSecret) {
        payload.secret = null;
      }
      if (authHeaderPatch !== undefined) {
        payload.authHeader = authHeaderPatch;
      }
      if (customHeadersPatch !== undefined) {
        payload.customHeaders = customHeadersPatch;
      }
      const res = await fetchWithCsrf(`/api/webhooks/${hook.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });

      if (res.ok) {
        saved = true;
        clearDraft(hook.id);
        editingHookId = null;
        editSecret = '';
        editClearSecret = false;
        editAuthToken = '';
        editClearAuthHeader = false;
        editCustomHeaders = [];
        editRemovedHeaderNames = [];
        editClearCustomHeaders = false;
        editError = '';
        editSaving = false;
        addToast(`Updated webhook "${payload.name}"`, 'success');
        await tick();
        const editTrigger = () =>
          findElementById(`webhook-edit-trigger-${hook.id}`);
        if (!focusGuard.focusInterim(editTrigger)) {
          editTrigger()?.focus();
        }
        await refreshAll();
        await tick();
        if (
          !focusGuard.restore([
            editTrigger,
            () => findElementById('active-webhooks-heading'),
          ]) &&
          (!document.activeElement || document.activeElement === document.body)
        ) {
          editTrigger()?.focus();
        }
      } else {
        const err = await res.json().catch(() => ({}));
        editError = err.error || 'Failed to update webhook.';
        addToast(editError, 'error');
      }
    } catch {
      editError =
        'Could not update this webhook. Check your connection and try again.';
      addToast(editError, 'error');
    } finally {
      editSaving = false;
    }

    if (!saved) {
      await tick();
      focusGuard.retain([
        () => findElementById(`webhook-edit-save-${hook.id}`),
        () => findElementById(`edit-hook-name-${hook.id}`),
      ]);
    }
  }

  async function toggleWebhook(hook: any, trigger?: HTMLElement | null) {
    if (togglingId === hook.id) return;
    const focusGuard = createFocusGuard(
      trigger ?? findElementById(`webhook-toggle-${hook.id}`),
    );
    togglingId = hook.id;
    actionError = '';
    try {
      const res = await fetchWithCsrf(`/api/webhooks/${hook.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: !hook.enabled }),
      });

      if (res.ok) {
        addToast(
          `Webhook ${!hook.enabled ? 'enabled' : 'disabled'}`,
          'success',
        );
        await refreshAll();
      } else {
        const err = await res.json().catch(() => ({}));
        const message = err.error || 'Failed to update webhook';
        actionError = message;
        addToast(message, 'error');
      }
    } catch {
      actionError = 'Failed to update webhook';
      addToast(actionError, 'error');
    } finally {
      togglingId = null;
    }
    await tick();
    focusGuard.retain([
      () => findElementById(`webhook-toggle-${hook.id}`),
      () => findElementById('active-webhooks-heading'),
    ]);
  }

  async function runTest(hook: any, trigger?: HTMLElement | null) {
    if (testingId === hook.id) return;
    const focusGuard = createFocusGuard(
      trigger ?? findElementById(`webhook-test-${hook.id}`),
    );
    testingId = hook.id;
    actionError = '';
    try {
      const res = await fetchWithCsrf(`/api/webhooks/${hook.id}/test`, {
        method: 'POST',
      });
      const result = (await res.json().catch(() => ({
        ok: false,
        status: res.status,
        durationMs: 0,
        error: 'Failed to test webhook',
      }))) as {
        ok: boolean;
        status: number | null;
        durationMs: number;
        error: string | null;
      };
      testResults = { ...testResults, [hook.id]: result };
      if (res.ok && result.ok) {
        addToast(
          `Test ping delivered to "${hook.name}" (HTTP ${result.status} · ${result.durationMs}ms)`,
          'success',
        );
      } else {
        addToast(result.error || `Test ping to "${hook.name}" failed`, 'error');
      }
      await refreshAll();
    } catch {
      const failed = {
        ok: false,
        status: null,
        durationMs: 0,
        error: 'Network error while testing webhook',
      };
      testResults = { ...testResults, [hook.id]: failed };
      addToast(failed.error, 'error');
    } finally {
      testingId = null;
    }
    await tick();
    focusGuard.retain([
      () => findElementById(`webhook-test-${hook.id}`),
      () => findElementById('active-webhooks-heading'),
    ]);
  }

  function requiresReplayConfirmation(hook: any, delivery: any): boolean {
    return !hook.enabled || delivery.status === 'delivered';
  }

  async function promptReplayConfirm(deliveryId: string) {
    confirmingReplayDeliveryId = deliveryId;
    actionError = '';
    await tick();
    document
      .querySelector<HTMLButtonElement>(
        `[data-delivery-confirm-replay="${deliveryId}"]`,
      )
      ?.focus();
  }

  async function cancelReplayConfirm(deliveryId: string) {
    confirmingReplayDeliveryId = null;
    await tick();
    document
      .querySelector<HTMLButtonElement>(
        `[data-delivery-replay="${deliveryId}"]`,
      )
      ?.focus();
  }

  async function handleReplayClick(
    hook: any,
    delivery: any,
    trigger?: HTMLElement | null,
  ) {
    if (delivery.event_type === 'webhook.test') return;
    if (requiresReplayConfirmation(hook, delivery)) {
      await promptReplayConfirm(delivery.id);
      return;
    }
    await replayDelivery(hook, delivery, false, trigger);
  }

  async function replayDelivery(
    hook: any,
    delivery: any,
    confirmed = false,
    trigger?: HTMLElement | null,
  ) {
    if (replayingDeliveryIds[delivery.id]) return;
    const focusGuard = createFocusGuard(
      trigger ?? findElementById(`webhook-replay-${delivery.id}`),
    );
    replayingDeliveryIds = { ...replayingDeliveryIds, [delivery.id]: true };
    actionError = '';
    try {
      const res = await fetchWithCsrf(
        `/api/webhooks/${encodeURIComponent(hook.id)}/deliveries/${encodeURIComponent(delivery.id)}/replay`,
        confirmed
          ? {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ confirm: true }),
            }
          : { method: 'POST' },
      );
      const body = (await res.json().catch(() => ({}))) as {
        success?: boolean;
        requiresConfirmation?: boolean;
        delivery?: {
          status: string;
          response_status: number | null;
          error_message: string;
        };
        error?: string;
      };

      if (!res.ok) {
        if (res.status === 409 && body.requiresConfirmation && !confirmed) {
          await promptReplayConfirm(delivery.id);
          return;
        }
        const message = body.error || 'Failed to replay delivery';
        actionError = message;
        addToast(message, 'error');
      } else {
        if (confirmingReplayDeliveryId === delivery.id) {
          confirmingReplayDeliveryId = null;
        }
        if (body.delivery?.status === 'delivered') {
          addToast(
            `Replayed delivery to "${hook.name}" (HTTP ${body.delivery.response_status ?? 200})`,
            'success',
          );
        } else if (body.delivery?.status === 'retrying') {
          addToast(
            `Replay failed (${body.delivery.error_message || 'temporary error'}) — scheduled for retry`,
            'warning',
          );
        } else {
          addToast(
            body.delivery?.error_message || 'Replay delivery failed',
            'error',
          );
        }
        await refreshAll();
      }
    } catch {
      actionError = 'Failed to replay delivery';
      addToast(actionError, 'error');
    } finally {
      const { [delivery.id]: _done, ...rest } = replayingDeliveryIds;
      replayingDeliveryIds = rest;
    }
    await tick();
    focusGuard.retain([
      () => findElementById(`webhook-replay-${delivery.id}`),
      () => findElementById(`webhook-test-${hook.id}`),
      () => findElementById('active-webhooks-heading'),
    ]);
  }

  async function retryAllFailed(hook: any, trigger?: HTMLElement | null) {
    if (retryingAllHookIds[hook.id]) return;
    const focusGuard = createFocusGuard(
      trigger ?? findElementById(`webhook-retry-failed-${hook.id}`),
    );
    retryingAllHookIds = { ...retryingAllHookIds, [hook.id]: true };
    actionError = '';
    try {
      const res = await fetchWithCsrf(
        `/api/webhooks/${encodeURIComponent(hook.id)}/deliveries/retry`,
        { method: 'POST' },
      );
      const body = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        retried?: number;
        delivered?: number;
        retrying?: number;
        failed?: number;
        error?: string | null;
      };

      if (!res.ok) {
        const message = body.error || 'Failed to retry failed deliveries';
        actionError = message;
        addToast(message, 'error');
      } else {
        const delivered =
          typeof body.delivered === 'number' ? body.delivered : 0;
        const retrying = typeof body.retrying === 'number' ? body.retrying : 0;
        const failed = typeof body.failed === 'number' ? body.failed : 0;

        if (failed === 0 && retrying === 0) {
          addToast(
            delivered > 0
              ? `Retried ${delivered} failed ${delivered === 1 ? 'delivery' : 'deliveries'} for "${hook.name}"`
              : 'No failed deliveries to retry',
            delivered > 0 ? 'success' : 'info',
          );
        } else if (failed === 0 && retrying > 0) {
          addToast(
            `Queued ${retrying} ${retrying === 1 ? 'delivery' : 'deliveries'} for retry`,
            'warning',
          );
        } else {
          addToast(
            body.error ||
              `${failed} ${failed === 1 ? 'delivery' : 'deliveries'} still failed`,
            'error',
          );
        }
        await refreshAll();
      }
    } catch {
      actionError = 'Failed to retry failed deliveries';
      addToast(actionError, 'error');
    } finally {
      const { [hook.id]: _done, ...rest } = retryingAllHookIds;
      retryingAllHookIds = rest;
    }
    await tick();
    focusGuard.retain([
      () => findElementById(`webhook-retry-failed-${hook.id}`),
      () => findElementById(`webhook-test-${hook.id}`),
      () => findElementById('active-webhooks-heading'),
    ]);
  }

  async function promptDelete(id: string) {
    if (deletingId) return;
    if (editingHookId !== null) {
      if (editSaving) return;
      await cancelEdit({ restoreFocus: false });
    }
    confirmingDeleteId = id;
    actionError = '';
    await tick();
    document
      .querySelector<HTMLButtonElement>(`[data-webhook-confirm-delete="${id}"]`)
      ?.focus();
  }

  async function cancelDelete(id: string) {
    if (deletingId === id) return;
    confirmingDeleteId = null;
    await tick();
    document
      .querySelector<HTMLButtonElement>(`[data-webhook-delete="${id}"]`)
      ?.focus();
  }

  async function confirmDelete(id: string, trigger?: HTMLElement | null) {
    if (deletingId === id) return;
    const index = data.webhooks.findIndex((hook: any) => hook.id === id);
    const focusGuard = createFocusGuard(
      trigger ??
        document.querySelector<HTMLButtonElement>(
          `[data-webhook-confirm-delete="${id}"]`,
        ),
    );
    deletingId = id;
    actionError = '';

    let deleted = false;
    try {
      const res = await fetchWithCsrf(`/api/webhooks/${id}`, {
        method: 'DELETE',
      });

      if (res.ok) {
        deleted = true;
        clearDraft(id);
        if (editingHookId === id) {
          editingHookId = null;
          editError = '';
          editSecret = '';
          editClearSecret = false;
          editAuthToken = '';
          editClearAuthHeader = false;
          editCustomHeaders = [];
          editRemovedHeaderNames = [];
          editClearCustomHeaders = false;
        }
        confirmingDeleteId = null;
        addToast('Webhook deleted', 'success');
        await refreshAll();
      } else {
        const err = await res.json().catch(() => ({}));
        const message = err.error || 'Failed to delete webhook';
        actionError = message;
        addToast(message, 'error');
      }
    } catch {
      actionError = 'Failed to delete webhook';
      addToast(actionError, 'error');
    } finally {
      deletingId = null;
    }

    await tick();
    if (deleted) {
      focusGuard.restore([
        () => {
          const deleteButtons = Array.from(
            document.querySelectorAll<HTMLButtonElement>(
              '[data-webhook-delete]',
            ),
          );
          return (
            deleteButtons[Math.min(index, deleteButtons.length - 1)] ?? null
          );
        },
        () => findElementById('active-webhooks-heading'),
      ]);
    } else {
      focusGuard.retain([
        () =>
          document.querySelector<HTMLButtonElement>(
            `[data-webhook-confirm-delete="${id}"]`,
          ),
        () => findElementById('active-webhooks-heading'),
      ]);
    }
  }
</script>

<svelte:window onkeydown={handleEditKeydown} />

<svelte:head>
  <title>Webhooks · Feed Me Maybe</title>
</svelte:head>

<div class="space-y-6">
  <section class="glass-card p-5 md:p-6" in:fly={{ y: 12, duration: 320 }}>
    <h2
      class="mb-4 flex items-center gap-2 text-sm font-semibold"
      style="color: var(--fmm-ink);"
    >
      <svg
        xmlns="http://www.w3.org/2000/svg"
        width="16"
        height="16"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        aria-hidden="true"
      >
        <path
          d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"
        /><path
          d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"
        />
      </svg>
      Register New Webhook
    </h2>

    <form
      bind:this={addFormEl}
      class="grid gap-4"
      onsubmit={handleAdd}
      aria-describedby={addError && addErrorField === 'form'
        ? 'webhook-add-error'
        : undefined}
    >
      <div class="grid grid-cols-1 gap-4 md:grid-cols-3">
        <label class="label">
          <span class="mb-1 block font-medium opacity-80">Service Preset</span>
          <select
            id="webhook-preset"
            value={preset}
            onchange={(e) =>
              handlePresetChange(
                ((e.currentTarget as HTMLSelectElement | null)?.value ??
                  (e.target as HTMLSelectElement)
                    .value) as PresetOption['value'],
              )}
            class="select glass-input text-sm"
            aria-describedby="webhook-preset-help"
          >
            {#each PRESET_OPTIONS as option (option.value)}
              <option value={option.value}>{option.label}</option>
            {/each}
          </select>
          <span id="webhook-preset-help" class="mt-1 block text-xs opacity-60">
            {activePresetInfo.description}
          </span>
        </label>

        <label class="label">
          <span class="mb-1 block font-medium opacity-80">Name</span>
          <input
            id="webhook-name"
            type="text"
            bind:value={name}
            oninput={() => {
              if (addErrorField === 'name' || addErrorField === 'form') {
                addError = '';
                addErrorField = null;
              }
            }}
            placeholder="e.g. Linkding Bookmarks"
            class="input glass-input text-sm"
            aria-invalid={addErrorField === 'name' ? 'true' : undefined}
            aria-describedby={addErrorField === 'name'
              ? 'webhook-name-help webhook-add-error'
              : 'webhook-name-help'}
            required
          />
          <span id="webhook-name-help" class="mt-1 block text-xs opacity-60">
            Required. Use a label you will recognize later.
          </span>
        </label>

        <label class="label">
          <span class="mb-1 block font-medium opacity-80">Target URL</span>
          <input
            id="webhook-url"
            type="url"
            bind:value={url}
            oninput={() => {
              if (addErrorField === 'url' || addErrorField === 'form') {
                addError = '';
                addErrorField = null;
              }
            }}
            placeholder={activePresetInfo.urlPlaceholder}
            class="input glass-input text-sm"
            aria-invalid={addErrorField === 'url' ? 'true' : undefined}
            aria-describedby={addErrorField === 'url'
              ? 'webhook-url-help webhook-add-error'
              : 'webhook-url-help'}
            required
          />
          <span id="webhook-url-help" class="mt-1 block text-xs opacity-60">
            Required. Public HTTP/HTTPS endpoint ({activePresetInfo.urlPlaceholder}).
          </span>
        </label>
      </div>

      <div class="grid grid-cols-1 gap-4 md:grid-cols-2">
        <label class="label">
          <span class="mb-1 block font-medium opacity-80">
            {activePresetInfo.authLabel}
          </span>
          <input
            id="webhook-auth-token"
            type="password"
            bind:value={authToken}
            oninput={() => {
              if (addErrorField === 'headers' || addErrorField === 'form') {
                addError = '';
                addErrorField = null;
              }
            }}
            placeholder={activePresetInfo.authScheme
              ? `${activePresetInfo.authScheme} <your-api-token>`
              : 'Optional Authorization token'}
            class="input glass-input text-sm"
            aria-describedby="webhook-auth-help"
          />
          <p id="webhook-auth-help" class="mt-1 text-xs opacity-60">
            {activePresetInfo.authHelp}
          </p>
        </label>

        <label class="label">
          <span class="mb-1 block font-medium opacity-80">
            Signing Secret (Optional)
          </span>
          <input
            id="webhook-secret"
            type="password"
            bind:value={secret}
            placeholder="A secret key for HMAC-SHA256"
            class="input glass-input text-sm"
            aria-describedby="webhook-secret-help"
          />
          <p id="webhook-secret-help" class="mt-1 text-xs opacity-60">
            If provided, payloads are signed with HMAC-SHA256 (<code>
              sha256=&lt;hex&gt;
            </code>) in <code>X-Feed-Me-Maybe-Signature</code>.
          </p>
        </label>
      </div>

      <div
        class="space-y-2 rounded-none border border-[var(--fmm-rule)] bg-[var(--fmm-surface)] p-3"
      >
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div>
            <span
              class="block text-xs font-semibold text-[var(--fmm-ink-secondary)]"
            >
              Encrypted Custom Headers (Optional)
            </span>
            <span class="block text-xs opacity-60">
              Encrypted at rest using AES-256-GCM and never returned by the API.
            </span>
          </div>
          <button
            id="webhook-add-header"
            type="button"
            onclick={() => addCustomHeaderRow(false)}
            class="btn preset-tonal px-2.5 py-1 text-xs"
          >
            + Add Header
          </button>
        </div>

        {#if customHeaders.length > 0}
          <div class="grid gap-2 pt-1">
            {#each customHeaders as row (row.id)}
              <div class="grid grid-cols-1 gap-2 sm:grid-cols-[1fr_1fr_auto]">
                <input
                  type="text"
                  bind:value={row.name}
                  placeholder="Header-Name (e.g. X-API-Key)"
                  aria-label="Custom header name"
                  class="input glass-input text-xs"
                />
                <input
                  type="password"
                  bind:value={row.value}
                  placeholder="Secret header value"
                  aria-label="Custom header value"
                  class="input glass-input text-xs"
                />
                <button
                  id="webhook-remove-header-{row.id}"
                  type="button"
                  onclick={(event) =>
                    void removeCustomHeaderRow(
                      row.id,
                      false,
                      event.currentTarget,
                    )}
                  aria-label="Remove custom header"
                  class="btn preset-tonal-error px-2.5 py-1 text-xs"
                >
                  Remove
                </button>
              </div>
            {/each}
          </div>
        {/if}
      </div>

      <fieldset
        class="space-y-2"
        onchange={() => {
          if (addErrorField === 'events' || addErrorField === 'form') {
            addError = '';
            addErrorField = null;
          }
        }}
        aria-describedby={addErrorField === 'events'
          ? 'webhook-events-help webhook-add-error'
          : 'webhook-events-help'}
      >
        <legend class="font-medium opacity-80">Events (required)</legend>
        <p id="webhook-events-help" class="text-xs opacity-60">
          Choose at least one event to receive. Include
          <code>Send to External Service</code> for on-demand outbound saves (<kbd>
            Shift + S
          </kbd>).
        </p>
        <div class="flex flex-wrap gap-4">
          {#each EVENT_OPTIONS as option (option.value)}
            <label class="flex min-h-7 items-center gap-2 text-sm">
              <input
                type="checkbox"
                value={option.value}
                bind:group={selectedEvents}
                class="checkbox"
                aria-invalid={addErrorField === 'events' ? 'true' : undefined}
                aria-describedby={addErrorField === 'events'
                  ? 'webhook-events-help webhook-add-error'
                  : 'webhook-events-help'}
              />
              <span class="opacity-70">{option.label}</span>
            </label>
          {/each}
        </div>
      </fieldset>

      {#if addError}
        <p
          id="webhook-add-error"
          class="text-sm text-[var(--fmm-error-fg)]"
          role="alert"
        >
          {addError}
        </p>
      {/if}

      <div class="pt-2">
        <SpinnerButton
          id="webhook-add-submit"
          bind:buttonEl={addSubmitBtnEl}
          type="submit"
          busy={isSubmitting}
          label="Add Webhook"
          busyLabel="Adding..."
          baseClass="btn preset-filled-primary-500 flex items-center gap-2 text-sm"
        >
          {#snippet icon()}
            <svg
              xmlns="http://www.w3.org/2000/svg"
              width="16"
              height="16"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              aria-hidden="true"
            >
              <path d="M5 12h14" /><path d="M12 5v14" />
            </svg>
          {/snippet}
        </SpinnerButton>
      </div>
    </form>
  </section>

  <section in:fly={{ y: 12, duration: 320, delay: 100 }}>
    <h2
      id="active-webhooks-heading"
      tabindex="-1"
      class="mb-4 flex items-center gap-2 text-sm font-semibold"
      style="color: var(--fmm-ink);"
    >
      <svg
        xmlns="http://www.w3.org/2000/svg"
        width="16"
        height="16"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        aria-hidden="true"
      >
        <path d="M22 12h-4l-3 9L9 3l-3 9H2" />
      </svg>
      Active Webhooks
    </h2>

    {#if actionError}
      <p
        class="mb-3 rounded-none border border-[var(--fmm-error-border)] bg-[var(--fmm-error-bg)] px-3 py-2 text-sm text-[var(--fmm-error-fg)]"
        role="alert"
      >
        {actionError}
      </p>
    {/if}

    {#if data.webhooks.length === 0}
      <div
        class="glass-card flex flex-col items-center justify-center p-10 text-center opacity-40"
      >
        <p class="text-sm">No webhooks registered yet.</p>
      </div>
    {:else}
      <div class="grid gap-3">
        {#each data.webhooks as hook (hook.id)}
          <div
            class="glass-card p-4 transition-all hover:bg-[var(--fmm-surface)]"
          >
            <div
              class="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between"
            >
              <div class="min-w-0 flex-1 space-y-2">
                <div class="flex flex-wrap items-center gap-2">
                  <span class="text-sm font-bold text-[var(--fmm-ink)]">
                    {hook.name}
                  </span>
                  {#if !hook.enabled}
                    <span
                      class="rounded-none bg-surface-200/15 px-2.5 py-0.5 text-xs font-semibold uppercase tracking-wider text-[var(--fmm-ink-muted)]"
                    >
                      Disabled
                    </span>
                  {:else}
                    <span
                      class="rounded-none bg-[var(--fmm-success-bg)] px-2.5 py-0.5 text-xs font-semibold uppercase tracking-wider text-[var(--fmm-success-fg)]"
                    >
                      Active
                    </span>
                  {/if}
                  <span
                    class="rounded-none bg-[var(--fmm-surface-active)] px-2.5 py-0.5 text-xs font-semibold text-[var(--fmm-accent-fg)]"
                  >
                    {presetLabel(hook.preset)}
                  </span>
                  {#if hook.headers_unreadable}
                    <span
                      class="rounded-none bg-[var(--fmm-warning-bg)] px-2.5 py-0.5 text-xs font-semibold text-[var(--fmm-warning-fg)]"
                    >
                      Headers unreadable
                    </span>
                  {:else if hook.has_headers}
                    <span
                      class="rounded-none bg-[var(--fmm-surface-active)] px-2.5 py-0.5 text-xs font-semibold text-[var(--fmm-accent-fg)]"
                    >
                      Encrypted headers{typeof hook.header_count === 'number' &&
                      hook.header_count > 0
                        ? ` (${hook.header_count} stored)`
                        : ''}
                    </span>
                  {/if}
                  {#if hook.secret_unreadable}
                    <span
                      class="rounded-none bg-[var(--fmm-warning-bg)] px-2.5 py-0.5 text-xs font-semibold text-[var(--fmm-warning-fg)]"
                    >
                      Secret unreadable
                    </span>
                  {:else if hook.has_secret}
                    <span
                      class="rounded-none bg-[var(--fmm-surface-active)] px-2.5 py-0.5 text-xs font-semibold text-[var(--fmm-accent-fg)]"
                    >
                      Signed (HMAC-SHA256)
                    </span>
                  {:else}
                    <span
                      class="rounded-none bg-surface-200/10 px-2.5 py-0.5 text-xs text-[var(--fmm-ink-muted)]"
                    >
                      Unsigned
                    </span>
                  {/if}
                  {#if hook.last_error && ((!hook.secret_unreadable && !hook.headers_unreadable) || hook.last_error_at)}
                    <span
                      class="rounded-none px-2.5 py-0.5 text-xs font-semibold {hook.enabled
                        ? 'bg-[var(--fmm-error-bg)] text-[var(--fmm-error-fg)]'
                        : 'bg-surface-200/10 text-[var(--fmm-ink-muted)]'}"
                    >
                      Delivery failed
                    </span>
                    {#if (hook.paused_deliveries_count ?? 0) > 0}
                      <span
                        class="rounded-none px-2.5 py-0.5 text-xs font-semibold {hook.enabled
                          ? 'bg-[var(--fmm-warning-bg)] text-[var(--fmm-warning-fg)]'
                          : 'bg-surface-200/10 text-[var(--fmm-ink-muted)]'}"
                      >
                        {hook.paused_deliveries_count} paused
                      </span>
                    {/if}
                  {:else if (hook.failed_deliveries_count ?? 0) > 0 && (hook.paused_deliveries_count ?? 0) > 0}
                    <span
                      class="rounded-none px-2.5 py-0.5 text-xs font-semibold {hook.enabled
                        ? 'bg-[var(--fmm-warning-bg)] text-[var(--fmm-warning-fg)]'
                        : 'bg-surface-200/10 text-[var(--fmm-ink-muted)]'}"
                    >
                      {hook.failed_deliveries_count} failed · {hook.paused_deliveries_count}
                      paused
                    </span>
                  {:else if hook.failed_deliveries_count > 0}
                    <span
                      class="rounded-none px-2.5 py-0.5 text-xs font-semibold {hook.enabled
                        ? 'bg-[var(--fmm-warning-bg)] text-[var(--fmm-warning-fg)]'
                        : 'bg-surface-200/10 text-[var(--fmm-ink-muted)]'}"
                    >
                      {hook.failed_deliveries_count} failed {hook.failed_deliveries_count ===
                      1
                        ? 'delivery'
                        : 'deliveries'}
                    </span>
                  {:else if (hook.paused_deliveries_count ?? 0) > 0}
                    <span
                      class="rounded-none px-2.5 py-0.5 text-xs font-semibold {hook.enabled
                        ? 'bg-[var(--fmm-warning-bg)] text-[var(--fmm-warning-fg)]'
                        : 'bg-surface-200/10 text-[var(--fmm-ink-muted)]'}"
                    >
                      {hook.paused_deliveries_count} paused
                    </span>
                  {/if}
                </div>
                <code
                  class="block max-w-full break-all text-xs text-[var(--fmm-ink-muted)]"
                  title={hook.url}
                >
                  {hook.url}
                </code>
                <div class="flex flex-wrap gap-1.5">
                  {#each hook.events as event (event)}
                    <span
                      class="rounded-none bg-[var(--fmm-surface-active)] px-2 py-0.5 text-xs font-medium text-[var(--fmm-accent-fg)]"
                      title={event}
                    >
                      {eventLabel(event)}
                    </span>
                  {/each}
                </div>
                {#if hook.last_error}
                  <p
                    class="text-xs {hook.enabled
                      ? 'text-[var(--fmm-error-fg)]'
                      : 'text-[var(--fmm-ink-muted)]'}"
                    role={hook.enabled ? 'status' : undefined}
                  >
                    Last failure: {hook.last_error}
                  </p>
                {/if}
                {#if testResults[hook.id]}
                  {const testResult = $derived(testResults[hook.id])}
                  <p
                    class="text-xs {testResult.ok
                      ? 'text-[var(--fmm-success-fg)]'
                      : 'text-[var(--fmm-error-fg)]'}"
                    role="status"
                  >
                    {#if testResult.ok}
                      Test ping succeeded (HTTP {testResult.status} · {testResult.durationMs}ms)
                    {:else}
                      Test ping failed{testResult.status
                        ? ` (HTTP ${testResult.status})`
                        : ''}: {testResult.error || 'Delivery error'} ({testResult.durationMs}ms)
                    {/if}
                  </p>
                {/if}
              </div>

              <div class="flex flex-wrap items-center gap-2">
                <SpinnerButton
                  id="webhook-toggle-{hook.id}"
                  busy={togglingId === hook.id}
                  label={hook.enabled ? 'Disable' : 'Enable'}
                  onclick={(event) =>
                    void toggleWebhook(hook, event.currentTarget)}
                  aria-label="{hook.enabled
                    ? 'Disable'
                    : 'Enable'} webhook {hook.name}"
                  baseClass="btn preset-tonal inline-flex items-center gap-1.5 px-3 py-1.5 text-xs"
                />
                <button
                  id="webhook-edit-trigger-{hook.id}"
                  type="button"
                  onclick={() => startEdit(hook)}
                  aria-label="Edit webhook {hook.name}"
                  aria-expanded={editingHookId === hook.id}
                  aria-controls="webhook-edit-form-{hook.id}"
                  class="btn preset-tonal px-3 py-1.5 text-xs"
                >
                  Edit
                </button>
                <SpinnerButton
                  id="webhook-test-{hook.id}"
                  busy={testingId === hook.id}
                  label="Test"
                  busyLabel="Testing…"
                  onclick={(event) => void runTest(hook, event.currentTarget)}
                  aria-label="Test webhook {hook.name}"
                  baseClass="btn preset-tonal inline-flex items-center gap-1.5 px-3 py-1.5 text-xs"
                />
                {#if hook.enabled && retryableFailedCountFor(hook) > 0}
                  <SpinnerButton
                    id="webhook-retry-failed-{hook.id}"
                    data-webhook-retry-failed={hook.id}
                    busy={Boolean(retryingAllHookIds[hook.id])}
                    label="Retry all failed"
                    busyLabel="Retrying…"
                    onclick={(event) =>
                      void retryAllFailed(hook, event.currentTarget)}
                    aria-label="Retry all failed deliveries for {hook.name}"
                    baseClass="btn preset-tonal-warning inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold"
                  />
                {/if}
                {#if confirmingDeleteId === hook.id}
                  <div
                    class="flex flex-wrap items-center gap-2 rounded-none border border-[var(--fmm-error-border)] bg-[var(--fmm-error-bg)] px-2.5 py-1"
                    role="group"
                    aria-label="Confirm deleting webhook {hook.name}"
                    {@attach fromAction(escapeDismiss, () => ({
                      enabled: deletingId !== hook.id,
                      onEscape: () => {
                        if (
                          deletingId === hook.id ||
                          document.querySelector('[aria-modal="true"]')
                        ) {
                          return;
                        }
                        void cancelDelete(hook.id);
                      },
                    }))}
                  >
                    <span class="text-xs text-[var(--fmm-error-fg)]">
                      Delete?
                    </span>
                    <SpinnerButton
                      id="webhook-confirm-delete-{hook.id}"
                      data-webhook-confirm-delete={hook.id}
                      busy={deletingId === hook.id}
                      label="Confirm"
                      busyLabel="Deleting…"
                      onclick={(event) =>
                        void confirmDelete(hook.id, event.currentTarget)}
                      aria-label="Confirm delete webhook {hook.name}"
                      baseClass="btn preset-tonal-error inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-semibold"
                    />
                    <button
                      type="button"
                      aria-disabled={deletingId === hook.id}
                      onclick={(event) => {
                        if (
                          guardAriaDisabledClick(event, deletingId === hook.id)
                        ) {
                          return;
                        }
                        void cancelDelete(hook.id);
                      }}
                      onkeydown={(event) => {
                        guardAriaDisabledKeydown(event, deletingId === hook.id);
                      }}
                      aria-label="Cancel delete webhook {hook.name}"
                      class="btn preset-tonal px-2.5 py-1 text-xs"
                    >
                      Cancel
                    </button>
                  </div>
                {:else}
                  <button
                    type="button"
                    onclick={() => promptDelete(hook.id)}
                    data-webhook-delete={hook.id}
                    aria-label="Delete webhook {hook.name}"
                    class="btn preset-tonal-error px-3 py-1.5 text-xs"
                  >
                    Delete
                  </button>
                {/if}
              </div>
            </div>

            {#if Array.isArray(hook.deliveries) && hook.deliveries.length > 0}
              <div
                role="group"
                class="mt-3 space-y-2 border-t border-[var(--fmm-rule)] pt-3"
                aria-label="Recent deliveries for {hook.name}"
              >
                <div class="flex items-center justify-between">
                  <span
                    class="text-xs font-semibold uppercase tracking-wider text-[var(--fmm-ink-muted)]"
                  >
                    Recent Deliveries ({hook.deliveries.length})
                  </span>
                </div>
                <div class="grid gap-1.5">
                  {#each hook.deliveries as delivery (delivery.id)}
                    <div
                      class="flex flex-col gap-2 rounded-none border border-[var(--fmm-rule)] bg-[var(--fmm-canvas)] px-3 py-2 text-xs sm:flex-row sm:items-center sm:justify-between"
                      data-delivery-id={delivery.id}
                    >
                      <div class="min-w-0 flex-1 space-y-0.5">
                        <div class="flex flex-wrap items-center gap-2">
                          <span
                            class="rounded-none px-2 py-0.5 font-semibold uppercase tracking-wider {delivery.status ===
                            'delivered'
                              ? 'bg-[var(--fmm-success-bg)] text-[var(--fmm-success-fg)]'
                              : delivery.status === 'retrying' ||
                                  (!hook.enabled &&
                                    delivery.status === 'queued')
                                ? 'bg-[var(--fmm-warning-bg)] text-[var(--fmm-warning-fg)]'
                                : delivery.status === 'failed'
                                  ? 'bg-[var(--fmm-error-bg)] text-[var(--fmm-error-fg)]'
                                  : 'bg-surface-200/15 text-[var(--fmm-ink-muted)]'}"
                          >
                            {delivery.status}
                          </span>
                          {#if !hook.enabled && (delivery.status === 'queued' || delivery.status === 'retrying')}
                            <span class="text-[var(--fmm-warning-fg)]">
                              Paused
                            </span>
                          {/if}
                          <code class="text-[var(--fmm-accent-fg)]">
                            {delivery.event_type}
                          </code>
                          {#if delivery.response_status != null}
                            <span class="text-[var(--fmm-ink-muted)]">
                              HTTP {delivery.response_status}
                            </span>
                          {/if}
                          {#if delivery.duration_ms != null}
                            <span class="text-[var(--fmm-ink-muted)]">
                              {delivery.duration_ms}ms
                            </span>
                          {/if}
                          <span class="text-[var(--fmm-ink-muted)]">
                            attempt {delivery.attempts}/{delivery.max_attempts}
                          </span>
                          {#if delivery.created_at}
                            <span class="text-[var(--fmm-ink-muted)]">
                              · {formatTimestamp(delivery.created_at)}
                            </span>
                          {/if}
                        </div>
                        {#if delivery.article_title || delivery.article_url}
                          <p class="truncate text-[var(--fmm-ink-secondary)]">
                            {delivery.article_title || delivery.article_url}
                          </p>
                        {/if}
                        {#if delivery.error_message}
                          <p class="text-[var(--fmm-error-fg)]">
                            {delivery.error_message}
                            {#if delivery.status === 'retrying' && delivery.next_retry_at}
                              (next retry {formatTimestamp(
                                delivery.next_retry_at,
                              )})
                            {/if}
                          </p>
                        {/if}
                      </div>
                      {#if delivery.event_type !== 'webhook.test'}
                        {const isFailedActive = $derived(
                          Boolean(hook.enabled) && delivery.status === 'failed',
                        )}
                        {const isBusy = $derived(
                          Boolean(replayingDeliveryIds[delivery.id]),
                        )}
                        <div class="flex shrink-0 items-center gap-2">
                          {#if confirmingReplayDeliveryId === delivery.id}
                            <div
                              class="flex flex-wrap items-center gap-1.5 rounded-none border border-[var(--fmm-warning-border)] bg-[var(--fmm-warning-bg)] px-2.5 py-1"
                              role="group"
                              aria-label="Confirm replaying {delivery.event_type} delivery for {hook.name}"
                            >
                              <span
                                class="text-xs text-[var(--fmm-warning-fg)]"
                              >
                                {!hook.enabled &&
                                delivery.status === 'delivered'
                                  ? 'Disabled & delivered — send anyway?'
                                  : !hook.enabled
                                    ? 'Webhook disabled — send anyway?'
                                    : 'Already delivered — send duplicate?'}
                              </span>
                              <button
                                type="button"
                                data-delivery-confirm-replay={delivery.id}
                                disabled={isBusy}
                                aria-busy={isBusy}
                                onclick={() =>
                                  void replayDelivery(hook, delivery, true)}
                                aria-label="Confirm replay {delivery.event_type} delivery for {hook.name}"
                                class="btn preset-tonal-warning px-2.5 py-1 text-xs font-semibold"
                              >
                                {isBusy ? 'Replaying…' : 'Confirm'}
                              </button>
                              <button
                                type="button"
                                disabled={isBusy}
                                onclick={() =>
                                  void cancelReplayConfirm(delivery.id)}
                                aria-label="Cancel replay {delivery.event_type} delivery for {hook.name}"
                                class="btn preset-tonal px-2.5 py-1 text-xs"
                              >
                                Cancel
                              </button>
                            </div>
                          {:else}
                            <button
                              type="button"
                              id="webhook-replay-{delivery.id}"
                              data-delivery-replay={delivery.id}
                              disabled={isBusy}
                              aria-busy={isBusy}
                              onclick={(event) =>
                                void handleReplayClick(
                                  hook,
                                  delivery,
                                  event.currentTarget,
                                )}
                              aria-label={isBusy
                                ? `${isFailedActive ? 'Retrying…' : 'Replaying…'} ${delivery.event_type} delivery for ${hook.name}`
                                : `${isFailedActive ? 'Retry' : 'Replay'} ${delivery.event_type} delivery for ${hook.name}`}
                              class="btn preset-tonal px-2.5 py-1 text-xs"
                            >
                              {isBusy
                                ? isFailedActive
                                  ? 'Retrying…'
                                  : 'Replaying…'
                                : isFailedActive
                                  ? 'Retry'
                                  : 'Replay'}
                            </button>
                          {/if}
                        </div>
                      {/if}
                    </div>
                  {/each}
                </div>
              </div>
            {/if}

            {#if editingHookId === hook.id}
              <form
                id="webhook-edit-form-{hook.id}"
                aria-label="Edit webhook {hook.name}"
                class="mt-4 grid gap-3 border-t border-[var(--fmm-rule)] pt-4"
                onsubmit={(event) => saveEdit(event, hook)}
              >
                <div class="grid grid-cols-1 gap-3 md:grid-cols-3">
                  <label class="label">
                    <span
                      class="mb-1 block text-xs font-medium text-[var(--fmm-ink-secondary)]"
                    >
                      Service Preset
                    </span>
                    <select
                      value={editPreset}
                      onchange={(e) =>
                        handleEditPresetChange(
                          ((e.currentTarget as HTMLSelectElement | null)
                            ?.value ??
                            (e.target as HTMLSelectElement)
                              .value) as PresetOption['value'],
                        )}
                      aria-describedby="edit-hook-preset-help-{hook.id}"
                      class="select glass-input text-sm"
                    >
                      {#each PRESET_OPTIONS as option (option.value)}
                        <option value={option.value}>{option.label}</option>
                      {/each}
                    </select>
                    <span
                      id="edit-hook-preset-help-{hook.id}"
                      class="mt-1 block text-xs opacity-60"
                    >
                      {editPresetInfo.description}
                    </span>
                  </label>
                  <label class="label">
                    <span
                      class="mb-1 block text-xs font-medium text-[var(--fmm-ink-secondary)]"
                    >
                      Name
                    </span>
                    <input
                      id="edit-hook-name-{hook.id}"
                      type="text"
                      bind:value={editName}
                      class="input glass-input text-sm"
                      required
                    />
                  </label>
                  <label class="label">
                    <span
                      class="mb-1 block text-xs font-medium text-[var(--fmm-ink-secondary)]"
                    >
                      Target URL
                    </span>
                    <input
                      type="url"
                      bind:value={editUrl}
                      placeholder={editPresetInfo.urlPlaceholder}
                      class="input glass-input text-sm"
                      required
                    />
                  </label>
                </div>
                <div class="grid grid-cols-1 gap-3 md:grid-cols-2">
                  <div class="space-y-2">
                    <label class="label">
                      <span
                        class="mb-1 block text-xs font-medium text-[var(--fmm-ink-secondary)]"
                      >
                        Rotate Signing Secret (Optional)
                      </span>
                      <input
                        type="password"
                        bind:value={editSecret}
                        oninput={() => {
                          if (editSecret.trim()) {
                            editClearSecret = false;
                          }
                        }}
                        placeholder={hook.secret_unreadable
                          ? 'Enter a new secret to replace the unreadable secret'
                          : hook.has_secret
                            ? 'Leave blank to keep existing signing secret'
                            : 'Enter a secret to enable HMAC-SHA256 signing'}
                        class="input glass-input text-sm"
                      />
                    </label>
                    {#if hook.has_secret || hook.secret_unreadable}
                      <label class="flex min-h-7 items-center gap-2 text-xs">
                        <input
                          type="checkbox"
                          bind:checked={editClearSecret}
                          onchange={() => {
                            if (editClearSecret) {
                              editSecret = '';
                            }
                          }}
                          class="checkbox"
                        />
                        <span class="text-[var(--fmm-ink-secondary)]">
                          Clear stored signing secret (send unsigned webhooks)
                        </span>
                      </label>
                    {/if}
                  </div>
                  <div class="space-y-2">
                    <label class="label">
                      <span
                        class="mb-1 block text-xs font-medium text-[var(--fmm-ink-secondary)]"
                      >
                        Rotate {editPresetInfo.authLabel}
                      </span>
                      <input
                        type="password"
                        bind:value={editAuthToken}
                        oninput={() => {
                          if (editAuthToken.trim()) {
                            editClearAuthHeader = false;
                          }
                        }}
                        placeholder={hook.headers_unreadable
                          ? 'Enter a new token to replace unreadable Authorization header'
                          : hook.has_auth_header
                            ? 'Leave blank to keep stored Authorization token'
                            : editPresetInfo.authScheme
                              ? `${editPresetInfo.authScheme} <your-api-token>`
                              : 'Optional Authorization token'}
                        aria-describedby="edit-hook-auth-help-{hook.id}"
                        class="input glass-input text-sm"
                      />
                    </label>
                    <p
                      id="edit-hook-auth-help-{hook.id}"
                      class="text-xs opacity-60"
                    >
                      {editPresetInfo.authHelp}
                    </p>
                    {#if hook.has_auth_header && !editClearAuthHeader}
                      <p class="text-xs text-[var(--fmm-ink-muted)]">
                        Stored Authorization token kept when left blank.
                      </p>
                    {/if}
                    {#if hook.has_auth_header || hook.headers_unreadable}
                      <label class="flex min-h-7 items-center gap-2 text-xs">
                        <input
                          type="checkbox"
                          data-clear-auth-header={hook.id}
                          bind:checked={editClearAuthHeader}
                          onchange={() => {
                            if (editClearAuthHeader) {
                              editAuthToken = '';
                            }
                          }}
                          class="checkbox"
                        />
                        <span class="text-[var(--fmm-ink-secondary)]">
                          Clear stored Authorization token
                        </span>
                      </label>
                    {/if}
                  </div>
                </div>

                <div
                  class="space-y-2 rounded-none border border-[var(--fmm-rule)] bg-[var(--fmm-surface)] p-3"
                >
                  <div
                    class="flex flex-wrap items-center justify-between gap-2"
                  >
                    <span
                      class="text-xs font-medium text-[var(--fmm-ink-secondary)]"
                    >
                      Encrypted Custom Headers
                    </span>
                    <button
                      id="webhook-edit-add-header-{hook.id}"
                      type="button"
                      aria-disabled={editClearCustomHeaders}
                      onclick={(event) => {
                        if (
                          guardAriaDisabledClick(event, editClearCustomHeaders)
                        ) {
                          return;
                        }
                        addCustomHeaderRow(true);
                      }}
                      onkeydown={(event) => {
                        guardAriaDisabledKeydown(event, editClearCustomHeaders);
                      }}
                      class="btn preset-tonal px-2.5 py-1 text-xs"
                    >
                      + Add Header
                    </button>
                  </div>
                  {#if hook.headers_unreadable}
                    <p class="text-xs text-[var(--fmm-warning-fg)]">
                      Stored encrypted headers are unreadable. Replace or clear
                      both the Authorization token and custom headers on save.
                    </p>
                  {/if}
                  {#if Array.isArray(hook.custom_header_names) && hook.custom_header_names.length > 0 && !editClearCustomHeaders}
                    <div
                      class="flex flex-wrap gap-2 pt-0.5"
                      role="group"
                      aria-label="Stored custom headers for {hook.name}"
                    >
                      {#each hook.custom_header_names as headerName (headerName)}
                        {const markedRemoved = $derived(
                          editRemovedHeaderNames.some(
                            (item) =>
                              item.toLowerCase() === headerName.toLowerCase(),
                          ),
                        )}
                        <div
                          data-retained-header={headerName}
                          class="inline-flex items-center gap-1.5 rounded-none border px-2.5 py-1 text-xs {markedRemoved
                            ? 'border-[var(--fmm-error-border)] bg-[var(--fmm-error-bg)] text-[var(--fmm-error-fg)]'
                            : 'border-[var(--fmm-rule)] bg-[var(--fmm-surface)] text-[var(--fmm-ink-secondary)]'}"
                        >
                          <code
                            class={markedRemoved
                              ? 'line-through opacity-75'
                              : 'text-[var(--fmm-accent-fg)]'}
                          >
                            {headerName}
                          </code>
                          <span class="text-[var(--fmm-ink-muted)]">
                            · {markedRemoved ? 'Remove on save' : 'Stored'}
                          </span>
                          <button
                            type="button"
                            onclick={() =>
                              toggleRetainedHeaderRemoval(headerName)}
                            aria-label="{markedRemoved
                              ? 'Keep'
                              : 'Remove'} stored header {headerName}"
                            class="ml-0.5 rounded-none px-1.5 py-0.5 text-xs font-medium {markedRemoved
                              ? 'text-[var(--fmm-ink-secondary)] hover:bg-[var(--fmm-surface-hover)]'
                              : 'text-[var(--fmm-error-fg)] hover:bg-[var(--fmm-error-bg)]'}"
                          >
                            {markedRemoved ? 'Keep' : 'Remove'}
                          </button>
                        </div>
                      {/each}
                    </div>
                  {/if}
                  {#if editCustomHeaders.length > 0 && !editClearCustomHeaders}
                    <div class="grid gap-2">
                      {#each editCustomHeaders as row (row.id)}
                        <div
                          class="grid grid-cols-1 gap-2 sm:grid-cols-[1fr_1fr_auto]"
                        >
                          <input
                            type="text"
                            bind:value={row.name}
                            placeholder="Header-Name"
                            aria-label="Edit custom header name"
                            class="input glass-input text-xs"
                          />
                          <input
                            type="password"
                            bind:value={row.value}
                            placeholder="Secret header value"
                            aria-label="Edit custom header value"
                            class="input glass-input text-xs"
                          />
                          <button
                            id="webhook-remove-header-{row.id}"
                            type="button"
                            onclick={(event) =>
                              void removeCustomHeaderRow(
                                row.id,
                                true,
                                event.currentTarget,
                              )}
                            aria-label="Remove custom header"
                            class="btn preset-tonal-error px-2.5 py-1 text-xs"
                          >
                            Remove
                          </button>
                        </div>
                      {/each}
                    </div>
                  {/if}
                  {#if (Array.isArray(hook.custom_header_names) && hook.custom_header_names.length > 0) || hook.headers_unreadable || (hook.has_headers && !hook.has_auth_header && !Array.isArray(hook.custom_header_names))}
                    <label class="flex items-center gap-2 pt-1 text-xs">
                      <input
                        type="checkbox"
                        data-clear-custom-headers={hook.id}
                        bind:checked={editClearCustomHeaders}
                        class="checkbox"
                      />
                      <span class="text-[var(--fmm-ink-muted)]">
                        Clear stored custom headers on save
                      </span>
                    </label>
                  {/if}
                </div>
                <fieldset class="space-y-1.5">
                  <legend
                    class="text-xs font-medium text-[var(--fmm-ink-secondary)]"
                  >
                    Events
                  </legend>
                  <div class="flex flex-wrap gap-3">
                    {#each EVENT_OPTIONS as option (option.value)}
                      <label class="flex min-h-7 items-center gap-2 text-xs">
                        <input
                          type="checkbox"
                          value={option.value}
                          bind:group={editEvents}
                          class="checkbox"
                        />
                        <span class="text-[var(--fmm-ink-secondary)]">
                          {option.label}
                        </span>
                      </label>
                    {/each}
                  </div>
                </fieldset>
                {#if editError}
                  <p class="text-xs text-[var(--fmm-error-fg)]" role="alert">
                    {editError}
                  </p>
                {/if}
                <div class="flex flex-wrap items-center gap-2">
                  <SpinnerButton
                    id="webhook-edit-save-{hook.id}"
                    type="submit"
                    busy={editSaving}
                    label="Save changes"
                    busyLabel="Saving…"
                    baseClass="btn preset-filled-primary-500 inline-flex items-center gap-1.5 px-3 py-1.5 text-xs"
                  />
                  <button
                    type="button"
                    aria-disabled={editSaving}
                    onclick={(event) => {
                      if (guardAriaDisabledClick(event, editSaving)) return;
                      void cancelEdit({ discardDraft: true });
                    }}
                    onkeydown={(event) => {
                      guardAriaDisabledKeydown(event, editSaving);
                    }}
                    class="btn preset-tonal px-3 py-1.5 text-xs"
                  >
                    Cancel
                  </button>
                </div>
              </form>
            {/if}
          </div>
        {/each}
      </div>
    {/if}
  </section>

  <section
    class="glass-card p-5 md:p-6"
    in:fly={{ y: 12, duration: 320, delay: 200 }}
    style="border-color: rgba(var(--color-primary-500) / 0.2); background: rgba(var(--color-primary-500) / 0.03);"
  >
    <h2
      class="mb-3 flex items-center gap-2 text-sm font-semibold text-[var(--fmm-accent)]"
    >
      <svg
        xmlns="http://www.w3.org/2000/svg"
        width="16"
        height="16"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        aria-hidden="true"
      >
        <path
          d="M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H20v20H6.5a2.5 2.5 0 0 1-2.5-2.5Z"
        /><path d="M8 7h6" /><path d="M8 11h8" />
      </svg>
      Integration Guide
    </h2>
    <div class="prose prose-sm max-w-none dark:prose-invert">
      <p class="opacity-70">
        Webhooks run through a durable SQLite delivery queue with automatic
        exponential-backoff retries and one-click replay. Use built-in presets
        for Linkding, Karakeep, Wallabag, Readwise Reader, or Standard JSON
        (e.g.
        <a
          href="https://github.com/opencclaw"
          target="_blank"
          rel="noopener noreferrer"
          class="text-[var(--fmm-accent)] hover:underline"
        >
          OpenCCLaw
        </a>).
      </p>

      <div class="mt-4 grid grid-cols-1 gap-6 sm:grid-cols-2">
        <div class="space-y-2">
          <h3 class="text-sm font-bold uppercase tracking-wider opacity-40">
            Available Events
          </h3>
          <ul class="m-0 list-none space-y-1 p-0 text-sm opacity-70">
            <li><code>article.saved</code> — When an article is bookmarked</li>
            <li>
              <code>article.manual_save</code> — When you trigger
              <strong>Send to external service</strong> (<code>Shift + S</code>)
            </li>
            <li>
              <code>article.ingested</code> — When a visible new article is discovered
            </li>
            <li><code>article.thumbs_up</code> — When an article is liked</li>
            <li><code>article.read</code> — When an article is opened/read</li>
            <li>
              <code>webhook.test</code> — Sent when you click Test on a webhook
            </li>
          </ul>
        </div>
        <div class="space-y-2">
          <h3 class="text-sm font-bold uppercase tracking-wider opacity-40">
            Request Headers
          </h3>
          <ul class="m-0 list-none space-y-1 p-0 text-sm opacity-70">
            <li><code>X-Feed-Me-Maybe-Event</code> — Event type</li>
            <li><code>X-Feed-Me-Maybe-Delivery</code> — Delivery UUID</li>
            <li>
              <code>X-Feed-Me-Maybe-Timestamp</code> — Unix timestamp (ms),
              matching payload <code>timestamp</code>
            </li>
            <li>
              <code>X-Feed-Me-Maybe-Signature</code> —
              <code>sha256=&lt;hex&gt;</code> HMAC-SHA256 of raw JSON body
            </li>
            <li>
              Custom headers &amp; preset tokens — Encrypted at rest via
              AES-256-GCM
            </li>
          </ul>
        </div>
      </div>

      <div class="mt-6 space-y-2">
        <h3
          id="webhook-payload-example-heading"
          class="text-sm font-bold uppercase tracking-wider opacity-40"
        >
          Standard JSON Payload Example
        </h3>
        <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
        <pre
          role="region"
          aria-labelledby="webhook-payload-example-heading"
          tabindex="0"
          class="m-0 overflow-auto rounded-none bg-[var(--fmm-canvas)] p-3 text-xs text-[var(--fmm-accent-fg)] sm:text-sm"><code
            >{`{
  "type": "article.manual_save",
  "timestamp": 1732147200000,
  "payload": {
    "article": {
      "id": "...",
      "title": "...",
      "url": "...",
      "feed_title": "Engineering Blog",
      "feed_url": "https://example.com/feed.xml"
    },
    "feed": {
      "id": "...",
      "title": "Engineering Blog",
      "url": "https://example.com/feed.xml",
      "site_url": "https://example.com",
      "category": "Tech"
    }
  }
}`}</code
          ></pre>
      </div>
    </div>
  </section>
</div>

<style>
  code {
    font-family:
      ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, 'Liberation Mono',
      'Courier New', monospace;
  }
</style>
