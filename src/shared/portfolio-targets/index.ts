/**
 * Portfolio Target Export & Risk Mutation Pipeline — Barrel Exports
 */

export {
  PortfolioTargetCollection,
  createPercentTarget,
  createQuantityTarget,
  type PortfolioTarget,
  type PortfolioTargetOptions,
  type PortfolioTargetType,
} from './portfolio-target';

export {
  CompositeRiskManagementPipeline,
  MaxDrawdownPerSecurityRiskModel,
  MaxSectorExposureRiskModel,
  TrailingStopRiskModel,
  type PositionRiskSnapshot,
  type RiskAuditEntry,
  type RiskContext,
  type RiskManagementModel,
  type RiskPipelineResult,
} from './risk-mutation-pipeline';

export {
  CallbackSignalExporter,
  SignalExportManager,
  WebhookSignalExporter,
  assertSafeWebhookUrl,
  type PayloadSigner,
  type SignalExportCallback,
  type SignalExportOutcome,
  type SignalExportTarget,
  type WebhookExporterOptions,
} from './signal-export-manager';

export {
  PreTradeThrottleRiskModel,
  type PreTradeThrottleRiskModelOptions,
} from './pre-trade-throttle-risk-model';

export { TenantSignalExportRegistry } from './tenant-export-registry';
