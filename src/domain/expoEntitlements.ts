/**
 * Full-access entitlement provider for DocketPad.
 * All features are free with no subscriptions or in-app purchases.
 */

import { FULL_ACCESS_ENTITLEMENT, type EntitlementState } from './entitlements';

export const expoEntitlementService = {
  async getState(): Promise<EntitlementState> {
    return FULL_ACCESS_ENTITLEMENT;
  },
};
