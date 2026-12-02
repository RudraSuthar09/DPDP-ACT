/**
 * The centralized capability model's DERIVATION logic, as PURE FUNCTIONS —
 * same discipline as gateway-policy.ts / licensing-policy.ts. This is the ONE
 * place "what does plan X + deploymentType Y entitle" is decided; nowhere
 * else in the backend (or frontend) should re-derive it (locked architecture
 * §10).
 */

export type FeatureKey =
  'saas' | 'enterprise' | 'enterpriseGateway' | 'databaseConnectors' | 'localConnectors';

export const KNOWN_FEATURES: readonly FeatureKey[] = [
  'saas',
  'enterprise',
  'enterpriseGateway',
  'databaseConnectors',
  'localConnectors',
];

/**
 * Feature defaults. There is ONE product flow for every customer: each
 * business connects its own DPDP Gateway (PC or server) and keeps its records
 * in a local Compliance vault. So `enterpriseGateway` is on for every plan.
 * `plan` is kept only as a stored, descriptive label (licences and
 * installations still carry it); nothing branches on it any more. A licence
 * can still switch a feature off per tenant via applyFeatureOverrides.
 * `deploymentType` is kept in the signature: it still drives licence
 * matching, installation records and the Gateway profile.
 */
export function deriveFeatureDefaults(
  plan: 'saas' | 'enterprise',
  _deploymentType: 'hosted' | 'client_server',
): Record<FeatureKey, boolean> {
  return {
    saas: plan === 'saas',
    enterprise: plan === 'enterprise',
    enterpriseGateway: true,
    databaseConnectors: true,
    localConnectors: true,
  };
}

/**
 * License `features` entitlement overrides are layered on top of plan
 * defaults — never a customer value, boolean flags only, and only KNOWN
 * keys are honoured (an unrecognised key in the jsonb column is ignored,
 * never silently added as a new capability).
 */
export function applyFeatureOverrides(
  defaults: Record<FeatureKey, boolean>,
  overrides: Record<string, unknown>,
): Record<FeatureKey, boolean> {
  const result = { ...defaults };
  for (const key of KNOWN_FEATURES) {
    if (typeof overrides[key] === 'boolean') result[key] = overrides[key] as boolean;
  }
  return result;
}
