import type { Asset } from '@metamask/assets-controller';
import type { KeyringAccount } from '@metamask/keyring-api';
import { KeyringEvent } from '@metamask/keyring-api';
import { emitSnapKeyringEvent } from '@metamask/keyring-snap-sdk';

import type { AssetsRepository } from './AssetsRepository';
import { CoreAssetsAdapter } from './CoreAssetsAdapter';
import type { SnapAssetsAdapter } from './SnapAssetsAdapter';
import type { NativeCaipAssetType, TokenCaipAssetType } from './types';
import type { PriceApiClient } from '../../clients/price-api/PriceApiClient';
import type { SnapClient } from '../../clients/snap/SnapClient';
import {
  ESSENTIAL_ASSETS,
  KnownCaip19Id,
  Network,
  SNAP_OWNED_ASSETS,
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
        activeNetworks: ['tron:728126428'],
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

const fetchAccountAssetsByService = new WeakMap<object, jest.Mock>();

/**
 * Runs the public synchronization workflow with a specified adapter snapshot.
 *
 * @param assetsService - Service under test.
 * @param assets - Assets returned by the Snap adapter.
 */
async function synchronizeAssets(
  assetsService: InstanceType<typeof AssetsService>,
  assets: AssetEntity[],
): Promise<void> {
  const fetchAccountAssets = fetchAccountAssetsByService.get(assetsService);
  if (!fetchAccountAssets) {
    throw new Error('Missing fetchAccountAssets mock');
  }
  fetchAccountAssets.mockResolvedValueOnce(assets);
  await assetsService.synchronizeAccounts([mockAccount]);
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
  mockPriceApiClient: jest.Mocked<
    Pick<
      PriceApiClient,
      'getFiatExchangeRates' | 'getHistoricalPrices' | 'getMultipleSpotPrices'
    >
  >;
  mockFetchAccountAssets: jest.Mock;
  mockGetAssetsMetadata: jest.Mock;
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
  const mockFetchAccountAssets = jest.fn().mockResolvedValue([]);
  const mockGetAssetsMetadata = jest.fn().mockResolvedValue({});

  const assetsService = new AssetsService({
    logger: mockLogger,
    priceApiClient: mockPriceApiClient,
    snapClient: mockSnapClient,
    snapAssetsAdapter: {
      getAccountAsset: mockAssetsRepository.getByAccountIdAndAssetType,
      getAccountAssetsByIds: jest.fn(
        async (accountId: string, assetIds: string[]) =>
          Promise.all(
            assetIds.map(async (assetId: string) =>
              mockAssetsRepository.getByAccountIdAndAssetType(
                accountId,
                assetId,
              ),
            ),
          ),
      ),
      listAccountAssets: mockAssetsRepository.getByAccountId,
      listAllAssets: jest.fn(async () => {
        const assetsByAccount = (await mockState.getKey('assets')) as
          | Record<string, AssetEntity[]>
          | undefined;
        return Object.values(assetsByAccount ?? {}).flat();
      }),
      saveAssets: mockAssetsRepository.saveMany,
      fetchAccountAssets: mockFetchAccountAssets,
      getAssetsMetadata: mockGetAssetsMetadata,
    } as unknown as SnapAssetsAdapter,
    coreAssetsAdapter: new CoreAssetsAdapter(
      mockCoreMessenger as CoreMessengerCaller,
    ),
    resolveStage: mockResolveStage,
  });
  fetchAccountAssetsByService.set(assetsService, mockFetchAccountAssets);

  return await testFunction({
    assetsService,
    mockAssetsRepository,
    mockState,
    mockPriceApiClient,
    mockFetchAccountAssets,
    mockGetAssetsMetadata,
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

  describe('getAssetsMetadata', () => {
    it('delegates metadata reads to the Snap adapter', async () => {
      await withAssetsService(
        async ({ assetsService, mockGetAssetsMetadata }) => {
          const metadata = {
            [KnownCaip19Id.TrxMainnet]: {
              symbol: 'TRX',
              name: 'Tron',
              decimals: 6,
            },
          };
          mockGetAssetsMetadata.mockResolvedValue(metadata);

          expect(
            await assetsService.getAssetsMetadata([KnownCaip19Id.TrxMainnet]),
          ).toStrictEqual(metadata);
          expect(mockGetAssetsMetadata).toHaveBeenCalledWith([
            KnownCaip19Id.TrxMainnet,
          ]);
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

          const asset = await assetsService.getAccountAssetByID(
            accountId,
            assetId,
          );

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

          const asset = await assetsService.getAccountAssetByID(
            accountId,
            assetId,
          );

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

          const asset = await assetsService.getAccountAssetByID(
            accountId,
            assetId,
          );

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
            assetsService.getAccountAssetByID(accountId, assetId),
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
            await assetsService.getAccountAssetByID(accountId, assetId),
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

          const asset = await assetsService.getAccountAssetByID(
            accountId,
            assetId,
          );

          expect(asset).toStrictEqual(controllerAsset);
          expect(
            mockAssetsRepository.getByAccountIdAndAssetType,
          ).not.toHaveBeenCalled();
        },
      );
    });

    it('always reads Snap-owned assets from Snap state', async () => {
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
            await assetsService.getAccountAssetByID(
              accountId,
              KnownCaip19Id.EnergyMainnet,
            ),
          ).toStrictEqual(specialAsset);
          expect(mockResolveStage).not.toHaveBeenCalled();
          expect(mockCoreMessenger.call).not.toHaveBeenCalled();
        },
      );
    });

    it('returns assets in order from getAccountAssetsByIDs', async () => {
      await withAssetsService(
        async ({ assetsService, mockAssetsRepository }) => {
          const bandwidthId = KnownCaip19Id.BandwidthMainnet;
          const energyId = KnownCaip19Id.EnergyMainnet;
          const bandwidthAsset: AssetEntity = {
            ...snapAsset,
            assetType: bandwidthId,
            symbol: 'BANDWIDTH',
          };
          const assetsById: Record<string, AssetEntity | null> = {
            [assetId]: snapAsset,
            [bandwidthId]: bandwidthAsset,
            [energyId]: null,
          };

          mockAssetsRepository.getByAccountIdAndAssetType.mockImplementation(
            async (_accountId, requestedAssetId) =>
              assetsById[requestedAssetId] as AssetEntity | null,
          );

          const assets = await assetsService.getAccountAssetsByIDs(accountId, [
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

  describe('getAccountAssets', () => {
    it('returns only Snap-owned assets after migration starts', async () => {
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

          const result = await assetsService.getAccountAssets(mockAccount.id);

          expect(result).toContainEqual(specialAsset);
          expect(result).not.toContainEqual(regularAsset);
          expect(
            result.every((asset: AssetEntity) =>
              SNAP_OWNED_ASSETS.includes(asset.assetType),
            ),
          ).toBe(true);
          expect(result).toHaveLength(SNAP_OWNED_ASSETS.length);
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

          const result = await assetsService.getAccountAssets(mockAccount.id);

          expect(result).toContainEqual(assets[0]);
          expect(
            result.map((asset: AssetEntity) => asset.assetType),
          ).toStrictEqual(expect.arrayContaining(ESSENTIAL_ASSETS));
        },
      );
    });
  });

  describe('synchronizeAccounts', () => {
    it('does not persist or emit events at controller-only stage', async () => {
      await withAssetsService(
        async ({
          assetsService,
          mockAssetsRepository,
          mockFetchAccountAssets,
          mockResolveStage,
        }) => {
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

          await synchronizeAssets(assetsService, assets);

          expect(mockFetchAccountAssets).toHaveBeenCalledWith(
            Network.Mainnet,
            mockAccount,
            'snap-owned',
          );
          expect(mockAssetsRepository.saveMany).not.toHaveBeenCalled();
          expect(emitSnapKeyringEvent).not.toHaveBeenCalled();
        },
      );
    });

    it('persists all assets but emits only Snap-owned assets at an active stage', async () => {
      await withAssetsService(
        async ({
          assetsService,
          mockAssetsRepository,
          mockFetchAccountAssets,
          mockResolveStage,
        }) => {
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

          await synchronizeAssets(assetsService, [regularAsset, specialAsset]);

          expect(mockFetchAccountAssets).toHaveBeenCalledWith(
            Network.Mainnet,
            mockAccount,
            'all',
          );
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

    it('reconciles disappeared assets from a successful empty snapshot', async () => {
      await withAssetsService(
        async ({ assetsService, mockAssetsRepository, mockState }) => {
          const assetType =
            `${Network.Mainnet}/trc20:TDisappeared` as TokenCaipAssetType;
          const savedAsset: AssetEntity = {
            assetType,
            keyringAccountId: mockAccount.id,
            network: Network.Mainnet,
            symbol: 'GONE',
            decimals: 6,
            rawAmount: '1000000',
            uiAmount: '1',
            iconUrl: '',
          };
          mockState.getKey.mockResolvedValue({
            [mockAccount.id]: [savedAsset],
          });

          await synchronizeAssets(assetsService, []);

          expect(mockAssetsRepository.saveMany).toHaveBeenCalledWith([
            {
              ...savedAsset,
              rawAmount: '0',
              uiAmount: '0',
            },
          ]);
          expect(emitSnapKeyringEvent).toHaveBeenCalledWith(
            expect.anything(),
            KeyringEvent.AccountAssetListUpdated,
            {
              assets: {
                [mockAccount.id]: {
                  added: [],
                  removed: [assetType],
                },
              },
            },
          );
        },
      );
    });

    it('does not reconcile assets when fetching the snapshot fails', async () => {
      await withAssetsService(
        async ({
          assetsService,
          mockAssetsRepository,
          mockFetchAccountAssets,
        }) => {
          mockFetchAccountAssets.mockRejectedValueOnce(
            new Error('Upstream unavailable'),
          );

          await assetsService.synchronizeAccounts([mockAccount]);

          expect(mockAssetsRepository.saveMany).not.toHaveBeenCalled();
          expect(emitSnapKeyringEvent).not.toHaveBeenCalled();
        },
      );
    });

    it('does not zero persisted regular assets during a Snap-owned-only refresh', async () => {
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

          await synchronizeAssets(assetsService, [specialAsset]);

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

          await synchronizeAssets(assetsService, assets);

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
      await withAssetsService(
        async ({ assetsService, mockState, mockAssetsRepository }) => {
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

          await synchronizeAssets(assetsService, assets);

          expect(mockAssetsRepository.saveMany).toHaveBeenCalledWith(assets);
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
        },
      );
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
          await synchronizeAssets(assetsService, updatedAssets);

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

          await synchronizeAssets(assetsService, assets);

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

          await synchronizeAssets(assetsService, assets);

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

          await synchronizeAssets(assetsService, assets);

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

            await synchronizeAssets(assetsService, updatedAssets);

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

            await synchronizeAssets(assetsService, updatedAssets);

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

            await synchronizeAssets(assetsService, updatedAssets);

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

            await synchronizeAssets(assetsService, updatedAssets);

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

            await synchronizeAssets(assetsService, updatedAssets);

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

            await synchronizeAssets(assetsService, updatedAssets);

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

            await synchronizeAssets(assetsService, updatedAssets);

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

            await synchronizeAssets(assetsService, updatedAssets);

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

            await synchronizeAssets(assetsService, updatedAssets);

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

            await synchronizeAssets(assetsService, updatedAssets);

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

            await synchronizeAssets(assetsService, updatedAssets);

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
