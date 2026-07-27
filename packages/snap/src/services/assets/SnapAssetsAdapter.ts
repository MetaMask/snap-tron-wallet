import type { KeyringAccount } from '@metamask/keyring-api';
import type { AssetMetadata, FungibleAssetMetadata } from '@metamask/snaps-sdk';
import type { CaipAssetType } from '@metamask/utils';

import type { AssetsRepository } from './AssetsRepository';
import type { NormalizedAccountData, TokenCaipAssetType } from './types';
import type { PriceApiClient } from '../../clients/price-api/PriceApiClient';
import type { SpotPrices } from '../../clients/price-api/types';
import type { SnapClient } from '../../clients/snap/SnapClient';
import type { TokenApiClient } from '../../clients/token-api/TokenApiClient';
import type { AccountResources } from '../../clients/tron-http';
import type { TronHttpClient } from '../../clients/tron-http/TronHttpClient';
import type { TrongridApiClient } from '../../clients/trongrid/TrongridApiClient';
import type {
  RawTronUnfrozenV2,
  Trc20Balance,
  TronAccount,
} from '../../clients/trongrid/types';
import type { KnownCaip19Id, Network } from '../../constants';
import {
  BANDWIDTH_METADATA,
  ENERGY_METADATA,
  ESSENTIAL_ASSETS,
  MAX_BANDWIDTH_METADATA,
  MAX_ENERGY_METADATA,
  Networks,
  TRX_IN_LOCK_PERIOD_METADATA,
  TRX_METADATA,
  TRX_READY_FOR_WITHDRAWAL_METADATA,
  TRX_STAKED_FOR_BANDWIDTH_METADATA,
  TRX_STAKED_FOR_ENERGY_METADATA,
  TRX_STAKING_REWARDS_METADATA,
} from '../../constants';
import type { AssetEntity } from '../../entities/assets';
import { toUiAmount } from '../../utils/conversion';
import { createPrefixedLogger, type ILogger } from '../../utils/logger';

type AssetsRepositoryMethods = Pick<
  AssetsRepository,
  | 'getByAccountIdAndAssetType'
  | 'getByAccountIdAndAssetTypes'
  | 'getByAccountId'
  | 'getAll'
  | 'saveMany'
>;

export type AccountAssetsSelection = 'all' | 'snap-owned';

export type SnapAssetsAdapterOptions = {
  assetsRepository: AssetsRepositoryMethods;
  logger: ILogger;
  trongridApiClient: TrongridApiClient;
  tronHttpClient: TronHttpClient;
  priceApiClient: PriceApiClient;
  tokenApiClient: TokenApiClient;
  snapClient: SnapClient;
};

/**
 * Implements the Snap-owned asset data source.
 *
 * In addition to persisted reads and writes, this adapter owns the legacy
 * TronGrid/Tron HTTP pipeline that constructs `AssetEntity` values. It does
 * not know about migration stages; callers select whether to fetch all assets
 * or only the assets that are exclusively managed by the Snap.
 */
export class SnapAssetsAdapter {
  readonly #logger: ILogger;

  readonly #assetsRepository: AssetsRepositoryMethods;

  readonly #trongridApiClient: TrongridApiClient;

  readonly #tronHttpClient: TronHttpClient;

  readonly #priceApiClient: PriceApiClient;

  readonly #tokenApiClient: TokenApiClient;

  readonly #snapClient: SnapClient;

  constructor({
    assetsRepository,
    logger,
    trongridApiClient,
    tronHttpClient,
    priceApiClient,
    tokenApiClient,
    snapClient,
  }: SnapAssetsAdapterOptions) {
    this.#assetsRepository = assetsRepository;
    this.#logger = createPrefixedLogger(logger, '[🪙 SnapAssetsAdapter]');
    this.#trongridApiClient = trongridApiClient;
    this.#tronHttpClient = tronHttpClient;
    this.#priceApiClient = priceApiClient;
    this.#tokenApiClient = tokenApiClient;
    this.#snapClient = snapClient;
  }

  async getAccountAsset(
    accountId: string,
    assetId: string,
  ): Promise<AssetEntity | null> {
    return this.#assetsRepository.getByAccountIdAndAssetType(
      accountId,
      assetId,
    );
  }

  async getAccountAssetsByIds(
    accountId: string,
    assetIds: string[],
  ): Promise<(AssetEntity | null)[]> {
    return this.#assetsRepository.getByAccountIdAndAssetTypes(
      accountId,
      assetIds,
    );
  }

  async listAccountAssets(accountId: string): Promise<AssetEntity[]> {
    return this.#assetsRepository.getByAccountId(accountId);
  }

  async listAllAssets(): Promise<AssetEntity[]> {
    return this.#assetsRepository.getAll();
  }

  /**
   * Fetches and constructs assets managed by the legacy Snap data source.
   *
   * @param scope - Network to query.
   * @param account - Account whose assets are fetched.
   * @param selection - Whether regular tokens and native TRX are included.
   * @returns The fetched account assets.
   */
  async fetchAccountAssets(
    scope: Network,
    account: KeyringAccount,
    selection: AccountAssetsSelection,
  ): Promise<AssetEntity[]> {
    this.#logger.info('Fetching assets and balances by account', {
      account,
      scope,
      selection,
    });

    const [
      tronAccountInfoRequest,
      tronAccountResourcesRequest,
      stakingRewardsRequest,
    ] = await Promise.allSettled([
      this.#trongridApiClient.getAccountInfoByAddress(scope, account.address),
      this.#tronHttpClient.getAccountResources(scope, account.address),
      this.#tronHttpClient.getReward(scope, account.address),
    ]);

    const isInactiveAccount = tronAccountInfoRequest.status === 'rejected';
    if (isInactiveAccount) {
      this.#logger.info(
        'Account info request failed, treating as inactive account',
        { account, scope },
      );
    }

    const trc20BalancesFallback =
      selection === 'all' && isInactiveAccount
        ? await this.#trongridApiClient
            .getTrc20BalancesByAddress(scope, account.address)
            .catch(async (error) => {
              await this.#snapClient.trackError(error as Error);
              this.#logger.warn(
                'Failed to fetch TRC20 balances for inactive account',
                { error, account, scope },
              );
              return [];
            })
        : [];

    const accountData = this.#buildAccountData({
      tronAccountInfoRequest,
      tronAccountResourcesRequest,
      trc20BalancesFallback,
      stakingRewardsRequest,
    });

    if (selection === 'snap-owned') {
      return this.#extractSnapOwnedAssets(account, scope, accountData);
    }

    const rawAssets = this.#extractAssets(account, scope, accountData);
    const assetTypes = rawAssets.map((asset) => asset.assetType);
    const priceableAssetTypes = this.#getPriceableAssetTypes(rawAssets);
    const [assetsMetadata, spotPrices] = await Promise.all([
      this.getAssetsMetadata(assetTypes),
      this.#priceApiClient
        .getMultipleSpotPrices(priceableAssetTypes, 'usd')
        .catch(async (error) => {
          await this.#snapClient.trackError(error as Error);
          return {};
        }),
    ]);

    return this.#filterTokensWithoutPriceData(
      this.#enrichAssetsWithMetadata(rawAssets, assetsMetadata),
      spotPrices,
    );
  }

  async getAssetsMetadata(
    assetTypes: CaipAssetType[],
  ): Promise<Record<CaipAssetType, AssetMetadata | null>> {
    this.#logger.info('Fetching metadata for assets', assetTypes);

    const result: Record<CaipAssetType, AssetMetadata | null> = {};
    const tokenAssetTypes: TokenCaipAssetType[] = [];

    for (const assetType of assetTypes) {
      const metadata = this.#getBuiltInMetadata(assetType);
      if (metadata) {
        result[assetType] = this.#toFungibleMetadata(metadata);
      } else if (
        assetType.includes('/trc10:') ||
        assetType.includes('/trc20:')
      ) {
        tokenAssetTypes.push(assetType as TokenCaipAssetType);
      }
    }

    Object.assign(
      result,
      await this.#tokenApiClient.getTokensMetadata(tokenAssetTypes),
    );

    this.#logger.info('Resolved assets metadata', { assetTypes, result });
    return result;
  }

  async saveAssets(assets: AssetEntity[]): Promise<void> {
    return this.#assetsRepository.saveMany(assets);
  }

  #buildAccountData({
    tronAccountInfoRequest,
    tronAccountResourcesRequest,
    trc20BalancesFallback,
    stakingRewardsRequest,
  }: {
    tronAccountInfoRequest: PromiseSettledResult<TronAccount>;
    tronAccountResourcesRequest: PromiseSettledResult<AccountResources>;
    trc20BalancesFallback: Trc20Balance[];
    stakingRewardsRequest: PromiseSettledResult<number>;
  }): NormalizedAccountData {
    const resources =
      tronAccountResourcesRequest.status === 'fulfilled'
        ? tronAccountResourcesRequest.value
        : {};
    const stakingRewards =
      stakingRewardsRequest.status === 'fulfilled'
        ? Math.max(0, stakingRewardsRequest.value)
        : 0;

    if (tronAccountInfoRequest.status === 'rejected') {
      return {
        nativeBalance: 0,
        trc10Balances: [],
        trc20Balances: trc20BalancesFallback,
        stakedData: {
          frozenV2: [],
          unfrozenV2: [],
          accountResource: undefined,
        },
        resources,
        stakingRewards,
      };
    }

    const accountInfo = tronAccountInfoRequest.value;
    return {
      nativeBalance: accountInfo.balance ?? 0,
      trc10Balances: accountInfo.assetV2 ?? [],
      trc20Balances: accountInfo.trc20 ?? [],
      stakedData: {
        frozenV2: accountInfo.frozenV2 ?? [],
        unfrozenV2: accountInfo.unfrozenV2 ?? [],
        accountResource: accountInfo.account_resource,
      },
      resources,
      stakingRewards,
    };
  }

  #extractAssets(
    account: KeyringAccount,
    scope: Network,
    data: NormalizedAccountData,
  ): AssetEntity[] {
    return [
      this.#extractNativeAsset(account, scope, data.nativeBalance),
      ...this.#extractSnapOwnedAssets(account, scope, data),
      ...this.#extractTrc10Assets(account, scope, data.trc10Balances),
      ...this.#extractTrc20Assets(account, scope, data.trc20Balances),
    ];
  }

  #extractSnapOwnedAssets(
    account: KeyringAccount,
    scope: Network,
    data: NormalizedAccountData,
  ): AssetEntity[] {
    return [
      ...this.#extractStakedNativeAssets(account, scope, data.stakedData),
      this.#extractReadyForWithdrawalAsset(account, scope, data.stakedData),
      this.#extractInLockPeriodAsset(account, scope, data.stakedData),
      this.#extractStakingRewardsAsset(account, scope, data.stakingRewards),
      ...this.#extractBandwidth(account, scope, data.resources),
      ...this.#extractEnergy(account, scope, data.resources),
    ];
  }

  #extractNativeAsset(
    account: KeyringAccount,
    scope: Network,
    balance: number,
  ): AssetEntity {
    const { id, symbol, decimals, iconUrl } = Networks[scope].nativeToken;
    return {
      assetType: id,
      keyringAccountId: account.id,
      network: scope,
      symbol,
      decimals,
      rawAmount: balance.toString(),
      uiAmount: toUiAmount(balance, decimals).toString(),
      iconUrl,
    };
  }

  #extractStakedNativeAssets(
    account: KeyringAccount,
    scope: Network,
    stakedData: NormalizedAccountData['stakedData'],
  ): AssetEntity[] {
    let stakedBandwidthAmount = 0;
    let stakedEnergyAmount = 0;

    stakedData.frozenV2?.forEach((frozen) => {
      const amount = frozen.amount ?? 0;
      if (frozen.type === 'ENERGY') {
        stakedEnergyAmount += amount;
      } else if (!frozen.type) {
        stakedBandwidthAmount += amount;
      }
    });

    stakedBandwidthAmount +=
      stakedData.accountResource?.delegated_frozenV2_balance_for_bandwidth ?? 0;
    stakedEnergyAmount +=
      stakedData.accountResource?.delegated_frozenV2_balance_for_energy ?? 0;

    return [
      this.#createNetworkAsset(
        account,
        scope,
        Networks[scope].stakedForBandwidth,
        stakedBandwidthAmount,
      ),
      this.#createNetworkAsset(
        account,
        scope,
        Networks[scope].stakedForEnergy,
        stakedEnergyAmount,
      ),
    ];
  }

  #extractReadyForWithdrawalAsset(
    account: KeyringAccount,
    scope: Network,
    stakedData: NormalizedAccountData['stakedData'],
  ): AssetEntity {
    const currentTimestamp = Date.now();
    const amount = (stakedData.unfrozenV2 ?? []).reduce(
      (total: number, unfrozen: RawTronUnfrozenV2) => {
        const expireTime = unfrozen.unfreeze_expire_time ?? 0;
        const unfrozenAmount = unfrozen.unfreeze_amount ?? 0;
        return expireTime <= currentTimestamp && unfrozenAmount > 0
          ? total + unfrozenAmount
          : total;
      },
      0,
    );

    return this.#createNetworkAsset(
      account,
      scope,
      Networks[scope].readyForWithdrawal,
      amount,
    );
  }

  #extractInLockPeriodAsset(
    account: KeyringAccount,
    scope: Network,
    stakedData: NormalizedAccountData['stakedData'],
  ): AssetEntity {
    const currentTimestamp = Date.now();
    const amount = (stakedData.unfrozenV2 ?? []).reduce(
      (total: number, unfrozen: RawTronUnfrozenV2) => {
        const expireTime = unfrozen.unfreeze_expire_time ?? 0;
        const unfrozenAmount = unfrozen.unfreeze_amount ?? 0;
        return expireTime > currentTimestamp && unfrozenAmount > 0
          ? total + unfrozenAmount
          : total;
      },
      0,
    );

    return this.#createNetworkAsset(
      account,
      scope,
      Networks[scope].inLockPeriod,
      amount,
    );
  }

  #extractStakingRewardsAsset(
    account: KeyringAccount,
    scope: Network,
    amount: number,
  ): AssetEntity {
    return this.#createNetworkAsset(
      account,
      scope,
      Networks[scope].stakingRewards,
      amount,
    );
  }

  #extractBandwidth(
    account: KeyringAccount,
    scope: Network,
    resources: AccountResources | Record<string, never>,
  ): AssetEntity[] {
    const maximum = (resources.freeNetLimit ?? 0) + (resources.NetLimit ?? 0);
    const used = (resources.freeNetUsed ?? 0) + (resources.NetUsed ?? 0);

    return [
      this.#createNetworkAsset(
        account,
        scope,
        Networks[scope].bandwidth,
        Math.max(0, maximum - used),
      ),
      this.#createNetworkAsset(
        account,
        scope,
        Networks[scope].maximumBandwidth,
        maximum,
      ),
    ];
  }

  #extractEnergy(
    account: KeyringAccount,
    scope: Network,
    resources: AccountResources | Record<string, never>,
  ): AssetEntity[] {
    const maximum = resources.EnergyLimit ?? 0;
    const used = resources.EnergyUsed ?? 0;

    return [
      this.#createNetworkAsset(
        account,
        scope,
        Networks[scope].energy,
        Math.max(0, maximum - used),
      ),
      this.#createNetworkAsset(
        account,
        scope,
        Networks[scope].maximumEnergy,
        maximum,
      ),
    ];
  }

  #extractTrc10Assets(
    account: KeyringAccount,
    scope: Network,
    balances: TronAccount['assetV2'],
  ): AssetEntity[] {
    return (
      balances?.map((token) => ({
        assetType: `${scope}/trc10:${token.key}` as TokenCaipAssetType,
        keyringAccountId: account.id,
        network: scope,
        symbol: '',
        decimals: 0,
        rawAmount: token.value?.toString() ?? '0',
        uiAmount: '0',
        iconUrl: '',
      })) ?? []
    );
  }

  #extractTrc20Assets(
    account: KeyringAccount,
    scope: Network,
    balances: Trc20Balance[],
  ): AssetEntity[] {
    return balances.flatMap((token) =>
      Object.entries(token).map(([address, balance]) => ({
        assetType: `${scope}/trc20:${address}` as TokenCaipAssetType,
        keyringAccountId: account.id,
        network: scope,
        symbol: '',
        decimals: 0,
        rawAmount: balance,
        uiAmount: '0',
        iconUrl: '',
      })),
    );
  }

  #createNetworkAsset(
    account: KeyringAccount,
    scope: Network,
    definition: {
      id: KnownCaip19Id;
      symbol: string;
      decimals: number;
      iconUrl: string;
    },
    amount: number,
  ): AssetEntity {
    return {
      assetType: definition.id,
      keyringAccountId: account.id,
      network: scope,
      symbol: definition.symbol,
      decimals: definition.decimals,
      rawAmount: amount.toString(),
      uiAmount: toUiAmount(amount, definition.decimals).toString(),
      iconUrl: definition.iconUrl,
    } as AssetEntity;
  }

  #getPriceableAssetTypes(assets: AssetEntity[]): CaipAssetType[] {
    return assets
      .filter(
        (asset) =>
          asset.assetType.includes('/slip44:') ||
          asset.assetType.includes('/trc10:') ||
          asset.assetType.includes('/trc20:'),
      )
      .map((asset) => asset.assetType);
  }

  #enrichAssetsWithMetadata(
    assets: AssetEntity[],
    assetsMetadata: Record<CaipAssetType, AssetMetadata | null>,
  ): AssetEntity[] {
    return assets.map((asset) => {
      const metadata = assetsMetadata[
        asset.assetType
      ] as FungibleAssetMetadata | null;
      const unit = metadata?.fungible ? metadata.units?.[0] : undefined;
      const symbol = unit?.symbol ?? metadata?.symbol ?? asset.symbol;
      const decimals = unit?.decimals ?? asset.decimals ?? 0;
      const iconUrl = metadata?.iconUrl ?? asset.iconUrl;

      return {
        ...asset,
        symbol,
        decimals,
        uiAmount: toUiAmount(asset.rawAmount, decimals).toString(),
        iconUrl,
      };
    });
  }

  #filterTokensWithoutPriceData(
    assets: AssetEntity[],
    spotPrices: SpotPrices | Record<string, never>,
  ): AssetEntity[] {
    return assets.filter((asset) => {
      if (ESSENTIAL_ASSETS.includes(asset.assetType)) {
        return true;
      }

      const spotPrice = (spotPrices as SpotPrices)[asset.assetType];
      return typeof spotPrice?.price === 'number';
    });
  }

  #getBuiltInMetadata(assetType: CaipAssetType): {
    fungible: true;
    name: string;
    symbol: string;
    iconUrl: string;
    decimals: number;
  } | null {
    if (assetType.endsWith('/slip44:195')) {
      return TRX_METADATA;
    }
    if (assetType.endsWith('/slip44:195-staked-for-bandwidth')) {
      return TRX_STAKED_FOR_BANDWIDTH_METADATA;
    }
    if (assetType.endsWith('/slip44:195-staked-for-energy')) {
      return TRX_STAKED_FOR_ENERGY_METADATA;
    }
    if (assetType.endsWith('/slip44:195-ready-for-withdrawal')) {
      return TRX_READY_FOR_WITHDRAWAL_METADATA;
    }
    if (assetType.endsWith('/slip44:195-in-lock-period')) {
      return TRX_IN_LOCK_PERIOD_METADATA;
    }
    if (assetType.endsWith('/slip44:195-staking-rewards')) {
      return TRX_STAKING_REWARDS_METADATA;
    }
    if (assetType.endsWith('/slip44:energy')) {
      return ENERGY_METADATA;
    }
    if (assetType.endsWith('/slip44:maximum-energy')) {
      return MAX_ENERGY_METADATA;
    }
    if (assetType.endsWith('/slip44:bandwidth')) {
      return BANDWIDTH_METADATA;
    }
    if (assetType.endsWith('/slip44:maximum-bandwidth')) {
      return MAX_BANDWIDTH_METADATA;
    }
    return null;
  }

  #toFungibleMetadata(metadata: {
    fungible: true;
    name: string;
    symbol: string;
    iconUrl: string;
    decimals: number;
  }): FungibleAssetMetadata {
    return {
      fungible: metadata.fungible,
      name: metadata.name,
      symbol: metadata.symbol,
      iconUrl: metadata.iconUrl,
      units: [
        {
          decimals: metadata.decimals,
          symbol: metadata.symbol,
          name: metadata.name,
        },
      ],
    };
  }
}
