/* eslint-disable no-restricted-globals */

import { SNAPS_ASSETS_MIGRATION_FLAG_KEYS } from '@metamask/assets-controller';

import {
  MigrationStage,
  resetMigrationStageEnvForTests,
  resolveStage,
} from './stage';
import type { CoreMessengerCaller } from '../../types/core-messenger';

const CHAIN_ID = 'tron:728126428';
const TRON_FLAG_KEY = SNAPS_ASSETS_MIGRATION_FLAG_KEYS.tron;

const unavailableMessenger: CoreMessengerCaller = {
  call: jest.fn().mockRejectedValue(new Error('messenger unavailable')),
};

describe('resolveStage', () => {
  const originalEnvironment = process.env.ENVIRONMENT;

  beforeEach(() => {
    process.env.ENVIRONMENT = 'local';
    resetMigrationStageEnvForTests();
  });

  afterEach(() => {
    process.env.ENVIRONMENT = originalEnvironment;
    resetMigrationStageEnvForTests();
  });

  it('returns Off by default when messenger is unavailable', async () => {
    expect(await resolveStage(CHAIN_ID, unavailableMessenger)).toBe(
      MigrationStage.Off,
    );
  });

  it('returns ReadAssetsControllerWithFallback from remote flag', async () => {
    const coreMessenger: CoreMessengerCaller = {
      call: jest.fn().mockResolvedValue({
        remoteFeatureFlags: {
          [TRON_FLAG_KEY]: {
            stage: MigrationStage.ReadAssetsControllerWithFallback,
          },
        },
      }),
    };

    expect(await resolveStage(CHAIN_ID, coreMessenger)).toBe(
      MigrationStage.ReadAssetsControllerWithFallback,
    );
  });

  it('returns ReadAssetsControllerWithoutFallback from remote flag', async () => {
    const coreMessenger: CoreMessengerCaller = {
      call: jest.fn().mockResolvedValue({
        remoteFeatureFlags: {
          [TRON_FLAG_KEY]: {
            stage: MigrationStage.ReadAssetsControllerWithoutFallback,
          },
        },
      }),
    };

    expect(await resolveStage(CHAIN_ID, coreMessenger)).toBe(
      MigrationStage.ReadAssetsControllerWithoutFallback,
    );
  });

  it('returns ReadAssetsControllerOnly from remote flag', async () => {
    const coreMessenger: CoreMessengerCaller = {
      call: jest.fn().mockResolvedValue({
        remoteFeatureFlags: {
          [TRON_FLAG_KEY]: {
            stage: MigrationStage.ReadAssetsControllerOnly,
          },
        },
      }),
    };

    expect(await resolveStage(CHAIN_ID, coreMessenger)).toBe(
      MigrationStage.ReadAssetsControllerOnly,
    );
  });

  it('parses threshold-scoped remote flag values', async () => {
    const coreMessenger: CoreMessengerCaller = {
      call: jest.fn().mockResolvedValue({
        remoteFeatureFlags: {
          [TRON_FLAG_KEY]: {
            name: 'variation',
            value: {
              featureVersion: '1',
              minimumSnapVersion: '1.0.0',
              stage: MigrationStage.ReadAssetsControllerWithFallback,
            },
          },
        },
      }),
    };

    expect(await resolveStage(CHAIN_ID, coreMessenger)).toBe(
      MigrationStage.ReadAssetsControllerWithFallback,
    );
  });

  it('returns Off when remote flag is missing', async () => {
    const coreMessenger: CoreMessengerCaller = {
      call: jest.fn().mockResolvedValue({
        remoteFeatureFlags: {},
      }),
    };

    expect(await resolveStage(CHAIN_ID, coreMessenger)).toBe(
      MigrationStage.Off,
    );
  });

  it('returns Off for malformed remote flag values', async () => {
    const coreMessenger: CoreMessengerCaller = {
      call: jest.fn().mockResolvedValue({
        remoteFeatureFlags: {
          [TRON_FLAG_KEY]: {
            stage: 99,
          },
        },
      }),
    };

    expect(await resolveStage(CHAIN_ID, coreMessenger)).toBe(
      MigrationStage.Off,
    );
  });

  it('falls back to TRON_ASSETS_MIGRATION_STAGE in dev when messenger is unavailable', async () => {
    process.env.TRON_ASSETS_MIGRATION_STAGE =
      'read-assets-controller-with-fallback';

    expect(await resolveStage(CHAIN_ID, unavailableMessenger)).toBe(
      MigrationStage.ReadAssetsControllerWithFallback,
    );
  });

  it('falls back to env when messenger read fails in dev', async () => {
    process.env.TRON_ASSETS_MIGRATION_STAGE = '2';
    const coreMessenger: CoreMessengerCaller = {
      call: jest.fn().mockRejectedValue(new Error('messenger unavailable')),
    };

    expect(await resolveStage(CHAIN_ID, coreMessenger)).toBe(
      MigrationStage.ReadAssetsControllerWithoutFallback,
    );
  });

  it('ignores env override in production', async () => {
    process.env.ENVIRONMENT = 'production';
    process.env.TRON_ASSETS_MIGRATION_STAGE = '3';

    expect(await resolveStage(CHAIN_ID, unavailableMessenger)).toBe(
      MigrationStage.Off,
    );
  });
});
