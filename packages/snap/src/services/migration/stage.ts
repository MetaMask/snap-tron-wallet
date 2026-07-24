/* eslint-disable no-restricted-globals */

import {
  SNAPS_ASSETS_MIGRATION_FLAG_KEYS,
  SnapsAssetsMigrationStage,
  getSnapsAssetsMigrationNamespace,
  parseSnapsAssetsMigrationStage,
} from '@metamask/assets-controller';
import type { ChainId } from '@metamask/assets-controller';
import type { Json } from '@metamask/utils';

import type { CoreMessengerCaller } from '../../types/core-messenger';

/**
 * Re-export Core's migration stage enum as the Snap-facing name.
 */
export { SnapsAssetsMigrationStage as MigrationStage };

const STAGE_ENV_VAR = 'TRON_ASSETS_MIGRATION_STAGE';

const ENV_TO_STAGE: Record<string, SnapsAssetsMigrationStage> = {
  off: SnapsAssetsMigrationStage.Off,
  '0': SnapsAssetsMigrationStage.Off,
  'read-assets-controller-with-fallback':
    SnapsAssetsMigrationStage.ReadAssetsControllerWithFallback,
  '1': SnapsAssetsMigrationStage.ReadAssetsControllerWithFallback,
  'read-assets-controller-without-fallback':
    SnapsAssetsMigrationStage.ReadAssetsControllerWithoutFallback,
  '2': SnapsAssetsMigrationStage.ReadAssetsControllerWithoutFallback,
  'read-assets-controller-only':
    SnapsAssetsMigrationStage.ReadAssetsControllerOnly,
  '3': SnapsAssetsMigrationStage.ReadAssetsControllerOnly,
};

export type StageResolver = (
  chainId: string,
) => Promise<SnapsAssetsMigrationStage>;

/**
 * Returns true when the Snap is running outside production.
 *
 * @returns Whether the current build is non-production.
 */
function isDevEnvironment(): boolean {
  return process.env.ENVIRONMENT !== 'production';
}

/**
 * Reads the migration stage from `TRON_ASSETS_MIGRATION_STAGE`.
 *
 * @returns The configured stage, or `undefined` when unset or invalid.
 */
function resolveStageFromEnv(): SnapsAssetsMigrationStage | undefined {
  const rawStage = process.env[STAGE_ENV_VAR]?.trim().toLowerCase();

  if (rawStage && rawStage in ENV_TO_STAGE) {
    return ENV_TO_STAGE[rawStage];
  }

  return undefined;
}

/**
 * Extracts the migration stage for a chain from remote feature flags using
 * Core's per-namespace flag keys and parsers.
 *
 * @param remoteFeatureFlags - Remote feature flag payload from the wallet.
 * @param chainId - CAIP-2 chain id for the network.
 * @returns The configured stage, or `undefined` when the flag key is absent.
 */
function parseStageFromRemoteFlags(
  remoteFeatureFlags: Record<string, unknown> | undefined,
  chainId: string,
): SnapsAssetsMigrationStage | undefined {
  if (!remoteFeatureFlags) {
    return undefined;
  }

  const namespace = getSnapsAssetsMigrationNamespace(chainId as ChainId);
  if (!namespace) {
    return undefined;
  }

  const flagKey = SNAPS_ASSETS_MIGRATION_FLAG_KEYS[namespace];
  if (!(flagKey in remoteFeatureFlags)) {
    return undefined;
  }

  return parseSnapsAssetsMigrationStage(
    remoteFeatureFlags[flagKey] as Json | undefined,
  );
}

/**
 * Resolves the assets migration stage for a network.
 *
 * Resolution order:
 * 1. `RemoteFeatureFlagController:getState` via Core messenger
 * 2. `process.env.TRON_ASSETS_MIGRATION_STAGE` in non-production builds
 * 3. {@link SnapsAssetsMigrationStage.Off}
 *
 * @param chainId - CAIP-2 chain id for the network.
 * @param coreMessenger - Core messenger caller.
 * @returns The resolved migration stage.
 */
export async function resolveStage(
  chainId: string,
  coreMessenger: CoreMessengerCaller,
): Promise<SnapsAssetsMigrationStage> {
  const envStage = resolveStageFromEnv();

  try {
    const state = await coreMessenger.call(
      'RemoteFeatureFlagController:getState',
    );
    const flagStage = parseStageFromRemoteFlags(
      state.remoteFeatureFlags,
      chainId,
    );

    if (flagStage !== undefined) {
      return flagStage;
    }
  } catch {
    // Fall through to env/default handling.
  }

  if (isDevEnvironment() && envStage !== undefined) {
    return envStage;
  }

  return SnapsAssetsMigrationStage.Off;
}

/**
 * Creates a chain-scoped stage resolver bound to a messenger caller.
 *
 * @param coreMessenger - Core messenger caller.
 * @returns Async resolver for migration stages.
 */
export function createStageResolver(
  coreMessenger: CoreMessengerCaller,
): StageResolver {
  return async (chainId: string) => resolveStage(chainId, coreMessenger);
}

/**
 * Clears the dev env override. Intended for tests only.
 */
export function resetMigrationStageEnvForTests(): void {
  delete process.env[STAGE_ENV_VAR];
}
