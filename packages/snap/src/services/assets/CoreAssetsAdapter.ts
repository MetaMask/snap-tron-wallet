import type { Asset } from '@metamask/assets-controller';
import { parseCaipAssetType, type CaipAssetType } from '@metamask/utils';

import { TokenMetadata, type Network } from '../../constants';
import type { AssetEntity } from '../../entities/assets';
import type { CoreMessengerCaller } from '../../types/core-messenger';
import { toUiAmount } from '../../utils/conversion';

/**
 * Reads AssetsController assets and maps them to the Snap's asset shape.
 */
export class CoreAssetsAdapter {
  readonly #coreMessenger: CoreMessengerCaller;

  constructor(coreMessenger: CoreMessengerCaller) {
    this.#coreMessenger = coreMessenger;
  }

  async getAccountAsset(
    accountId: string,
    assetId: string,
  ): Promise<AssetEntity | null> {
    const result = await this.#coreMessenger.call(
      'AssetsController:getAsset',
      accountId,
      assetId as Asset['id'],
    );

    if (!result) {
      return null;
    }

    return this.#mapAsset(accountId, assetId, result);
  }

  async getAccountAssetsByIds(
    accountId: string,
    assetIds: string[],
  ): Promise<(AssetEntity | null)[]> {
    return Promise.all(
      assetIds.map(async (assetId) => this.getAccountAsset(accountId, assetId)),
    );
  }

  #mapAsset(accountId: string, assetId: string, asset: Asset): AssetEntity {
    const { chainId } = parseCaipAssetType(assetId as CaipAssetType);
    const knownMetadata = TokenMetadata[assetId as keyof typeof TokenMetadata];
    const decimals = asset.metadata.decimals ?? knownMetadata?.decimals ?? 0;
    const symbol = asset.metadata.symbol ?? knownMetadata?.symbol ?? '';
    const iconUrl = asset.metadata.image ?? knownMetadata?.iconUrl ?? '';
    const { amount } = asset.balance;

    return {
      assetType: assetId,
      keyringAccountId: accountId,
      network: chainId as Network,
      symbol,
      decimals,
      rawAmount: amount,
      uiAmount: toUiAmount(amount, decimals).toString(),
      iconUrl,
    } as AssetEntity;
  }
}
