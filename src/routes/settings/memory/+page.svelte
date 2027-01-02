<script lang="ts">
  import { fromAction } from 'svelte/attachments';
  import { tick, untrack } from 'svelte';
  import { fly, fade } from 'svelte/transition';
  import { refreshAll } from '$app/navigation';
  import { page as pageStore } from '$app/state';
  import { fetchWithCsrf } from '#lib/client/csrf.ts';
  import {
    createFocusGuard,
    escapeDismiss,
    findElementById,
    focusElement,
    guardAriaDisabledClick,
    guardAriaDisabledKeydown,
    restorePaginationFocus,
  } from '#lib/utils/focus.ts';
  import {
    formatPreferenceLabel,
    formatPreferenceType,
    matchesActivePreference,
  } from '#lib/utils/preference-format.ts';

  type PreferenceItem = {
    id: string;
    polarity: 'positive' | 'negative';
    type: string;
    label: string;
    displayLabel?: string;
    displayType?: string;
    strength: number;
    evidence_count: number;
    opposing_evidence_count?: number;
    last_reinforced?: number;
    explanation?: string;
  };

  type ArchivedPreferenceItem = Omit<PreferenceItem, 'polarity'> & {
    polarity: 'positive' | 'negative' | 'neutral';
    original_id?: string;
    archive_reason: 'user_deleted' | 'reset_training';
    archived_at?: number;
  };

  function samePreferenceGroup(
    a: { type: string; label: string },
    b: { type: string; label: string },
  ): boolean {
    return a.type === b.type && a.label === b.label;
  }

  function formatReinforcedAgo(timestamp?: number): string {
    if (!timestamp || !Number.isFinite(timestamp)) return '';
    const days = Math.max(
      0,
      Math.floor((Date.now() - timestamp) / (24 * 60 * 60 * 1000)),
    );
    if (days === 0) return 'today';
    if (days === 1) return 'yesterday';
    return `${days}d ago`;
  }

  type Counts = Record<
    'primary' | 'phrase',
    Record<'positive' | 'negative', number>
  >;

  function countPreferences(data?: { preferences?: unknown }): Counts {
    const result: Counts = {
      primary: { positive: 0, negative: 0 },
      phrase: { positive: 0, negative: 0 },
    };
    for (const item of (data?.preferences ?? []) as PreferenceItem[]) {
      result[item.type === 'phrase' ? 'phrase' : 'primary'][item.polarity] += 1;
    }
    return result;
  }

  function adjustCount(
    item: { type: string; polarity: PreferenceItem['polarity'] },
    delta: number,
  ) {
    const section = item.type === 'phrase' ? 'phrase' : 'primary';
    counts = {
      ...counts,
      [section]: {
        ...counts[section],
        [item.polarity]: Math.max(0, counts[section][item.polarity] + delta),
      },
    };
  }

  let { data: pageData } = $props();
  let msg = $state('');
  let pending = $state(false);
  let pendingKey = $state<string | null>(null);
  let failed = $state(false);
  let autoHideStrongDislikes = $derived(
    pageData?.autoHideStrongDislikes ?? true,
  );
  let readingInterestMode = $derived(
    pageData?.readingInterestMode ?? 'reading',
  );
  let preferences = $derived((pageData?.preferences ?? []) as PreferenceItem[]);
  let archivedPreferences = $derived(
    (pageData?.archivedPreferences ?? []) as ArchivedPreferenceItem[],
  );
  // The server sends only the strongest/newest entries, so totals come from it. Each is
  // adjusted optimistically by actions and replaced by the next refresh.
  let counts = $derived(pageData?.counts ?? countPreferences(pageData));
  let archivedTotal = $derived(
    (pageData?.archivedTotal ??
      (pageData?.archivedPreferences as unknown[] | undefined)?.length ??
      0) as number,
  );
  const serverArchiveQuery = $derived((pageData?.archiveQuery ?? '') as string);
  const serverActiveQuery = $derived((pageData?.activeQuery ?? '') as string);
  const archivedMatches = $derived(
    (pageData?.archivedMatches ?? archivedTotal) as number,
  );
  let archiveSearchForm = $state<HTMLFormElement | null>(null);
  let activeSearchForm = $state<HTMLFormElement | null>(null);
  let polarityFilter = $state<'all' | 'positive' | 'negative'>('all');
  // A new search opens matching phrases. Respect a manual collapse until the query changes.
  let showPhrases = $derived<boolean | undefined>(
    serverActiveQuery ? true : undefined,
  );
  let phraseLimit = $state(12);
  let archivedLimit = $state(12);
  let archiveSearchQuery = $state(
    untrack(() => (pageData?.archiveQuery ?? '') as string),
  );
  // Keep a typed draft across data refreshes until the submitted query changes.
  let activeSearchQuery = $derived(serverActiveQuery);
  const normalizedActiveQuery = $derived(serverActiveQuery.toLowerCase());
  let trainingResetLocally = $state(false);
  const activeMatches = $derived(
    trainingResetLocally
      ? preferences.length
      : preferences.length +
          Math.max(
            0,
            (pageData?.activeMatches ?? 0) -
              (pageData?.preferences?.length ?? 0),
          ),
  );
  let confirmingDeleteId = $state<string | null>(null);
  let confirmingReset = $state(false);
  let confirmingClearArchived = $state(false);
  let highlightedPrefId = $state<string | null>(null);
  let lastFocusedQueryPrefId = $state<string | null>(null);

  const queryPrefId = $derived.by(() => {
    try {
      return pageStore.url.searchParams.get('pref')?.trim() || null;
    } catch {
      if (typeof window !== 'undefined' && window.location?.search) {
        return (
          new URLSearchParams(window.location.search).get('pref')?.trim() ||
          null
        );
      }
      return null;
    }
  });

  $effect(() => {
    const targetId = queryPrefId;
    if (!targetId || targetId === lastFocusedQueryPrefId) return;

    const activeMatch = preferences.find((p) => p.id === targetId);
    if (activeMatch) {
      lastFocusedQueryPrefId = targetId;
      highlightedPrefId = targetId;
      if (polarityFilter !== 'all' && polarityFilter !== activeMatch.polarity) {
        polarityFilter = 'all';
      }
      if (activeMatch.type === 'phrase') {
        showPhrases = true;
        const allPhrases = preferences.filter((p) => p.type === 'phrase');
        const phraseIndex = allPhrases.findIndex((p) => p.id === targetId);
        if (phraseIndex >= phraseLimit) {
          phraseLimit = phraseIndex + 1;
        }
      }
      void tick().then(() => {
        const el = findElementById(`pref-card-${targetId}`);
        if (el) {
          if (el instanceof HTMLElement) {
            el.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
          }
          focusElement(() => el);
        }
      });
      return;
    }

    const archivedMatch = archivedPreferences.find(
      (item) => item.id === targetId || item.original_id === targetId,
    );
    if (archivedMatch) {
      lastFocusedQueryPrefId = targetId;
      highlightedPrefId = archivedMatch.id;
      if (archiveSearchQuery.trim() !== '') {
        archiveSearchQuery = '';
      }
      const archivedIndex = archivedPreferences.findIndex(
        (item) => item.id === archivedMatch.id,
      );
      if (archivedIndex >= archivedLimit) {
        archivedLimit = archivedIndex + 1;
      }
      void tick().then(() => {
        const el = findElementById(`archived-pref-card-${archivedMatch.id}`);
        if (el) {
          if (el instanceof HTMLElement) {
            el.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
          }
          focusElement(() => el);
        }
      });
    }
  });

  $effect(() => {
    if (pageData !== undefined) {
      trainingResetLocally = false;
    }
  });

  const hasTrainingHistory = $derived(
    preferences.length > 0 ||
      (!trainingResetLocally && Boolean(pageData?.hasTrainingHistory)),
  );

  const normalizedArchiveQuery = $derived(
    archiveSearchQuery.trim().toLowerCase(),
  );

  const filteredArchivedPreferences = $derived(
    normalizedArchiveQuery === '' ||
      normalizedArchiveQuery === serverArchiveQuery.toLowerCase()
      ? archivedPreferences
      : archivedPreferences.filter((item) => {
          const displayLabel =
            item.displayLabel || formatPreferenceLabel(item.label, item.type);
          const displayType =
            item.displayType || formatPreferenceType(item.type, item.polarity);
          return [
            displayLabel,
            item.label,
            displayType,
            item.type,
            item.explanation || '',
          ].some((field) =>
            field.toLowerCase().includes(normalizedArchiveQuery),
          );
        }),
  );
  let showMorePhrasesButtonEl = $state<HTMLButtonElement | null>(null);
  let showMoreArchivedButtonEl = $state<HTMLButtonElement | null>(null);

  const filteredPreferences = $derived(
    preferences.filter((p) =>
      polarityFilter === 'all' ? true : p.polarity === polarityFilter,
    ),
  );

  const primaryPreferences = $derived(
    filteredPreferences.filter((p) => p.type !== 'phrase'),
  );

  const phrasePreferences = $derived(
    filteredPreferences.filter((p) => p.type === 'phrase'),
  );

  const positiveTotal = $derived(
    counts.primary.positive + counts.phrase.positive,
  );
  const negativeTotal = $derived(
    counts.primary.negative + counts.phrase.negative,
  );
  const activeTotal = $derived(positiveTotal + negativeTotal);

  function sectionTotal(section: 'primary' | 'phrase'): number {
    return polarityFilter === 'all'
      ? counts[section].positive + counts[section].negative
      : counts[section][polarityFilter];
  }

  const primaryTotal = $derived(sectionTotal('primary'));
  const phraseTotal = $derived(sectionTotal('phrase'));

  // Entries the server holds beyond the ones it sent for the current archive view.
  const archiveTruncated = $derived(archivedTotal > archivedPreferences.length);

  const phrasesExpanded = $derived(
    showPhrases ??
      (primaryPreferences.length === 0 && phrasePreferences.length > 0),
  );

  async function promptDeletePreference(id: string) {
    if (pending) return;
    confirmingReset = false;
    confirmingClearArchived = false;
    confirmingDeleteId = id;
    await tick();
    focusElement(() => findElementById(`confirm-delete-pref-${id}`));
  }

  async function cancelDeletePreference(id: string) {
    if (pending) return;
    confirmingDeleteId = null;
    await tick();
    focusElement(() => findElementById(`delete-pref-${id}`));
  }

  async function promptResetTraining() {
    if (pending || !hasTrainingHistory) return;
    confirmingDeleteId = null;
    confirmingClearArchived = false;
    confirmingReset = true;
    await tick();
    focusElement(() => findElementById('confirm-reset-training'));
  }

  async function cancelResetTraining() {
    if (pending) return;
    confirmingReset = false;
    await tick();
    focusElement(() => findElementById('reset-training-trigger'));
  }

  async function promptClearArchived() {
    if (pending || archivedTotal === 0) return;
    confirmingDeleteId = null;
    confirmingReset = false;
    confirmingClearArchived = true;
    await tick();
    focusElement(() => findElementById('confirm-clear-archived-prefs'));
  }

  async function cancelClearArchived() {
    if (pending) return;
    confirmingClearArchived = false;
    await tick();
    focusElement(() => findElementById('clear-archived-prefs-trigger'));
  }

  async function resetPolarityFilter(trigger?: HTMLElement | null) {
    const focusGuard = createFocusGuard(trigger);
    polarityFilter = 'all';
    await tick();
    focusGuard.restore([
      () => findElementById('polarity-filter-all'),
      () => findElementById('memory-preferences-heading'),
    ]);
  }

  async function clearArchiveSearch(trigger?: HTMLElement | null) {
    const focusGuard = createFocusGuard(trigger);
    archiveSearchQuery = '';
    await tick();
    // Re-run the server search too when one was submitted.
    if (serverArchiveQuery) archiveSearchForm?.requestSubmit();
    focusGuard.restore([
      () => findElementById('archived-preferences-search'),
      () => findElementById('memory-preferences-heading'),
    ]);
  }

  async function clearActiveSearch(trigger?: HTMLElement | null) {
    const focusGuard = createFocusGuard(trigger);
    activeSearchQuery = '';
    await tick();
    if (serverActiveQuery) activeSearchForm?.requestSubmit();
    focusGuard.restore([
      () => findElementById('active-preferences-search'),
      () => findElementById('memory-preferences-heading'),
    ]);
  }

  async function showMorePhrases(trigger?: HTMLElement | null) {
    const focusGuard = createFocusGuard(trigger ?? showMorePhrasesButtonEl);
    const firstNewItemId = phrasePreferences[phraseLimit]?.id ?? null;
    phraseLimit += 24;
    const visiblePhrases = phrasePreferences.slice(0, phraseLimit);
    const lastItemId = visiblePhrases[visiblePhrases.length - 1]?.id ?? null;
    await tick();
    restorePaginationFocus({
      guard: focusGuard,
      firstNewItemId,
      lastItemId,
      resolveItemAnchor: (id) =>
        findElementById(`delete-pref-${id}`) ??
        findElementById(`confirm-delete-pref-${id}`),
      paginationButton: () => showMorePhrasesButtonEl,
      fallbackTarget: () => findElementById('memory-preferences-heading'),
    });
  }

  async function showMoreArchived(trigger?: HTMLElement | null) {
    const focusGuard = createFocusGuard(trigger ?? showMoreArchivedButtonEl);
    const firstNewItemId =
      filteredArchivedPreferences[archivedLimit]?.id ?? null;
    archivedLimit += 24;
    const visibleArchived = filteredArchivedPreferences.slice(0, archivedLimit);
    const lastItemId = visibleArchived[visibleArchived.length - 1]?.id ?? null;
    await tick();
    restorePaginationFocus({
      guard: focusGuard,
      firstNewItemId,
      lastItemId,
      resolveItemAnchor: (id) => findElementById(`restore-pref-${id}`),
      paginationButton: () => showMoreArchivedButtonEl,
      fallbackTarget: () => findElementById('memory-preferences-heading'),
    });
  }

  async function refreshMemoryData() {
    try {
      await refreshAll();
    } catch {
      // Ignore outside SvelteKit client router context.
    }
  }

  async function saveRankingSetting(
    key: 'auto_hide_strong_dislikes' | 'reading_interest_mode',
    value: string,
  ) {
    pending = true;
    pendingKey = key;
    msg = '';
    failed = false;
    try {
      const response = await fetchWithCsrf('/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key, value }),
      });
      if (!response.ok || !(await response.json()).success) {
        throw new Error('Could not save ranking setting.');
      }
      return true;
    } catch {
      failed = true;
      msg =
        key === 'auto_hide_strong_dislikes'
          ? 'Could not save automatic hiding. Please try again.'
          : 'Could not save your recent reading setting. Please try again.';
      return false;
    } finally {
      pending = false;
      pendingKey = null;
    }
  }

  async function setAutoHideStrongDislikes(input: HTMLInputElement) {
    const enabled = input.checked;
    if (
      pending ||
      !(await saveRankingSetting('auto_hide_strong_dislikes', String(enabled)))
    ) {
      input.checked = autoHideStrongDislikes;
      return;
    }
    autoHideStrongDislikes = enabled;
    msg = enabled
      ? 'Automatic hiding for strong dislikes is on.'
      : 'Automatic hiding for strong dislikes is off.';
  }

  async function setReadingInterestMode(select: HTMLSelectElement) {
    const previous = readingInterestMode;
    const value = select.value;
    if (
      !pending &&
      (value === 'reading' || value === 'highlights' || value === 'off')
    ) {
      readingInterestMode = value;
      if (
        await saveRankingSetting('reading_interest_mode', readingInterestMode)
      ) {
        msg =
          'Recent reading setting saved. Scores will refresh in the background.';
        return;
      }
      readingInterestMode = previous;
    }
    for (const option of select.options) {
      if (option.value === previous) option.selected = true;
    }
  }

  async function updateTraining(
    key: string,
    id?: string,
    trigger?: HTMLElement | null,
  ) {
    if (pending) return;
    const focusGuard = createFocusGuard(
      trigger ??
        (id
          ? findElementById(`confirm-delete-pref-${id}`)
          : findElementById('confirm-reset-training')),
    );
    pending = true;
    pendingKey = key;
    msg = '';
    failed = false;
    const oldIndex = id
      ? preferences.findIndex((preference) => preference.id === id)
      : -1;
    const removedItem = id
      ? preferences.find((preference) => preference.id === id)
      : undefined;
    const wasPhrase = removedItem?.type === 'phrase';
    const oldSectionIndex = id
      ? (wasPhrase ? phrasePreferences : primaryPreferences).findIndex(
          (preference) => preference.id === id,
        )
      : -1;
    const previousPreferences = [...preferences];
    try {
      const response = await fetchWithCsrf('/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key, value: 'true' }),
      });
      if (!response.ok) throw new Error('Preference update failed');
      const now = Date.now();
      if (id) {
        preferences = preferences.filter(
          (preference) =>
            preference.id !== id &&
            !(removedItem && samePreferenceGroup(preference, removedItem)),
        );
        if (removedItem) {
          adjustCount(removedItem, -1);
          archivedTotal += 1;
          archivedPreferences = [
            {
              ...removedItem,
              original_id: removedItem.id,
              archive_reason: 'user_deleted',
              archived_at: now,
            },
            ...archivedPreferences.filter(
              (item) =>
                item.id !== removedItem.id &&
                !samePreferenceGroup(item, removedItem),
            ),
          ];
        }
      } else {
        const newlyArchived = previousPreferences
          .filter(
            (item, index, arr) =>
              arr.findIndex((other) => samePreferenceGroup(other, item)) ===
              index,
          )
          .map((item): ArchivedPreferenceItem => ({
            ...item,
            original_id: item.id,
            archive_reason: 'reset_training',
            archived_at: now,
          }))
          .sort((a, b) => a.id.localeCompare(b.id));
        const newlyArchivedIds = new Set(newlyArchived.map((item) => item.id));
        const newlyArchivedGroups = new Set(
          newlyArchived.map((item) => `${item.type}|${item.label}`),
        );
        preferences = [];
        archivedTotal += activeTotal;
        counts = countPreferences();
        trainingResetLocally = true;
        archivedPreferences = [
          ...newlyArchived,
          ...archivedPreferences.filter(
            (item) =>
              !newlyArchivedIds.has(item.id) &&
              !newlyArchivedGroups.has(`${item.type}|${item.label}`),
          ),
        ];
      }
      confirmingDeleteId = null;
      confirmingReset = false;
      msg = id ? 'Preference removed.' : 'Training data reset.';
      pending = false;
      pendingKey = null;
      await refreshMemoryData();
      await tick();
      if (id) {
        const visibleSection = wasPhrase
          ? phrasesExpanded
            ? phrasePreferences.slice(0, phraseLimit)
            : []
          : primaryPreferences;
        const nextInSection =
          oldSectionIndex >= 0 && visibleSection.length > 0
            ? visibleSection[
                Math.min(oldSectionIndex, visibleSection.length - 1)
              ]
            : undefined;
        const nextPref =
          preferences[Math.min(Math.max(0, oldIndex), preferences.length - 1)];
        focusGuard.restore([
          nextInSection
            ? () => findElementById(`delete-pref-${nextInSection.id}`)
            : null,
          nextPref ? () => findElementById(`delete-pref-${nextPref.id}`) : null,
          () => findElementById('memory-preferences-heading'),
        ]);
      } else {
        focusGuard.restore(() => findElementById('memory-preferences-heading'));
      }
    } catch {
      failed = true;
      msg = id
        ? 'Could not remove preference.'
        : 'Could not reset training data.';
      pending = false;
      pendingKey = null;
      await tick();
      focusGuard.retain(() => findElementById('memory-preferences-heading'));
    } finally {
      pending = false;
      pendingKey = null;
    }
  }

  async function restorePreference(
    item: ArchivedPreferenceItem,
    trigger?: HTMLElement | null,
  ) {
    if (pending) return;
    const focusGuard = createFocusGuard(
      trigger ?? findElementById(`restore-pref-${item.id}`),
    );
    pending = true;
    pendingKey = `restore_pref_${item.id}`;
    msg = '';
    failed = false;
    const oldIndex = archivedPreferences.findIndex(
      (archived) => archived.id === item.id,
    );
    try {
      const response = await fetchWithCsrf('/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: `restore_pref_${item.id}`, value: 'true' }),
      });
      if (!response.ok) throw new Error('Preference restore failed');
      archivedTotal = Math.max(0, archivedTotal - 1);
      archivedPreferences = archivedPreferences.filter(
        (archived) =>
          archived.id !== item.id && !samePreferenceGroup(archived, item),
      );
      if (item.polarity !== 'neutral') {
        const {
          original_id: _originalId,
          archive_reason: _archiveReason,
          archived_at: _archivedAt,
          ...rest
        } = item;
        const restoredActive: PreferenceItem = {
          ...rest,
          polarity: item.polarity,
          displayLabel:
            item.displayLabel || formatPreferenceLabel(item.label, item.type),
          displayType:
            item.displayType || formatPreferenceType(item.type, item.polarity),
        };
        if (
          !preferences.some((preference) =>
            samePreferenceGroup(preference, restoredActive),
          )
        ) {
          adjustCount(restoredActive, 1);
        }
        preferences = [
          ...preferences.filter(
            (preference) =>
              preference.id !== restoredActive.id &&
              !samePreferenceGroup(preference, restoredActive),
          ),
          ...(matchesActivePreference(restoredActive, normalizedActiveQuery)
            ? [restoredActive]
            : []),
        ].sort((a, b) => b.strength - a.strength);
      }
      msg = 'Preference restored.';
      pending = false;
      pendingKey = null;
      await refreshMemoryData();
      await tick();
      const visibleArchived = archivedPreferences.slice(0, archivedLimit);
      const nextArchived =
        visibleArchived[
          Math.min(Math.max(0, oldIndex), visibleArchived.length - 1)
        ];
      focusGuard.restore([
        nextArchived
          ? () => findElementById(`restore-pref-${nextArchived.id}`)
          : null,
        () => findElementById('memory-preferences-heading'),
      ]);
    } catch {
      failed = true;
      msg = 'Could not restore preference.';
      pending = false;
      pendingKey = null;
      await tick();
      focusGuard.retain(() => findElementById('memory-preferences-heading'));
    } finally {
      pending = false;
      pendingKey = null;
    }
  }

  async function restoreAllArchived(trigger?: HTMLElement | null) {
    if (pending || archivedTotal === 0) return;
    const focusGuard = createFocusGuard(
      trigger ?? findElementById('restore-all-archived-prefs'),
    );
    pending = true;
    pendingKey = 'restore_archived_training';
    msg = '';
    failed = false;
    const restoreCount = archivedTotal;
    try {
      const response = await fetchWithCsrf('/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          key: 'restore_archived_training',
          value: 'true',
        }),
      });
      if (!response.ok) throw new Error('Archived restore failed');
      const restorableActive: PreferenceItem[] = archivedPreferences
        .filter(
          (
            item,
          ): item is ArchivedPreferenceItem & {
            polarity: 'positive' | 'negative';
          } => item.polarity !== 'neutral',
        )
        .filter(
          (item, index, arr) =>
            arr.findIndex((other) => samePreferenceGroup(other, item)) ===
            index,
        )
        .map(
          ({
            original_id: _originalId,
            archive_reason: _archiveReason,
            archived_at: _archivedAt,
            ...rest
          }) => ({
            ...rest,
            displayLabel:
              rest.displayLabel || formatPreferenceLabel(rest.label, rest.type),
            displayType:
              rest.displayType ||
              formatPreferenceType(rest.type, rest.polarity),
          }),
        );
      const restoredIds = new Set(restorableActive.map((item) => item.id));
      const restoredGroups = new Set(
        restorableActive.map((item) => `${item.type}|${item.label}`),
      );
      for (const item of restorableActive) {
        if (!preferences.some((other) => samePreferenceGroup(other, item))) {
          adjustCount(item, 1);
        }
      }
      preferences = [
        ...preferences.filter(
          (preference) =>
            !restoredIds.has(preference.id) &&
            !restoredGroups.has(`${preference.type}|${preference.label}`),
        ),
        ...restorableActive.filter((item) =>
          matchesActivePreference(item, normalizedActiveQuery),
        ),
      ].sort((a, b) => b.strength - a.strength);
      archivedPreferences = [];
      archivedTotal = 0;
      confirmingClearArchived = false;
      archiveSearchQuery = '';
      msg =
        restoreCount === 1
          ? '1 preference restored.'
          : `${restoreCount} preferences restored.`;
      pending = false;
      pendingKey = null;
      await refreshMemoryData();
      await tick();
      focusGuard.restore(() => findElementById('memory-preferences-heading'));
    } catch {
      failed = true;
      msg = 'Could not restore archived preferences.';
      pending = false;
      pendingKey = null;
      await tick();
      focusGuard.retain(() => findElementById('memory-preferences-heading'));
    } finally {
      pending = false;
      pendingKey = null;
    }
  }

  async function deleteArchivedPreference(
    item: ArchivedPreferenceItem,
    trigger?: HTMLElement | null,
  ) {
    if (pending) return;
    const focusGuard = createFocusGuard(
      trigger ?? findElementById(`delete-archived-pref-${item.id}`),
    );
    pending = true;
    msg = '';
    failed = false;
    const oldIndex = filteredArchivedPreferences.findIndex(
      (archived) => archived.id === item.id,
    );
    try {
      const response = await fetchWithCsrf('/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          key: `delete_archived_pref_${item.id}`,
          value: 'true',
        }),
      });
      if (!response.ok) throw new Error('Archived preference delete failed');
      archivedPreferences = archivedPreferences.filter(
        (archived) =>
          archived.id !== item.id && !samePreferenceGroup(archived, item),
      );
      archivedTotal = Math.max(0, archivedTotal - 1);
      if (archivedTotal === 0) {
        confirmingClearArchived = false;
        archiveSearchQuery = '';
      }
      msg = 'Archived preference removed.';
      pending = false;
      await refreshMemoryData();
      await tick();
      const nextArchived =
        filteredArchivedPreferences[
          Math.min(
            Math.max(0, oldIndex),
            filteredArchivedPreferences.length - 1,
          )
        ];
      focusGuard.restore([
        nextArchived
          ? () => findElementById(`delete-archived-pref-${nextArchived.id}`)
          : null,
        () => findElementById('archived-preferences-search'),
        () => findElementById('memory-preferences-heading'),
      ]);
    } catch {
      failed = true;
      msg = 'Could not remove archived preference.';
      pending = false;
      await tick();
      focusGuard.retain(() => findElementById('memory-preferences-heading'));
    } finally {
      pending = false;
    }
  }

  async function clearAllArchived(trigger?: HTMLElement | null) {
    if (pending || archivedTotal === 0) return;
    const focusGuard = createFocusGuard(
      trigger ?? findElementById('confirm-clear-archived-prefs'),
    );
    pending = true;
    msg = '';
    failed = false;
    const clearCount = archivedTotal;
    try {
      const response = await fetchWithCsrf('/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          key: 'clear_archived_training',
          value: 'true',
        }),
      });
      if (!response.ok) throw new Error('Clear archived preferences failed');
      archivedPreferences = [];
      archivedTotal = 0;
      confirmingClearArchived = false;
      archiveSearchQuery = '';
      msg =
        clearCount === 1
          ? '1 archived preference cleared.'
          : `${clearCount} archived preferences cleared.`;
      pending = false;
      await refreshMemoryData();
      await tick();
      focusGuard.restore(() => findElementById('memory-preferences-heading'));
    } catch {
      failed = true;
      msg = 'Could not clear archived preferences.';
      pending = false;
      await tick();
      focusGuard.retain(() => findElementById('memory-preferences-heading'));
    } finally {
      pending = false;
    }
  }
</script>

<svelte:head>
  <title>Memory &amp; Preferences · Feed Me Maybe</title>
</svelte:head>

<h2 id="memory-preferences-heading" tabindex="-1" class="section-title text-lg">
  Memory &amp; Preferences
</h2>
<p class="section-subtitle">
  Learned preferences based on your interactions. Signal strength decays
  automatically with a 45-day half-life unless reinforced.
</p>

<div class="glass-card mt-5 px-4 py-3">
  <label class="flex min-h-11 items-center gap-3 text-sm font-medium">
    <input
      id="auto-hide-strong-dislikes"
      type="checkbox"
      class="checkbox shrink-0"
      checked={autoHideStrongDislikes}
      aria-describedby="auto-hide-strong-dislikes-help"
      aria-disabled={pending}
      aria-busy={pendingKey === 'auto_hide_strong_dislikes'}
      onclick={(event) => guardAriaDisabledClick(event, pending)}
      onkeydown={(event) => guardAriaDisabledKeydown(event, pending)}
      onchange={(event) => void setAutoHideStrongDislikes(event.currentTarget)}
    />
    Automatically hide articles that match strong learned dislikes
  </label>
  <p
    id="auto-hide-strong-dislikes-help"
    class="text-xs leading-5 text-[var(--fmm-ink-muted)]"
  >
    Turning this off only stops future automatic hides. Your preferences still
    affect ranking, and your filter rules still apply.
    <a class="underline" href="/recovery?reason=preference_model">
      Review and restore previously hidden articles
    </a>
  </p>
  <div class="mt-3 border-t border-[var(--fmm-rule)] pt-3">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <label for="reading-interest-mode" class="text-sm font-medium">
        Recent reading in local ranking
      </label>
      <select
        id="reading-interest-mode"
        class="select glass-input w-full text-sm sm:w-auto"
        aria-describedby="reading-interest-mode-help"
        aria-disabled={pending}
        aria-busy={pendingKey === 'reading_interest_mode'}
        onmousedown={(event) => guardAriaDisabledClick(event, pending)}
        onclick={(event) => guardAriaDisabledClick(event, pending)}
        onkeydown={(event) =>
          guardAriaDisabledKeydown(event, pending, {
            keys: [
              'Enter',
              ' ',
              'ArrowUp',
              'ArrowDown',
              'ArrowLeft',
              'ArrowRight',
              'Home',
              'End',
              'PageUp',
              'PageDown',
            ],
          })}
        onchange={(event) => void setReadingInterestMode(event.currentTarget)}
      >
        <option value="reading" selected={readingInterestMode === 'reading'}>
          Reading activity
        </option>
        <option
          value="highlights"
          selected={readingInterestMode === 'highlights'}
        >
          Reading and highlights
        </option>
        <option value="off" selected={readingInterestMode === 'off'}>
          Off
        </option>
      </select>
    </div>
    <p
      id="reading-interest-mode-help"
      class="mt-1 text-xs leading-5 text-[var(--fmm-ink-muted)]"
    >
      This bonus uses the last 90 days of activity. Turning it off keeps regular
      preference learning on. If you include highlights, adding one after
      opening an article counts as a deep read. Ranking ignores the selected
      text and your notes.
    </p>
  </div>
</div>

{#if msg}
  <div
    class="mt-5 flex items-center gap-2 px-3 py-2 text-sm"
    role={failed ? 'alert' : 'status'}
    style="background: color-mix(in oklch, var({failed
      ? '--color-error-500'
      : '--color-success-500'}) 10%, transparent); color: {failed
      ? 'var(--color-error-300)'
      : 'var(--color-success-300)'}; border: 1px solid color-mix(in oklch, var({failed
      ? '--color-error-500'
      : '--color-success-500'}) 20%, transparent); border-radius: 0;"
    in:fly={{ y: 6, duration: 220 }}
  >
    {msg}
  </div>
{/if}

{#if preferences.length === 0 && activeTotal === 0}
  <div
    class="glass-card mt-8 p-8 text-center text-sm"
    style="color: var(--fmm-ink-muted);"
    in:fade={{ duration: 300 }}
  >
    <div
      class="mb-4 inline-flex h-16 w-16 items-center justify-center rounded-none"
      style="background: color-mix(in oklch, var(--color-tertiary-500) 10%, transparent);"
    >
      <svg
        xmlns="http://www.w3.org/2000/svg"
        width="28"
        height="28"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="1.5"
        aria-hidden="true"
        style="color: var(--color-tertiary-400);"
      >
        <path d="M12 2a10 10 0 1 0 10 10 4 4 0 0 1-5-5 4 4 0 0 1-5-5" /><path
          d="M8.5 8.5v.01"
        /><path d="M16 15.5v.01" /><path d="M12 12v.01" /><path
          d="M11 17v.01"
        /><path d="M7 14v.01" />
      </svg>
    </div>
    <p class="font-medium" style="color: var(--fmm-ink);">
      No preferences learned yet
    </p>
    <p class="mt-1">Interact with articles to build your profile.</p>
  </div>
{:else}
  <form
    bind:this={activeSearchForm}
    method="GET"
    class="mt-6"
    data-sveltekit-keepfocus
    data-sveltekit-noscroll
    data-sveltekit-replacestate
  >
    <input type="hidden" name="archived" value={serverArchiveQuery} />
    <label
      for="active-preferences-search"
      class="mb-1.5 block text-xs font-medium text-[var(--fmm-ink-muted)]"
    >
      Search all learned preferences
    </label>
    <div class="flex flex-wrap items-center gap-2">
      <input
        id="active-preferences-search"
        type="search"
        name="active"
        bind:value={activeSearchQuery}
        placeholder="Search topics, phrases, explanations…"
        class="input glass-input min-w-0 flex-1 basis-44 text-xs"
      />
      <button
        type="submit"
        class="btn preset-filled-primary-500 px-3 py-2 text-xs font-semibold"
      >
        Search
      </button>
      {#if activeSearchQuery || serverActiveQuery}
        <button
          type="button"
          class="btn preset-tonal px-3 py-2 text-xs font-semibold"
          onclick={(event) => void clearActiveSearch(event.currentTarget)}
        >
          Clear search
        </button>
      {/if}
    </div>
    {#if serverActiveQuery}
      <p class="mt-2 text-xs text-[var(--fmm-ink-muted)]" role="status">
        {#if activeMatches > 0}
          Found {activeMatches} active {activeMatches === 1
            ? 'match'
            : 'matches'}
          across {activeTotal} learned {activeTotal === 1
            ? 'preference'
            : 'preferences'}.
          {#if preferences.length < activeMatches}
            Showing up to 50 strongest matches per category and polarity.
          {/if}
        {/if}
      </p>
    {/if}
  </form>

  <div
    class="mt-6 flex flex-wrap items-center justify-between gap-3 border-b border-[var(--fmm-rule)] pb-4"
  >
    <div
      class="flex flex-wrap items-center gap-2"
      role="group"
      aria-label="Filter preferences by polarity"
    >
      <button
        type="button"
        id="polarity-filter-all"
        class="btn px-3 py-1.5 text-xs {polarityFilter === 'all'
          ? 'preset-filled-primary-500'
          : 'preset-tonal'}"
        aria-pressed={polarityFilter === 'all'}
        onclick={() => (polarityFilter = 'all')}
      >
        {serverActiveQuery
          ? `All matches (${activeMatches})`
          : `All (${activeTotal})`}
      </button>
      <button
        type="button"
        class="btn px-3 py-1.5 text-xs {polarityFilter === 'positive'
          ? 'preset-filled-primary-500'
          : 'preset-tonal'}"
        aria-pressed={polarityFilter === 'positive'}
        onclick={() => (polarityFilter = 'positive')}
      >
        ↑ {serverActiveQuery ? 'Preferred' : `Preferred (${positiveTotal})`}
      </button>
      <button
        type="button"
        class="btn px-3 py-1.5 text-xs {polarityFilter === 'negative'
          ? 'preset-filled-primary-500'
          : 'preset-tonal'}"
        aria-pressed={polarityFilter === 'negative'}
        onclick={() => (polarityFilter = 'negative')}
      >
        ↓ {serverActiveQuery ? 'Avoided' : `Avoided (${negativeTotal})`}
      </button>
    </div>
    <span class="text-xs text-[var(--fmm-ink-muted)]">
      45-day half-life decay active
    </span>
  </div>

  {#snippet preferenceCard(p: PreferenceItem, i: number)}
    {const label = $derived(
      p.displayLabel || formatPreferenceLabel(p.label, p.type),
    )}
    {const typeLabel = $derived(
      p.displayType || formatPreferenceType(p.type, p.polarity),
    )}
    {const reinforcedAgo = $derived(formatReinforcedAgo(p.last_reinforced))}
    <div
      id="pref-card-{p.id}"
      tabindex="-1"
      data-highlighted={highlightedPrefId === p.id ? 'true' : undefined}
      class="glass-card glass-card-hover scroll-mt-24 p-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-warning-400/70 {highlightedPrefId ===
      p.id
        ? 'ring-2 ring-warning-400/60'
        : ''}"
      in:fly={{ y: 10, duration: 280, delay: Math.min(i * 30, 300) }}
    >
      <div class="flex flex-wrap items-start justify-between gap-3">
        <div class="min-w-0 flex-1 space-y-1.5">
          <div class="flex flex-wrap items-center gap-2">
            {#if p.polarity === 'positive'}
              <span
                class="inline-flex items-center gap-1 rounded-none px-2 py-0.5 text-[11px] font-bold uppercase tracking-wider text-[var(--fmm-success-fg)]"
                style="background: color-mix(in oklch, var(--color-success-500) 15%, transparent);"
              >
                <svg
                  xmlns="http://www.w3.org/2000/svg"
                  width="12"
                  height="12"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2.5"
                  aria-hidden="true"
                >
                  <path d="m18 15-6-6-6 6" />
                </svg>
                Preferred · Boosts score
              </span>
            {:else}
              <span
                class="inline-flex items-center gap-1 rounded-none px-2 py-0.5 text-[11px] font-bold uppercase tracking-wider text-[var(--fmm-warning-fg)]"
                style="background: color-mix(in oklch, var(--color-warning-500) 15%, transparent);"
              >
                <svg
                  xmlns="http://www.w3.org/2000/svg"
                  width="12"
                  height="12"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2.5"
                  aria-hidden="true"
                >
                  <path d="m6 9 6 6 6-6" />
                </svg>
                Avoided · Lowers score
              </span>
            {/if}
            <span
              class="inline-flex items-center rounded-none bg-surface-200/10 px-2 py-0.5 text-[11px] font-semibold uppercase tracking-wider text-[var(--fmm-ink-muted)]"
            >
              {typeLabel}
            </span>
          </div>
          <div class="text-sm font-semibold" style="color: var(--fmm-ink);">
            {label}
          </div>
          {#if p.explanation && p.explanation.trim()}
            <p class="text-xs leading-relaxed text-[var(--fmm-ink-muted)]">
              {p.explanation}
            </p>
          {/if}
        </div>

        <div class="flex flex-none items-center gap-2">
          {#if confirmingDeleteId === p.id}
            <div
              class="flex flex-wrap items-center gap-2 rounded-none border border-[var(--fmm-error-border)] bg-[var(--fmm-error-bg)] px-2.5 py-1"
              role="group"
              aria-label={`Confirm deleting preference "${label}"`}
              {@attach fromAction(escapeDismiss, () => ({
                enabled: !pending,
                onEscape: () => void cancelDeletePreference(p.id),
              }))}
            >
              <span class="text-xs text-[var(--fmm-error-fg)]">Remove?</span>
              <button
                type="button"
                id="confirm-delete-pref-{p.id}"
                class="btn preset-tonal-error px-2.5 py-1 text-xs font-semibold"
                aria-label={`Confirm delete preference "${label}"`}
                aria-disabled={pending}
                aria-busy={pendingKey === `delete_pref_${p.id}`}
                onclick={(event) => {
                  if (guardAriaDisabledClick(event, pending)) return;
                  void updateTraining(
                    `delete_pref_${p.id}`,
                    p.id,
                    event.currentTarget,
                  );
                }}
                onkeydown={(event) => guardAriaDisabledKeydown(event, pending)}
              >
                Confirm
              </button>
              <button
                type="button"
                class="btn preset-tonal px-2.5 py-1 text-xs"
                aria-label={`Cancel delete preference "${label}"`}
                aria-disabled={pending}
                onclick={(event) => {
                  if (guardAriaDisabledClick(event, pending)) return;
                  void cancelDeletePreference(p.id);
                }}
                onkeydown={(event) => guardAriaDisabledKeydown(event, pending)}
              >
                Cancel
              </button>
            </div>
          {:else}
            <button
              type="button"
              id="delete-pref-{p.id}"
              class="flex h-8 w-8 items-center justify-center text-xs transition-colors hover:bg-surface-100/10"
              style="color: var(--fmm-ink-muted); border-radius: 0;"
              aria-label={`Delete preference "${label}"`}
              aria-disabled={pending}
              onclick={(event) => {
                if (guardAriaDisabledClick(event, pending)) return;
                void promptDeletePreference(p.id);
              }}
              onkeydown={(event) => guardAriaDisabledKeydown(event, pending)}
            >
              <svg
                xmlns="http://www.w3.org/2000/svg"
                width="14"
                height="14"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                aria-hidden="true"
              >
                <line x1="18" y1="6" x2="6" y2="18" /><line
                  x1="6"
                  y1="6"
                  x2="18"
                  y2="18"
                />
              </svg>
            </button>
          {/if}
        </div>
      </div>

      <div
        class="mt-3 flex flex-wrap items-center gap-3 text-xs"
        style="color: var(--fmm-ink-muted);"
      >
        <div
          class="h-2 w-28 overflow-hidden"
          style="background: color-mix(in oklch, var(--color-surface-100) 8%, transparent); border-radius: 0;"
        >
          <div
            class="h-2 transition-all duration-500"
            style="width: {Math.min(
              100,
              Math.max(0, p.strength * 100),
            )}%; background: {p.polarity === 'positive'
              ? 'linear-gradient(90deg, var(--color-success-500), var(--color-primary-500))'
              : 'linear-gradient(90deg, var(--color-warning-500), var(--color-error-500))'}; border-radius: 0;"
          ></div>
        </div>
        <span>
          {#if p.opposing_evidence_count && p.opposing_evidence_count > 0}
            {(p.strength * 100).toFixed(0)}% net strength · {p.evidence_count}
            {p.polarity === 'positive' ? 'positive' : 'negative'} · {p.opposing_evidence_count}
            {p.polarity === 'positive' ? 'negative' : 'positive'}{reinforcedAgo
              ? ` · reinforced ${reinforcedAgo}`
              : ''}
          {:else}
            {(p.strength * 100).toFixed(0)}% decayed strength · {p.evidence_count}
            {p.evidence_count === 1
              ? 'interaction'
              : 'interactions'}{reinforcedAgo
              ? ` · reinforced ${reinforcedAgo}`
              : ''}
          {/if}
        </span>
      </div>
    </div>
  {/snippet}

  {#if filteredPreferences.length === 0}
    <div
      class="glass-card mt-6 p-6 text-center text-sm"
      style="color: var(--fmm-ink-muted);"
      in:fade={{ duration: 220 }}
    >
      <p class="font-medium" style="color: var(--fmm-ink);">
        {#if serverActiveQuery && activeMatches === 0}
          No active preferences match “{serverActiveQuery}”.
        {:else}
          No {polarityFilter === 'positive' ? 'preferred' : 'avoided'} preferences
          match this filter.
        {/if}
      </p>
      {#if serverActiveQuery && activeMatches > 0}
        <button
          type="button"
          class="btn preset-tonal mt-4 px-3 py-1.5 text-xs font-semibold"
          onclick={(event) => void resetPolarityFilter(event.currentTarget)}
        >
          Show all matching preferences
        </button>
      {:else if !serverActiveQuery}
        <p class="mt-1 text-xs">
          Switch back to view all {activeTotal} learned {activeTotal === 1
            ? 'preference'
            : 'preferences'}.
        </p>
        <button
          type="button"
          class="btn preset-tonal mt-4 px-3 py-1.5 text-xs font-semibold"
          onclick={(event) => void resetPolarityFilter(event.currentTarget)}
        >
          Show all preferences
        </button>
      {/if}
    </div>
  {/if}

  {#if primaryPreferences.length > 0}
    <section class="mt-6" aria-labelledby="primary-preferences-heading">
      <h3 id="primary-preferences-heading" class="sr-only">
        Learned topics, authors, and signals
      </h3>
      {#if !serverActiveQuery && primaryTotal > primaryPreferences.length}
        <p class="mb-3 text-xs text-[var(--fmm-ink-muted)]">
          Showing {primaryPreferences.length} of {primaryTotal} topics, authors, and
          signals, strongest first.
        </p>
      {/if}
      <div class="space-y-3">
        {#each primaryPreferences as p, i (p.id)}
          {@render preferenceCard(p, i)}
        {/each}
      </div>
    </section>
  {/if}

  {#if phrasePreferences.length > 0}
    <section
      class="mt-6 rounded-none border border-surface-200/10 bg-[var(--fmm-surface)]/20 p-4"
      aria-labelledby="phrase-preferences-heading"
    >
      <div class="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3
            id="phrase-preferences-heading"
            class="text-sm font-semibold text-[var(--fmm-ink)]"
          >
            {serverActiveQuery
              ? `Matching Title Phrases (${phrasePreferences.length})`
              : `Learned Title Phrases (${phraseTotal})`}
          </h3>
          <p class="mt-0.5 text-xs text-[var(--fmm-ink-muted)]">
            Keyword combinations extracted from explicitly liked, saved, or
            disliked article titles.
          </p>
          {#if !serverActiveQuery && phraseTotal > phrasePreferences.length}
            <p class="mt-0.5 text-xs text-[var(--fmm-ink-muted)]">
              Showing {phrasePreferences.length} of {phraseTotal}, strongest
              first.
            </p>
          {/if}
        </div>
        <button
          type="button"
          class="btn preset-tonal px-3 py-1.5 text-xs"
          aria-expanded={phrasesExpanded}
          onclick={() => (showPhrases = !phrasesExpanded)}
        >
          {phrasesExpanded
            ? 'Hide title phrases'
            : `Show ${phrasePreferences.length} title ${phrasePreferences.length === 1 ? 'phrase' : 'phrases'}`}
        </button>
      </div>

      {#if phrasesExpanded}
        <div class="mt-4 space-y-3">
          {#each phrasePreferences.slice(0, phraseLimit) as p, i (p.id)}
            {@render preferenceCard(p, i)}
          {/each}
          {#if phrasePreferences.length > phraseLimit}
            <button
              bind:this={showMorePhrasesButtonEl}
              type="button"
              class="btn preset-tonal mt-2 w-full py-2 text-xs"
              onclick={(event) => void showMorePhrases(event.currentTarget)}
            >
              Show more title phrases ({phrasePreferences.length - phraseLimit}
              remaining)
            </button>
          {/if}
        </div>
      {/if}
    </section>
  {/if}
{/if}

<div class="mt-6">
  {#if confirmingReset}
    <div
      class="glass-card space-y-3 border border-[var(--fmm-error-border)] p-4"
      role="group"
      aria-labelledby="confirm-reset-heading"
      {@attach fromAction(escapeDismiss, () => ({
        enabled: !pending,
        onEscape: () => void cancelResetTraining(),
      }))}
    >
      <h3
        id="confirm-reset-heading"
        class="text-sm font-semibold text-[var(--fmm-error-fg)]"
      >
        Reset learned preferences and ranking feedback?
      </h3>
      <p class="text-xs leading-relaxed text-[var(--fmm-ink-muted)]">
        This clears interaction history used for learning, while reading status,
        saved articles, and article reactions stay intact.
      </p>
      <div class="flex flex-wrap items-center gap-2">
        <button
          type="button"
          id="confirm-reset-training"
          class="btn preset-tonal-error px-3 py-1.5 text-xs font-semibold"
          aria-disabled={pending}
          aria-busy={pendingKey === 'reset_training'}
          onclick={(event) => {
            if (guardAriaDisabledClick(event, pending)) return;
            void updateTraining(
              'reset_training',
              undefined,
              event.currentTarget,
            );
          }}
          onkeydown={(event) => guardAriaDisabledKeydown(event, pending)}
        >
          Confirm reset all training
        </button>
        <button
          type="button"
          class="btn preset-tonal px-3 py-1.5 text-xs"
          aria-disabled={pending}
          onclick={(event) => {
            if (guardAriaDisabledClick(event, pending)) return;
            void cancelResetTraining();
          }}
          onkeydown={(event) => guardAriaDisabledKeydown(event, pending)}
        >
          Cancel
        </button>
      </div>
    </div>
  {:else}
    <button
      type="button"
      id="reset-training-trigger"
      class="action-btn px-4 py-2 text-[var(--fmm-error-fg)]"
      style="border-color: color-mix(in oklch, var(--color-error-500) 15%, transparent);"
      disabled={!hasTrainingHistory}
      aria-disabled={pending}
      onclick={(event) => {
        if (guardAriaDisabledClick(event, pending || !hasTrainingHistory))
          return;
        void promptResetTraining();
      }}
      onkeydown={(event) => guardAriaDisabledKeydown(event, pending)}
    >
      <svg
        xmlns="http://www.w3.org/2000/svg"
        width="14"
        height="14"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        aria-hidden="true"
      >
        <path d="M3 6h18" /><path
          d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"
        /><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2" />
      </svg>
      Reset All Training
    </button>
  {/if}
</div>

{#if archivedTotal > 0}
  <section
    class="mt-8 rounded-none border border-surface-200/10 bg-[var(--fmm-surface)]/20 p-4"
    aria-labelledby="archived-preferences-heading"
  >
    <div class="flex flex-wrap items-center justify-between gap-3">
      <div>
        <h3
          id="archived-preferences-heading"
          class="text-sm font-semibold text-[var(--fmm-ink)]"
        >
          Archived Preferences ({archivedTotal})
        </h3>
        <p class="mt-0.5 text-xs text-[var(--fmm-ink-muted)]">
          Removed rules and preferences archived during training resets can be
          restored into active scoring.
        </p>
      </div>
      <div class="flex flex-wrap items-center gap-2">
        {#if archivedTotal > 1}
          <button
            type="button"
            id="restore-all-archived-prefs"
            class="btn preset-tonal px-3 py-1.5 text-xs font-semibold"
            aria-disabled={pending}
            aria-busy={pendingKey === 'restore_archived_training'}
            onclick={(event) => {
              if (guardAriaDisabledClick(event, pending)) return;
              void restoreAllArchived(event.currentTarget);
            }}
            onkeydown={(event) => guardAriaDisabledKeydown(event, pending)}
          >
            Restore all ({archivedTotal})
          </button>
        {/if}
        <button
          type="button"
          id="clear-archived-prefs-trigger"
          class="btn preset-tonal-error px-3 py-1.5 text-xs font-semibold"
          aria-disabled={pending}
          onclick={(event) => {
            if (guardAriaDisabledClick(event, pending)) return;
            void promptClearArchived();
          }}
          onkeydown={(event) => guardAriaDisabledKeydown(event, pending)}
        >
          Clear archive
        </button>
      </div>
    </div>

    {#if confirmingClearArchived}
      <div
        class="mt-4 space-y-2 rounded-none border border-[var(--fmm-error-border)] bg-[var(--fmm-error-bg)] p-3"
        role="group"
        aria-labelledby="confirm-clear-archived-heading"
        {@attach fromAction(escapeDismiss, () => ({
          enabled: !pending,
          onEscape: () => void cancelClearArchived(),
        }))}
      >
        <p
          id="confirm-clear-archived-heading"
          class="text-xs font-semibold text-[var(--fmm-error-fg)]"
        >
          Permanently clear {archivedTotal} archived {archivedTotal === 1
            ? 'preference'
            : 'preferences'}?
        </p>
        <p class="text-xs text-[var(--fmm-ink-muted)]">
          Cleared rules cannot be restored later.
        </p>
        <div class="flex flex-wrap items-center gap-2">
          <button
            type="button"
            id="confirm-clear-archived-prefs"
            class="btn preset-tonal-error px-3 py-1.5 text-xs font-semibold"
            aria-disabled={pending}
            onclick={(event) => {
              if (guardAriaDisabledClick(event, pending)) return;
              void clearAllArchived(event.currentTarget);
            }}
            onkeydown={(event) => guardAriaDisabledKeydown(event, pending)}
          >
            Confirm clear archive
          </button>
          <button
            type="button"
            class="btn preset-tonal px-3 py-1.5 text-xs"
            aria-disabled={pending}
            onclick={(event) => {
              if (guardAriaDisabledClick(event, pending)) return;
              void cancelClearArchived();
            }}
            onkeydown={(event) => guardAriaDisabledKeydown(event, pending)}
          >
            Cancel
          </button>
        </div>
      </div>
    {/if}

    <form
      bind:this={archiveSearchForm}
      method="GET"
      class="mt-4"
      data-sveltekit-keepfocus
      data-sveltekit-noscroll
      data-sveltekit-replacestate
    >
      <input type="hidden" name="active" value={serverActiveQuery} />
      <input
        id="archived-preferences-search"
        type="search"
        name="archived"
        bind:value={archiveSearchQuery}
        placeholder="Search archived preferences…"
        aria-label="Search archived preferences"
        class="input glass-input w-full text-xs"
      />
      {#if archiveTruncated && normalizedArchiveQuery !== serverArchiveQuery.toLowerCase()}
        <p class="mt-2 text-xs text-[var(--fmm-ink-muted)]">
          Press Enter to search all {archivedTotal} archived preferences.
        </p>
      {:else if archivedMatches > archivedPreferences.length}
        <p class="mt-2 text-xs text-[var(--fmm-ink-muted)]">
          Showing the newest {archivedPreferences.length} of {archivedMatches}
          {serverArchiveQuery ? 'matches' : 'archived preferences'}.
        </p>
      {/if}
    </form>

    {#if filteredArchivedPreferences.length === 0}
      <div
        class="glass-card mt-4 p-5 text-center text-xs text-[var(--fmm-ink-muted)]"
        in:fade={{ duration: 180 }}
      >
        <p class="font-medium text-[var(--fmm-ink)]">
          No archived preferences match "{archiveSearchQuery.trim()}".
        </p>
        <button
          type="button"
          class="btn preset-tonal mt-3 px-3 py-1.5 text-xs font-semibold"
          onclick={(event) => void clearArchiveSearch(event.currentTarget)}
        >
          Clear search
        </button>
      </div>
    {:else}
      <div class="mt-4 space-y-3">
        {#each filteredArchivedPreferences.slice(0, archivedLimit) as item, i (item.id)}
          {const label = $derived(
            item.displayLabel || formatPreferenceLabel(item.label, item.type),
          )}
          {const typeLabel = $derived(
            item.displayType || formatPreferenceType(item.type, item.polarity),
          )}
          {const archivedAgo = $derived(formatReinforcedAgo(item.archived_at))}
          <div
            id="archived-pref-card-{item.id}"
            tabindex="-1"
            data-highlighted={highlightedPrefId === item.id
              ? 'true'
              : undefined}
            class="glass-card scroll-mt-24 p-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-warning-400/70 {highlightedPrefId ===
            item.id
              ? 'ring-2 ring-warning-400/60'
              : ''}"
            in:fly={{ y: 8, duration: 240, delay: Math.min(i * 25, 240) }}
          >
            <div class="flex flex-wrap items-start justify-between gap-3">
              <div class="min-w-0 flex-1 space-y-1.5">
                <div class="flex flex-wrap items-center gap-2">
                  {#if item.polarity === 'positive'}
                    <span
                      class="inline-flex items-center gap-1 rounded-none px-2 py-0.5 text-[11px] font-bold uppercase tracking-wider text-[var(--fmm-success-fg)]"
                      style="background: color-mix(in oklch, var(--color-success-500) 15%, transparent);"
                    >
                      Preferred
                    </span>
                  {:else if item.polarity === 'neutral'}
                    <span
                      class="inline-flex items-center gap-1 rounded-none border border-[var(--fmm-rule)] bg-surface-200/10 px-2 py-0.5 text-[11px] font-bold uppercase tracking-wider text-[var(--fmm-ink-secondary)]"
                    >
                      Balanced
                    </span>
                  {:else}
                    <span
                      class="inline-flex items-center gap-1 rounded-none px-2 py-0.5 text-[11px] font-bold uppercase tracking-wider text-[var(--fmm-warning-fg)]"
                      style="background: color-mix(in oklch, var(--color-warning-500) 15%, transparent);"
                    >
                      Avoided
                    </span>
                  {/if}
                  <span
                    class="inline-flex items-center rounded-none bg-surface-200/10 px-2 py-0.5 text-[11px] font-semibold uppercase tracking-wider text-[var(--fmm-ink-muted)]"
                  >
                    {typeLabel}
                  </span>
                  <span
                    class="inline-flex items-center rounded-none bg-surface-200/10 px-2 py-0.5 text-[11px] text-[var(--fmm-ink-muted)]"
                  >
                    {item.archive_reason === 'reset_training'
                      ? 'Training reset'
                      : 'Removed'}{archivedAgo ? ` · ${archivedAgo}` : ''}
                  </span>
                </div>
                <div
                  class="text-sm font-semibold"
                  style="color: var(--fmm-ink);"
                >
                  {label}
                </div>
                {#if item.explanation && item.explanation.trim()}
                  <p
                    class="text-xs leading-relaxed text-[var(--fmm-ink-muted)]"
                  >
                    {item.explanation}
                  </p>
                {/if}
                <p class="text-xs text-[var(--fmm-ink-muted)]">
                  {#if item.polarity === 'neutral' || (item.opposing_evidence_count && item.opposing_evidence_count > 0)}
                    {(item.strength * 100).toFixed(0)}% net strength · {item.evidence_count}
                    {item.polarity === 'negative' ? 'negative' : 'positive'} · {item.opposing_evidence_count ??
                      0}
                    {item.polarity === 'negative' ? 'positive' : 'negative'}
                  {:else}
                    {(item.strength * 100).toFixed(0)}% decayed strength · {item.evidence_count}
                    {item.evidence_count === 1 ? 'interaction' : 'interactions'}
                  {/if}
                </p>
              </div>

              <div class="flex flex-none items-center gap-2">
                <button
                  type="button"
                  id="restore-pref-{item.id}"
                  class="btn preset-tonal px-3 py-1.5 text-xs font-semibold"
                  aria-label={`Restore preference "${label}"`}
                  aria-disabled={pending}
                  aria-busy={pendingKey === `restore_pref_${item.id}`}
                  onclick={(event) => {
                    if (guardAriaDisabledClick(event, pending)) return;
                    void restorePreference(item, event.currentTarget);
                  }}
                  onkeydown={(event) =>
                    guardAriaDisabledKeydown(event, pending)}
                >
                  Restore
                </button>
                <button
                  type="button"
                  id="delete-archived-pref-{item.id}"
                  class="btn preset-tonal-error px-3 py-1.5 text-xs"
                  aria-label={`Remove archived preference "${label}"`}
                  aria-disabled={pending}
                  onclick={(event) => {
                    if (guardAriaDisabledClick(event, pending)) return;
                    void deleteArchivedPreference(item, event.currentTarget);
                  }}
                  onkeydown={(event) =>
                    guardAriaDisabledKeydown(event, pending)}
                >
                  Remove
                </button>
              </div>
            </div>
          </div>
        {/each}

        {#if filteredArchivedPreferences.length > archivedLimit}
          <button
            bind:this={showMoreArchivedButtonEl}
            type="button"
            class="btn preset-tonal mt-2 w-full py-2 text-xs"
            onclick={(event) => void showMoreArchived(event.currentTarget)}
          >
            Show more archived preferences ({filteredArchivedPreferences.length -
              archivedLimit} remaining)
          </button>
        {/if}
      </div>
    {/if}
  </section>
{/if}
