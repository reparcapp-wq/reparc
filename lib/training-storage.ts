"use client";

import {
  commitOfflineSync,
  deleteOfflineAccount,
  readOfflineDrafts,
  readOfflineProfile,
  requestPersistentStorage,
  seedOfflineProfile,
  storeMergedOfflineProfile,
  resolveMergedOfflineRecord,
  resolveOfflineSyncCommit,
  type MergedRecordOptions,
  writeOfflineDrafts,
  writePendingOfflineProfile,
  type OfflineProfileRecord,
} from "@/lib/offline-store";
import { normalizeTrainingData, slugify, type TrainingData } from "@/lib/training";
import { reconcileTrainingData } from "@/lib/sync-merge";
import { joinArchive, mapArchiveChunks, splitArchive, validArchive } from "@/lib/cloud-archive";
import { CloudSyncError, cloudResponseError, syncIssueFromError, type CloudSyncIssue } from "@/lib/cloud-sync-status";

const CURRENT_KEY = "training-app-v5";
const LEGACY_KEY = "training-app-v4";
const OLDER_KEY = "training-app-v3";
const OLDEST_KEY = "training-app-v2";
const WHOAMI_KEY = "training-app-whoami";
const LEGACY_MIGRATED_KEY = "training-app-legacy-migrated";
const ACCOUNT_MIGRATION_KEY = "training-app-account-owner-v1";
const DRAFT_KEY = "training-drafts-v1";
const FALLBACK_SYNC_KEY = "training-sync-meta-v1";

type SyncMode = "merge" | "replace";
const localKey = (identity: string, version = CURRENT_KEY) => `${version}:${slugify(identity)}`;
const profileKey = (identity: string) => slugify(identity);
const nameKey = (identity: string) => `${WHOAMI_KEY}:${profileKey(identity)}`;
const ownerKey = (legacyName: string) => `${ACCOUNT_MIGRATION_KEY}:${slugify(legacyName)}`;

export type TrainingSyncResult = {
  data: TrainingData;
  saved: boolean;
  synced: boolean;
  pending: boolean;
  lastSyncedAt?: string;
  issue?: CloudSyncIssue;
};

export type TrainingLoadResult = {
  data: TrainingData | null;
  cloudAvailable: boolean;
  pending: boolean;
  lastSyncedAt?: string;
  issue?: CloudSyncIssue;
};

type RemoteResult =
  | { available: true; data: TrainingData | null; revision: number; unchanged?: boolean }
  | { available: false; data: null; revision: number; issue: CloudSyncIssue };

const activeSyncs = new Map<string, Promise<TrainingSyncResult>>();

export const savedName = (identity: string) => {
  try {
    const scoped = window.localStorage.getItem(nameKey(identity));
    if (scoped) return scoped;
    const legacy = window.localStorage.getItem(WHOAMI_KEY) ?? "";
    if (legacy) window.localStorage.setItem(nameKey(identity), legacy);
    return legacy;
  } catch {
    return "";
  }
};

export const rememberName = (identity: string, name: string) => {
  try {
    window.localStorage.setItem(nameKey(identity), name);
  } catch {
    // The display name remains in memory for this visit.
  }
};

export const forgetName = (identity: string) => {
  try {
    window.localStorage.removeItem(nameKey(identity));
  } catch {
    // Nothing else to clear.
  }
};

export async function clearAccountDeviceData(identity: string) {
  const key = profileKey(identity);
  try {
    await deleteOfflineAccount(key);
  } catch {
    // localStorage cleanup below still removes the fallback copies.
  }
  activeSyncs.delete(identity);
  try {
    [CURRENT_KEY, LEGACY_KEY, OLDER_KEY, OLDEST_KEY, DRAFT_KEY, FALLBACK_SYNC_KEY]
      .forEach((version) => window.localStorage.removeItem(localKey(identity, version)));
    window.localStorage.removeItem(nameKey(identity));
    window.localStorage.removeItem(`my-progress-onboarding-v2:${key}`);
    window.localStorage.removeItem(`reparc-overview-v1:${identity}`);
  } catch {
    // The server-side account deletion remains authoritative.
  }
}

const legacyAvailableToAccount = (identity: string, legacyName?: string) => {
  if (!legacyName) return false;
  try {
    const owner = window.localStorage.getItem(ownerKey(legacyName));
    return !owner || owner === profileKey(identity);
  } catch {
    return true;
  }
};

const markLegacyOwner = (identity: string, legacyName?: string) => {
  if (!legacyName) return;
  try {
    window.localStorage.setItem(ownerKey(legacyName), profileKey(identity));
  } catch {
    // The account-scoped IndexedDB key remains the primary boundary.
  }
};

function readVersions(identity: string) {
  const current = window.localStorage.getItem(localKey(identity));
  if (current) return normalizeTrainingData(JSON.parse(current));
  const legacy = window.localStorage.getItem(localKey(identity, LEGACY_KEY));
  if (legacy) return normalizeTrainingData(JSON.parse(legacy));
  const older = window.localStorage.getItem(localKey(identity, OLDER_KEY));
  if (older) return normalizeTrainingData(JSON.parse(older));
  const oldest = window.localStorage.getItem(localKey(identity, OLDEST_KEY));
  return oldest ? normalizeTrainingData(JSON.parse(oldest)) : null;
}

function readLegacyLocal(identity: string, legacyName?: string) {
  try {
    const scoped = readVersions(identity);
    if (scoped) return scoped;
    if (!legacyAvailableToAccount(identity, legacyName)) return null;
    const named = legacyName ? readVersions(legacyName) : null;
    if (named) return named;
    const migrated = window.localStorage.getItem(LEGACY_MIGRATED_KEY);
    const unscopedLegacy = !migrated
      ? window.localStorage.getItem(LEGACY_KEY) ?? window.localStorage.getItem(OLDER_KEY) ?? window.localStorage.getItem(OLDEST_KEY)
      : null;
    if (unscopedLegacy) {
      window.localStorage.setItem(LEGACY_MIGRATED_KEY, "1");
      return normalizeTrainingData(JSON.parse(unscopedLegacy));
    }
  } catch {
    return null;
  }
  return null;
}

function writeLegacyLocal(identity: string, data: TrainingData) {
  try {
    window.localStorage.setItem(localKey(identity), JSON.stringify(data));
    return true;
  } catch {
    return false;
  }
}

function readFallbackRecord(identity: string): OfflineProfileRecord | null {
  try {
    const raw = window.localStorage.getItem(localKey(identity, FALLBACK_SYNC_KEY));
    if (!raw) return null;
    const record = JSON.parse(raw) as OfflineProfileRecord;
    return record?.data ? { ...record, data: normalizeTrainingData(record.data) } : null;
  } catch {
    return null;
  }
}

function writeFallbackRecord(identity: string, record: OfflineProfileRecord) {
  try {
    window.localStorage.setItem(localKey(identity, FALLBACK_SYNC_KEY), JSON.stringify(record));
    return true;
  } catch {
    return false;
  }
}

async function readLocalRecord(identity: string, legacyName?: string) {
  const key = profileKey(identity);
  try {
    const record = await readOfflineProfile(key);
    if (record) return { ...record, data: normalizeTrainingData(record.data) };
    if (legacyName && legacyAvailableToAccount(identity, legacyName)) {
      const legacyRecord = await readOfflineProfile(profileKey(legacyName));
      if (legacyRecord) {
        const seeded = await seedOfflineProfile(key, normalizeTrainingData(legacyRecord.data), { dirty: true });
        writeLegacyLocal(identity, seeded.data);
        markLegacyOwner(identity, legacyName);
        return seeded;
      }
    }
    const legacy = readLegacyLocal(identity, legacyName);
    if (!legacy) return null;
    const seeded = await seedOfflineProfile(key, legacy, { dirty: true });
    writeLegacyLocal(identity, seeded.data);
    markLegacyOwner(identity, legacyName);
    return seeded;
  } catch {
    const fallback = readFallbackRecord(identity);
    if (fallback) return fallback;
    const legacy = readLegacyLocal(identity, legacyName);
    if (!legacy) return null;
    const now = new Date().toISOString();
    const record: OfflineProfileRecord = { key, data: legacy, revision: 1, dirty: true, syncMode: "merge", pendingSince: now, updatedAt: now };
    writeFallbackRecord(identity, record);
    writeLegacyLocal(identity, legacy);
    markLegacyOwner(identity, legacyName);
    return record;
  }
}

async function writePendingRecord(identity: string, data: TrainingData, mode: SyncMode = "merge") {
  const key = profileKey(identity);
  const legacySaved = writeLegacyLocal(identity, data);
  try {
    return { record: await writePendingOfflineProfile(key, data, mode), saved: true };
  } catch {
    const current = readFallbackRecord(identity);
    const now = new Date().toISOString();
    const record: OfflineProfileRecord = {
      key,
      data,
      revision: (current?.revision ?? 0) + 1,
      serverRevision: current?.serverRevision,
      baseData: current?.baseData ?? (current && !current.dirty ? current.data : undefined),
      conflictBackup: current?.conflictBackup,
      dirty: true,
      syncMode: current?.dirty && current.syncMode === "replace" ? "replace" : mode,
      pendingSince: current?.pendingSince ?? now,
      lastSyncedAt: current?.lastSyncedAt,
      updatedAt: now,
    };
    return { record, saved: writeFallbackRecord(identity, record) || legacySaved };
  }
}

async function storeMergedRecord(identity: string, data: TrainingData, options: MergedRecordOptions) {
  const key = profileKey(identity);
  try {
    const record = await storeMergedOfflineProfile(key, data, options);
    writeLegacyLocal(identity, record.data);
    return record;
  } catch {
    const current = readFallbackRecord(identity);
    const now = new Date().toISOString();
    const record = resolveMergedOfflineRecord(key, current ?? undefined, data, options, now);
    writeFallbackRecord(identity, record);
    writeLegacyLocal(identity, record.data);
    return record;
  }
}

async function commitSyncRecord(identity: string, uploadedRevision: number, remoteData: TrainingData, remoteRevision?: number, uploadedData?: TrainingData) {
  const key = profileKey(identity);
  try {
    const record = await commitOfflineSync(key, uploadedRevision, remoteData, remoteRevision, uploadedData);
    writeLegacyLocal(identity, record.data);
    return record;
  } catch {
    const current = await readLocalRecord(identity);
    const now = new Date().toISOString();
    const record = resolveOfflineSyncCommit(key, current ?? undefined, uploadedRevision, remoteData, now, remoteRevision, uploadedData);
    writeFallbackRecord(identity, record);
    writeLegacyLocal(identity, record.data);
    return record;
  }
}

const pruneDrafts = (drafts: Record<string, unknown>) => {
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - 14);
  const cutoffDate = cutoff.toISOString().slice(0, 10);
  return Object.fromEntries(Object.entries(drafts).filter(([key, value]) => {
    const date = key.match(/\d{4}-\d{2}-\d{2}/)?.[0];
    return (!date || date >= cutoffDate) && value && typeof value === "object";
  }));
};

export async function loadDrafts(identity: string, legacyName?: string) {
  const key = profileKey(identity);
  try {
    const stored = await readOfflineDrafts(key);
    if (stored) return pruneDrafts(stored);
    if (legacyName && legacyAvailableToAccount(identity, legacyName)) {
      const legacyStored = await readOfflineDrafts(profileKey(legacyName));
      if (legacyStored) {
        const drafts = pruneDrafts(legacyStored);
        await writeOfflineDrafts(key, drafts);
        markLegacyOwner(identity, legacyName);
        return drafts;
      }
    }
  } catch {
    // Fall through to a localStorage copy.
  }
  try {
    const accountRaw = window.localStorage.getItem(localKey(identity, DRAFT_KEY));
    const legacyRaw = !accountRaw && legacyAvailableToAccount(identity, legacyName) && legacyName
      ? window.localStorage.getItem(localKey(legacyName, DRAFT_KEY))
      : null;
    const raw = accountRaw ?? legacyRaw;
    if (!raw) return {};
    const drafts = pruneDrafts(JSON.parse(raw) as Record<string, unknown>);
    window.localStorage.setItem(localKey(identity, DRAFT_KEY), JSON.stringify(drafts));
    void writeOfflineDrafts(key, drafts).catch(() => undefined);
    return drafts;
  } catch {
    return {};
  }
}

export async function saveDrafts(identity: string, drafts: Record<string, unknown>) {
  const key = profileKey(identity);
  try {
    window.localStorage.setItem(localKey(identity, DRAFT_KEY), JSON.stringify(drafts));
  } catch {
    // IndexedDB remains the primary draft store.
  }
  try {
    await writeOfflineDrafts(key, drafts);
  } catch {
    // Completed sessions still use the main save path.
  }
}

const backgroundSyncIssue: CloudSyncIssue = {
  kind: "background",
  message: "Cloud sync paused while RepArc was in the background. Saved changes will retry automatically when you return.",
};

async function timedFetch(input: RequestInfo | URL, init?: RequestInit, timeoutMs = 8_000) {
  if (typeof document !== "undefined" && document.visibilityState === "hidden") throw new CloudSyncError(backgroundSyncIssue);
  const controller = new AbortController();
  let backgrounded = false;
  const pause = () => {
    if (document.visibilityState !== "hidden") return;
    backgrounded = true;
    controller.abort();
  };
  const timeout = window.setTimeout(() => controller.abort(), timeoutMs);
  if (typeof document !== "undefined") document.addEventListener("visibilitychange", pause);
  try {
    const response = await fetch(input, { ...init, signal: controller.signal });
    // Keep cancellation and the timeout active until the body is received too.
    // A write is not acknowledged merely because its headers arrived.
    const body = await response.text();
    return new Response([204, 205, 304].includes(response.status) ? null : body, {
      status: response.status, statusText: response.statusText, headers: response.headers,
    });
  } catch (error) {
    if (backgrounded) throw new CloudSyncError(backgroundSyncIssue);
    throw error;
  } finally {
    window.clearTimeout(timeout);
    if (typeof document !== "undefined") document.removeEventListener("visibilitychange", pause);
  }
}

async function readCloudPayload(response: Response): Promise<{ data?: unknown; archive?: unknown; updatedAt?: string; revision?: unknown }> {
  try {
    const payload = await response.json();
    if (!payload || typeof payload !== "object" || Array.isArray(payload) || !Number.isSafeInteger(payload.revision) || payload.revision < 0) throw new Error("Invalid cloud response");
    if (payload.archive === undefined && (!payload.data || typeof payload.data !== "object" || Array.isArray(payload.data) || !Array.isArray(payload.data.sessions) || !payload.data.program || typeof payload.data.program !== "object")) throw new Error("Missing cloud record");
    return payload;
  } catch {
    throw new CloudSyncError({ kind: "server", status: response.status, message: "The cloud returned an incomplete response. Your local record has not been replaced; retry sync." });
  }
}

async function hydrateCloudPayload(payload: { data?: unknown; archive?: unknown; updatedAt?: string }) {
  if (payload.archive !== undefined) {
    if (!validArchive(payload.archive)) throw new CloudSyncError({ kind: "archive", message: "Cloud history could not be verified. Retry sync; do not clear app storage." });
    try {
      const data = await joinArchive(payload.archive, async (id) => {
        const response = await timedFetch(`/api/training/chunks?id=${encodeURIComponent(id)}`, { cache: "no-store" });
        if (response.status === 401) window.dispatchEvent(new Event("my-progress-auth-required"));
        if (!response.ok) throw await cloudResponseError(response);
        return (await response.json() as { text: string }).text;
      });
      return normalizeTrainingData(data, payload.updatedAt);
    } catch (error) {
      if (error instanceof CloudSyncError || error instanceof TypeError || (error instanceof Error && error.name === "AbortError")) throw error;
      throw new CloudSyncError({ kind: "archive", message: "Cloud history could not be verified. Retry sync; do not clear app storage." });
    }
  }
  return payload.data ? normalizeTrainingData(payload.data, payload.updatedAt) : null;
}

async function readRemote(knownRevision?: number): Promise<RemoteResult> {
  try {
    const headers = new Headers({ "x-reparc-history": "11" });
    if (knownRevision) headers.set("x-reparc-known-revision", String(knownRevision));
    const response = await timedFetch("/api/training", { cache: "no-store", headers });
    if (response.status === 401) window.dispatchEvent(new Event("my-progress-auth-required"));
    if (response.status === 404) return { available: true, data: null, revision: 0 };
    if (response.status === 304 && knownRevision) return { available: true, data: null, revision: knownRevision, unchanged: true };
    if (!response.ok) throw await cloudResponseError(response);
    const payload = await readCloudPayload(response);
    return { available: true, data: await hydrateCloudPayload(payload), revision: Math.max(0, Math.trunc(Number(payload.revision) || 0)) };
  } catch (error) {
    return { available: false, data: null, revision: 0, issue: syncIssueFromError(error) };
  }
}

async function uploadProfile(data: TrainingData, mode: SyncMode, baseRevision = 0) {
  const useArchive = new TextEncoder().encode(JSON.stringify(data)).byteLength > 600_000;
  const prepared = useArchive ? await splitArchive(data) : null;
  if (prepared) {
    await mapArchiveChunks([...new Map(prepared.chunks.map(chunk => [chunk.id, chunk])).values()], async (chunk) => {
      const staged = await timedFetch("/api/training/chunks", { method: "PUT", headers: { "Content-Type": "application/json", "x-reparc-request": "1" }, body: JSON.stringify(chunk) });
      if (staged.status === 401) window.dispatchEvent(new Event("my-progress-auth-required"));
      if (!staged.ok) throw await cloudResponseError(staged);
    });
  }
  const response = await timedFetch("/api/training", {
    method: "PUT",
    headers: { "Content-Type": "application/json", "X-RepArc-Request": "1", "x-reparc-history": "11" },
    body: JSON.stringify(prepared ? { archive: prepared.manifest, mode, baseRevision } : { data, mode, baseRevision }),
  }, prepared ? 60_000 : 15_000);
  if (response.status === 401) window.dispatchEvent(new Event("my-progress-auth-required"));
  if (response.status === 409) {
    const payload = await readCloudPayload(response);
    return {
      conflict: true as const,
      data: await hydrateCloudPayload(payload) ?? data,
      revision: Math.max(0, Math.trunc(Number(payload.revision) || 0)),
    };
  }
  if (!response.ok) throw await cloudResponseError(response);
  const payload = await readCloudPayload(response);
  if (Number(payload.revision) <= baseRevision) throw new CloudSyncError({ kind: "server", status: response.status, message: "The cloud did not confirm a newer saved revision. Your changes are still queued; retry sync." });
  return {
    conflict: false as const,
    data: prepared && validArchive(payload.archive) && JSON.stringify(payload.archive) === JSON.stringify(prepared.manifest) ? normalizeTrainingData(data, payload.updatedAt) : await hydrateCloudPayload(payload) ?? data,
    revision: Number(payload.revision),
  };
}

async function runSync(identity: string, deferPlanChanges = false): Promise<TrainingSyncResult> {
  let latest = await readLocalRecord(identity);
  if (!latest) throw new Error("No local profile to sync");
  for (let attempt = 0; attempt < 8; attempt += 1) {
    if (!latest.dirty) return { data: latest.data, saved: true, synced: true, pending: false, lastSyncedAt: latest.lastSyncedAt };
    try {
      const remote = await uploadProfile(latest.data, latest.syncMode ?? "merge", latest.serverRevision ?? 0);
      if (remote.conflict) {
        const { data, baseData } = latest;
        const remotePlanChanged = (["program", "profile", "swaps"] as const).some(field => {
          const cloud = JSON.stringify(remote.data[field]);
          return cloud !== JSON.stringify(data[field]) && (!baseData || cloud !== JSON.stringify(baseData[field]));
        });
        if (deferPlanChanges && remotePlanChanged) {
          return { data: latest.data, saved: true, synced: false, pending: true, lastSyncedAt: latest.lastSyncedAt, issue: { kind: "conflict", message: "Another device changed your training setup. Your changes are saved here. Finish or close this workout before refreshing the cloud plan." } };
        }
        const merged = reconcileTrainingData(latest.data, remote.data, latest.baseData);
        latest = await storeMergedRecord(identity, merged.data, { dirty: true, lastSyncedAt: latest.lastSyncedAt, serverRevision: remote.revision, baseData: remote.data, conflictBackup: merged.conflicts.length ? latest.data : undefined, expectedRevision: latest.revision, observedData: latest.data });
        continue;
      }
      latest = await commitSyncRecord(identity, latest.revision, remote.data, remote.revision, latest.data);
    } catch (error) {
      latest = await readLocalRecord(identity) ?? latest;
      return { data: latest.data, saved: true, synced: false, pending: true, lastSyncedAt: latest.lastSyncedAt, issue: syncIssueFromError(error) };
    }
  }
  return { data: latest.data, saved: true, synced: !latest.dirty, pending: latest.dirty, lastSyncedAt: latest.lastSyncedAt, issue: latest.dirty ? { kind: "conflict", message: "Another device is updating this record. Your changes are queued; retry sync." } : undefined };
}

export async function syncTrainingData(identity: string, deferPlanChanges = false): Promise<TrainingSyncResult> {
  const key = profileKey(identity);
  const active = activeSyncs.get(key);
  if (active) {
    const completed = await active;
    const latest = await readLocalRecord(identity);
    // Share a failed attempt instead of immediately repeating it for every waiter.
    // A later explicit/foreground retry still uploads the newest durable record.
    if (latest?.dirty && !completed.issue) return syncTrainingData(identity, deferPlanChanges);
    if (latest) return { ...completed, data: latest.data, pending: latest.dirty, synced: !latest.dirty && completed.synced };
    return completed;
  }
  const sync = runSync(identity, deferPlanChanges).finally(() => activeSyncs.delete(key));
  activeSyncs.set(key, sync);
  return sync;
}

export async function loadTrainingData(identity: string, legacyName?: string): Promise<TrainingLoadResult> {
  void requestPersistentStorage();
  const local = await readLocalRecord(identity, legacyName);
  const remote = await readRemote(local?.dirty ? undefined : local?.serverRevision);
  if (!remote.available) return { data: local?.data ?? null, cloudAvailable: false, pending: local?.dirty ?? false, lastSyncedAt: local?.lastSyncedAt, issue: remote.issue };
  if (remote.unchanged) {
    const latest = await readLocalRecord(identity, legacyName);
    return { data: latest?.data ?? null, cloudAvailable: Boolean(latest && !latest.dirty), pending: latest?.dirty ?? false, lastSyncedAt: latest?.lastSyncedAt };
  }
  if (!local && !remote.data) return { data: null, cloudAvailable: true, pending: false, lastSyncedAt: undefined };
  if (!local && remote.data) {
    const record = await storeMergedRecord(identity, remote.data, { dirty: false, lastSyncedAt: new Date().toISOString(), serverRevision: remote.revision, expectedRevision: 0 });
    return { data: record.data, cloudAvailable: true, pending: record.dirty, lastSyncedAt: record.lastSyncedAt };
  }
  const reconciliation = remote.data && local!.dirty ? reconcileTrainingData(local!.data, remote.data, local!.baseData) : null;
  const merged = reconciliation?.data ?? remote.data ?? local!.data;
  const remoteSnapshot = remote.data ? JSON.stringify(remote.data) : "";
  const needsUpload = Boolean(local!.dirty || !remote.data || JSON.stringify(merged) !== remoteSnapshot);
  const record = await storeMergedRecord(identity, merged, { dirty: needsUpload, lastSyncedAt: needsUpload ? local!.lastSyncedAt : new Date().toISOString(), serverRevision: remote.revision, baseData: remote.data ?? undefined, conflictBackup: reconciliation?.conflicts.length ? local!.data : undefined, expectedRevision: local!.revision, observedData: local!.data });
  if (!record.dirty) return { data: record.data, cloudAvailable: true, pending: false, lastSyncedAt: record.lastSyncedAt };
  const result = await syncTrainingData(identity);
  return { data: result.data, cloudAvailable: result.synced, pending: result.pending, lastSyncedAt: result.lastSyncedAt, issue: result.issue };
}

export async function queueTrainingData(identity: string, data: TrainingData, mode: SyncMode = "merge"): Promise<TrainingSyncResult> {
  const local = await writePendingRecord(identity, data, mode);
  return { data: local.record.data, saved: local.saved, synced: false, pending: local.saved, lastSyncedAt: local.record.lastSyncedAt };
}

async function saveWithMode(identity: string, data: TrainingData, mode: SyncMode): Promise<TrainingSyncResult> {
  const local = await queueTrainingData(identity, data, mode);
  if (!local.saved) return local;
  const result = await syncTrainingData(identity);
  return { ...result, saved: true };
}

export const saveTrainingData = (identity: string, data: TrainingData) => saveWithMode(identity, data, "merge");
export const replaceTrainingData = (identity: string, data: TrainingData) => saveWithMode(identity, data, "replace");

export async function readSyncConflictBackup(identity: string) {
  return (await readLocalRecord(identity))?.conflictBackup ?? null;
}
