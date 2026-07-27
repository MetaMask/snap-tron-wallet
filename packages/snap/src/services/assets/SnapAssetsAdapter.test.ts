import type { AssetsRepository } from './AssetsRepository';
import { SnapAssetsAdapter } from './SnapAssetsAdapter';
import type { PriceApiClient } from '../../clients/price-api/PriceApiClient';
import type { SnapClient } from '../../clients/snap/SnapClient';
import type { TokenApiClient } from '../../clients/token-api/TokenApiClient';
import type { TronHttpClient } from '../../clients/tron-http/TronHttpClient';
import type { TrongridApiClient } from '../../clients/trongrid/TrongridApiClient';
import { Network, Networks, SNAP_OWNED_ASSETS } from '../../constants';
import type { AssetEntity } from '../../entities/assets';
import { mockLogger } from '../../utils/mockLogger';

describe('SnapAssetsAdapter', () => {
  const accountId = 'account-1';
  const assetId = 'tron:728126428/slip44:195';
  const asset = {
    assetType: assetId,
    keyringAccountId: accountId,
  } as AssetEntity;

  const createAdapter = () => {
    const assetsRepository = {
      getByAccountIdAndAssetType: jest.fn(),
      getByAccountIdAndAssetTypes: jest.fn(),
      getByAccountId: jest.fn(),
      getAll: jest.fn(),
      saveMany: jest.fn(),
    } as unknown as jest.Mocked<
      Pick<
        AssetsRepository,
        | 'getByAccountIdAndAssetType'
        | 'getByAccountIdAndAssetTypes'
        | 'getByAccountId'
        | 'getAll'
        | 'saveMany'
      >
    >;

    const trongridApiClient = {
      getAccountInfoByAddress: jest.fn().mockResolvedValue({}),
      getTrc20BalancesByAddress: jest.fn().mockResolvedValue([]),
    } as unknown as jest.Mocked<TrongridApiClient>;
    const tronHttpClient = {
      getAccountResources: jest.fn().mockResolvedValue({}),
      getReward: jest.fn().mockResolvedValue(0),
    } as unknown as jest.Mocked<TronHttpClient>;
    const priceApiClient = {
      getMultipleSpotPrices: jest.fn().mockResolvedValue({}),
    } as unknown as jest.Mocked<PriceApiClient>;
    const tokenApiClient = {
      getTokensMetadata: jest.fn().mockResolvedValue({}),
    } as unknown as jest.Mocked<TokenApiClient>;
    const snapClient = {
      trackError: jest.fn().mockResolvedValue(undefined),
    } as unknown as jest.Mocked<SnapClient>;

    return {
      adapter: new SnapAssetsAdapter({
        assetsRepository,
        logger: mockLogger,
        trongridApiClient,
        tronHttpClient,
        priceApiClient,
        tokenApiClient,
        snapClient,
      }),
      assetsRepository,
      trongridApiClient,
      tronHttpClient,
      priceApiClient,
      tokenApiClient,
      snapClient,
    };
  };

  it('gets an account asset', async () => {
    const { adapter, assetsRepository } = createAdapter();
    assetsRepository.getByAccountIdAndAssetType.mockResolvedValue(asset);

    expect(await adapter.getAccountAsset(accountId, assetId)).toBe(asset);
    expect(assetsRepository.getByAccountIdAndAssetType).toHaveBeenCalledWith(
      accountId,
      assetId,
    );
  });

  it('gets account assets by IDs', async () => {
    const { adapter, assetsRepository } = createAdapter();
    const assetIds = [assetId, 'tron:728126428/trc20:token'];
    const assets = [asset, null];
    assetsRepository.getByAccountIdAndAssetTypes.mockResolvedValue(assets);

    expect(await adapter.getAccountAssetsByIds(accountId, assetIds)).toBe(
      assets,
    );
    expect(assetsRepository.getByAccountIdAndAssetTypes).toHaveBeenCalledWith(
      accountId,
      assetIds,
    );
  });

  it('lists assets for an account', async () => {
    const { adapter, assetsRepository } = createAdapter();
    const assets = [asset];
    assetsRepository.getByAccountId.mockResolvedValue(assets);

    expect(await adapter.listAccountAssets(accountId)).toBe(assets);
    expect(assetsRepository.getByAccountId).toHaveBeenCalledWith(accountId);
  });

  it('lists all assets', async () => {
    const { adapter, assetsRepository } = createAdapter();
    const assets = [asset];
    assetsRepository.getAll.mockResolvedValue(assets);

    expect(await adapter.listAllAssets()).toBe(assets);
    expect(assetsRepository.getAll).toHaveBeenCalledWith();
  });

  it('saves assets', async () => {
    const { adapter, assetsRepository } = createAdapter();
    const assets = [asset];
    assetsRepository.saveMany.mockResolvedValue(undefined);

    expect(await adapter.saveAssets(assets)).toBeUndefined();
    expect(assetsRepository.saveMany).toHaveBeenCalledWith(assets);
  });

  it('fetches only Snap-owned assets when requested', async () => {
    const {
      adapter,
      trongridApiClient,
      tronHttpClient,
      priceApiClient,
      tokenApiClient,
    } = createAdapter();

    const assets = await adapter.fetchAccountAssets(
      Network.Mainnet,
      { id: accountId, address: 'TAddress' } as never,
      'snap-owned',
    );

    expect(assets).toHaveLength(
      SNAP_OWNED_ASSETS.filter((assetType) =>
        assetType.startsWith(Network.Mainnet),
      ).length,
    );
    expect(
      assets.every((item) => SNAP_OWNED_ASSETS.includes(item.assetType)),
    ).toBe(true);
    expect(trongridApiClient.getTrc20BalancesByAddress).not.toHaveBeenCalled();
    expect(priceApiClient.getMultipleSpotPrices).not.toHaveBeenCalled();
    expect(tokenApiClient.getTokensMetadata).not.toHaveBeenCalled();
    expect(tronHttpClient.getAccountResources).toHaveBeenCalledWith(
      Network.Mainnet,
      'TAddress',
    );
  });

  it('fetches, enriches, and filters all assets', async () => {
    const { adapter, trongridApiClient, priceApiClient, tokenApiClient } =
      createAdapter();
    const tokenId = `${Network.Mainnet}/trc20:TToken`;

    trongridApiClient.getAccountInfoByAddress.mockResolvedValue({
      balance: 1_000_000,
      trc20: [{ TToken: '100' }],
    } as never);
    tokenApiClient.getTokensMetadata.mockResolvedValue({
      [tokenId]: {
        fungible: true,
        name: 'Token',
        symbol: 'TOK',
        iconUrl: '',
        units: [{ name: 'Token', symbol: 'TOK', decimals: 2 }],
      },
    });
    priceApiClient.getMultipleSpotPrices.mockResolvedValue({
      [Networks[Network.Mainnet].nativeToken.id]: { price: 1 },
      [tokenId]: { price: 1 },
    } as never);

    const assets = await adapter.fetchAccountAssets(
      Network.Mainnet,
      { id: accountId, address: 'TAddress' } as never,
      'all',
    );

    expect(assets).toStrictEqual(
      expect.arrayContaining([
        expect.objectContaining({ symbol: 'TRX', uiAmount: '1' }),
        expect.objectContaining({
          assetType: tokenId,
          symbol: 'TOK',
          decimals: 2,
          uiAmount: '1',
        }),
      ]),
    );
  });

  it('keeps an inactive account usable when the fallback request fails', async () => {
    const { adapter, trongridApiClient, snapClient } = createAdapter();
    const error = new Error('fallback unavailable');
    trongridApiClient.getAccountInfoByAddress.mockRejectedValue(
      new Error('inactive account'),
    );
    trongridApiClient.getTrc20BalancesByAddress.mockRejectedValue(error);

    const assets = await adapter.fetchAccountAssets(
      Network.Mainnet,
      { id: accountId, address: 'TAddress' } as never,
      'all',
    );

    expect(assets).toStrictEqual(
      expect.arrayContaining([
        expect.objectContaining({
          assetType: Networks[Network.Mainnet].nativeToken.id,
          rawAmount: '0',
        }),
      ]),
    );
    expect(snapClient.trackError).toHaveBeenCalledWith(error);
  });

  it('extracts staking, withdrawal, and TRC10 account data', async () => {
    const {
      adapter,
      trongridApiClient,
      priceApiClient,
      tokenApiClient,
      snapClient,
    } = createAdapter();
    const trc10Id = `${Network.Mainnet}/trc10:1002000`;
    const priceError = new Error('prices unavailable');
    const now = Date.now();
    /* eslint-disable @typescript-eslint/naming-convention */
    trongridApiClient.getAccountInfoByAddress.mockResolvedValue({
      balance: 0,
      assetV2: [{ key: '1002000', value: 5 }],
      frozenV2: [{ type: 'ENERGY', amount: 2_000_000 }, { amount: 1_000_000 }],
      unfrozenV2: [
        {
          unfreeze_amount: 3_000_000,
          unfreeze_expire_time: now - 1,
        },
        {
          unfreeze_amount: 4_000_000,
          unfreeze_expire_time: now + 60_000,
        },
      ],
      account_resource: {},
    } as never);
    /* eslint-enable @typescript-eslint/naming-convention */
    tokenApiClient.getTokensMetadata.mockResolvedValue({
      [trc10Id]: {
        fungible: true,
        name: 'TRC10 Token',
        symbol: 'TEN',
        iconUrl: '',
        units: [{ name: 'TRC10 Token', symbol: 'TEN', decimals: 0 }],
      },
    });
    priceApiClient.getMultipleSpotPrices.mockRejectedValue(priceError);

    const assets = await adapter.fetchAccountAssets(
      Network.Mainnet,
      { id: accountId, address: 'TAddress' } as never,
      'all',
    );

    expect(assets).toStrictEqual(
      expect.arrayContaining([
        expect.objectContaining({
          assetType: Networks[Network.Mainnet].stakedForBandwidth.id,
          rawAmount: '1000000',
        }),
        expect.objectContaining({
          assetType: Networks[Network.Mainnet].stakedForEnergy.id,
          rawAmount: '2000000',
        }),
        expect.objectContaining({
          assetType: Networks[Network.Mainnet].readyForWithdrawal.id,
          rawAmount: '3000000',
        }),
        expect.objectContaining({
          assetType: Networks[Network.Mainnet].inLockPeriod.id,
          rawAmount: '4000000',
        }),
      ]),
    );
    expect(snapClient.trackError).toHaveBeenCalledWith(priceError);
  });
});
