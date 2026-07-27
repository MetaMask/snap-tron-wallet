import type { Asset } from '@metamask/assets-controller';

import { CoreAssetsAdapter } from './CoreAssetsAdapter';
import { KnownCaip19Id, Network, TokenMetadata } from '../../constants';
import type { CoreMessengerCaller } from '../../types/core-messenger';

describe('CoreAssetsAdapter', () => {
  const accountId = 'account-id';
  const knownAssetId = KnownCaip19Id.TrxMainnet;
  const unknownAssetId = 'tron:728126428/trc20:unknown';
  const missingAssetId = 'tron:728126428/trc20:missing';
  const call = jest.fn();
  const adapter = new CoreAssetsAdapter({
    call,
  } as unknown as CoreMessengerCaller);

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('maps Core assets and preserves requested order and nulls', async () => {
    const unknownAsset = {
      id: unknownAssetId,
      chainId: Network.Mainnet,
      balance: { amount: '1234567' },
      metadata: {
        type: 'fungible',
        symbol: 'TKN',
        name: 'Token',
        decimals: 6,
        image: 'https://example.com/token.png',
      },
      price: { price: 0, lastUpdated: 0 },
      fiatValue: 0,
    } as unknown as Asset;
    const knownAsset = {
      id: knownAssetId,
      chainId: Network.Mainnet,
      balance: { amount: '2000000' },
      metadata: { type: 'fungible', name: 'TRON' },
      price: { price: 0, lastUpdated: 0 },
      fiatValue: 0,
    } as unknown as Asset;

    call
      .mockResolvedValueOnce(unknownAsset)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(knownAsset);

    expect(
      await adapter.getAccountAssetsByIds(accountId, [
        unknownAssetId,
        missingAssetId,
        knownAssetId,
      ]),
    ).toStrictEqual([
      {
        assetType: unknownAssetId,
        keyringAccountId: accountId,
        network: Network.Mainnet,
        symbol: 'TKN',
        decimals: 6,
        rawAmount: '1234567',
        uiAmount: '1.234567',
        iconUrl: 'https://example.com/token.png',
      },
      null,
      {
        assetType: knownAssetId,
        keyringAccountId: accountId,
        network: Network.Mainnet,
        symbol: TokenMetadata[knownAssetId].symbol,
        decimals: TokenMetadata[knownAssetId].decimals,
        rawAmount: '2000000',
        uiAmount: '2',
        iconUrl: TokenMetadata[knownAssetId].iconUrl,
      },
    ]);

    expect(call).toHaveBeenNthCalledWith(
      1,
      'AssetsController:getAsset',
      accountId,
      unknownAssetId,
    );
    expect(call).toHaveBeenNthCalledWith(
      2,
      'AssetsController:getAsset',
      accountId,
      missingAssetId,
    );
    expect(call).toHaveBeenNthCalledWith(
      3,
      'AssetsController:getAsset',
      accountId,
      knownAssetId,
    );
  });
});
