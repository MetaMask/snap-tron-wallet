/* eslint-disable no-restricted-globals */
import {
  SNAPS_ASSETS_MIGRATION_FLAG_KEYS,
  SnapsAssetsMigrationStage as MigrationStage,
  getSnapsAssetsMigrationNamespace,
  parseSnapsAssetsMigrationStage,
} from '@metamask/assets-controller';
import type { ChainId } from '@metamask/assets-controller';
import {
  KeyringEvent,
  type AccountAssetListUpdatedEvent,
  type AccountBalancesUpdatedEvent,
  type KeyringAccount,
} from '@metamask/keyring-api';
import { emitSnapKeyringEvent } from '@metamask/keyring-snap-sdk';
import type {
  AssetConversion,
  AssetMetadata,
  FungibleAssetMarketData,
  HistoricalPriceIntervals,
} from '@metamask/snaps-sdk';
import { assert } from '@metamask/superstruct';
import type { CaipAssetType, Json } from '@metamask/utils';
import { CaipAssetTypeStruct, parseCaipAssetType } from '@metamask/utils';
import { BigNumber } from 'bignumber.js';
import { pick } from 'lodash';

import type { CoreAssetsAdapter } from './CoreAssetsAdapter';
import type {
  AccountAssetsSelection,
  SnapAssetsAdapter,
} from './SnapAssetsAdapter';
import type { PriceApiClient } from '../../clients/price-api/PriceApiClient';
import type { FiatTicker, SpotPrice } from '../../clients/price-api/types';
import {
  GET_HISTORICAL_PRICES_RESPONSE_NULL_OBJECT,
  VsCurrencyParamStruct,
} from '../../clients/price-api/types';
import type { SnapClient } from '../../clients/snap/SnapClient';
import type { KnownCaip19Id, Network } from '../../constants';
import {
  ESSENTIAL_ASSETS,
  SNAP_OWNED_ASSETS,
  TokenMetadata,
} from '../../constants';
import { configProvider } from '../../context';
import type { AssetEntity } from '../../entities/assets';
import type { CoreMessengerCaller } from '../../types/core-messenger';
import { createPrefixedLogger, type ILogger } from '../../utils/logger';

/**
 * Re-export Core's migration stage enum as the Snap-facing name.
 */
export { MigrationStage };

const ENV_TO_STAGE: Record<string, MigrationStage> = {
  off: MigrationStage.Off,
  '0': MigrationStage.Off,
  'read-assets-controller-with-fallback':
    MigrationStage.ReadAssetsControllerWithFallback,
  '1': MigrationStage.ReadAssetsControllerWithFallback,
  'read-assets-controller-without-fallback':
    MigrationStage.ReadAssetsControllerWithoutFallback,
  '2': MigrationStage.ReadAssetsControllerWithoutFallback,
  'read-assets-controller-only': MigrationStage.ReadAssetsControllerOnly,
  '3': MigrationStage.ReadAssetsControllerOnly,
};

/**
 * Parses a raw migration-stage env string.
 *
 * @param rawStage - Raw env value, possibly undefined.
 * @returns The configured stage, or `undefined` when unset or invalid.
 */
function parseStageFromRawEnv(
  rawStage: string | undefined,
): MigrationStage | undefined {
  const normalized = rawStage?.trim().toLowerCase();

  if (normalized && normalized in ENV_TO_STAGE) {
    return ENV_TO_STAGE[normalized];
  }

  return undefined;
}
const SNAP_OWNED_ASSET_IDS = new Set<string>(SNAP_OWNED_ASSETS);

/**
 * Returns whether an asset remains exclusively managed by the Snap.
 *
 * AssetsController does not persist certain Tron protocol assets, including
 * staking positions and account resources. These assets must always be read,
 * synchronized, persisted, and published by the Snap, regardless of the
 * assets migration stage.
 *
 * @param assetId - CAIP-19 asset ID.
 * @returns Whether the asset is exclusively managed by the Snap.
 */
export function isSnapOwnedAsset(assetId: string): boolean {
  return SNAP_OWNED_ASSET_IDS.has(assetId);
}

type AccountAssetsSnapshot = {
  accountId: string;
  network: Network;
  stage: MigrationStage;
  assets: AssetEntity[];
};

export class AssetsService {
  readonly #logger: ILogger;

  readonly #snapAssetsAdapter: SnapAssetsAdapter;

  readonly #coreAssetsAdapter: CoreAssetsAdapter;

  readonly #priceApiClient: PriceApiClient;

  readonly #snapClient: SnapClient;

  readonly #coreMessenger: CoreMessengerCaller;

  readonly #isDev: boolean;

  readonly #envMigrationStage: MigrationStage | undefined;

  readonly cacheTtlsMilliseconds: {
    fiatExchangeRates: number;
    spotPrices: number;
    historicalPrices: number;
  };

  constructor({
    logger,
    snapAssetsAdapter,
    coreAssetsAdapter,
    priceApiClient,
    snapClient,
    coreMessenger,
  }: {
    logger: ILogger;
    snapAssetsAdapter: SnapAssetsAdapter;
    coreAssetsAdapter: CoreAssetsAdapter;
    priceApiClient: PriceApiClient;
    snapClient: SnapClient;
    coreMessenger: CoreMessengerCaller;
  }) {
    this.#logger = createPrefixedLogger(logger, '[🪙 AssetsService]');
    this.#snapAssetsAdapter = snapAssetsAdapter;
    this.#coreAssetsAdapter = coreAssetsAdapter;
    this.#priceApiClient = priceApiClient;
    this.#snapClient = snapClient;
    this.#coreMessenger = coreMessenger;
    // Static env access so the Snap bundler inlines values at build time.
    this.#isDev = process.env.ENVIRONMENT !== 'production';
    this.#envMigrationStage = parseStageFromRawEnv(
      process.env.TRON_ASSETS_MIGRATION_STAGE,
    );

    const { cacheTtlsMilliseconds } = configProvider.get().priceApi;
    this.cacheTtlsMilliseconds = cacheTtlsMilliseconds;
  }

  /**
   * Resolves snaps-assets migration stage for a CAIP-2 chain id.
   *
   * Resolution order:
   * 1. `RemoteFeatureFlagController:getState` via Core messenger
   * 2. `TRON_ASSETS_MIGRATION_STAGE` in non-production builds
   * 3. {@link MigrationStage.Off}
   *
   * @param chainId - CAIP-2 chain id for the network.
   * @returns The resolved migration stage.
   */
  async #getAssetsMigrationStage(chainId: string): Promise<MigrationStage> {
    try {
      const state = await this.#coreMessenger.call(
        'RemoteFeatureFlagController:getState',
      );
      const flagStage = this.#parseStageFromRemoteFlags(
        state.remoteFeatureFlags,
        chainId,
      );

      if (flagStage !== undefined) {
        return flagStage;
      }
    } catch {
      // Fall through to env/default handling.
    }

    if (this.#isDev && this.#envMigrationStage !== undefined) {
      return this.#envMigrationStage;
    }

    return MigrationStage.Off;
  }

  /**
   * Extracts the migration stage for a chain from remote feature flags using
   * Core's per-namespace flag keys and parsers.
   *
   * @param remoteFeatureFlags - Remote feature flag payload from the wallet.
   * @param chainId - CAIP-2 chain id for the network.
   * @returns The configured stage, or `undefined` when the flag key is absent.
   */
  #parseStageFromRemoteFlags(
    remoteFeatureFlags: Record<string, unknown> | undefined,
    chainId: string,
  ): MigrationStage | undefined {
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

  static isFiat(caipAssetId: CaipAssetType): boolean {
    return caipAssetId.includes('swift:0/iso4217:');
  }

  async getAccountAssetByID(
    accountId: string,
    assetId: string,
  ): Promise<AssetEntity | null> {
    if (isSnapOwnedAsset(assetId)) {
      return this.#snapAssetsAdapter.getAccountAsset(accountId, assetId);
    }

    const { chainId } = parseCaipAssetType(assetId as CaipAssetType);
    const stage = await this.#getAssetsMigrationStage(chainId);
    const [asset] = await this.#getAccountAssetsForStage(stage, accountId, [
      assetId,
    ]);

    return asset ?? null;
  }

  async #getAccountAssetsForStage(
    stage: MigrationStage,
    accountId: string,
    assetIds: string[],
  ): Promise<(AssetEntity | null)[]> {
    switch (stage) {
      case MigrationStage.Off:
        return this.#snapAssetsAdapter.getAccountAssetsByIds(
          accountId,
          assetIds,
        );
      case MigrationStage.ReadAssetsControllerWithFallback: {
        const controllerAssets =
          await this.#coreAssetsAdapter.getAccountAssetsByIds(
            accountId,
            assetIds,
          );
        const missingAssetIds = assetIds.filter(
          (_assetId, index) => !controllerAssets[index],
        );
        const fallbackAssets =
          await this.#snapAssetsAdapter.getAccountAssetsByIds(
            accountId,
            missingAssetIds,
          );
        let fallbackIndex = 0;

        return controllerAssets.map((asset, index) => {
          if (asset) {
            return asset;
          }

          const assetId = assetIds[index] as string;
          this.#logger.info(
            'Assets controller asset missing; using Snap fallback',
            {
              accountId,
              assetId,
              stage,
            },
          );
          const fallbackAsset = fallbackAssets[fallbackIndex] ?? null;
          fallbackIndex += 1;
          return fallbackAsset;
        });
      }
      case MigrationStage.ReadAssetsControllerWithoutFallback: {
        let assets: (AssetEntity | null)[];

        try {
          assets = await this.#coreAssetsAdapter.getAccountAssetsByIds(
            accountId,
            assetIds,
          );
        } catch (error) {
          this.#logger.error('Assets controller read failed without fallback', {
            accountId,
            assetIds,
            error,
            stage,
          });
          throw error;
        }

        const missingAssetIndex = assets.findIndex((asset) => !asset);
        if (missingAssetIndex >= 0) {
          const assetId = assetIds[missingAssetIndex] as string;
          const error = new Error(`Asset not found in controller: ${assetId}`);
          this.#logger.error(
            'Assets controller asset missing without fallback',
            {
              accountId,
              assetId,
              error,
              stage,
            },
          );
          throw error;
        }

        return assets;
      }
      case MigrationStage.ReadAssetsControllerOnly:
        return this.#coreAssetsAdapter.getAccountAssetsByIds(
          accountId,
          assetIds,
        );
      default:
        return this.#snapAssetsAdapter.getAccountAssetsByIds(
          accountId,
          assetIds,
        );
    }
  }

  async getAccountAssetsByIDs(
    accountId: string,
    assetIds: string[],
  ): Promise<(AssetEntity | null)[]> {
    const stages = new Map<string, MigrationStage>();
    const chainIds = [
      ...new Set(
        assetIds
          .filter((assetId) => !isSnapOwnedAsset(assetId))
          .map(
            (assetId) => parseCaipAssetType(assetId as CaipAssetType).chainId,
          ),
      ),
    ];

    await Promise.all(
      chainIds.map(async (chainId) => {
        stages.set(chainId, await this.#getAssetsMigrationStage(chainId));
      }),
    );

    const results: (AssetEntity | null)[] = assetIds.map(() => null);
    const groups = new Map<
      string,
      { stage: MigrationStage; requests: { assetId: string; index: number }[] }
    >();

    assetIds.forEach((assetId, index) => {
      const groupKey = isSnapOwnedAsset(assetId)
        ? 'snap-owned'
        : parseCaipAssetType(assetId as CaipAssetType).chainId;
      const stage =
        groupKey === 'snap-owned'
          ? MigrationStage.Off
          : (stages.get(groupKey) ?? MigrationStage.Off);
      const group = groups.get(groupKey) ?? { stage, requests: [] };
      group.requests.push({ assetId, index });
      groups.set(groupKey, group);
    });

    await Promise.all(
      [...groups.values()].map(async ({ stage, requests }) => {
        const assets = await this.#getAccountAssetsForStage(
          stage,
          accountId,
          requests.map(({ assetId }) => assetId),
        );

        requests.forEach(({ index }, requestIndex) => {
          results[index] = assets[requestIndex] ?? null;
        });
      }),
    );

    return results;
  }

  /**
   * Compatibility alias for callers that still use the pre-migration method name.
   *
   * @param accountId - The keyring account ID.
   * @param assetIds - Asset IDs to fetch for the account.
   * @returns Assets matching the requested IDs, preserving request order.
   */
  async getAssetsByAccountId(
    accountId: string,
    assetIds: string[],
  ): Promise<(AssetEntity | null)[]> {
    return this.getAccountAssetsByIDs(accountId, assetIds);
  }

  /**
   * Lists the assets this Snap should expose through the Keyring API.
   *
   * Once the AssetsController migration is active, controller-owned assets are
   * omitted because the client receives them directly from AssetsController.
   * Snap-owned protocol assets remain in this list at every migration stage.
   *
   * @param accountId - The keyring account ID.
   * @returns Assets that should be published by the Snap for the account.
   */
  async getAccountAssets(accountId: string): Promise<AssetEntity[]> {
    const assets =
      await this.#listSnapAccountAssetsWithEssentialAssets(accountId);
    const stages = new Map<Network, MigrationStage>();

    await Promise.all(
      [...new Set(assets.map((asset) => asset.network))].map(
        async (network) => {
          stages.set(network, await this.#getAssetsMigrationStage(network));
        },
      ),
    );

    return assets.filter(
      (asset) =>
        stages.get(asset.network) === MigrationStage.Off ||
        isSnapOwnedAsset(asset.assetType),
    );
  }

  /**
   * Refreshes the Snap-managed asset state for every active account/network
   * pair. Migration stages only select the adapter's scope; they never leak
   * into cron jobs or account orchestration.
   *
   * Each successful request is kept as a snapshot, including an empty one, so
   * stale assets can be reconciled. Rejected requests are omitted so a
   * transient upstream failure cannot clear previously persisted balances.
   *
   * @param accounts - Accounts whose assets should be refreshed.
   */
  async synchronizeAccounts(accounts: KeyringAccount[]): Promise<void> {
    const { activeNetworks } = configProvider.get();
    const combinations = accounts.flatMap((account) =>
      activeNetworks.map((network) => ({ account, network })),
    );
    const stages = new Map<Network, MigrationStage>();
    const stageResponses = await Promise.allSettled(
      [...new Set(activeNetworks)].map(async (network) => {
        return {
          network,
          stage: await this.#getAssetsMigrationStage(network),
        };
      }),
    );
    stageResponses.forEach((response) => {
      if (response.status === 'fulfilled') {
        stages.set(response.value.network, response.value.stage);
      }
    });
    const responses = await Promise.allSettled(
      combinations.map(async ({ account, network }) => {
        const stage = stages.get(network);
        if (stage === undefined) {
          throw new Error(`Failed to resolve assets stage for ${network}`);
        }
        const selection: AccountAssetsSelection =
          stage >= MigrationStage.ReadAssetsControllerOnly
            ? 'snap-owned'
            : 'all';
        const assets = await this.#snapAssetsAdapter.fetchAccountAssets(
          network,
          account,
          selection,
        );

        return {
          accountId: account.id,
          network,
          stage,
          assets,
        } satisfies AccountAssetsSnapshot;
      }),
    );
    const snapshots = responses.flatMap((response) =>
      response.status === 'fulfilled' ? [response.value] : [],
    );

    if (snapshots.length > 0 || combinations.length === 0) {
      await this.#saveSnapshots(snapshots);
    }
  }

  /**
   * Gets metadata for the requested assets from the Snap data source.
   *
   * @param assetTypes - CAIP-19 asset IDs.
   * @returns Metadata indexed by asset ID.
   */
  async getAssetsMetadata(
    assetTypes: CaipAssetType[],
  ): Promise<Record<CaipAssetType, AssetMetadata | null>> {
    return this.#snapAssetsAdapter.getAssetsMetadata(assetTypes);
  }

  static hasChanged(asset: AssetEntity, assetsLookup: AssetEntity[]): boolean {
    const savedAsset = assetsLookup.find(
      (item) =>
        item.keyringAccountId === asset.keyringAccountId &&
        item.assetType === asset.assetType,
    );

    if (!savedAsset) {
      return true;
    }

    return savedAsset.rawAmount !== asset.rawAmount;
  }

  /**
   * Persist the latest fetched assets and emit the corresponding keyring events.
   *
   * The input is treated as the latest snapshot for the account/network pairs
   * included in this sync. The method compares that snapshot with the
   * previously saved state to detect disappeared assets, emits asset-list
   * updates, and emits balance updates including synthetic zero balances for
   * assets that vanished from the latest response.
   *
   * @param snapshots - Successful account/network refresh snapshots.
   */
  async #saveSnapshots(snapshots: AccountAssetsSnapshot[]): Promise<void> {
    const assets = snapshots.flatMap((snapshot) => snapshot.assets);
    this.#logger.info('Saving assets', assets);

    const stages = new Map(
      snapshots.map(({ network, stage }) => [network, stage]),
    );

    const shouldEmitAsset = (asset: AssetEntity): boolean =>
      stages.get(asset.network) === MigrationStage.Off ||
      isSnapOwnedAsset(asset.assetType);
    const isTrackedInSnapshot = (asset: AssetEntity): boolean =>
      (stages.get(asset.network) ?? MigrationStage.Off) <
        MigrationStage.ReadAssetsControllerOnly ||
      isSnapOwnedAsset(asset.assetType);
    const assetsToPersist = assets.filter(isTrackedInSnapshot);

    /**
     * Should we save the assets incrementally?
     * - If true, only saves and emits events for the assets that have changed (new or balance changed). Better performance because it only informs the client of what has changed.
     * - If false, saves all assets. More reliable because it enforces that the client has the same state of assets as the snap.
     */
    const isIncremental = false;

    const hasZeroAmount = (asset: AssetEntity): boolean =>
      asset.rawAmount === '0' || asset.uiAmount === '0';

    const hasNonZeroAmount = (asset: AssetEntity): boolean =>
      !hasZeroAmount(asset);

    const savedAssets = await this.#getAll();
    const isEssentialAsset = (asset: AssetEntity): boolean =>
      ESSENTIAL_ASSETS.includes(asset.assetType);

    // Track only the account/network pairs refreshed in this run.
    // That prevents us from treating assets from untouched networks as disappeared.
    const syncedNetworksByAccount = snapshots.reduce<
      Record<string, Set<Network>>
    >((acc, snapshot) => {
      acc[snapshot.accountId] ??= new Set();
      acc[snapshot.accountId]?.add(snapshot.network);
      return acc;
    }, {});

    const incomingAssetKeys = new Set(
      assetsToPersist.map(
        (asset) => `${asset.keyringAccountId}:${asset.assetType}`,
      ),
    );

    // A saved asset is considered disappeared only if its network was part of
    // this sync, it is not essential, and it is missing from the latest
    // snapshot for that account.
    const disappearedAssets = savedAssets.filter((savedAsset) => {
      const syncedNetworks =
        syncedNetworksByAccount[savedAsset.keyringAccountId];

      if (
        !syncedNetworks?.has(savedAsset.network) ||
        isEssentialAsset(savedAsset) ||
        !isTrackedInSnapshot(savedAsset)
      ) {
        return false;
      }

      return !incomingAssetKeys.has(
        `${savedAsset.keyringAccountId}:${savedAsset.assetType}`,
      );
    });
    const emittedAssets = assets.filter(shouldEmitAsset);
    const emittedDisappearedAssets = disappearedAssets.filter(shouldEmitAsset);

    // Notify the extension about the new assets in a single event
    const isNew = (asset: AssetEntity): boolean =>
      !savedAssets.find(
        (item) =>
          item.keyringAccountId === asset.keyringAccountId &&
          item.assetType === asset.assetType,
      );

    const wasSavedWithZeroAmount = (asset: AssetEntity): boolean => {
      const savedAsset = savedAssets.find(
        (item) =>
          item.keyringAccountId === asset.keyringAccountId &&
          item.assetType === asset.assetType,
      );

      return Boolean(savedAsset && hasZeroAmount(savedAsset));
    };

    // A token should be removed from the visible asset list only when the latest
    // snapshot says its balance is zero. Essential assets stay visible even at
    // zero because they are part of the permanent Tron account model.
    const shouldBeInRemovedList = (asset: AssetEntity): boolean =>
      hasZeroAmount(asset) && !isEssentialAsset(asset); // Never remove essential assets (including energy & bandwidth) from the account asset list

    // Assets are added to the visible list when they are non-zero and either:
    // - we are doing a full non-incremental broadcast, or
    // - they are brand new, or
    // - they existed before with zero balance and now became non-zero.
    const shouldBeInAddedList = (asset: AssetEntity): boolean =>
      !shouldBeInRemovedList(asset) &&
      (!isIncremental ||
        ((isNew(asset) || wasSavedWithZeroAmount(asset)) &&
          hasNonZeroAmount(asset)));

    // Build the asset-list payload in two stages:
    // 1. seed the removed list with assets that vanished from the latest
    //    snapshot entirely
    // 2. fold in the current assets to report additions and explicit zero-balance
    //    removals in the same event
    const assetListUpdatedPayload = emittedDisappearedAssets.reduce<
      AccountAssetListUpdatedEvent['params']['assets']
    >(
      (acc, asset) => ({
        ...acc,
        [asset.keyringAccountId]: {
          added: [...(acc[asset.keyringAccountId]?.added ?? [])],
          removed: [
            ...(acc[asset.keyringAccountId]?.removed ?? []),
            asset.assetType,
          ],
        },
      }),
      {},
    );

    for (const asset of emittedAssets) {
      // Merge the current snapshot into the pre-seeded payload so each account
      // ends up with one consolidated added/removed diff.
      assetListUpdatedPayload[asset.keyringAccountId] = {
        added: [
          ...(assetListUpdatedPayload[asset.keyringAccountId]?.added ?? []),
          ...(shouldBeInAddedList(asset) ? [asset.assetType] : []),
        ],
        removed: [
          ...(assetListUpdatedPayload[asset.keyringAccountId]?.removed ?? []),
          ...(shouldBeInRemovedList(asset) ? [asset.assetType] : []),
        ],
      };
    }

    // If no assets were added or removed, don't emit the event.
    const isEmptyAccountAssetListUpdatedPayload = Object.values(
      assetListUpdatedPayload,
    )
      .map((item) => item.added.length + item.removed.length)
      .every((item) => item === 0);

    if (!isEmptyAccountAssetListUpdatedPayload) {
      await emitSnapKeyringEvent(snap, KeyringEvent.AccountAssetListUpdated, {
        assets: assetListUpdatedPayload,
      });
    }

    // Notify the extension about the changed balances in a single event
    const hasChanged = (asset: AssetEntity): boolean =>
      AssetsService.hasChanged(asset, savedAssets);

    // Emit synthetic zero-balance entries for disappeared assets so clients can
    // clear cached balances even when the backend omits zero-balance tokens
    // instead of returning them explicitly.
    const removedAssetsWithZeroBalance = disappearedAssets.map((asset) => ({
      ...asset,
      rawAmount: '0',
      uiAmount: '0',
    }));

    const assetsToSave = [
      ...assetsToPersist,
      ...removedAssetsWithZeroBalance,
    ].filter((asset) =>
      isIncremental
        ? removedAssetsWithZeroBalance.some(
            (removedAsset) =>
              removedAsset.keyringAccountId === asset.keyringAccountId &&
              removedAsset.assetType === asset.assetType,
          ) || hasChanged(asset)
        : true,
    );
    // Save assets using repository
    if (assetsToSave.length > 0) {
      await this.#snapAssetsAdapter.saveAssets(assetsToSave);
    }

    // Broadcast the current snapshot plus synthetic zero-balance removals so the
    // client can reconcile both visible assets and cached balances in one pass.
    const assetsToEmit = [
      ...emittedAssets,
      ...removedAssetsWithZeroBalance.filter(shouldEmitAsset),
    ];
    const balancesUpdatedPayload = assetsToEmit.reduce<
      AccountBalancesUpdatedEvent['params']['balances']
    >(
      (acc, asset) => ({
        ...acc,
        [asset.keyringAccountId]: {
          ...(acc[asset.keyringAccountId] ?? {}),
          [asset.assetType]: {
            unit: asset.symbol,
            amount: asset.uiAmount,
          },
        },
      }),
      {},
    );

    // Traverse the balancesUpdatedPayload object to check if we have at least 1 account that has at least 1 balance updated.
    const isSomeBalanceChanged = Object.values(balancesUpdatedPayload)
      .map((accountAssets) => Object.keys(accountAssets).length) // To each accountAssets object, map the number of assetTypes
      .some((count) => count > 0);

    // Only emit the event if some balance was changed.
    if (isSomeBalanceChanged) {
      await emitSnapKeyringEvent(snap, KeyringEvent.AccountBalancesUpdated, {
        balances: balancesUpdatedPayload,
      });
    }
  }

  async #getAll(): Promise<AssetEntity[]> {
    return this.#snapAssetsAdapter.listAllAssets();
  }

  /**
   * Creates an asset entity with zero balance from a known CAIP-19 asset ID.
   * Uses pre-calculated metadata from TokenMetadata.
   *
   * @param assetId - The CAIP-19 asset ID (e.g., KnownCaip19Id.TrxMainnet).
   * @param keyringAccountId - The keyring account ID.
   * @returns The asset entity with zero balance.
   */
  #createZeroBalanceAsset(
    assetId: KnownCaip19Id,
    keyringAccountId: string,
  ): AssetEntity {
    const metadata = TokenMetadata[assetId as keyof typeof TokenMetadata];
    const { chainId } = parseCaipAssetType(assetId);

    return {
      assetType: metadata.id,
      keyringAccountId,
      network: chainId as Network,
      symbol: metadata.symbol,
      decimals: metadata.decimals,
      rawAmount: '0',
      uiAmount: '0',
    } as AssetEntity;
  }

  async #listSnapAccountAssetsWithEssentialAssets(
    keyringAccountId: string,
  ): Promise<AssetEntity[]> {
    const savedAssets =
      await this.#snapAssetsAdapter.listAccountAssets(keyringAccountId);

    /**
     * Ensure Snap-owned assets are always present whether they have been synced or not.
     * These are assets that should be visible to the user even with zero balance.
     */
    const missingEssentialAssets: AssetEntity[] = [];

    for (const essentialAssetId of ESSENTIAL_ASSETS) {
      const savedAsset = savedAssets.find(
        (asset) => (asset.assetType as string) === essentialAssetId,
      );

      if (!savedAsset) {
        const zeroBalanceAsset = this.#createZeroBalanceAsset(
          essentialAssetId as KnownCaip19Id,
          keyringAccountId,
        );
        missingEssentialAssets.push(zeroBalanceAsset);
      }
    }

    return [...savedAssets, ...missingEssentialAssets];
  }

  /**
   * Extracts the ISO 4217 currency code (aka fiat ticker) from a fiat CAIP-19 asset type.
   *
   * @param caipAssetType - The CAIP-19 asset type.
   * @returns The fiat ticker.
   */
  #extractFiatTicker(caipAssetType: CaipAssetType): FiatTicker {
    if (!AssetsService.isFiat(caipAssetType)) {
      throw new Error('Passed caipAssetType is not a fiat asset');
    }

    const fiatTicker =
      parseCaipAssetType(caipAssetType).assetReference.toLowerCase();

    return fiatTicker as FiatTicker;
  }

  /**
   * Fetches fiat exchange rates and crypto prices for the given assets.
   * This is shared logic between getMultipleTokenConversions and getMultipleTokensMarketData.
   *
   * @param allAssets - Array of all CAIP asset types (both fiat and crypto).
   * @returns Promise resolving to fiat exchange rates and crypto prices.
   */
  async #fetchPriceData(allAssets: CaipAssetType[]): Promise<{
    fiatExchangeRates: Record<string, { value: number }>;
    cryptoPrices: Record<CaipAssetType, SpotPrice | null>;
  }> {
    const cryptoAssets = allAssets.filter(
      (asset) => !AssetsService.isFiat(asset),
    );

    const [fiatExchangeRates, cryptoPrices] = await Promise.all([
      this.#priceApiClient.getFiatExchangeRates(),
      this.#priceApiClient.getMultipleSpotPrices(cryptoAssets, 'usd'),
    ]);

    return { fiatExchangeRates, cryptoPrices };
  }

  /**
   * Get the token conversions for a list of asset pairs.
   * It caches the results for 1 hour.
   *
   * Beware: Inside we are using the Price API's `getFiatExchangeRates` method for fiat prices,
   * `getMultipleSpotPrices` for crypto prices and then using USD as an intermediate currency
   * to convert the prices to the correct currency. This is not entirely accurate but it's the
   * best we can do with the current API.
   *
   * @param conversions - The asset pairs to get the conversions for.
   * @returns The token conversions.
   */
  async getMultipleTokenConversions(
    conversions: { from: CaipAssetType; to: CaipAssetType }[],
  ): Promise<
    Record<CaipAssetType, Record<CaipAssetType, AssetConversion | null>>
  > {
    if (conversions.length === 0) {
      return {};
    }

    /**
     * `from` and `to` can represent both fiat and crypto assets. For us to get their values
     * the best approach is to use Price API's `getFiatExchangeRates` method for fiat prices,
     * `getMultipleSpotPrices` for crypto prices and then using USD as an intermediate currency
     * to convert the prices to the correct currency.
     */
    const allAssets = conversions.flatMap((conversion) => [
      conversion.from,
      conversion.to,
    ]);

    const { fiatExchangeRates, cryptoPrices } =
      await this.#fetchPriceData(allAssets);

    /**
     * Now that we have the data, convert the `from`s to `to`s.
     *
     * We need to handle the following cases:
     * 1. `from` and `to` are both fiat
     * 2. `from` and `to` are both crypto
     * 3. `from` is fiat and `to` is crypto
     * 4. `from` is crypto and `to` is fiat
     *
     * We also need to keep in mind that although `cryptoPrices` are indexed
     * by CAIP 19 IDs, the `fiatExchangeRates` are indexed by currency symbols.
     * To convert fiat currency symbols to CAIP 19 IDs, we can use the
     * `this.#fiatSymbolToCaip19Id` method.
     */

    const result: Record<
      CaipAssetType,
      Record<CaipAssetType, AssetConversion | null>
    > = {};

    conversions.forEach((conversion) => {
      const { from, to } = conversion;

      result[from] ??= {};

      let fromUsdRate: BigNumber;
      let toUsdRate: BigNumber;

      if (AssetsService.isFiat(from)) {
        /**
         * Beware:
         * We need to invert the fiat exchange rate because exchange rate != spot price
         */
        const fiatExchangeRate =
          fiatExchangeRates[this.#extractFiatTicker(from)]?.value;

        if (!fiatExchangeRate) {
          result[from][to] = null;
          return;
        }

        fromUsdRate = new BigNumber(1).dividedBy(fiatExchangeRate);
      } else {
        fromUsdRate = new BigNumber(cryptoPrices[from]?.price ?? 0);
      }

      if (AssetsService.isFiat(to)) {
        /**
         * Beware:
         * We need to invert the fiat exchange rate because exchange rate != spot price
         */
        const fiatExchangeRate =
          fiatExchangeRates[this.#extractFiatTicker(to)]?.value;

        if (!fiatExchangeRate) {
          result[from][to] = null;
          return;
        }

        toUsdRate = new BigNumber(1).dividedBy(fiatExchangeRate);
      } else {
        toUsdRate = new BigNumber(cryptoPrices[to]?.price ?? 0);
      }

      if (fromUsdRate.isZero() || toUsdRate.isZero()) {
        result[from][to] = null;
        return;
      }

      const rate = fromUsdRate.dividedBy(toUsdRate).toString();

      const now = Date.now();

      result[from][to] = {
        rate,
        conversionTime: now,
        expirationTime: now + this.cacheTtlsMilliseconds.historicalPrices,
      };
    });

    return result;
  }

  /**
   * Computes the market data object in the target currency.
   *
   * @param spotPrice - The spot price of the asset in source currency.
   * @param rate - The rate to convert the market data to from source currency to target currency.
   * @returns The market data in the target currency.
   */
  #computeMarketData(
    spotPrice: SpotPrice,
    rate: BigNumber,
  ): FungibleAssetMarketData {
    const marketDataInUsd = pick(spotPrice, [
      'marketCap',
      'totalVolume',
      'circulatingSupply',
      'allTimeHigh',
      'allTimeLow',
      'pricePercentChange1h',
      'pricePercentChange1d',
      'pricePercentChange7d',
      'pricePercentChange14d',
      'pricePercentChange30d',
      'pricePercentChange200d',
      'pricePercentChange1y',
    ]);

    const toCurrency = (value: number | null | undefined): string => {
      return value === null || value === undefined
        ? ''
        : new BigNumber(value).dividedBy(rate).toString();
    };

    const includeIfDefined = (
      key: string,
      value: number | null | undefined,
    ): Record<string, number> => {
      return value === null || value === undefined ? {} : { [key]: value };
    };

    // Variations in percent don't need to be converted, they are independent of the currency
    const pricePercentChange = {
      ...includeIfDefined('PT1H', marketDataInUsd.pricePercentChange1h),
      ...includeIfDefined('P1D', marketDataInUsd.pricePercentChange1d),
      ...includeIfDefined('P7D', marketDataInUsd.pricePercentChange7d),
      ...includeIfDefined('P14D', marketDataInUsd.pricePercentChange14d),
      ...includeIfDefined('P30D', marketDataInUsd.pricePercentChange30d),
      ...includeIfDefined('P200D', marketDataInUsd.pricePercentChange200d),
      ...includeIfDefined('P1Y', marketDataInUsd.pricePercentChange1y),
    };

    const marketDataInToCurrency = {
      fungible: true,
      marketCap: toCurrency(marketDataInUsd.marketCap),
      totalVolume: toCurrency(marketDataInUsd.totalVolume),
      circulatingSupply: (marketDataInUsd.circulatingSupply ?? 0).toString(), // Circulating supply counts the number of tokens in circulation, so we don't convert
      allTimeHigh: toCurrency(marketDataInUsd.allTimeHigh),
      allTimeLow: toCurrency(marketDataInUsd.allTimeLow),
      //   Add pricePercentChange field only if it has values
      ...(Object.keys(pricePercentChange).length > 0
        ? { pricePercentChange }
        : {}),
    } as FungibleAssetMarketData;

    return marketDataInToCurrency;
  }

  async getMultipleTokensMarketData(
    assets: {
      asset: CaipAssetType;
      unit: CaipAssetType;
    }[],
  ): Promise<
    Record<CaipAssetType, Record<CaipAssetType, FungibleAssetMarketData>>
  > {
    if (assets.length === 0) {
      return {};
    }

    /**
     * `asset` and `unit` can represent both fiat and crypto assets. For us to get their values
     * the best approach is to use Price API's `getFiatExchangeRates` method for fiat prices,
     * `getMultipleSpotPrices` for crypto prices and then using USD as an intermediate currency
     * to convert the prices to the correct currency.
     */
    const allAssets = assets.flatMap((asset) => [asset.asset, asset.unit]);

    const { fiatExchangeRates, cryptoPrices } =
      await this.#fetchPriceData(allAssets);

    const result: Record<
      CaipAssetType,
      Record<CaipAssetType, FungibleAssetMarketData>
    > = {};

    assets.forEach((asset) => {
      const { asset: assetType, unit } = asset;

      // Skip if we don't have price data for the asset
      if (!cryptoPrices[assetType]) {
        return;
      }

      let unitUsdRate: BigNumber;

      if (AssetsService.isFiat(unit)) {
        /**
         * Beware:
         * We need to invert the fiat exchange rate because exchange rate != spot price
         */
        const fiatExchangeRate =
          fiatExchangeRates[this.#extractFiatTicker(unit)]?.value;

        if (!fiatExchangeRate) {
          return;
        }

        unitUsdRate = new BigNumber(1).dividedBy(fiatExchangeRate);
      } else {
        unitUsdRate = new BigNumber(cryptoPrices[unit]?.price ?? 0);
      }

      if (unitUsdRate.isZero()) {
        return;
      }

      // Initialize the nested structure for the asset if it doesn't exist
      result[assetType] ??= {};

      // Store the market data with the unit as the key
      result[assetType][unit] = this.#computeMarketData(
        cryptoPrices[assetType],
        unitUsdRate,
      );
    });

    return result;
  }

  /**
   * Get historical prices for a token pair by calling the Price API.
   * Similar to the Solana snap implementation.
   *
   * @param from - The asset to get historical prices for.
   * @param to - The currency to convert prices to.
   * @returns Historical price data with intervals.
   */
  async getHistoricalPrice(
    from: CaipAssetType,
    to: CaipAssetType,
  ): Promise<{
    intervals: HistoricalPriceIntervals;
    updateTime: number;
    expirationTime?: number;
  }> {
    assert(from, CaipAssetTypeStruct);
    assert(to, CaipAssetTypeStruct);

    const toTicker = parseCaipAssetType(to).assetReference.toLowerCase();
    assert(toTicker, VsCurrencyParamStruct);

    const timePeriodsToFetch = ['1d', '7d', '1m', '3m', '1y', '1000y'];

    // For each time period, call the Price API to fetch the historical prices
    const promises = timePeriodsToFetch.map(async (timePeriod) =>
      this.#priceApiClient
        .getHistoricalPrices({
          assetType: from,
          timePeriod,
          vsCurrency: toTicker,
        })
        // Wrap the response in an object with the time period and the response for easier reducing
        .then((response) => ({
          timePeriod,
          response,
        }))
        // Gracefully handle individual errors to avoid breaking the entire operation
        .catch(async (error) => {
          await this.#snapClient.trackError(error as Error);
          this.#logger.warn(
            `Error fetching historical prices for ${from} to ${to} with time period ${timePeriod}. Returning null object.`,
            error,
          );
          return {
            timePeriod,
            response: GET_HISTORICAL_PRICES_RESPONSE_NULL_OBJECT,
          };
        }),
    );

    const wrappedHistoricalPrices = await Promise.all(promises);

    const intervals = wrappedHistoricalPrices.reduce<HistoricalPriceIntervals>(
      (acc, { timePeriod, response }) => {
        const iso8601Interval = `P${timePeriod.toUpperCase()}`;
        acc[iso8601Interval] = response.prices.map((price) => [
          price[0],
          price[1].toString(),
        ]);
        return acc;
      },
      {},
    );

    const now = Date.now();

    const result = {
      intervals,
      updateTime: now,
      expirationTime: now + this.cacheTtlsMilliseconds.historicalPrices,
    };

    return result;
  }
}
