import type { KeyringAccount } from '@metamask/keyring-api';
import { KeyringEvent } from '@metamask/keyring-api';
import { emitSnapKeyringEvent } from '@metamask/keyring-snap-sdk';

import type { AssetsRepository } from './AssetsRepository';
import { SnapAssetsAdapter } from './SnapAssetsAdapter';
import type { NativeCaipAssetType, TokenCaipAssetType } from './types';
import type { PriceApiClient } from '../../clients/price-api/PriceApiClient';
import type { SnapClient } from '../../clients/snap/SnapClient';
import type { TokenApiClient } from '../../clients/token-api/TokenApiClient';
import type { TronHttpClient } from '../../clients/tron-http';
import { type TrongridApiClient } from '../../clients/trongrid/TrongridApiClient';
import { KnownCaip19Id, Network } from '../../constants';
import type { AssetEntity } from '../../entities/assets';
import { mockLogger } from '../../utils/mockLogger';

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

type WithAssetsServiceCallback<ReturnValue> = (payload: {
  assetsService: InstanceType<typeof AssetsService>;
  mockAssetsRepository: jest.Mocked<
    Pick<
      AssetsRepository,
      | 'saveMany'
      | 'getByAccountId'
      | 'getByAccountIdAndAssetType'
      | 'getByAccountIdAndAssetTypes'
      | 'getAll'
    >
  >;
  mockState: MockState;
  mockPriceApiClient: jest.Mocked<
    Pick<
      PriceApiClient,
      'getFiatExchangeRates' | 'getHistoricalPrices' | 'getMultipleSpotPrices'
    >
  >;
  mockSnapClient: jest.Mocked<Pick<SnapClient, 'trackError'>>;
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
      | 'getAll'
      | 'saveMany'
    >
  > = {
    saveMany: jest.fn().mockResolvedValue(undefined),
    getByAccountId: jest.fn().mockResolvedValue([]),
    getByAccountIdAndAssetType: jest.fn().mockResolvedValue(null),
    getByAccountIdAndAssetTypes: jest.fn().mockResolvedValue([]),
    getAll: jest.fn().mockResolvedValue([]),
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

  const snapAssetsAdapter = new SnapAssetsAdapter({
    logger: mockLogger,
    assetsRepository: {
      ...mockAssetsRepository,
      getAll: jest.fn().mockImplementation(async () => {
        const assetsByAccount = (await mockState.getKey('assets')) ?? {};
        return Object.values(
          assetsByAccount as Record<string, AssetEntity[]>,
        ).flat();
      }),
    },
    trongridApiClient: mockTrongridApiClient as unknown as TrongridApiClient,
    tronHttpClient: mockTronHttpClient as unknown as TronHttpClient,
    priceApiClient: mockPriceApiClient as unknown as PriceApiClient,
    tokenApiClient: mockTokenApiClient as unknown as TokenApiClient,
    snapClient: mockSnapClient as unknown as SnapClient,
  });

  const assetsService = new AssetsService({
    logger: mockLogger,
    snapAssetsAdapter,
    priceApiClient: mockPriceApiClient as unknown as PriceApiClient,
    snapClient: mockSnapClient as unknown as SnapClient,
  });

  return await testFunction({
    assetsService,
    mockAssetsRepository,
    mockState,
    mockPriceApiClient,
    mockSnapClient,
  });
}

describe('AssetsService', () => {
  describe('isFiat', () => {
    it('returns true for fiat CAIP asset IDs', () => {
      expect(AssetsService.isFiat('swift:0/iso4217:usd')).toBe(true);
    });

    it('returns false for non-fiat CAIP asset IDs', () => {
      expect(AssetsService.isFiat(KnownCaip19Id.TrxMainnet)).toBe(false);
    });
  });

  describe('hasChanged', () => {
    it('returns true when asset is missing from lookup', () => {
      const asset = {
        assetType: KnownCaip19Id.TrxMainnet,
        keyringAccountId: mockAccount.id,
        rawAmount: '1',
      } as AssetEntity;

      expect(AssetsService.hasChanged(asset, [])).toBe(true);
    });

    it('returns false when rawAmount is unchanged', () => {
      const asset = {
        assetType: KnownCaip19Id.TrxMainnet,
        keyringAccountId: mockAccount.id,
        rawAmount: '1',
      } as AssetEntity;

      expect(AssetsService.hasChanged(asset, [asset])).toBe(false);
    });
  });

  describe('account asset reads', () => {
    it('delegates getAccountAssetByID to the adapter', async () => {
      await withAssetsService(
        async ({ assetsService, mockAssetsRepository }) => {
          const asset = {
            assetType: KnownCaip19Id.TrxMainnet,
            keyringAccountId: mockAccount.id,
          } as AssetEntity;
          mockAssetsRepository.getByAccountIdAndAssetType.mockResolvedValue(
            asset,
          );

          expect(
            await assetsService.getAccountAssetByID(
              mockAccount.id,
              KnownCaip19Id.TrxMainnet,
            ),
          ).toBe(asset);
          expect(
            mockAssetsRepository.getByAccountIdAndAssetType,
          ).toHaveBeenCalledWith(mockAccount.id, KnownCaip19Id.TrxMainnet);
        },
      );
    });

    it('delegates getAccountAssetsByIDs to the adapter', async () => {
      await withAssetsService(
        async ({ assetsService, mockAssetsRepository }) => {
          const assets = [null];
          mockAssetsRepository.getByAccountIdAndAssetTypes.mockResolvedValue(
            assets,
          );

          expect(
            await assetsService.getAccountAssetsByIDs(mockAccount.id, [
              KnownCaip19Id.TrxMainnet,
            ]),
          ).toBe(assets);
          expect(
            mockAssetsRepository.getByAccountIdAndAssetTypes,
          ).toHaveBeenCalledWith(mockAccount.id, [KnownCaip19Id.TrxMainnet]);
        },
      );
    });

    it('aliases getAssetsByAccountId to getAccountAssetsByIDs', async () => {
      await withAssetsService(
        async ({ assetsService, mockAssetsRepository }) => {
          mockAssetsRepository.getByAccountIdAndAssetTypes.mockResolvedValue([
            null,
          ]);

          await assetsService.getAssetsByAccountId(mockAccount.id, [
            KnownCaip19Id.TrxMainnet,
          ]);

          expect(
            mockAssetsRepository.getByAccountIdAndAssetTypes,
          ).toHaveBeenCalledWith(mockAccount.id, [KnownCaip19Id.TrxMainnet]);
        },
      );
    });

    it('returns saved and missing essential assets from getAccountAssets', async () => {
      await withAssetsService(
        async ({ assetsService, mockAssetsRepository }) => {
          mockAssetsRepository.getByAccountId.mockResolvedValue([]);

          const assets: AssetEntity[] = await assetsService.getAccountAssets(
            mockAccount.id,
          );

          expect(assets.length).toBeGreaterThan(0);
          expect(
            assets.every(
              (asset: AssetEntity) => asset.keyringAccountId === mockAccount.id,
            ),
          ).toBe(true);
          expect(
            assets.every((asset: AssetEntity) => asset.rawAmount === '0'),
          ).toBe(true);
        },
      );
    });
  });

  describe('synchronizeAccounts', () => {
    it('saves an empty snapshot when there are no active networks', async () => {
      await withAssetsService(
        async ({ assetsService, mockAssetsRepository }) => {
          await assetsService.synchronizeAccounts([mockAccount]);

          expect(mockAssetsRepository.saveMany).toHaveBeenCalledWith([]);
        },
      );
    });
  });

  describe('getAssetsMetadata', () => {
    it('returns built-in metadata for native TRX', async () => {
      await withAssetsService(async ({ assetsService }) => {
        const metadata = await assetsService.getAssetsMetadata([
          KnownCaip19Id.TrxMainnet,
        ]);

        expect(metadata[KnownCaip19Id.TrxMainnet]).toMatchObject({
          fungible: true,
          symbol: 'TRX',
        });
      });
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

  describe('saveMany', () => {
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
