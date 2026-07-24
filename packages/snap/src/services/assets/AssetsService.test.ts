import type { Asset } from '@metamask/assets-controller';
import type { KeyringAccount } from '@metamask/keyring-api';
import { KeyringEvent } from '@metamask/keyring-api';
import { emitSnapKeyringEvent } from '@metamask/keyring-snap-sdk';

import type { AssetsRepository } from './AssetsRepository';
import type { NativeCaipAssetType, TokenCaipAssetType } from './types';
import type { PriceApiClient } from '../../clients/price-api/PriceApiClient';
import type { SpotPrices } from '../../clients/price-api/types';
import type { SnapClient } from '../../clients/snap/SnapClient';
import type { TokenApiClient } from '../../clients/token-api/TokenApiClient';
import type { AccountResources, TronHttpClient } from '../../clients/tron-http';
import { TrongridAccountNotFoundError } from '../../clients/trongrid/errors';
import { type TrongridApiClient } from '../../clients/trongrid/TrongridApiClient';
import type { Trc20Balance, TronAccount } from '../../clients/trongrid/types';
import {
  KnownCaip19Id,
  Network,
  SPECIAL_ASSETS,
  TokenMetadata,
} from '../../constants';
import type { AssetEntity } from '../../entities/assets';
import type { CoreMessengerCaller } from '../../types/core-messenger';
import { mockLogger } from '../../utils/mockLogger';
import { MigrationStage } from '../migration/stage';

/**
 * Builds a minimal Core `Asset` for AssetsController:getAsset mocks.
 *
 * @param assetId - CAIP-19 asset id.
 * @param amount - Raw balance amount.
 * @param metadata - Display metadata fields.
 * @param metadata.symbol - Asset symbol.
 * @param metadata.name - Asset name.
 * @param metadata.decimals - Asset decimals.
 * @param metadata.image - Optional asset image URL.
 * @returns A Core Asset stub.
 */
function buildControllerAsset(
  assetId: string,
  amount: string,
  metadata: {
    symbol: string;
    name: string;
    decimals: number;
    image?: string;
  },
): Asset {
  return {
    id: assetId as Asset['id'],
    chainId: Network.Mainnet as Asset['chainId'],
    balance: { amount },
    metadata: {
      type: 'fungible',
      symbol: metadata.symbol,
      name: metadata.name,
      decimals: metadata.decimals,
      image: metadata.image,
    },
    price: { price: 0, lastUpdated: 0 },
    fiatValue: 0,
  } as Asset;
}

/**
 * Subset of State methods.
 */
type MockState = {
  getKey: jest.Mock;
  setKey: jest.Mock;
  setKeyWith: jest.Mock;
};

jest.mock('../../context', () => ({
  configProvider: {
    get() {
      return {
        priceApi: {
          cacheTtlsMilliseconds: {
            fiatExchangeRates: 3600000,
            spotPrices: 3600000,
            historicalPrices: 3600000,
          },
        },
        activeNetworks: [],
      };
    },
  },
}));

jest.mock('@metamask/keyring-snap-sdk', () => ({
  emitSnapKeyringEvent: jest.fn(),
}));

// eslint-disable-next-line no-restricted-globals
(global as any).snap = {};

// eslint-disable-next-line @typescript-eslint/no-require-imports, no-restricted-globals
const { AssetsService } = require('./AssetsService');

const mockAccount: KeyringAccount = {
  id: 'test-account-id',
  address: 'TGJn1wnUYHJbvN88cynZbsAz2EMeZq73yx',
  type: 'eip155:eoa',
  options: {},
  methods: [],
  scopes: ['tron:728126428'],
};

const emptyAccountResources: AccountResources = {
  freeNetUsed: 0,
  freeNetLimit: 0,
  NetLimit: 0,
  TotalNetLimit: 0,
  TotalNetWeight: 0,
  tronPowerUsed: 0,
  tronPowerLimit: 0,
  TotalEnergyLimit: 0,
  TotalEnergyWeight: 0,
};

/**
 * Creates properly typed SpotPrices for tests.
 *
 * @param entries - Map of asset ID to price info.
 * @returns SpotPrices object.
 */
const createSpotPrices = (
  entries: Record<string, { id: string; price: number }>,
): SpotPrices =>
  Object.fromEntries(
    Object.entries(entries).map(([key, value]) => [
      key,
      { id: value.id, price: value.price },
    ]),
  );

/**
 * Creates a properly typed TronAccount for tests.
 * Uses snake_case property names to match Tron API response format.
 *
 * @param overrides - Partial TronAccount with required address.
 * @returns A complete TronAccount.
 */
/* eslint-disable @typescript-eslint/naming-convention */
const createMockTronAccount = (
  overrides: Partial<TronAccount> & { address: string },
): TronAccount => ({
  owner_permission: { keys: [], threshold: 1, permission_name: 'owner' },
  account_resource: {
    energy_window_optimized: false,
    energy_window_size: 0,
  },
  active_permission: [],
  create_time: 0,
  latest_opration_time: 0,
  frozenV2: [],
  unfrozenV2: [],
  balance: 0,
  trc20: [],
  latest_consume_free_time: 0,
  votes: [],
  latest_withdraw_time: 0,
  net_window_size: 0,
  net_window_optimized: false,
  ...overrides,
});
/* eslint-enable @typescript-eslint/naming-convention */

// Convenience alias used by bandwidth/energy tests
const minimalTronAccount = createMockTronAccount({
  address: 'TGJn1wnUYHJbvN88cynZbsAz2EMeZq73yx',
});

/**
 * Builds a mock AccountResources object matching the shape returned by
 * POST https://api.trongrid.io/wallet/getaccountresource.
 *
 * The Tron full node omits fields with zero values, so all
 * account-level fields are optional. Network-level totals use
 * sensible mainnet defaults.
 *
 * @see https://developers.tron.network/reference/getaccountresource
 * @param overrides - Account-specific fields to set.
 * @returns A mock AccountResources object.
 */
function getMockAccountResources(overrides: Record<string, number> = {}) {
  return {
    freeNetLimit: 600,
    TotalNetLimit: 0,
    TotalNetWeight: 0,
    TotalEnergyLimit: 0,
    TotalEnergyWeight: 0,
    ...overrides,
  };
}

/**
 * Finds an asset by its CAIP-19 asset type.
 *
 * @param assets - The list of assets to search.
 * @param assetType - The CAIP-19 asset type to match.
 * @returns The matching asset, or undefined.
 */
function findAsset(assets: AssetEntity[], assetType: KnownCaip19Id) {
  return assets.find((a: AssetEntity) => a.assetType === assetType);
}

type WithAssetsServiceCallback<ReturnValue> = (payload: {
  assetsService: InstanceType<typeof AssetsService>;
  mockAssetsRepository: jest.Mocked<
    Pick<
      AssetsRepository,
      | 'saveMany'
      | 'getByAccountId'
      | 'getByAccountIdAndAssetType'
      | 'getByAccountIdAndAssetTypes'
    >
  >;
  mockState: MockState;
  mockTrongridApiClient: jest.Mocked<
    Pick<
      TrongridApiClient,
      'getAccountInfoByAddress' | 'getTrc20BalancesByAddress'
    >
  >;
  mockTronHttpClient: jest.Mocked<
    Pick<TronHttpClient, 'getAccountResources' | 'getReward'>
  >;
  mockPriceApiClient: jest.Mocked<
    Pick<
      PriceApiClient,
      'getFiatExchangeRates' | 'getHistoricalPrices' | 'getMultipleSpotPrices'
    >
  >;
  mockTokenApiClient: jest.Mocked<Pick<TokenApiClient, 'getTokensMetadata'>>;
  mockSnapClient: jest.Mocked<Pick<SnapClient, 'trackError'>>;
  mockCoreMessenger: { call: jest.Mock };
  mockResolveStage: jest.MockedFunction<
    (chainId: string) => Promise<MigrationStage>
  >;
}) => Promise<ReturnValue> | ReturnValue;

/**
 * Wraps tests for AssetsService by creating a fresh service with all mock
 * dependencies. The callback receives the service and all mocks for
 * test configuration.
 *
 * @param testFunction - The test body receiving the service and mocks.
 * @returns The return value of the callback.
 */
async function withAssetsService<ReturnValue>(
  testFunction: WithAssetsServiceCallback<ReturnValue>,
): Promise<ReturnValue> {
  const mockAssetsRepository: jest.Mocked<
    Pick<
      AssetsRepository,
      | 'getByAccountId'
      | 'getByAccountIdAndAssetType'
      | 'getByAccountIdAndAssetTypes'
      | 'saveMany'
    >
  > = {
    saveMany: jest.fn().mockResolvedValue(undefined),
    getByAccountId: jest.fn().mockResolvedValue([]),
    getByAccountIdAndAssetType: jest.fn().mockResolvedValue(null),
    getByAccountIdAndAssetTypes: jest.fn().mockResolvedValue([]),
  };

  const mockState: MockState = {
    getKey: jest.fn().mockResolvedValue({}),
    setKey: jest.fn().mockResolvedValue(undefined),
    setKeyWith: jest.fn().mockResolvedValue(undefined),
  };

  const mockTrongridApiClient: jest.Mocked<
    Pick<
      TrongridApiClient,
      'getAccountInfoByAddress' | 'getTrc20BalancesByAddress'
    >
  > = {
    getAccountInfoByAddress: jest.fn(),
    getTrc20BalancesByAddress: jest.fn(),
  };

  const mockTronHttpClient: jest.Mocked<
    Pick<TronHttpClient, 'getAccountResources' | 'getReward'>
  > = {
    getAccountResources: jest.fn(),
    getReward: jest.fn().mockResolvedValue(0),
  };

  const mockPriceApiClient: jest.Mocked<
    Pick<
      PriceApiClient,
      'getFiatExchangeRates' | 'getHistoricalPrices' | 'getMultipleSpotPrices'
    >
  > = {
    getFiatExchangeRates: jest.fn(),
    getHistoricalPrices: jest.fn(),
    getMultipleSpotPrices: jest.fn().mockResolvedValue({}),
  };

  const mockTokenApiClient: jest.Mocked<
    Pick<TokenApiClient, 'getTokensMetadata'>
  > = {
    getTokensMetadata: jest.fn().mockResolvedValue({}),
  };

  const mockSnapClient: jest.Mocked<Pick<SnapClient, 'trackError'>> = {
    trackError: jest.fn().mockResolvedValue(undefined),
  };

  const mockMessengerCall = jest.fn().mockResolvedValue(undefined);
  const mockCoreMessenger = {
    call: mockMessengerCall,
  };
  const mockResolveStage = jest
    .fn<Promise<MigrationStage>, [string]>()
    .mockResolvedValue(MigrationStage.Off);

  const assetsService = new AssetsService({
    logger: mockLogger,
    assetsRepository: mockAssetsRepository,
    state: mockState,
    trongridApiClient: mockTrongridApiClient,
    tronHttpClient: mockTronHttpClient,
    priceApiClient: mockPriceApiClient,
    tokenApiClient: mockTokenApiClient,
    snapClient: mockSnapClient,
    coreMessenger: mockCoreMessenger as CoreMessengerCaller,
    resolveStage: mockResolveStage,
  });

  return await testFunction({
    assetsService,
    mockAssetsRepository,
    mockState,
    mockTrongridApiClient,
    mockTronHttpClient,
    mockPriceApiClient,
    mockTokenApiClient,
    mockSnapClient,
    mockCoreMessenger,
    mockResolveStage,
  });
}

describe('AssetsService', () => {
  describe('isFiat', () => {
    it('identifies ISO 4217 asset IDs', () => {
      expect(AssetsService.isFiat('swift:0/iso4217:USD')).toBe(true);
      expect(AssetsService.isFiat(KnownCaip19Id.TrxMainnet)).toBe(false);
    });
  });

  describe('repository reads', () => {
    it('delegates account and asset queries to the repository', async () => {
      await withAssetsService(
        async ({ assetsService, mockAssetsRepository }) => {
          const asset: AssetEntity = {
            assetType: KnownCaip19Id.TrxMainnet,
            keyringAccountId: mockAccount.id,
            network: Network.Mainnet,
            symbol: 'TRX',
            decimals: 6,
            rawAmount: '1000000',
            uiAmount: '1',
            iconUrl: '',
          };

          mockAssetsRepository.getByAccountId.mockResolvedValue([asset]);
          mockAssetsRepository.getByAccountIdAndAssetTypes.mockResolvedValue([
            asset,
          ]);
          mockAssetsRepository.getByAccountIdAndAssetType.mockResolvedValue(
            asset,
          );

          expect(
            await assetsService.getAllAssetsByAccountId(mockAccount.id),
          ).toStrictEqual([asset]);
          expect(
            await assetsService.getAssetsByAccountId(mockAccount.id, [
              asset.assetType,
            ]),
          ).toStrictEqual([asset]);
          expect(
            await assetsService.getAssetByAccountId(
              mockAccount.id,
              asset.assetType,
            ),
          ).toStrictEqual(asset);
        },
      );
    });
  });

  describe('fetchAssetsAndBalancesForAccount', () => {
    describe('inactive account fallback', () => {
      it('falls back to TRC20 balance endpoint when account info fails (inactive account)', async () => {
        await withAssetsService(
          async ({
            assetsService,
            mockTrongridApiClient,
            mockTronHttpClient,
            mockPriceApiClient,
          }) => {
            mockTrongridApiClient.getAccountInfoByAddress.mockRejectedValue(
              new TrongridAccountNotFoundError(),
            );
            mockTronHttpClient.getAccountResources.mockResolvedValue(
              emptyAccountResources,
            );

            const trc20Balances = [
              { TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t: '24249143' },
            ];
            mockTrongridApiClient.getTrc20BalancesByAddress.mockResolvedValue(
              trc20Balances,
            );

            const trc20AssetId = `${String(Network.Mainnet)}/trc20:TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t`;
            mockPriceApiClient.getMultipleSpotPrices.mockResolvedValue(
              createSpotPrices({
                [trc20AssetId]: { id: trc20AssetId, price: 1.0 },
              }),
            );

            const assets = await assetsService.fetchAssetsAndBalancesForAccount(
              Network.Mainnet,
              mockAccount,
            );

            expect(
              mockTrongridApiClient.getTrc20BalancesByAddress,
            ).toHaveBeenCalledWith(Network.Mainnet, mockAccount.address);

            const trxAsset = assets.find(
              (asset: AssetEntity) =>
                asset.assetType === KnownCaip19Id.TrxMainnet,
            );
            expect(trxAsset).toBeDefined();
            expect(trxAsset?.rawAmount).toBe('0');

            const expectedTrc20AssetType = `${String(Network.Mainnet)}/trc20:TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t`;
            const trc20Asset = assets.find(
              (asset: AssetEntity) =>
                // eslint-disable-next-line @typescript-eslint/no-unsafe-enum-comparison
                asset.assetType === expectedTrc20AssetType,
            );
            expect(trc20Asset).toBeDefined();
            expect(trc20Asset?.rawAmount).toBe('24249143');
          },
        );
      });

      it('returns zero TRX and resources when fallback also returns empty', async () => {
        await withAssetsService(
          async ({
            assetsService,
            mockTrongridApiClient,
            mockTronHttpClient,
          }) => {
            mockTrongridApiClient.getAccountInfoByAddress.mockRejectedValue(
              new TrongridAccountNotFoundError(),
            );
            mockTronHttpClient.getAccountResources.mockResolvedValue(
              emptyAccountResources,
            );
            mockTrongridApiClient.getTrc20BalancesByAddress.mockResolvedValue(
              [],
            );

            const assets = await assetsService.fetchAssetsAndBalancesForAccount(
              Network.Mainnet,
              mockAccount,
            );

            expect(
              mockTrongridApiClient.getTrc20BalancesByAddress,
            ).toHaveBeenCalledWith(Network.Mainnet, mockAccount.address);

            const trxAsset = assets.find(
              (asset: AssetEntity) =>
                asset.assetType === KnownCaip19Id.TrxMainnet,
            );
            expect(trxAsset).toBeDefined();
            expect(trxAsset?.rawAmount).toBe('0');

            const bandwidthAsset = assets.find(
              (asset: AssetEntity) =>
                asset.assetType === KnownCaip19Id.BandwidthMainnet,
            );
            const energyAsset = assets.find(
              (asset: AssetEntity) =>
                asset.assetType === KnownCaip19Id.EnergyMainnet,
            );
            expect(bandwidthAsset).toBeDefined();
            expect(energyAsset).toBeDefined();
          },
        );
      });

      it('gracefully handles fallback endpoint failure', async () => {
        await withAssetsService(
          async ({
            assetsService,
            mockTrongridApiClient,
            mockTronHttpClient,
          }) => {
            mockTrongridApiClient.getAccountInfoByAddress.mockRejectedValue(
              new TrongridAccountNotFoundError(),
            );
            mockTronHttpClient.getAccountResources.mockResolvedValue(
              emptyAccountResources,
            );
            mockTrongridApiClient.getTrc20BalancesByAddress.mockRejectedValue(
              new Error('Network error'),
            );

            const assets = await assetsService.fetchAssetsAndBalancesForAccount(
              Network.Mainnet,
              mockAccount,
            );

            const trxAsset = assets.find(
              (asset: AssetEntity) =>
                asset.assetType === KnownCaip19Id.TrxMainnet,
            );
            expect(trxAsset).toBeDefined();
            expect(trxAsset?.rawAmount).toBe('0');
          },
        );
      });

      it('tracks fallback endpoint errors', async () => {
        await withAssetsService(
          async ({
            assetsService,
            mockSnapClient,
            mockTrongridApiClient,
            mockTronHttpClient,
          }) => {
            const error = new Error('Network error');

            mockTrongridApiClient.getAccountInfoByAddress.mockRejectedValue(
              new Error('Account not found or no data returned'),
            );
            mockTronHttpClient.getAccountResources.mockResolvedValue(
              emptyAccountResources,
            );
            mockTrongridApiClient.getTrc20BalancesByAddress.mockRejectedValue(
              error,
            );

            await assetsService.fetchAssetsAndBalancesForAccount(
              Network.Mainnet,
              mockAccount,
            );

            expect(mockSnapClient.trackError).toHaveBeenCalledWith(error);
          },
        );
      });

      it('filters out TRC20 tokens without price data from inactive account', async () => {
        await withAssetsService(
          async ({
            assetsService,
            mockTrongridApiClient,
            mockTronHttpClient,
            mockPriceApiClient,
          }) => {
            mockTrongridApiClient.getAccountInfoByAddress.mockRejectedValue(
              new TrongridAccountNotFoundError(),
            );
            mockTronHttpClient.getAccountResources.mockResolvedValue(
              emptyAccountResources,
            );

            const trc20BalancesWithSpam: Trc20Balance[] = [
              { TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t: '24249143' }, // USDT - has price
              { TSpamToken123456789: '1000000000' }, // Spam token - no price
            ];
            mockTrongridApiClient.getTrc20BalancesByAddress.mockResolvedValue(
              trc20BalancesWithSpam,
            );

            const usdtAssetId = `${String(Network.Mainnet)}/trc20:TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t`;
            mockPriceApiClient.getMultipleSpotPrices.mockResolvedValue(
              createSpotPrices({
                [usdtAssetId]: { id: usdtAssetId, price: 1.0 },
              }),
            );

            const assets = await assetsService.fetchAssetsAndBalancesForAccount(
              Network.Mainnet,
              mockAccount,
            );

            const usdtAssetType = `${String(Network.Mainnet)}/trc20:TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t`;
            const usdtAsset = assets.find(
              // eslint-disable-next-line @typescript-eslint/no-unsafe-enum-comparison
              (asset: AssetEntity) => asset.assetType === usdtAssetType,
            );
            expect(usdtAsset).toBeDefined();

            const spamAssetType = `${String(Network.Mainnet)}/trc20:TSpamToken123456789`;
            const spamAsset = assets.find(
              // eslint-disable-next-line @typescript-eslint/no-unsafe-enum-comparison
              (asset: AssetEntity) => asset.assetType === spamAssetType,
            );
            expect(spamAsset).toBeUndefined();
          },
        );
      });
    });

    describe('partial failure handling', () => {
      it('uses fallback when account info fails even if resources succeed (inactive account)', async () => {
        await withAssetsService(
          async ({
            assetsService,
            mockTrongridApiClient,
            mockTronHttpClient,
            mockPriceApiClient,
          }) => {
            mockTrongridApiClient.getAccountInfoByAddress.mockRejectedValue(
              new TrongridAccountNotFoundError(),
            );
            mockTronHttpClient.getAccountResources.mockResolvedValue({
              ...emptyAccountResources,
              freeNetLimit: 600,
              NetLimit: 0,
              EnergyLimit: 0,
            });

            const trc20Balances = [
              { TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t: '100000' },
            ];
            mockTrongridApiClient.getTrc20BalancesByAddress.mockResolvedValue(
              trc20Balances,
            );

            const trc20AssetId = `${String(Network.Mainnet)}/trc20:TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t`;
            mockPriceApiClient.getMultipleSpotPrices.mockResolvedValue(
              createSpotPrices({
                [trc20AssetId]: { id: trc20AssetId, price: 1.0 },
              }),
            );

            const assets = await assetsService.fetchAssetsAndBalancesForAccount(
              Network.Mainnet,
              mockAccount,
            );

            expect(
              mockTrongridApiClient.getTrc20BalancesByAddress,
            ).toHaveBeenCalledWith(Network.Mainnet, mockAccount.address);

            const trxAsset = assets.find(
              (asset: AssetEntity) =>
                asset.assetType === KnownCaip19Id.TrxMainnet,
            );
            expect(trxAsset).toBeDefined();
            expect(trxAsset?.rawAmount).toBe('0');

            const trc20Asset = assets.find(
              // eslint-disable-next-line @typescript-eslint/no-unsafe-enum-comparison
              (asset: AssetEntity) => asset.assetType === trc20AssetId,
            );
            expect(trc20Asset).toBeDefined();
            expect(trc20Asset?.rawAmount).toBe('100000');
          },
        );
      });

      it('continues with zero resources when only resources request fails', async () => {
        await withAssetsService(
          async ({
            assetsService,
            mockTrongridApiClient,
            mockTronHttpClient,
          }) => {
            mockTrongridApiClient.getAccountInfoByAddress.mockResolvedValue(
              createMockTronAccount({
                address: mockAccount.address,
                balance: 1000000,
                trc20: [],
              }),
            );
            mockTronHttpClient.getAccountResources.mockRejectedValue(
              new Error('Resources endpoint unavailable'),
            );

            const assets = await assetsService.fetchAssetsAndBalancesForAccount(
              Network.Mainnet,
              mockAccount,
            );

            const trxAsset = assets.find(
              (asset: AssetEntity) =>
                asset.assetType === KnownCaip19Id.TrxMainnet,
            );
            expect(trxAsset).toBeDefined();
            expect(trxAsset?.rawAmount).toBe('1000000');

            const bandwidthAsset = assets.find(
              (asset: AssetEntity) =>
                asset.assetType === KnownCaip19Id.BandwidthMainnet,
            );
            expect(bandwidthAsset).toBeDefined();
            expect(bandwidthAsset?.rawAmount).toBe('0');
          },
        );
      });

      it('tracks spot price errors', async () => {
        await withAssetsService(
          async ({
            assetsService,
            mockSnapClient,
            mockTrongridApiClient,
            mockTronHttpClient,
            mockPriceApiClient,
          }) => {
            const error = new Error('Spot price endpoint unavailable');

            mockTrongridApiClient.getAccountInfoByAddress.mockResolvedValue(
              createMockTronAccount({
                address: mockAccount.address,
                balance: 1000000,
              }),
            );
            mockTronHttpClient.getAccountResources.mockResolvedValue(
              emptyAccountResources,
            );
            mockPriceApiClient.getMultipleSpotPrices.mockRejectedValue(error);

            await assetsService.fetchAssetsAndBalancesForAccount(
              Network.Mainnet,
              mockAccount,
            );

            expect(mockSnapClient.trackError).toHaveBeenCalledWith(error);
          },
        );
      });
    });

    describe('bandwidth', () => {
      it('returns 0 when account has no resources', async () => {
        await withAssetsService(
          async ({
            assetsService,
            mockTrongridApiClient,
            mockTronHttpClient,
          }) => {
            mockTrongridApiClient.getAccountInfoByAddress.mockResolvedValue(
              minimalTronAccount,
            );
            mockTronHttpClient.getAccountResources.mockResolvedValue({});

            const assets = await assetsService.fetchAssetsAndBalancesForAccount(
              Network.Mainnet,
              mockAccount,
            );

            expect(
              findAsset(assets, KnownCaip19Id.BandwidthMainnet)?.rawAmount,
            ).toBe('0');
          },
        );
      });

      it('returns remaining free bandwidth when no staking', async () => {
        await withAssetsService(
          async ({
            assetsService,
            mockTrongridApiClient,
            mockTronHttpClient,
          }) => {
            mockTrongridApiClient.getAccountInfoByAddress.mockResolvedValue(
              minimalTronAccount,
            );
            mockTronHttpClient.getAccountResources.mockResolvedValue(
              getMockAccountResources({ freeNetUsed: 200 }),
            );

            const assets = await assetsService.fetchAssetsAndBalancesForAccount(
              Network.Mainnet,
              mockAccount,
            );

            expect(
              findAsset(assets, KnownCaip19Id.BandwidthMainnet)?.rawAmount,
            ).toBe('400');
          },
        );
      });

      it('returns combined remaining free + staked bandwidth', async () => {
        await withAssetsService(
          async ({
            assetsService,
            mockTrongridApiClient,
            mockTronHttpClient,
          }) => {
            mockTrongridApiClient.getAccountInfoByAddress.mockResolvedValue(
              minimalTronAccount,
            );
            mockTronHttpClient.getAccountResources.mockResolvedValue(
              getMockAccountResources({ freeNetUsed: 326, NetLimit: 16 }),
            );

            const assets = await assetsService.fetchAssetsAndBalancesForAccount(
              Network.Mainnet,
              mockAccount,
            );

            expect(
              findAsset(assets, KnownCaip19Id.BandwidthMainnet)?.rawAmount,
            ).toBe('290');
          },
        );
      });

      it('clamps to 0 when used exceeds maximum', async () => {
        await withAssetsService(
          async ({
            assetsService,
            mockTrongridApiClient,
            mockTronHttpClient,
          }) => {
            mockTrongridApiClient.getAccountInfoByAddress.mockResolvedValue(
              minimalTronAccount,
            );
            mockTronHttpClient.getAccountResources.mockResolvedValue(
              getMockAccountResources({
                freeNetUsed: 600,
                NetUsed: 50,
                NetLimit: 16,
              }),
            );

            const assets = await assetsService.fetchAssetsAndBalancesForAccount(
              Network.Mainnet,
              mockAccount,
            );

            expect(
              findAsset(assets, KnownCaip19Id.BandwidthMainnet)?.rawAmount,
            ).toBe('0');
          },
        );
      });
    });

    describe('maximum bandwidth', () => {
      it('returns 0 when account has no resources', async () => {
        await withAssetsService(
          async ({
            assetsService,
            mockTrongridApiClient,
            mockTronHttpClient,
          }) => {
            mockTrongridApiClient.getAccountInfoByAddress.mockResolvedValue(
              minimalTronAccount,
            );
            mockTronHttpClient.getAccountResources.mockResolvedValue({});

            const assets = await assetsService.fetchAssetsAndBalancesForAccount(
              Network.Mainnet,
              mockAccount,
            );

            expect(
              findAsset(assets, KnownCaip19Id.MaximumBandwidthMainnet)
                ?.rawAmount,
            ).toBe('0');
          },
        );
      });

      it('returns only free bandwidth limit when no staking', async () => {
        await withAssetsService(
          async ({
            assetsService,
            mockTrongridApiClient,
            mockTronHttpClient,
          }) => {
            mockTrongridApiClient.getAccountInfoByAddress.mockResolvedValue(
              minimalTronAccount,
            );
            mockTronHttpClient.getAccountResources.mockResolvedValue(
              getMockAccountResources({}),
            );

            const assets = await assetsService.fetchAssetsAndBalancesForAccount(
              Network.Mainnet,
              mockAccount,
            );

            expect(
              findAsset(assets, KnownCaip19Id.MaximumBandwidthMainnet)
                ?.rawAmount,
            ).toBe('600');
          },
        );
      });

      it('returns free + staked bandwidth limit', async () => {
        await withAssetsService(
          async ({
            assetsService,
            mockTrongridApiClient,
            mockTronHttpClient,
          }) => {
            mockTrongridApiClient.getAccountInfoByAddress.mockResolvedValue(
              minimalTronAccount,
            );
            mockTronHttpClient.getAccountResources.mockResolvedValue(
              getMockAccountResources({ NetLimit: 48 }),
            );

            const assets = await assetsService.fetchAssetsAndBalancesForAccount(
              Network.Mainnet,
              mockAccount,
            );

            expect(
              findAsset(assets, KnownCaip19Id.MaximumBandwidthMainnet)
                ?.rawAmount,
            ).toBe('648');
          },
        );
      });
    });

    /* eslint-disable @typescript-eslint/naming-convention */
    describe('TRX ready for withdrawal', () => {
      it('returns zero balance when account has no unfrozenV2 data', async () => {
        await withAssetsService(
          async ({
            assetsService,
            mockTrongridApiClient,
            mockTronHttpClient,
          }) => {
            mockTrongridApiClient.getAccountInfoByAddress.mockResolvedValue(
              createMockTronAccount({
                address: mockAccount.address,
                unfrozenV2: [],
              }),
            );
            mockTronHttpClient.getAccountResources.mockResolvedValue({});

            const assets = await assetsService.fetchAssetsAndBalancesForAccount(
              Network.Mainnet,
              mockAccount,
            );

            const readyForWithdrawalAsset = findAsset(
              assets,
              KnownCaip19Id.TrxReadyForWithdrawalMainnet,
            );
            expect(readyForWithdrawalAsset).toBeDefined();
            expect(readyForWithdrawalAsset?.rawAmount).toBe('0');
          },
        );
      });

      it('returns ready for withdrawal amount when unfrozenV2 has expired entries', async () => {
        await withAssetsService(
          async ({
            assetsService,
            mockTrongridApiClient,
            mockTronHttpClient,
          }) => {
            const pastTime = Date.now() - 1000;
            mockTrongridApiClient.getAccountInfoByAddress.mockResolvedValue(
              createMockTronAccount({
                address: mockAccount.address,
                unfrozenV2: [
                  { unfreeze_amount: 1000000, unfreeze_expire_time: pastTime },
                ],
              }),
            );
            mockTronHttpClient.getAccountResources.mockResolvedValue({});

            const assets = await assetsService.fetchAssetsAndBalancesForAccount(
              Network.Mainnet,
              mockAccount,
            );

            const readyForWithdrawalAsset = findAsset(
              assets,
              KnownCaip19Id.TrxReadyForWithdrawalMainnet,
            );
            expect(readyForWithdrawalAsset).toBeDefined();
            expect(readyForWithdrawalAsset?.rawAmount).toBe('1000000');
          },
        );
      });

      it('returns zero balance when unfrozenV2 has not expired', async () => {
        await withAssetsService(
          async ({
            assetsService,
            mockTrongridApiClient,
            mockTronHttpClient,
          }) => {
            const futureTime = Date.now() + 1000000;
            mockTrongridApiClient.getAccountInfoByAddress.mockResolvedValue(
              createMockTronAccount({
                address: mockAccount.address,
                unfrozenV2: [
                  {
                    unfreeze_amount: 1000000,
                    unfreeze_expire_time: futureTime,
                  },
                ],
              }),
            );
            mockTronHttpClient.getAccountResources.mockResolvedValue({});

            const assets = await assetsService.fetchAssetsAndBalancesForAccount(
              Network.Mainnet,
              mockAccount,
            );

            const readyForWithdrawalAsset = findAsset(
              assets,
              KnownCaip19Id.TrxReadyForWithdrawalMainnet,
            );
            expect(readyForWithdrawalAsset).toBeDefined();
            expect(readyForWithdrawalAsset?.rawAmount).toBe('0');
          },
        );
      });

      it('sums multiple expired unfrozen entries', async () => {
        await withAssetsService(
          async ({
            assetsService,
            mockTrongridApiClient,
            mockTronHttpClient,
          }) => {
            const pastTime1 = Date.now() - 1000;
            const pastTime2 = Date.now() - 2000;
            mockTrongridApiClient.getAccountInfoByAddress.mockResolvedValue(
              createMockTronAccount({
                address: mockAccount.address,
                unfrozenV2: [
                  { unfreeze_amount: 1000000, unfreeze_expire_time: pastTime1 },
                  { unfreeze_amount: 2000000, unfreeze_expire_time: pastTime2 },
                ],
              }),
            );
            mockTronHttpClient.getAccountResources.mockResolvedValue({});

            const assets = await assetsService.fetchAssetsAndBalancesForAccount(
              Network.Mainnet,
              mockAccount,
            );

            const readyForWithdrawalAsset = findAsset(
              assets,
              KnownCaip19Id.TrxReadyForWithdrawalMainnet,
            );
            expect(readyForWithdrawalAsset).toBeDefined();
            expect(readyForWithdrawalAsset?.rawAmount).toBe('3000000');
          },
        );
      });

      it('only includes expired entries when mixed with non-expired', async () => {
        await withAssetsService(
          async ({
            assetsService,
            mockTrongridApiClient,
            mockTronHttpClient,
          }) => {
            const pastTime = Date.now() - 1000;
            const futureTime = Date.now() + 1000000;
            mockTrongridApiClient.getAccountInfoByAddress.mockResolvedValue(
              createMockTronAccount({
                address: mockAccount.address,
                unfrozenV2: [
                  { unfreeze_amount: 1000000, unfreeze_expire_time: pastTime },
                  {
                    unfreeze_amount: 5000000,
                    unfreeze_expire_time: futureTime,
                  },
                ],
              }),
            );
            mockTronHttpClient.getAccountResources.mockResolvedValue({});

            const assets = await assetsService.fetchAssetsAndBalancesForAccount(
              Network.Mainnet,
              mockAccount,
            );

            const readyForWithdrawalAsset = findAsset(
              assets,
              KnownCaip19Id.TrxReadyForWithdrawalMainnet,
            );
            expect(readyForWithdrawalAsset).toBeDefined();
            expect(readyForWithdrawalAsset?.rawAmount).toBe('1000000');
          },
        );
      });
    });
    /* eslint-enable @typescript-eslint/naming-convention */

    /* eslint-disable @typescript-eslint/naming-convention */
    describe('TRX in lock period', () => {
      it('returns zero balance when account has no unfrozenV2 data', async () => {
        await withAssetsService(
          async ({
            assetsService,
            mockTrongridApiClient,
            mockTronHttpClient,
          }) => {
            mockTrongridApiClient.getAccountInfoByAddress.mockResolvedValue(
              createMockTronAccount({
                address: mockAccount.address,
                unfrozenV2: [],
              }),
            );
            mockTronHttpClient.getAccountResources.mockResolvedValue({});

            const assets = await assetsService.fetchAssetsAndBalancesForAccount(
              Network.Mainnet,
              mockAccount,
            );

            const inLockPeriodAsset = findAsset(
              assets,
              KnownCaip19Id.TrxInLockPeriodMainnet,
            );
            expect(inLockPeriodAsset).toBeDefined();
            expect(inLockPeriodAsset?.rawAmount).toBe('0');
          },
        );
      });

      it('returns in lock period amount when unfrozenV2 has future entries', async () => {
        await withAssetsService(
          async ({
            assetsService,
            mockTrongridApiClient,
            mockTronHttpClient,
          }) => {
            const futureTime = Date.now() + 1000000;
            mockTrongridApiClient.getAccountInfoByAddress.mockResolvedValue(
              createMockTronAccount({
                address: mockAccount.address,
                unfrozenV2: [
                  {
                    unfreeze_amount: 1000000,
                    unfreeze_expire_time: futureTime,
                  },
                ],
              }),
            );
            mockTronHttpClient.getAccountResources.mockResolvedValue({});

            const assets = await assetsService.fetchAssetsAndBalancesForAccount(
              Network.Mainnet,
              mockAccount,
            );

            const inLockPeriodAsset = findAsset(
              assets,
              KnownCaip19Id.TrxInLockPeriodMainnet,
            );
            expect(inLockPeriodAsset).toBeDefined();
            expect(inLockPeriodAsset?.rawAmount).toBe('1000000');
          },
        );
      });

      it('returns zero balance when unfrozenV2 has already expired', async () => {
        await withAssetsService(
          async ({
            assetsService,
            mockTrongridApiClient,
            mockTronHttpClient,
          }) => {
            const pastTime = Date.now() - 1000;
            mockTrongridApiClient.getAccountInfoByAddress.mockResolvedValue(
              createMockTronAccount({
                address: mockAccount.address,
                unfrozenV2: [
                  {
                    unfreeze_amount: 1000000,
                    unfreeze_expire_time: pastTime,
                  },
                ],
              }),
            );
            mockTronHttpClient.getAccountResources.mockResolvedValue({});

            const assets = await assetsService.fetchAssetsAndBalancesForAccount(
              Network.Mainnet,
              mockAccount,
            );

            const inLockPeriodAsset = findAsset(
              assets,
              KnownCaip19Id.TrxInLockPeriodMainnet,
            );
            expect(inLockPeriodAsset).toBeDefined();
            expect(inLockPeriodAsset?.rawAmount).toBe('0');
          },
        );
      });

      it('sums multiple non-expired unfrozen entries', async () => {
        await withAssetsService(
          async ({
            assetsService,
            mockTrongridApiClient,
            mockTronHttpClient,
          }) => {
            const futureTime1 = Date.now() + 1000000;
            const futureTime2 = Date.now() + 2000000;
            mockTrongridApiClient.getAccountInfoByAddress.mockResolvedValue(
              createMockTronAccount({
                address: mockAccount.address,
                unfrozenV2: [
                  {
                    unfreeze_amount: 1000000,
                    unfreeze_expire_time: futureTime1,
                  },
                  {
                    unfreeze_amount: 2000000,
                    unfreeze_expire_time: futureTime2,
                  },
                ],
              }),
            );
            mockTronHttpClient.getAccountResources.mockResolvedValue({});

            const assets = await assetsService.fetchAssetsAndBalancesForAccount(
              Network.Mainnet,
              mockAccount,
            );

            const inLockPeriodAsset = findAsset(
              assets,
              KnownCaip19Id.TrxInLockPeriodMainnet,
            );
            expect(inLockPeriodAsset).toBeDefined();
            expect(inLockPeriodAsset?.rawAmount).toBe('3000000');
          },
        );
      });

      it('only includes non-expired entries when mixed with expired', async () => {
        await withAssetsService(
          async ({
            assetsService,
            mockTrongridApiClient,
            mockTronHttpClient,
          }) => {
            const pastTime = Date.now() - 1000;
            const futureTime = Date.now() + 1000000;
            mockTrongridApiClient.getAccountInfoByAddress.mockResolvedValue(
              createMockTronAccount({
                address: mockAccount.address,
                unfrozenV2: [
                  { unfreeze_amount: 1000000, unfreeze_expire_time: pastTime },
                  {
                    unfreeze_amount: 5000000,
                    unfreeze_expire_time: futureTime,
                  },
                ],
              }),
            );
            mockTronHttpClient.getAccountResources.mockResolvedValue({});

            const assets = await assetsService.fetchAssetsAndBalancesForAccount(
              Network.Mainnet,
              mockAccount,
            );

            const inLockPeriodAsset = findAsset(
              assets,
              KnownCaip19Id.TrxInLockPeriodMainnet,
            );
            expect(inLockPeriodAsset).toBeDefined();
            expect(inLockPeriodAsset?.rawAmount).toBe('5000000');
          },
        );
      });

      it('returns zero balance for inactive accounts', async () => {
        await withAssetsService(
          async ({
            assetsService,
            mockTrongridApiClient,
            mockTronHttpClient,
          }) => {
            mockTrongridApiClient.getAccountInfoByAddress.mockRejectedValue(
              new Error('account not found'),
            );
            mockTrongridApiClient.getTrc20BalancesByAddress.mockResolvedValue(
              [],
            );
            mockTronHttpClient.getAccountResources.mockResolvedValue({});

            const assets = await assetsService.fetchAssetsAndBalancesForAccount(
              Network.Mainnet,
              mockAccount,
            );

            const inLockPeriodAsset = findAsset(
              assets,
              KnownCaip19Id.TrxInLockPeriodMainnet,
            );
            expect(inLockPeriodAsset).toBeDefined();
            expect(inLockPeriodAsset?.rawAmount).toBe('0');
          },
        );
      });
    });
    /* eslint-enable @typescript-eslint/naming-convention */

    describe('energy', () => {
      it('returns 0 when account has no resources', async () => {
        await withAssetsService(
          async ({
            assetsService,
            mockTrongridApiClient,
            mockTronHttpClient,
          }) => {
            mockTrongridApiClient.getAccountInfoByAddress.mockResolvedValue(
              minimalTronAccount,
            );
            mockTronHttpClient.getAccountResources.mockResolvedValue({});

            const assets = await assetsService.fetchAssetsAndBalancesForAccount(
              Network.Mainnet,
              mockAccount,
            );

            expect(
              findAsset(assets, KnownCaip19Id.EnergyMainnet)?.rawAmount,
            ).toBe('0');
          },
        );
      });

      it('returns full energy when none consumed', async () => {
        await withAssetsService(
          async ({
            assetsService,
            mockTrongridApiClient,
            mockTronHttpClient,
          }) => {
            mockTrongridApiClient.getAccountInfoByAddress.mockResolvedValue(
              minimalTronAccount,
            );
            mockTronHttpClient.getAccountResources.mockResolvedValue(
              getMockAccountResources({ EnergyLimit: 329 }),
            );

            const assets = await assetsService.fetchAssetsAndBalancesForAccount(
              Network.Mainnet,
              mockAccount,
            );

            expect(
              findAsset(assets, KnownCaip19Id.EnergyMainnet)?.rawAmount,
            ).toBe('329');
          },
        );
      });

      it('returns remaining energy after partial consumption', async () => {
        await withAssetsService(
          async ({
            assetsService,
            mockTrongridApiClient,
            mockTronHttpClient,
          }) => {
            mockTrongridApiClient.getAccountInfoByAddress.mockResolvedValue(
              minimalTronAccount,
            );
            mockTronHttpClient.getAccountResources.mockResolvedValue(
              getMockAccountResources({ EnergyLimit: 5000, EnergyUsed: 4383 }),
            );

            const assets = await assetsService.fetchAssetsAndBalancesForAccount(
              Network.Mainnet,
              mockAccount,
            );

            expect(
              findAsset(assets, KnownCaip19Id.EnergyMainnet)?.rawAmount,
            ).toBe('617');
          },
        );
      });

      it('clamps to 0 when EnergyUsed exceeds EnergyLimit from leasing', async () => {
        await withAssetsService(
          async ({
            assetsService,
            mockTrongridApiClient,
            mockTronHttpClient,
          }) => {
            mockTrongridApiClient.getAccountInfoByAddress.mockResolvedValue(
              minimalTronAccount,
            );
            mockTronHttpClient.getAccountResources.mockResolvedValue(
              getMockAccountResources({ EnergyLimit: 46, EnergyUsed: 6511 }),
            );

            const assets = await assetsService.fetchAssetsAndBalancesForAccount(
              Network.Mainnet,
              mockAccount,
            );

            expect(
              findAsset(assets, KnownCaip19Id.EnergyMainnet)?.rawAmount,
            ).toBe('0');
          },
        );
      });
    });

    describe('maximum energy', () => {
      it('returns 0 when account has no resources', async () => {
        await withAssetsService(
          async ({
            assetsService,
            mockTrongridApiClient,
            mockTronHttpClient,
          }) => {
            mockTrongridApiClient.getAccountInfoByAddress.mockResolvedValue(
              minimalTronAccount,
            );
            mockTronHttpClient.getAccountResources.mockResolvedValue({});

            const assets = await assetsService.fetchAssetsAndBalancesForAccount(
              Network.Mainnet,
              mockAccount,
            );

            expect(
              findAsset(assets, KnownCaip19Id.MaximumEnergyMainnet)?.rawAmount,
            ).toBe('0');
          },
        );
      });

      it('returns EnergyLimit from staking', async () => {
        await withAssetsService(
          async ({
            assetsService,
            mockTrongridApiClient,
            mockTronHttpClient,
          }) => {
            mockTrongridApiClient.getAccountInfoByAddress.mockResolvedValue(
              minimalTronAccount,
            );
            mockTronHttpClient.getAccountResources.mockResolvedValue(
              getMockAccountResources({ EnergyLimit: 329 }),
            );

            const assets = await assetsService.fetchAssetsAndBalancesForAccount(
              Network.Mainnet,
              mockAccount,
            );

            expect(
              findAsset(assets, KnownCaip19Id.MaximumEnergyMainnet)?.rawAmount,
            ).toBe('329');
          },
        );
      });
    });

    describe('staking rewards', () => {
      it('returns 0 when account has no staking rewards', async () => {
        await withAssetsService(
          async ({
            assetsService,
            mockTrongridApiClient,
            mockTronHttpClient,
          }) => {
            mockTrongridApiClient.getAccountInfoByAddress.mockResolvedValue(
              minimalTronAccount,
            );
            mockTronHttpClient.getAccountResources.mockResolvedValue({});
            mockTronHttpClient.getReward.mockResolvedValue(0);

            const assets = await assetsService.fetchAssetsAndBalancesForAccount(
              Network.Mainnet,
              mockAccount,
            );

            expect(
              findAsset(assets, KnownCaip19Id.TrxStakingRewardsMainnet)
                ?.rawAmount,
            ).toBe('0');
          },
        );
      });

      it('returns staking rewards when account has unclaimed rewards', async () => {
        await withAssetsService(
          async ({
            assetsService,
            mockTrongridApiClient,
            mockTronHttpClient,
          }) => {
            mockTrongridApiClient.getAccountInfoByAddress.mockResolvedValue(
              minimalTronAccount,
            );
            mockTronHttpClient.getAccountResources.mockResolvedValue({});
            mockTronHttpClient.getReward.mockResolvedValue(5000000);

            const assets = await assetsService.fetchAssetsAndBalancesForAccount(
              Network.Mainnet,
              mockAccount,
            );

            const stakingRewardsAsset = findAsset(
              assets,
              KnownCaip19Id.TrxStakingRewardsMainnet,
            );
            expect(stakingRewardsAsset?.rawAmount).toBe('5000000');
            expect(stakingRewardsAsset?.uiAmount).toBe('5');
            expect(stakingRewardsAsset?.symbol).toBe('trx-staking-rewards');
          },
        );
      });

      it('gracefully handles staking rewards API failure', async () => {
        await withAssetsService(
          async ({
            assetsService,
            mockTrongridApiClient,
            mockTronHttpClient,
          }) => {
            mockTrongridApiClient.getAccountInfoByAddress.mockResolvedValue(
              minimalTronAccount,
            );
            mockTronHttpClient.getAccountResources.mockResolvedValue({});
            mockTronHttpClient.getReward.mockRejectedValue(
              new Error('API Error'),
            );

            const assets = await assetsService.fetchAssetsAndBalancesForAccount(
              Network.Mainnet,
              mockAccount,
            );

            expect(
              findAsset(assets, KnownCaip19Id.TrxStakingRewardsMainnet)
                ?.rawAmount,
            ).toBe('0');
          },
        );
      });
    });

    it('fetches only special assets at the controller-only stage', async () => {
      await withAssetsService(
        async ({
          assetsService,
          mockResolveStage,
          mockTrongridApiClient,
          mockTronHttpClient,
          mockPriceApiClient,
          mockTokenApiClient,
        }) => {
          mockResolveStage.mockResolvedValue(
            MigrationStage.ReadAssetsControllerOnly,
          );
          mockTrongridApiClient.getAccountInfoByAddress.mockResolvedValue(
            createMockTronAccount({
              address: mockAccount.address,
              balance: 1_000_000,
              trc20: [{ TToken: '100' }],
            }),
          );
          mockTronHttpClient.getAccountResources.mockResolvedValue(
            getMockAccountResources({
              freeNetLimit: 1000,
              EnergyLimit: 2000,
            }),
          );
          mockTronHttpClient.getReward.mockResolvedValue(300);

          const assets = await assetsService.fetchAssetsAndBalancesForAccount(
            Network.Mainnet,
            mockAccount,
          );

          expect(assets).toHaveLength(9);
          expect(
            assets.every((asset: AssetEntity) =>
              SPECIAL_ASSETS.includes(asset.assetType),
            ),
          ).toBe(true);
          expect(
            mockTrongridApiClient.getTrc20BalancesByAddress,
          ).not.toHaveBeenCalled();
          expect(mockTokenApiClient.getTokensMetadata).not.toHaveBeenCalled();
          expect(
            mockPriceApiClient.getMultipleSpotPrices,
          ).not.toHaveBeenCalled();
        },
      );
    });
  });

  describe('getHistoricalPrice', () => {
    it('tracks historical price errors', async () => {
      await withAssetsService(
        async ({ assetsService, mockSnapClient, mockPriceApiClient }) => {
          const error = new Error('Price error');

          mockPriceApiClient.getHistoricalPrices.mockRejectedValue(error);

          await assetsService.getHistoricalPrice(
            KnownCaip19Id.TrxMainnet,
            'tron:728126428/slip44:usd',
          );

          expect(mockSnapClient.trackError).toHaveBeenCalledWith(error);
        },
      );
    });
  });

  describe('getAsset', () => {
    const accountId = mockAccount.id;
    const assetId = KnownCaip19Id.TrxMainnet;
    const snapAsset: AssetEntity = {
      assetType: assetId,
      keyringAccountId: accountId,
      network: Network.Mainnet,
      symbol: 'TRX',
      decimals: 6,
      rawAmount: '500000',
      uiAmount: '0.5',
      iconUrl: '',
    };
    const controllerAsset: AssetEntity = {
      ...snapAsset,
      rawAmount: '1000000',
      uiAmount: '1',
      iconUrl: TokenMetadata[KnownCaip19Id.TrxMainnet].iconUrl ?? '',
    };

    it('reads from Snap state at stage Off', async () => {
      await withAssetsService(
        async ({
          assetsService,
          mockAssetsRepository,
          mockCoreMessenger,
          mockResolveStage,
        }) => {
          mockResolveStage.mockResolvedValue(MigrationStage.Off);
          mockAssetsRepository.getByAccountIdAndAssetType.mockResolvedValue(
            snapAsset,
          );

          const asset = await assetsService.getAsset(accountId, assetId);

          expect(asset).toStrictEqual(snapAsset);
          expect(mockCoreMessenger.call).not.toHaveBeenCalled();
        },
      );
    });

    it('falls back to Snap state at stage ReadAssetsControllerWithFallback', async () => {
      await withAssetsService(
        async ({
          assetsService,
          mockAssetsRepository,
          mockCoreMessenger,
          mockResolveStage,
        }) => {
          mockResolveStage.mockResolvedValue(
            MigrationStage.ReadAssetsControllerWithFallback,
          );
          mockCoreMessenger.call.mockResolvedValue(undefined);
          mockAssetsRepository.getByAccountIdAndAssetType.mockResolvedValue(
            snapAsset,
          );

          const asset = await assetsService.getAsset(accountId, assetId);

          expect(mockCoreMessenger.call).toHaveBeenCalledWith(
            'AssetsController:getAsset',
            accountId,
            assetId,
          );
          expect(asset).toStrictEqual(snapAsset);
          expect(mockLogger.info).toHaveBeenCalledWith(
            expect.anything(),
            expect.stringContaining('Assets controller asset missing'),
            expect.anything(),
          );
        },
      );
    });

    it('prefers controller data at stage ReadAssetsControllerWithFallback', async () => {
      await withAssetsService(
        async ({
          assetsService,
          mockAssetsRepository,
          mockCoreMessenger,
          mockResolveStage,
        }) => {
          mockResolveStage.mockResolvedValue(
            MigrationStage.ReadAssetsControllerWithFallback,
          );
          mockCoreMessenger.call.mockResolvedValue(
            buildControllerAsset(assetId, controllerAsset.rawAmount, {
              symbol: controllerAsset.symbol,
              name: 'Tron',
              decimals: controllerAsset.decimals,
            }),
          );
          mockAssetsRepository.getByAccountIdAndAssetType.mockResolvedValue(
            snapAsset,
          );

          const asset = await assetsService.getAsset(accountId, assetId);

          expect(asset).toStrictEqual(controllerAsset);
          expect(
            mockAssetsRepository.getByAccountIdAndAssetType,
          ).not.toHaveBeenCalled();
        },
      );
    });

    it('throws when controller asset is missing at stage ReadAssetsControllerWithoutFallback', async () => {
      await withAssetsService(
        async ({ assetsService, mockCoreMessenger, mockResolveStage }) => {
          mockResolveStage.mockResolvedValue(
            MigrationStage.ReadAssetsControllerWithoutFallback,
          );
          mockCoreMessenger.call.mockResolvedValue(undefined);

          await expect(
            assetsService.getAsset(accountId, assetId),
          ).rejects.toThrow(`Asset not found in controller: ${assetId}`);
          expect(mockLogger.error).toHaveBeenCalledWith(
            expect.anything(),
            expect.stringContaining('without fallback'),
            expect.anything(),
          );
        },
      );
    });

    it('reads controller data at stage ReadAssetsControllerWithoutFallback', async () => {
      await withAssetsService(
        async ({ assetsService, mockCoreMessenger, mockResolveStage }) => {
          mockResolveStage.mockResolvedValue(
            MigrationStage.ReadAssetsControllerWithoutFallback,
          );
          mockCoreMessenger.call.mockResolvedValue(
            buildControllerAsset(assetId, controllerAsset.rawAmount, {
              symbol: controllerAsset.symbol,
              name: 'Tron',
              decimals: controllerAsset.decimals,
            }),
          );

          expect(
            await assetsService.getAsset(accountId, assetId),
          ).toStrictEqual(controllerAsset);
        },
      );
    });

    it('reads controller only at stage ReadAssetsControllerOnly', async () => {
      await withAssetsService(
        async ({
          assetsService,
          mockAssetsRepository,
          mockCoreMessenger,
          mockResolveStage,
        }) => {
          mockResolveStage.mockResolvedValue(
            MigrationStage.ReadAssetsControllerOnly,
          );
          mockCoreMessenger.call.mockResolvedValue(
            buildControllerAsset(assetId, controllerAsset.rawAmount, {
              symbol: controllerAsset.symbol,
              name: 'Tron',
              decimals: controllerAsset.decimals,
            }),
          );

          const asset = await assetsService.getAsset(accountId, assetId);

          expect(asset).toStrictEqual(controllerAsset);
          expect(
            mockAssetsRepository.getByAccountIdAndAssetType,
          ).not.toHaveBeenCalled();
        },
      );
    });

    it('always reads special assets from Snap state', async () => {
      await withAssetsService(
        async ({
          assetsService,
          mockAssetsRepository,
          mockCoreMessenger,
          mockResolveStage,
        }) => {
          const specialAsset: AssetEntity = {
            ...snapAsset,
            assetType: KnownCaip19Id.EnergyMainnet,
            symbol: 'ENERGY',
          } as AssetEntity;
          mockResolveStage.mockResolvedValue(
            MigrationStage.ReadAssetsControllerOnly,
          );
          mockAssetsRepository.getByAccountIdAndAssetType.mockResolvedValue(
            specialAsset,
          );

          expect(
            await assetsService.getAsset(
              accountId,
              KnownCaip19Id.EnergyMainnet,
            ),
          ).toStrictEqual(specialAsset);
          expect(mockResolveStage).not.toHaveBeenCalled();
          expect(mockCoreMessenger.call).not.toHaveBeenCalled();
        },
      );
    });

    it('returns assets in order from getAssets', async () => {
      await withAssetsService(
        async ({ assetsService, mockAssetsRepository }) => {
          const bandwidthId = KnownCaip19Id.BandwidthMainnet;
          const energyId = KnownCaip19Id.EnergyMainnet;
          const bandwidthAsset: AssetEntity = {
            ...snapAsset,
            assetType: bandwidthId,
            symbol: 'BANDWIDTH',
          };

          mockAssetsRepository.getByAccountIdAndAssetType
            .mockResolvedValueOnce(bandwidthAsset)
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce(snapAsset);

          const assets = await assetsService.getAssets(accountId, [
            assetId,
            bandwidthId,
            energyId,
          ]);

          expect(assets).toHaveLength(3);
          expect(assets[0]?.assetType).toBe(assetId);
          expect(assets[1]?.assetType).toBe(bandwidthId);
          expect(assets[2]).toBeNull();
        },
      );
    });
  });

  describe('getKeyringAssetsByAccountId', () => {
    it('returns only special assets after migration starts', async () => {
      await withAssetsService(
        async ({ assetsService, mockAssetsRepository, mockResolveStage }) => {
          const regularAsset: AssetEntity = {
            assetType: KnownCaip19Id.TrxMainnet,
            keyringAccountId: mockAccount.id,
            network: Network.Mainnet,
            symbol: 'TRX',
            decimals: 6,
            rawAmount: '1000000',
            uiAmount: '1',
            iconUrl: '',
          };
          const specialAsset: AssetEntity = {
            ...regularAsset,
            assetType: KnownCaip19Id.EnergyMainnet,
            symbol: 'ENERGY',
          };
          mockResolveStage.mockResolvedValue(
            MigrationStage.ReadAssetsControllerWithFallback,
          );
          mockAssetsRepository.getByAccountId.mockResolvedValue([
            regularAsset,
            specialAsset,
          ]);

          expect(
            await assetsService.getKeyringAssetsByAccountId(mockAccount.id),
          ).toStrictEqual([specialAsset]);
        },
      );
    });

    it('returns all assets while migration is off', async () => {
      await withAssetsService(
        async ({ assetsService, mockAssetsRepository, mockResolveStage }) => {
          const assets: AssetEntity[] = [
            {
              assetType: KnownCaip19Id.TrxMainnet,
              keyringAccountId: mockAccount.id,
              network: Network.Mainnet,
              symbol: 'TRX',
              decimals: 6,
              rawAmount: '1000000',
              uiAmount: '1',
              iconUrl: '',
            },
          ];
          mockResolveStage.mockResolvedValue(MigrationStage.Off);
          mockAssetsRepository.getByAccountId.mockResolvedValue(assets);

          expect(
            await assetsService.getKeyringAssetsByAccountId(mockAccount.id),
          ).toStrictEqual(assets);
        },
      );
    });
  });

  describe('saveMany', () => {
    it('does not persist or emit events at controller-only stage', async () => {
      await withAssetsService(
        async ({ assetsService, mockAssetsRepository, mockResolveStage }) => {
          mockResolveStage.mockResolvedValue(
            MigrationStage.ReadAssetsControllerOnly,
          );
          const assets: AssetEntity[] = [
            {
              assetType: KnownCaip19Id.TrxMainnet,
              keyringAccountId: mockAccount.id,
              network: Network.Mainnet,
              symbol: 'TRX',
              decimals: 6,
              rawAmount: '1000000',
              uiAmount: '1',
              iconUrl: '',
            },
          ];

          await assetsService.saveMany(assets);

          expect(mockAssetsRepository.saveMany).not.toHaveBeenCalled();
          expect(emitSnapKeyringEvent).not.toHaveBeenCalled();
        },
      );
    });

    it('persists all assets but emits only special assets at an active stage', async () => {
      await withAssetsService(
        async ({ assetsService, mockAssetsRepository, mockResolveStage }) => {
          mockResolveStage.mockResolvedValue(
            MigrationStage.ReadAssetsControllerWithFallback,
          );
          const regularAsset: AssetEntity = {
            assetType: KnownCaip19Id.TrxMainnet,
            keyringAccountId: mockAccount.id,
            network: Network.Mainnet,
            symbol: 'TRX',
            decimals: 6,
            rawAmount: '1000000',
            uiAmount: '1',
            iconUrl: '',
          };
          const specialAsset: AssetEntity = {
            ...regularAsset,
            assetType: KnownCaip19Id.BandwidthMainnet,
            symbol: 'BANDWIDTH',
            decimals: 0,
            rawAmount: '500',
            uiAmount: '500',
          };

          await assetsService.saveMany([regularAsset, specialAsset]);

          expect(mockAssetsRepository.saveMany).toHaveBeenCalledWith([
            regularAsset,
            specialAsset,
          ]);
          const balancesEvent = jest
            .mocked(emitSnapKeyringEvent)
            .mock.calls.find(
              ([, event]) => event === KeyringEvent.AccountBalancesUpdated,
            );
          expect(balancesEvent?.[2]).toStrictEqual({
            balances: {
              [mockAccount.id]: {
                [specialAsset.assetType]: {
                  unit: specialAsset.symbol,
                  amount: specialAsset.uiAmount,
                },
              },
            },
          });
        },
      );
    });

    it('does not zero persisted regular assets during a special-only refresh', async () => {
      await withAssetsService(
        async ({
          assetsService,
          mockAssetsRepository,
          mockResolveStage,
          mockState,
        }) => {
          mockResolveStage.mockResolvedValue(
            MigrationStage.ReadAssetsControllerOnly,
          );
          const regularAsset: AssetEntity = {
            assetType: `${Network.Mainnet}/trc20:TToken`,
            keyringAccountId: mockAccount.id,
            network: Network.Mainnet,
            symbol: 'TOKEN',
            decimals: 6,
            rawAmount: '100',
            uiAmount: '0.0001',
            iconUrl: '',
          } as AssetEntity;
          const specialAsset: AssetEntity = {
            ...regularAsset,
            assetType: KnownCaip19Id.EnergyMainnet,
            symbol: 'ENERGY',
            decimals: 0,
            rawAmount: '10',
            uiAmount: '10',
          };
          mockState.getKey.mockResolvedValue({
            [mockAccount.id]: [regularAsset],
          });

          await assetsService.saveMany([specialAsset]);

          expect(mockAssetsRepository.saveMany).toHaveBeenCalledWith([
            specialAsset,
          ]);
        },
      );
    });

    it('does not remove energy and bandwidth assets even when they have zero amounts', async () => {
      await withAssetsService(
        async ({ assetsService, mockState, mockAssetsRepository }) => {
          const assets: AssetEntity[] = [
            {
              assetType: KnownCaip19Id.TrxMainnet,
              keyringAccountId: mockAccount.id,
              network: Network.Mainnet,
              symbol: 'TRX',
              decimals: 6,
              rawAmount: '1000000',
              uiAmount: '1',
              iconUrl: '',
            },
            {
              assetType: KnownCaip19Id.EnergyMainnet,
              keyringAccountId: mockAccount.id,
              network: Network.Mainnet,
              symbol: 'ENERGY',
              decimals: 0,
              rawAmount: '0',
              uiAmount: '0',
              iconUrl: '',
            },
            {
              assetType: KnownCaip19Id.BandwidthMainnet,
              keyringAccountId: mockAccount.id,
              network: Network.Mainnet,
              symbol: 'BANDWIDTH',
              decimals: 0,
              rawAmount: '0',
              uiAmount: '0',
              iconUrl: '',
            },
          ];

          mockState.getKey.mockResolvedValue(assets);

          await assetsService.saveMany(assets);

          expect(mockAssetsRepository.saveMany).toHaveBeenCalledWith(assets);
          expect(emitSnapKeyringEvent).toHaveBeenCalledWith(
            expect.anything(),
            KeyringEvent.AccountAssetListUpdated,
            {
              assets: {
                [mockAccount.id]: {
                  added: expect.arrayContaining([
                    KnownCaip19Id.TrxMainnet,
                    KnownCaip19Id.EnergyMainnet,
                    KnownCaip19Id.BandwidthMainnet,
                  ]),
                  removed: [],
                },
              },
            },
          );
        },
      );
    });

    it('correctly updates non-essential assets with zero amounts', async () => {
      await withAssetsService(async ({ assetsService, mockState }) => {
        const trc20AssetId = `${Network.Mainnet}/trc20:TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t`;
        const assets: AssetEntity[] = [
          {
            assetType: KnownCaip19Id.TrxMainnet,
            keyringAccountId: mockAccount.id,
            network: Network.Mainnet,
            symbol: 'TRX',
            decimals: 6,
            rawAmount: '1000000',
            uiAmount: '1',
            iconUrl: '',
          },
          {
            assetType: trc20AssetId,
            keyringAccountId: mockAccount.id,
            network: Network.Mainnet,
            symbol: 'USDT',
            decimals: 6,
            rawAmount: '0',
            uiAmount: '0',
            iconUrl: '',
          },
        ];

        mockState.getKey.mockResolvedValue({
          [mockAccount.id]: assets,
        });

        await assetsService.saveMany(assets);

        expect(await assetsService.getAll()).toStrictEqual(assets);
        expect(emitSnapKeyringEvent).toHaveBeenCalledWith(
          expect.anything(),
          KeyringEvent.AccountAssetListUpdated,
          {
            assets: {
              [mockAccount.id]: {
                added: [KnownCaip19Id.TrxMainnet],
                removed: [trc20AssetId],
              },
            },
          },
        );
      });
    });

    it('updates stale non-essential assets balance to 0 if missed from the latest snapshot', async () => {
      await withAssetsService(
        async ({ assetsService, mockState, mockAssetsRepository }) => {
          const trc20AssetId = `${Network.Mainnet}/trc20:TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t`;
          const savedAssets: AssetEntity[] = [
            {
              assetType: KnownCaip19Id.TrxMainnet as NativeCaipAssetType,
              keyringAccountId: mockAccount.id,
              network: Network.Mainnet,
              symbol: 'TRX',
              decimals: 6,
              rawAmount: '1000000',
              uiAmount: '1',
              iconUrl: '',
            },
            {
              assetType: trc20AssetId as TokenCaipAssetType,
              keyringAccountId: mockAccount.id,
              network: Network.Mainnet,
              symbol: 'USDT',
              decimals: 6,
              rawAmount: '1658250000',
              uiAmount: '1658.25',
              iconUrl: '',
            },
          ];
          const finalSavedAssets: AssetEntity[] = [
            {
              assetType: KnownCaip19Id.TrxMainnet as NativeCaipAssetType,
              keyringAccountId: mockAccount.id,
              network: Network.Mainnet,
              symbol: 'TRX',
              decimals: 6,
              rawAmount: '1000000',
              uiAmount: '1',
              iconUrl: '',
            },
            {
              assetType: trc20AssetId as TokenCaipAssetType,
              keyringAccountId: mockAccount.id,
              network: Network.Mainnet,
              symbol: 'USDT',
              decimals: 6,
              rawAmount: '0',
              uiAmount: '0',
              iconUrl: '',
            },
          ];

          const updatedAssets: AssetEntity[] = [savedAssets[0] as AssetEntity];

          mockState.getKey.mockResolvedValue({
            [mockAccount.id]: savedAssets,
          });

          // If an asset is missing from the received list
          // - emits the event 'notify:accountAssetListUpdated' with the asset in the 'removed' property
          // - emits the event 'notify:accountBalancesUpdated' with the balance for the removed asset sets to 0
          await assetsService.saveMany(updatedAssets);

          expect(mockAssetsRepository.saveMany).toHaveBeenCalledWith(
            finalSavedAssets,
          );
          expect(emitSnapKeyringEvent).toHaveBeenCalledWith(
            expect.anything(),
            KeyringEvent.AccountAssetListUpdated,
            {
              assets: {
                [mockAccount.id]: {
                  added: [KnownCaip19Id.TrxMainnet],
                  removed: [trc20AssetId],
                },
              },
            },
          );

          expect(emitSnapKeyringEvent).toHaveBeenCalledWith(
            expect.anything(),
            KeyringEvent.AccountBalancesUpdated,
            {
              balances: {
                [mockAccount.id]: {
                  [KnownCaip19Id.TrxMainnet]: {
                    unit: 'TRX',
                    amount: '1',
                  },
                  [trc20AssetId]: {
                    unit: 'USDT',
                    amount: '0',
                  },
                },
              },
            },
          );
        },
      );
    });

    it('keeps maximum energy and bandwidth assets even with zero amounts', async () => {
      await withAssetsService(
        async ({ assetsService, mockState, mockAssetsRepository }) => {
          const assets: AssetEntity[] = [
            {
              assetType: KnownCaip19Id.TrxMainnet,
              keyringAccountId: mockAccount.id,
              network: Network.Mainnet,
              symbol: 'TRX',
              decimals: 6,
              rawAmount: '1000000',
              uiAmount: '1',
              iconUrl: '',
            },
            {
              assetType: KnownCaip19Id.MaximumEnergyMainnet,
              keyringAccountId: mockAccount.id,
              network: Network.Mainnet,
              symbol: 'MAX-ENERGY',
              decimals: 0,
              rawAmount: '0',
              uiAmount: '0',
              iconUrl: '',
            },
            {
              assetType: KnownCaip19Id.MaximumBandwidthMainnet,
              keyringAccountId: mockAccount.id,
              network: Network.Mainnet,
              symbol: 'MAX-BANDWIDTH',
              decimals: 0,
              rawAmount: '0',
              uiAmount: '0',
              iconUrl: '',
            },
          ];

          mockState.getKey.mockResolvedValue(assets);

          await assetsService.saveMany(assets);

          expect(mockAssetsRepository.saveMany).toHaveBeenCalledWith(assets);
          expect(emitSnapKeyringEvent).toHaveBeenCalledWith(
            expect.anything(),
            KeyringEvent.AccountAssetListUpdated,
            {
              assets: {
                [mockAccount.id]: {
                  added: expect.arrayContaining([
                    KnownCaip19Id.TrxMainnet,
                    KnownCaip19Id.MaximumEnergyMainnet,
                    KnownCaip19Id.MaximumBandwidthMainnet,
                  ]),
                  removed: [],
                },
              },
            },
          );
        },
      );
    });

    it('keeps staked assets even with zero amounts', async () => {
      await withAssetsService(
        async ({ assetsService, mockState, mockAssetsRepository }) => {
          const assets: AssetEntity[] = [
            {
              assetType: KnownCaip19Id.TrxMainnet,
              keyringAccountId: mockAccount.id,
              network: Network.Mainnet,
              symbol: 'TRX',
              decimals: 6,
              rawAmount: '1000000',
              uiAmount: '1',
              iconUrl: '',
            },
            {
              assetType: KnownCaip19Id.TrxStakedForBandwidthMainnet,
              keyringAccountId: mockAccount.id,
              network: Network.Mainnet,
              symbol: 'sTRX-BANDWIDTH',
              decimals: 6,
              rawAmount: '0',
              uiAmount: '0',
              iconUrl: '',
            },
            {
              assetType: KnownCaip19Id.TrxStakedForEnergyMainnet,
              keyringAccountId: mockAccount.id,
              network: Network.Mainnet,
              symbol: 'sTRX-ENERGY',
              decimals: 6,
              rawAmount: '0',
              uiAmount: '0',
              iconUrl: '',
            },
          ];

          mockState.getKey.mockResolvedValue(assets);

          await assetsService.saveMany(assets);

          expect(mockAssetsRepository.saveMany).toHaveBeenCalledWith(assets);
          expect(emitSnapKeyringEvent).toHaveBeenCalledWith(
            expect.anything(),
            KeyringEvent.AccountAssetListUpdated,
            {
              assets: {
                [mockAccount.id]: {
                  added: expect.arrayContaining([
                    KnownCaip19Id.TrxMainnet,
                    KnownCaip19Id.TrxStakedForBandwidthMainnet,
                    KnownCaip19Id.TrxStakedForEnergyMainnet,
                  ]),
                  removed: [],
                },
              },
            },
          );
        },
      );
    });

    it('keeps ready for withdrawal assets even with zero amounts', async () => {
      await withAssetsService(
        async ({ assetsService, mockState, mockAssetsRepository }) => {
          const assets: AssetEntity[] = [
            {
              assetType: KnownCaip19Id.TrxMainnet,
              keyringAccountId: mockAccount.id,
              network: Network.Mainnet,
              symbol: 'TRX',
              decimals: 6,
              rawAmount: '1000000',
              uiAmount: '1',
              iconUrl: '',
            },
            {
              assetType: KnownCaip19Id.TrxReadyForWithdrawalMainnet,
              keyringAccountId: mockAccount.id,
              network: Network.Mainnet,
              symbol: 'trx-ready-for-withdrawal',
              decimals: 6,
              rawAmount: '0',
              uiAmount: '0',
              iconUrl: '',
            },
          ];

          mockState.getKey.mockResolvedValue(assets);

          await assetsService.saveMany(assets);

          expect(mockAssetsRepository.saveMany).toHaveBeenCalledWith(assets);
          expect(emitSnapKeyringEvent).toHaveBeenCalledWith(
            expect.anything(),
            KeyringEvent.AccountAssetListUpdated,
            {
              assets: {
                [mockAccount.id]: {
                  added: expect.arrayContaining([
                    KnownCaip19Id.TrxMainnet,
                    KnownCaip19Id.TrxReadyForWithdrawalMainnet,
                  ]),
                  removed: [],
                },
              },
            },
          );
        },
      );
    });

    describe('updating assets from 0 to >0', () => {
      it('adds energy to the asset list when it updates from 0 to >0', async () => {
        await withAssetsService(
          async ({ assetsService, mockState, mockAssetsRepository }) => {
            const savedAssets: AssetEntity[] = [
              {
                assetType: KnownCaip19Id.TrxMainnet,
                keyringAccountId: mockAccount.id,
                network: Network.Mainnet,
                symbol: 'TRX',
                decimals: 6,
                rawAmount: '1000000',
                uiAmount: '1',
                iconUrl: '',
              },
              {
                assetType: KnownCaip19Id.EnergyMainnet,
                keyringAccountId: mockAccount.id,
                network: Network.Mainnet,
                symbol: 'ENERGY',
                decimals: 0,
                rawAmount: '0',
                uiAmount: '0',
                iconUrl: '',
              },
            ];

            const updatedAssets: AssetEntity[] = [
              {
                assetType: KnownCaip19Id.TrxMainnet,
                keyringAccountId: mockAccount.id,
                network: Network.Mainnet,
                symbol: 'TRX',
                decimals: 6,
                rawAmount: '1000000',
                uiAmount: '1',
                iconUrl: '',
              },
              {
                assetType: KnownCaip19Id.EnergyMainnet,
                keyringAccountId: mockAccount.id,
                network: Network.Mainnet,
                symbol: 'ENERGY',
                decimals: 0,
                rawAmount: '50000',
                uiAmount: '50000',
                iconUrl: '',
              },
            ];

            mockState.getKey.mockResolvedValue({
              [mockAccount.id]: savedAssets,
            });

            await assetsService.saveMany(updatedAssets);

            expect(mockAssetsRepository.saveMany).toHaveBeenCalledWith(
              updatedAssets,
            );
            expect(emitSnapKeyringEvent).toHaveBeenCalledWith(
              expect.anything(),
              KeyringEvent.AccountAssetListUpdated,
              {
                assets: {
                  [mockAccount.id]: {
                    added: expect.arrayContaining([
                      KnownCaip19Id.TrxMainnet,
                      KnownCaip19Id.EnergyMainnet,
                    ]),
                    removed: [],
                  },
                },
              },
            );
          },
        );
      });

      it('adds bandwidth to the asset list when it updates from 0 to >0', async () => {
        await withAssetsService(
          async ({ assetsService, mockState, mockAssetsRepository }) => {
            const savedAssets: AssetEntity[] = [
              {
                assetType: KnownCaip19Id.TrxMainnet,
                keyringAccountId: mockAccount.id,
                network: Network.Mainnet,
                symbol: 'TRX',
                decimals: 6,
                rawAmount: '1000000',
                uiAmount: '1',
                iconUrl: '',
              },
              {
                assetType: KnownCaip19Id.BandwidthMainnet,
                keyringAccountId: mockAccount.id,
                network: Network.Mainnet,
                symbol: 'BANDWIDTH',
                decimals: 0,
                rawAmount: '0',
                uiAmount: '0',
                iconUrl: '',
              },
            ];

            const updatedAssets: AssetEntity[] = [
              {
                assetType: KnownCaip19Id.TrxMainnet,
                keyringAccountId: mockAccount.id,
                network: Network.Mainnet,
                symbol: 'TRX',
                decimals: 6,
                rawAmount: '1000000',
                uiAmount: '1',
                iconUrl: '',
              },
              {
                assetType: KnownCaip19Id.BandwidthMainnet,
                keyringAccountId: mockAccount.id,
                network: Network.Mainnet,
                symbol: 'BANDWIDTH',
                decimals: 0,
                rawAmount: '1500',
                uiAmount: '1500',
                iconUrl: '',
              },
            ];

            mockState.getKey.mockResolvedValue({
              [mockAccount.id]: savedAssets,
            });

            await assetsService.saveMany(updatedAssets);

            expect(mockAssetsRepository.saveMany).toHaveBeenCalledWith(
              updatedAssets,
            );
            expect(emitSnapKeyringEvent).toHaveBeenCalledWith(
              expect.anything(),
              KeyringEvent.AccountAssetListUpdated,
              {
                assets: {
                  [mockAccount.id]: {
                    added: expect.arrayContaining([
                      KnownCaip19Id.TrxMainnet,
                      KnownCaip19Id.BandwidthMainnet,
                    ]),
                    removed: [],
                  },
                },
              },
            );
          },
        );
      });

      it('adds TRC20 token to the asset list when it updates from 0 to >0', async () => {
        await withAssetsService(
          async ({ assetsService, mockState, mockAssetsRepository }) => {
            const trc20AssetId = `${Network.Mainnet}/trc20:TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t`;

            const savedAssets: AssetEntity[] = [
              {
                assetType: KnownCaip19Id.TrxMainnet,
                keyringAccountId: mockAccount.id,
                network: Network.Mainnet,
                symbol: 'TRX',
                decimals: 6,
                rawAmount: '1000000',
                uiAmount: '1',
                iconUrl: '',
              },
              {
                assetType: trc20AssetId,
                keyringAccountId: mockAccount.id,
                network: Network.Mainnet,
                symbol: 'USDT',
                decimals: 6,
                rawAmount: '0',
                uiAmount: '0',
                iconUrl: '',
              },
            ];

            const updatedAssets: AssetEntity[] = [
              {
                assetType: KnownCaip19Id.TrxMainnet,
                keyringAccountId: mockAccount.id,
                network: Network.Mainnet,
                symbol: 'TRX',
                decimals: 6,
                rawAmount: '1000000',
                uiAmount: '1',
                iconUrl: '',
              },
              {
                assetType: trc20AssetId,
                keyringAccountId: mockAccount.id,
                network: Network.Mainnet,
                symbol: 'USDT',
                decimals: 6,
                rawAmount: '100000000',
                uiAmount: '100',
                iconUrl: '',
              },
            ];

            mockState.getKey.mockResolvedValue({
              [mockAccount.id]: savedAssets,
            });

            await assetsService.saveMany(updatedAssets);

            expect(mockAssetsRepository.saveMany).toHaveBeenCalledWith(
              updatedAssets,
            );
            expect(emitSnapKeyringEvent).toHaveBeenCalledWith(
              expect.anything(),
              KeyringEvent.AccountAssetListUpdated,
              {
                assets: {
                  [mockAccount.id]: {
                    added: expect.arrayContaining([
                      KnownCaip19Id.TrxMainnet,
                      trc20AssetId,
                    ]),
                    removed: [],
                  },
                },
              },
            );
          },
        );
      });

      it('handles multiple assets updating from 0 to >0 simultaneously', async () => {
        await withAssetsService(
          async ({ assetsService, mockState, mockAssetsRepository }) => {
            const trc20AssetId = `${Network.Mainnet}/trc20:TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t`;

            const savedAssets: AssetEntity[] = [
              {
                assetType: KnownCaip19Id.TrxMainnet,
                keyringAccountId: mockAccount.id,
                network: Network.Mainnet,
                symbol: 'TRX',
                decimals: 6,
                rawAmount: '1000000',
                uiAmount: '1',
                iconUrl: '',
              },
              {
                assetType: KnownCaip19Id.EnergyMainnet,
                keyringAccountId: mockAccount.id,
                network: Network.Mainnet,
                symbol: 'ENERGY',
                decimals: 0,
                rawAmount: '0',
                uiAmount: '0',
                iconUrl: '',
              },
              {
                assetType: KnownCaip19Id.BandwidthMainnet,
                keyringAccountId: mockAccount.id,
                network: Network.Mainnet,
                symbol: 'BANDWIDTH',
                decimals: 0,
                rawAmount: '0',
                uiAmount: '0',
                iconUrl: '',
              },
              {
                assetType: trc20AssetId,
                keyringAccountId: mockAccount.id,
                network: Network.Mainnet,
                symbol: 'USDT',
                decimals: 6,
                rawAmount: '0',
                uiAmount: '0',
                iconUrl: '',
              },
            ];

            const updatedAssets: AssetEntity[] = [
              {
                assetType: KnownCaip19Id.TrxMainnet,
                keyringAccountId: mockAccount.id,
                network: Network.Mainnet,
                symbol: 'TRX',
                decimals: 6,
                rawAmount: '1000000',
                uiAmount: '1',
                iconUrl: '',
              },
              {
                assetType: KnownCaip19Id.EnergyMainnet,
                keyringAccountId: mockAccount.id,
                network: Network.Mainnet,
                symbol: 'ENERGY',
                decimals: 0,
                rawAmount: '50000',
                uiAmount: '50000',
                iconUrl: '',
              },
              {
                assetType: KnownCaip19Id.BandwidthMainnet,
                keyringAccountId: mockAccount.id,
                network: Network.Mainnet,
                symbol: 'BANDWIDTH',
                decimals: 0,
                rawAmount: '1500',
                uiAmount: '1500',
                iconUrl: '',
              },
              {
                assetType: trc20AssetId,
                keyringAccountId: mockAccount.id,
                network: Network.Mainnet,
                symbol: 'USDT',
                decimals: 6,
                rawAmount: '100000000',
                uiAmount: '100',
                iconUrl: '',
              },
            ];

            mockState.getKey.mockResolvedValue({
              [mockAccount.id]: savedAssets,
            });

            await assetsService.saveMany(updatedAssets);

            expect(mockAssetsRepository.saveMany).toHaveBeenCalledWith(
              updatedAssets,
            );
            expect(emitSnapKeyringEvent).toHaveBeenCalledWith(
              expect.anything(),
              KeyringEvent.AccountAssetListUpdated,
              {
                assets: {
                  [mockAccount.id]: {
                    added: expect.arrayContaining([
                      KnownCaip19Id.TrxMainnet,
                      KnownCaip19Id.EnergyMainnet,
                      KnownCaip19Id.BandwidthMainnet,
                      trc20AssetId,
                    ]),
                    removed: [],
                  },
                },
              },
            );
          },
        );
      });

      it('handles staked assets updating from 0 to >0', async () => {
        await withAssetsService(
          async ({ assetsService, mockState, mockAssetsRepository }) => {
            const savedAssets: AssetEntity[] = [
              {
                assetType: KnownCaip19Id.TrxMainnet,
                keyringAccountId: mockAccount.id,
                network: Network.Mainnet,
                symbol: 'TRX',
                decimals: 6,
                rawAmount: '5000000',
                uiAmount: '5',
                iconUrl: '',
              },
              {
                assetType: KnownCaip19Id.TrxStakedForEnergyMainnet,
                keyringAccountId: mockAccount.id,
                network: Network.Mainnet,
                symbol: 'sTRX-ENERGY',
                decimals: 6,
                rawAmount: '0',
                uiAmount: '0',
                iconUrl: '',
              },
            ];

            const updatedAssets: AssetEntity[] = [
              {
                assetType: KnownCaip19Id.TrxMainnet,
                keyringAccountId: mockAccount.id,
                network: Network.Mainnet,
                symbol: 'TRX',
                decimals: 6,
                rawAmount: '2000000',
                uiAmount: '2',
                iconUrl: '',
              },
              {
                assetType: KnownCaip19Id.TrxStakedForEnergyMainnet,
                keyringAccountId: mockAccount.id,
                network: Network.Mainnet,
                symbol: 'sTRX-ENERGY',
                decimals: 6,
                rawAmount: '3000000',
                uiAmount: '3',
                iconUrl: '',
              },
            ];

            mockState.getKey.mockResolvedValue({
              [mockAccount.id]: savedAssets,
            });

            await assetsService.saveMany(updatedAssets);

            expect(mockAssetsRepository.saveMany).toHaveBeenCalledWith(
              updatedAssets,
            );
            expect(emitSnapKeyringEvent).toHaveBeenCalledWith(
              expect.anything(),
              KeyringEvent.AccountAssetListUpdated,
              {
                assets: {
                  [mockAccount.id]: {
                    added: expect.arrayContaining([
                      KnownCaip19Id.TrxMainnet,
                      KnownCaip19Id.TrxStakedForEnergyMainnet,
                    ]),
                    removed: [],
                  },
                },
              },
            );
          },
        );
      });
    });

    describe('updating assets going down', () => {
      it('updates energy balance when it decreases but remains >0', async () => {
        await withAssetsService(
          async ({ assetsService, mockState, mockAssetsRepository }) => {
            const savedAssets: AssetEntity[] = [
              {
                assetType: KnownCaip19Id.TrxMainnet,
                keyringAccountId: mockAccount.id,
                network: Network.Mainnet,
                symbol: 'TRX',
                decimals: 6,
                rawAmount: '1000000',
                uiAmount: '1',
                iconUrl: '',
              },
              {
                assetType: KnownCaip19Id.EnergyMainnet,
                keyringAccountId: mockAccount.id,
                network: Network.Mainnet,
                symbol: 'ENERGY',
                decimals: 0,
                rawAmount: '100000',
                uiAmount: '100000',
                iconUrl: '',
              },
            ];

            const updatedAssets: AssetEntity[] = [
              {
                assetType: KnownCaip19Id.TrxMainnet,
                keyringAccountId: mockAccount.id,
                network: Network.Mainnet,
                symbol: 'TRX',
                decimals: 6,
                rawAmount: '1000000',
                uiAmount: '1',
                iconUrl: '',
              },
              {
                assetType: KnownCaip19Id.EnergyMainnet,
                keyringAccountId: mockAccount.id,
                network: Network.Mainnet,
                symbol: 'ENERGY',
                decimals: 0,
                rawAmount: '35000',
                uiAmount: '35000',
                iconUrl: '',
              },
            ];

            mockState.getKey.mockResolvedValue({
              [mockAccount.id]: savedAssets,
            });

            await assetsService.saveMany(updatedAssets);

            expect(mockAssetsRepository.saveMany).toHaveBeenCalledWith(
              updatedAssets,
            );
            expect(emitSnapKeyringEvent).toHaveBeenCalledWith(
              expect.anything(),
              KeyringEvent.AccountAssetListUpdated,
              {
                assets: {
                  [mockAccount.id]: {
                    added: expect.arrayContaining([
                      KnownCaip19Id.TrxMainnet,
                      KnownCaip19Id.EnergyMainnet,
                    ]),
                    removed: [],
                  },
                },
              },
            );

            expect(emitSnapKeyringEvent).toHaveBeenCalledWith(
              expect.anything(),
              KeyringEvent.AccountBalancesUpdated,
              {
                balances: {
                  [mockAccount.id]: {
                    [KnownCaip19Id.TrxMainnet]: {
                      unit: 'TRX',
                      amount: '1',
                    },
                    [KnownCaip19Id.EnergyMainnet]: {
                      unit: 'ENERGY',
                      amount: '35000',
                    },
                  },
                },
              },
            );
          },
        );
      });

      it('updates bandwidth balance when it decreases but remains >0', async () => {
        await withAssetsService(
          async ({ assetsService, mockState, mockAssetsRepository }) => {
            const savedAssets: AssetEntity[] = [
              {
                assetType: KnownCaip19Id.TrxMainnet,
                keyringAccountId: mockAccount.id,
                network: Network.Mainnet,
                symbol: 'TRX',
                decimals: 6,
                rawAmount: '1000000',
                uiAmount: '1',
                iconUrl: '',
              },
              {
                assetType: KnownCaip19Id.BandwidthMainnet,
                keyringAccountId: mockAccount.id,
                network: Network.Mainnet,
                symbol: 'BANDWIDTH',
                decimals: 0,
                rawAmount: '5000',
                uiAmount: '5000',
                iconUrl: '',
              },
            ];

            const updatedAssets: AssetEntity[] = [
              {
                assetType: KnownCaip19Id.TrxMainnet,
                keyringAccountId: mockAccount.id,
                network: Network.Mainnet,
                symbol: 'TRX',
                decimals: 6,
                rawAmount: '1000000',
                uiAmount: '1',
                iconUrl: '',
              },
              {
                assetType: KnownCaip19Id.BandwidthMainnet,
                keyringAccountId: mockAccount.id,
                network: Network.Mainnet,
                symbol: 'BANDWIDTH',
                decimals: 0,
                rawAmount: '4700',
                uiAmount: '4700',
                iconUrl: '',
              },
            ];

            mockState.getKey.mockResolvedValue({
              [mockAccount.id]: savedAssets,
            });

            await assetsService.saveMany(updatedAssets);

            expect(mockAssetsRepository.saveMany).toHaveBeenCalledWith(
              updatedAssets,
            );
            expect(emitSnapKeyringEvent).toHaveBeenCalledWith(
              expect.anything(),
              KeyringEvent.AccountAssetListUpdated,
              {
                assets: {
                  [mockAccount.id]: {
                    added: expect.arrayContaining([
                      KnownCaip19Id.TrxMainnet,
                      KnownCaip19Id.BandwidthMainnet,
                    ]),
                    removed: [],
                  },
                },
              },
            );

            expect(emitSnapKeyringEvent).toHaveBeenCalledWith(
              expect.anything(),
              KeyringEvent.AccountBalancesUpdated,
              {
                balances: {
                  [mockAccount.id]: {
                    [KnownCaip19Id.TrxMainnet]: {
                      unit: 'TRX',
                      amount: '1',
                    },
                    [KnownCaip19Id.BandwidthMainnet]: {
                      unit: 'BANDWIDTH',
                      amount: '4700',
                    },
                  },
                },
              },
            );
          },
        );
      });

      it('updates TRC20 token balance when it decreases but remains >0', async () => {
        await withAssetsService(
          async ({ assetsService, mockState, mockAssetsRepository }) => {
            const trc20AssetId = `${Network.Mainnet}/trc20:TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t`;

            const savedAssets: AssetEntity[] = [
              {
                assetType: KnownCaip19Id.TrxMainnet,
                keyringAccountId: mockAccount.id,
                network: Network.Mainnet,
                symbol: 'TRX',
                decimals: 6,
                rawAmount: '1000000',
                uiAmount: '1',
                iconUrl: '',
              },
              {
                assetType: trc20AssetId,
                keyringAccountId: mockAccount.id,
                network: Network.Mainnet,
                symbol: 'USDT',
                decimals: 6,
                rawAmount: '100000000',
                uiAmount: '100',
                iconUrl: '',
              },
            ];

            const updatedAssets: AssetEntity[] = [
              {
                assetType: KnownCaip19Id.TrxMainnet,
                keyringAccountId: mockAccount.id,
                network: Network.Mainnet,
                symbol: 'TRX',
                decimals: 6,
                rawAmount: '1000000',
                uiAmount: '1',
                iconUrl: '',
              },
              {
                assetType: trc20AssetId,
                keyringAccountId: mockAccount.id,
                network: Network.Mainnet,
                symbol: 'USDT',
                decimals: 6,
                rawAmount: '50000000',
                uiAmount: '50',
                iconUrl: '',
              },
            ];

            mockState.getKey.mockResolvedValue({
              [mockAccount.id]: savedAssets,
            });

            await assetsService.saveMany(updatedAssets);

            expect(mockAssetsRepository.saveMany).toHaveBeenCalledWith(
              updatedAssets,
            );
            expect(emitSnapKeyringEvent).toHaveBeenCalledWith(
              expect.anything(),
              KeyringEvent.AccountAssetListUpdated,
              {
                assets: {
                  [mockAccount.id]: {
                    added: expect.arrayContaining([
                      KnownCaip19Id.TrxMainnet,
                      trc20AssetId,
                    ]),
                    removed: [],
                  },
                },
              },
            );
          },
        );
      });

      it('keeps energy in the list when it drops to 0', async () => {
        await withAssetsService(
          async ({ assetsService, mockState, mockAssetsRepository }) => {
            const savedAssets: AssetEntity[] = [
              {
                assetType: KnownCaip19Id.TrxMainnet,
                keyringAccountId: mockAccount.id,
                network: Network.Mainnet,
                symbol: 'TRX',
                decimals: 6,
                rawAmount: '1000000',
                uiAmount: '1',
                iconUrl: '',
              },
              {
                assetType: KnownCaip19Id.EnergyMainnet,
                keyringAccountId: mockAccount.id,
                network: Network.Mainnet,
                symbol: 'ENERGY',
                decimals: 0,
                rawAmount: '50000',
                uiAmount: '50000',
                iconUrl: '',
              },
            ];

            const updatedAssets: AssetEntity[] = [
              {
                assetType: KnownCaip19Id.TrxMainnet,
                keyringAccountId: mockAccount.id,
                network: Network.Mainnet,
                symbol: 'TRX',
                decimals: 6,
                rawAmount: '1000000',
                uiAmount: '1',
                iconUrl: '',
              },
              {
                assetType: KnownCaip19Id.EnergyMainnet,
                keyringAccountId: mockAccount.id,
                network: Network.Mainnet,
                symbol: 'ENERGY',
                decimals: 0,
                rawAmount: '0',
                uiAmount: '0',
                iconUrl: '',
              },
            ];

            mockState.getKey.mockResolvedValue({
              [mockAccount.id]: savedAssets,
            });

            await assetsService.saveMany(updatedAssets);

            expect(mockAssetsRepository.saveMany).toHaveBeenCalledWith(
              updatedAssets,
            );
            expect(emitSnapKeyringEvent).toHaveBeenCalledWith(
              expect.anything(),
              KeyringEvent.AccountAssetListUpdated,
              {
                assets: {
                  [mockAccount.id]: {
                    added: expect.arrayContaining([
                      KnownCaip19Id.TrxMainnet,
                      KnownCaip19Id.EnergyMainnet,
                    ]),
                    removed: [],
                  },
                },
              },
            );
          },
        );
      });

      it('keeps bandwidth in the list when it drops to 0', async () => {
        await withAssetsService(
          async ({ assetsService, mockState, mockAssetsRepository }) => {
            const savedAssets: AssetEntity[] = [
              {
                assetType: KnownCaip19Id.TrxMainnet,
                keyringAccountId: mockAccount.id,
                network: Network.Mainnet,
                symbol: 'TRX',
                decimals: 6,
                rawAmount: '1000000',
                uiAmount: '1',
                iconUrl: '',
              },
              {
                assetType: KnownCaip19Id.BandwidthMainnet,
                keyringAccountId: mockAccount.id,
                network: Network.Mainnet,
                symbol: 'BANDWIDTH',
                decimals: 0,
                rawAmount: '300',
                uiAmount: '300',
                iconUrl: '',
              },
            ];

            const updatedAssets: AssetEntity[] = [
              {
                assetType: KnownCaip19Id.TrxMainnet,
                keyringAccountId: mockAccount.id,
                network: Network.Mainnet,
                symbol: 'TRX',
                decimals: 6,
                rawAmount: '1000000',
                uiAmount: '1',
                iconUrl: '',
              },
              {
                assetType: KnownCaip19Id.BandwidthMainnet,
                keyringAccountId: mockAccount.id,
                network: Network.Mainnet,
                symbol: 'BANDWIDTH',
                decimals: 0,
                rawAmount: '0',
                uiAmount: '0',
                iconUrl: '',
              },
            ];

            mockState.getKey.mockResolvedValue({
              [mockAccount.id]: savedAssets,
            });

            await assetsService.saveMany(updatedAssets);

            expect(mockAssetsRepository.saveMany).toHaveBeenCalledWith(
              updatedAssets,
            );
            expect(emitSnapKeyringEvent).toHaveBeenCalledWith(
              expect.anything(),
              KeyringEvent.AccountAssetListUpdated,
              {
                assets: {
                  [mockAccount.id]: {
                    added: expect.arrayContaining([
                      KnownCaip19Id.TrxMainnet,
                      KnownCaip19Id.BandwidthMainnet,
                    ]),
                    removed: [],
                  },
                },
              },
            );
          },
        );
      });

      it('handles both energy and bandwidth fluctuating in a transaction', async () => {
        await withAssetsService(
          async ({ assetsService, mockState, mockAssetsRepository }) => {
            const savedAssets: AssetEntity[] = [
              {
                assetType: KnownCaip19Id.TrxMainnet,
                keyringAccountId: mockAccount.id,
                network: Network.Mainnet,
                symbol: 'TRX',
                decimals: 6,
                rawAmount: '2000000',
                uiAmount: '2',
                iconUrl: '',
              },
              {
                assetType: KnownCaip19Id.EnergyMainnet,
                keyringAccountId: mockAccount.id,
                network: Network.Mainnet,
                symbol: 'ENERGY',
                decimals: 0,
                rawAmount: '80000',
                uiAmount: '80000',
                iconUrl: '',
              },
              {
                assetType: KnownCaip19Id.BandwidthMainnet,
                keyringAccountId: mockAccount.id,
                network: Network.Mainnet,
                symbol: 'BANDWIDTH',
                decimals: 0,
                rawAmount: '1500',
                uiAmount: '1500',
                iconUrl: '',
              },
            ];

            const updatedAssets: AssetEntity[] = [
              {
                assetType: KnownCaip19Id.TrxMainnet,
                keyringAccountId: mockAccount.id,
                network: Network.Mainnet,
                symbol: 'TRX',
                decimals: 6,
                rawAmount: '2000000',
                uiAmount: '2',
                iconUrl: '',
              },
              {
                assetType: KnownCaip19Id.EnergyMainnet,
                keyringAccountId: mockAccount.id,
                network: Network.Mainnet,
                symbol: 'ENERGY',
                decimals: 0,
                rawAmount: '45000',
                uiAmount: '45000',
                iconUrl: '',
              },
              {
                assetType: KnownCaip19Id.BandwidthMainnet,
                keyringAccountId: mockAccount.id,
                network: Network.Mainnet,
                symbol: 'BANDWIDTH',
                decimals: 0,
                rawAmount: '1235',
                uiAmount: '1235',
                iconUrl: '',
              },
            ];

            mockState.getKey.mockResolvedValue({
              [mockAccount.id]: savedAssets,
            });

            await assetsService.saveMany(updatedAssets);

            expect(mockAssetsRepository.saveMany).toHaveBeenCalledWith(
              updatedAssets,
            );
            expect(emitSnapKeyringEvent).toHaveBeenCalledWith(
              expect.anything(),
              KeyringEvent.AccountAssetListUpdated,
              {
                assets: {
                  [mockAccount.id]: {
                    added: expect.arrayContaining([
                      KnownCaip19Id.TrxMainnet,
                      KnownCaip19Id.EnergyMainnet,
                      KnownCaip19Id.BandwidthMainnet,
                    ]),
                    removed: [],
                  },
                },
              },
            );

            expect(emitSnapKeyringEvent).toHaveBeenCalledWith(
              expect.anything(),
              KeyringEvent.AccountBalancesUpdated,
              {
                balances: {
                  [mockAccount.id]: {
                    [KnownCaip19Id.TrxMainnet]: {
                      unit: 'TRX',
                      amount: '2',
                    },
                    [KnownCaip19Id.EnergyMainnet]: {
                      unit: 'ENERGY',
                      amount: '45000',
                    },
                    [KnownCaip19Id.BandwidthMainnet]: {
                      unit: 'BANDWIDTH',
                      amount: '1235',
                    },
                  },
                },
              },
            );
          },
        );
      });
    });
  });
});
